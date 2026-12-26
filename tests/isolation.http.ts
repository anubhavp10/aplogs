import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { sender, workerFixture } from "./http-fixture.ts";

type Source = Awaited<ReturnType<typeof sender>>;

async function burst(source: Source, prefix: string, count: number) {
  const start = performance.now();
  const results = await Promise.all(Array.from({ length: count }, (_, i) => {
    const id = `${prefix}_${i}`;
    return source.send(id, JSON.stringify({ order_id: id }));
  }));
  const elapsed = performance.now() - start;
  assert(results.every(r => r.status === 202));
  assert.equal(new Set(results.map(r => r.data.receiptId)).size, count);
  return Math.round(elapsed);
}

test("one worker isolates slow HTTP destinations under load", { timeout: 90000 }, async (t) => {
  const { origin, db, startWorker, exitCode } = await workerFixture(t);
  const receivers = ["fulfillment", "audit_log"];
  startWorker("demo");

  async function waitFor(label: string, sql: string, args: string[] = []) {
    const deadline = performance.now() + 20000;
    do {
      assert.equal(exitCode(), null, "Worker exited early");
      const { rows: [row] } = await db.query(sql, args);
      if (row?.ready) return;
      await delay(30);
    } while (performance.now() < deadline);
    assert.fail(`Worker did not reach ${label}`);
  }

  async function drain() {
    await waitFor("a drained queue", `
      SELECT NOT EXISTS (SELECT 1 FROM deliveries WHERE state <> 'acknowledged') AS ready
    `);
  }

  for (const slow of receivers) {
    const healthy = slow === "fulfillment" ? "audit_log" : "fulfillment";
    await t.test(`${healthy} progresses while ${slow} is saturated`, async (t) => {
      const source = await sender(origin);
      await source.setMode(slow, "slow");
      await burst(source, "warmup", 4);
      // Saturate the slow side with actual retries before the burst joins the queue.
      await waitFor("four open slow retries", `
        SELECT count(*) = 4 AS ready FROM deliveries d
        JOIN destinations dest ON (d.session_id, d.destination_id) = (dest.session_id, dest.id)
        JOIN events e ON (d.session_id, d.event_id) = (e.session_id, e.id)
        JOIN attempts a ON (d.session_id, d.id) = (a.session_id, a.delivery_id)
        WHERE e.source_id = $1 AND dest.receiver = $2 AND a.attempt_number = 2 AND a.finished_at IS NULL
      `, [source.sourceId, slow]);

      const ms = await burst(source, "burst", 100);
      assert(ms < 10000);
      await waitFor("all healthy responses", `
        SELECT count(*) = 100 AS ready
        FROM events e JOIN deliveries d ON (e.session_id, e.id) = (d.session_id, d.event_id)
        JOIN destinations dest ON (d.session_id, d.destination_id) = (dest.session_id, dest.id)
        WHERE e.source_id = $1 AND dest.receiver = $2 AND e.source_event_id LIKE 'burst%'
          AND d.state = 'acknowledged'
      `, [source.sourceId, healthy]);
      await source.setMode(slow, "healthy");
      await drain();
      const { rows: [result] } = await db.query(`
        WITH timeline AS (
          SELECT e.source_event_id, e.received_at, dest.receiver, a.started_at, a.finished_at, a.attempt_number,
                 a.http_status, a.error_code
          FROM events e JOIN deliveries d ON (e.session_id, e.id) = (d.session_id, d.event_id)
          JOIN destinations dest ON (d.session_id, d.destination_id) = (dest.session_id, dest.id)
          JOIN attempts a ON (d.session_id, d.id) = (a.session_id, a.delivery_id)
          WHERE e.source_id = $1
        ), fast AS (
          SELECT *, extract(epoch FROM (finished_at - received_at)) * 1000 AS ms FROM timeline
          WHERE receiver = $2 AND source_event_id LIKE 'burst%'
        ), slow AS (
          SELECT * FROM timeline WHERE receiver = $3 AND error_code = 'deadline_exceeded'
        )
        SELECT count(*)::int AS attempts, count(DISTINCT source_event_id)::int AS events,
          count(*) FILTER (WHERE http_status = 200 AND attempt_number = 1)::int AS first_try,
          count(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM slow s WHERE s.started_at <= f.finished_at AND s.finished_at > f.finished_at
          ))::int AS overlap,
          count(*) FILTER (WHERE finished_at < (
            SELECT min(finished_at) FROM slow WHERE attempt_number = 2
          ))::int AS before_retry_timeout,
          round(percentile_disc(0.95) WITHIN GROUP (ORDER BY ms))::int AS p95,
          round(max(ms))::int AS max_ms,
          round(extract(epoch FROM (max(finished_at) - min(received_at))) * 1000)::int AS elapsed,
          (SELECT count(*)::int FROM slow) AS timeouts
        FROM fast f
      `, [source.sourceId, healthy, slow]);
      t.diagnostic(`${slow} slow, 100 accepted in ${ms} ms, ${healthy} ${JSON.stringify(result)}`);
      assert.equal(result.events, 100);
      assert.equal(result.attempts, 100);
      assert.equal(result.first_try, 100);
      assert(result.before_retry_timeout > 0);
      assert(result.overlap >= 90);
      assert(result.timeouts >= 4);
    });
  }

  await t.test("four destinations across two sessions share eight worker slots", async () => {
    const sources = await Promise.all([sender(origin), sender(origin)]);
    await Promise.all(sources.flatMap(s => receivers.map(name => s.setMode(name, "slow"))));
    await Promise.all(sources.map(s => burst(s, "capacity", 2)));
    await waitFor("eight concurrent deliveries", "SELECT count(*) = 8 AS ready FROM deliveries WHERE state = 'in_flight'");
    await Promise.all(sources.map(s => burst(s, "backlog", 4)));
    const { rows: [backlog] } = await db.query(`
      SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending,
             count(*) FILTER (WHERE state = 'in_flight')::int AS active
      FROM deliveries
    `);
    assert.deepEqual(backlog, { pending: 16, active: 8 });
    await Promise.all(sources.flatMap(s => receivers.map(name => s.setMode(name, "healthy"))));
    await drain();
  });

  // Finishes sort before starts at equal timestamps so adjacent leases never count as overlap.
  const { rows: [peaks] } = await db.query(`
    WITH changes AS (
      SELECT d.session_id, d.destination_id, point.at, point.delta
      FROM deliveries d JOIN attempts a ON (d.session_id, d.id) = (a.session_id, a.delivery_id)
      CROSS JOIN LATERAL (VALUES (a.started_at, 1), (a.finished_at, -1)) point(at, delta)
    ), occupancy AS (
      SELECT sum(delta) OVER (ORDER BY at, delta) AS total,
             sum(delta) OVER (PARTITION BY session_id, destination_id ORDER BY at, delta) AS destination
      FROM changes
    )
    SELECT max(total)::int AS global, max(destination)::int AS destination,
      (SELECT count(*)::int FROM deliveries WHERE state = 'acknowledged') AS acknowledged,
      (SELECT count(*)::int FROM attempts WHERE finished_at IS NULL) AS open
    FROM occupancy
  `);
  t.diagnostic(JSON.stringify(peaks));
  const expectedDeliveries = 2 * (4 + 100) * 2 + 2 * (2 + 4) * 2;
  assert.deepEqual(peaks, { global: 8, destination: 4, acknowledged: expectedDeliveries, open: 0 });
});
