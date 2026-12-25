import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { seedRouting } from "../src/db/fixtures.ts";
import { migrate } from "../src/db/migrate.ts";

const connectionString = process.env.TEST_DATABASE_URL;
const skip = connectionString ? false : "Set TEST_DATABASE_URL to run the PostgreSQL checks";

test("Aplogs migrations and routing", { skip }, async (t) => {
  const schema = `aplogs_test_${randomUUID().replaceAll("-", "")}`;
  const db = new Pool({ connectionString, options: `-c search_path=${schema}` });
  await db.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    try {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await db.end();
    }
  });

  await t.test("a failed migration rolls back both earlier changes and the ledger", async () => {
    await db.query("CREATE TABLE destinations (id uuid)");
    await assert.rejects(migrate(db), { code: "42P07" });
    const { rows } = await db.query(`
      SELECT to_regclass('worker_heartbeat') AS heartbeat, to_regclass('schema_migrations') AS ledger
    `);
    assert.deepEqual(rows, [{ heartbeat: null, ledger: null }]);
    await db.query("DROP TABLE destinations");
  });

  await t.test("overlapping starts preserve an existing Step 3 heartbeat", async () => {
    await db.query(`
      CREATE TABLE worker_heartbeat (
        singleton boolean PRIMARY KEY CHECK (singleton),
        checked_in_at timestamptz NOT NULL
      );
      INSERT INTO worker_heartbeat VALUES (true, '2026-01-01T00:00:00Z');
    `);
    const starts = await Promise.all([migrate(db), migrate(db)]);
    const files = starts.flat();
    assert.equal(Math.min(...starts.map((applied) => applied.length)), 0);
    assert(files.includes("005_credentials.sql"));
    assert.deepEqual(await migrate(db), []);
    const { rows } = await db.query("SELECT checked_in_at FROM worker_heartbeat");
    assert.deepEqual(rows, [{ checked_in_at: new Date("2026-01-01T00:00:00Z") }]);
  });

  await t.test("an edited migration cannot silently change the applied history", async () => {
    await db.query("UPDATE schema_migrations SET checksum = 'changed' WHERE filename = '002_routing.sql'");
    await assert.rejects(migrate(db), /002_routing.sql/);
  });

  const session = randomUUID();
  const other = randomUUID();
  const client = await db.connect();
  try {
    await seedRouting(client, session);
    await seedRouting(client, session);
    await seedRouting(client, other);
  } finally {
    client.release();
  }

  const { rows: routes } = await db.query(`
    SELECT s.name, s.id AS source_id, d.receiver, d.id AS destination_id
    FROM subscriptions sub
    JOIN sources s ON (sub.session_id, sub.source_id) = (s.session_id, s.id)
    JOIN destinations d ON (sub.session_id, sub.destination_id) = (d.session_id, d.id)
    WHERE sub.session_id = $1 ORDER BY d.receiver
  `, [session]);
  assert.deepEqual(routes.map((r) => r.receiver), ["audit_log", "fulfillment"]);
  const audit = routes[0].destination_id;
  const fulfillment = routes[1].destination_id;
  const source = routes[0].source_id;

  const reject = async (code: string, sql: string, args: unknown[]) => {
    await assert.rejects(db.query(sql, args), { code });
  };

  await t.test("cross-session routing and invalid receiver modes are refused", async () => {
    await reject("23503", `
      INSERT INTO subscriptions VALUES ($1, $2, $3)
    `, [other, source, fulfillment]);
    await reject("23514", `
      UPDATE destinations SET mode = 'process_then_timeout' WHERE session_id = $1 AND id = $2
    `, [session, audit]);
  });

  const body = Buffer.from('{ "order_id": "order_123" }\n');
  const receipt = `
    INSERT INTO events (session_id, source_id, source_event_id, body)
    VALUES ($1, $2, 'evt_123', $3) RETURNING id, body
  `;
  const { rows: [event] } = await db.query(receipt, [session, source, body]);

  await t.test("receipts preserve bytes and enforce source scoped identity", async () => {
    assert.deepEqual(event.body, body);
    await reject("23505", receipt, [session, source, body]);
    const { rows: [second] } = await db.query(`
      INSERT INTO sources (session_id, name) VALUES ($1, 'Other Store') RETURNING id
    `, [session]);
    await db.query(receipt, [session, second.id, body]);
    await reject("23503", receipt, [other, source, body]);
    await reject("23514", `
      UPDATE events SET safe_headers = '{"authorization":"synthetic"}' WHERE id = $1
    `, [event.id]);
    await reject("23514", `
      UPDATE events SET body = $1 WHERE id = $2
    `, [Buffer.alloc(262145), event.id]);
  });

  const deliver = `
    INSERT INTO deliveries (session_id, event_id, destination_id)
    VALUES ($1, $2, $3) RETURNING id
  `;
  const { rows: [delivery] } = await db.query(deliver, [session, event.id, fulfillment]);
  const { rows: [sibling] } = await db.query(deliver, [session, event.id, audit]);

  await t.test("one stable delivery per destination survives unsubscribing", async () => {
    await reject("23505", deliver, [session, event.id, fulfillment]);
    await db.query("DELETE FROM subscriptions WHERE session_id = $1", [session]);
    const { rows } = await db.query("SELECT id FROM deliveries WHERE session_id = $1", [session]);
    assert.deepEqual(rows.map((r) => r.id).sort(), [delivery.id, sibling.id].sort());
  });

  await t.test("leases, scheduling and attempt history stay consistent", async () => {
    await reject("23514", "UPDATE deliveries SET state = 'failed' WHERE id = $1", [delivery.id]);
    await reject("23514", `
      UPDATE deliveries SET state = 'in_flight', next_attempt_at = NULL, lease_token = gen_random_uuid()
      WHERE id = $1
    `, [delivery.id]);
    const attempt = `
      INSERT INTO attempts (session_id, delivery_id, generation, attempt_number, lease_token)
      VALUES ($1, $2, $3, $4, gen_random_uuid())
    `;
    await db.query(attempt, [session, delivery.id, 0, 1]);
    await reject("23505", attempt, [session, delivery.id, 0, 2]);
    await reject("23514", `
      UPDATE attempts SET response_preview = repeat('a', 4097) WHERE delivery_id = $1
    `, [delivery.id]);
    await reject("23514", `
      UPDATE attempts SET finished_at = clock_timestamp(), outcome = 'acknowledged', http_status = 503
      WHERE delivery_id = $1
    `, [delivery.id]);
    await db.query(`
      UPDATE attempts SET finished_at = clock_timestamp(), outcome = 'unknown' WHERE delivery_id = $1
    `, [delivery.id]);
    await db.query(attempt, [session, delivery.id, 1, 1]);
  });

  await t.test("recovery items cannot include a sibling or reuse a retry generation", async () => {
    const run = `
      INSERT INTO recovery_runs (session_id, destination_id, idempotency_key)
      VALUES ($1, $2, $3) RETURNING id
    `;
    const key = randomUUID();
    const { rows: [first] } = await db.query(run, [session, fulfillment, key]);
    await reject("23505", run, [session, fulfillment, key]);
    const { rows: [second] } = await db.query(run, [session, fulfillment, randomUUID()]);
    const item = `
      INSERT INTO recovery_items (session_id, destination_id, run_id, delivery_id, selected_version, generation)
      VALUES ($1, $2, $3, $4, 0, 1)
    `;
    await reject("23503", item, [session, fulfillment, first.id, sibling.id]);
    await db.query(item, [session, fulfillment, first.id, delivery.id]);
    await reject("23505", item, [session, fulfillment, second.id, delivery.id]);
  });

  await t.test("the same delivery cannot create two fulfillment records", async () => {
    const insert = "INSERT INTO demo_fulfillments (session_id, delivery_id) VALUES ($1, $2)";
    await db.query(insert, [session, delivery.id]);
    await reject("23505", insert, [session, delivery.id]);
  });
});
