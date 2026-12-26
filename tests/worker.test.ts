import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { database, transaction } from "../src/database.ts";
import { seedRouting } from "../src/db/fixtures.ts";
import { recoverDelivery } from "../src/db/recovery.ts";
import { migrate } from "../src/db/migrate.ts";
import { type Claim, claimDelivery, finishAttempt, reclaimExpiredLeases } from "../src/db/queue.ts";

const skip = process.env.TEST_DATABASE_URL ? false : "Set TEST_DATABASE_URL for PostgreSQL tests";
const success = { outcome: "acknowledged", status: 204 } as const;

test("PostgreSQL delivery leases", { skip, timeout: 40000 }, async (t) => {
  const schema = `queue_test_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(process.env.TEST_DATABASE_URL as string);
  url.searchParams.set("options", `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.href;
  const db = database();
  await db.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    try {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await db.end();
    }
  });
  assert.equal((await db.query("SELECT current_schema() AS name")).rows[0].name, schema);
  await migrate(db);

  const session = randomUUID();
  await transaction((client) => seedRouting(client, session));
  const { rows: [source] } = await db.query("SELECT id FROM sources WHERE session_id = $1", [session]);

  async function enqueue(count = 1) {
    const { rows } = await db.query<{ id: string }>(`
      WITH accepted AS (
        INSERT INTO events (session_id, source_id, source_event_id, body)
        SELECT $1::uuid, $2::uuid, gen_random_uuid()::text, '{}' FROM generate_series(1, $3::int)
        RETURNING session_id, id
      )
      INSERT INTO deliveries (session_id, event_id, destination_id)
      SELECT e.session_id, e.id, d.id FROM accepted e JOIN destinations d USING (session_id)
      WHERE d.receiver = 'fulfillment' RETURNING id
    `, [session, source.id, count]);
    return rows.map(row => row.id);
  }

  async function history(id: string) {
    const { rows } = await db.query(`
      SELECT d.state, d.generation, d.version::int, d.lease_token, d.next_attempt_at,
        a.attempt_number, a.lease_token AS attempt_token, a.started_at, a.finished_at,
        a.outcome, a.http_status, a.error_code, a.duration_ms,
        a.next_attempt_at IS NOT DISTINCT FROM d.next_attempt_at AS same_schedule
      FROM deliveries d LEFT JOIN attempts a ON (d.session_id, d.id) = (a.session_id, a.delivery_id)
      WHERE d.session_id = $1 AND d.id = $2 ORDER BY a.generation, a.attempt_number
    `, [session, id]);
    return rows;
  }

  await t.test("an attempt insert failure rolls the lease back, and a log failure rolls completion back", async () => {
    const [id] = await enqueue();
    const before = await history(id);
    await db.query("ALTER TABLE attempts ADD CONSTRAINT reject_insert CHECK (false) NOT VALID");
    await assert.rejects(claimDelivery(), { code: "23514" });
    assert.deepEqual(await history(id), before);
    await db.query("ALTER TABLE attempts DROP CONSTRAINT reject_insert");

    const claim = await claimDelivery();
    assert(claim);
    const open = await history(id);
    assert.equal(open.length, 1);
    assert.equal(open[0].state, "in_flight");
    assert.equal(open[0].attempt_token, claim.leaseToken);
    assert.equal(open[0].lease_token, claim.leaseToken);
    assert.equal(open[0].finished_at, null);
    assert.equal(open[0].next_attempt_at, null);
    await db.query("ALTER TABLE attempts ADD CONSTRAINT reject_finish CHECK (finished_at IS NULL) NOT VALID");
    await assert.rejects(finishAttempt(claim, success), { code: "23514" });
    assert.deepEqual(await history(id), open);
    await db.query("ALTER TABLE attempts DROP CONSTRAINT reject_finish");
    assert(await finishAttempt(claim, success));
    assert.equal(await finishAttempt(claim, success), false);
  });

  await t.test("a locked head does not block the next due row", async () => {
    const [head, next] = await enqueue(2);
    await db.query("UPDATE deliveries SET next_attempt_at = now() - interval '1 minute' WHERE id = $1", [head]);
    const locker = await db.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM deliveries WHERE id = $1 FOR UPDATE", [head]);
      const claim = await claimDelivery();
      assert(claim);
      assert.equal(claim.deliveryId, next);
      assert.equal(await claimDelivery(), null);
      assert(await finishAttempt(claim, success));
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    const claim = await claimDelivery();
    assert(claim);
    assert.equal(claim.deliveryId, head);
    assert(await finishAttempt(claim, success));
  });

  await t.test("concurrent claimers own distinct deliveries and only one completion wins", async (t) => {
    const ids = await enqueue(32);
    const results = await Promise.all(Array.from({ length: 64 }, () => claimDelivery()));
    const claims = results.filter(c => c !== null);
    assert.deepEqual(claims.map(c => c.deliveryId).sort(), ids.sort());
    assert.equal(new Set(claims.map(c => c.leaseToken)).size, ids.length);
    assert(claims.every(c => c.attemptNumber === 1));
    const { rows: [open] } = await db.query(`
      SELECT count(*)::int AS total FROM attempts a JOIN deliveries d
        ON (a.session_id, a.delivery_id, a.lease_token) = (d.session_id, d.id, d.lease_token)
      WHERE a.finished_at IS NULL AND d.state = 'in_flight'
    `);
    assert.equal(open.total, ids.length);
    const finishes = await Promise.all(claims.flatMap(c => [finishAttempt(c, success), finishAttempt(c, success)]));
    assert.equal(finishes.filter(Boolean).length, ids.length);
    const { rowCount } = await db.query(`
      SELECT delivery_id FROM attempts WHERE delivery_id = ANY($1) AND outcome = 'acknowledged'
        AND http_status = 204 AND duration_ms >= 0 AND finished_at IS NOT NULL
    `, [ids]);
    assert.equal(rowCount, 32);
    t.diagnostic(`64 claim calls, ${claims.length} unique leases, ${open.total} open attempts, ${rowCount} acknowledgments from ${finishes.length} finishes`);
  });

  await t.test("the retry timestamp matches the attempt, and numbering is scoped to a generation", async () => {
    const [id] = await enqueue();
    const first = await claimDelivery();
    assert(first);
    assert(await finishAttempt(first, { outcome: "http_error", status: 503, retryInMs: 60_000 }));
    const [row] = await history(id);
    assert.equal(row.state, "retrying");
    assert.equal(row.http_status, 503);
    assert.equal(row.same_schedule, true);
    assert.equal(row.next_attempt_at.getTime() - row.finished_at.getTime(), 60_000);
    assert.equal(await claimDelivery(), null);
    await db.query("UPDATE deliveries SET next_attempt_at = now() WHERE id = $1", [id]);
    const retry = await claimDelivery();
    assert(retry);
    assert.equal(retry.attemptNumber, 2);
    assert.equal(retry.generation, 0);
    assert.notEqual(retry.leaseToken, first.leaseToken);
    assert(await finishAttempt(retry, { outcome: "network_error", errorCode: "connection_reset" }));
    const failed = (await history(id))[1];
    assert.equal(failed.state, "failed");
    const recovery = await recoverDelivery(retry.sessionId, id, String(failed.version), randomUUID());
    assert.equal(typeof recovery, "object");
    const replay = await claimDelivery();
    assert(replay);
    assert.equal(replay.attemptNumber, 1);
    assert.equal(replay.generation, 1);
    assert.equal(await finishAttempt(first, success), false);
    assert(await finishAttempt(replay, success));
    assert.deepEqual((await history(id)).map(r => r.outcome), ["http_error", "network_error", "acknowledged"]);
  });

  await t.test("a late completion loses authority even before any recovery scan", async () => {
    const [id] = await enqueue();
    const claim = await claimDelivery(100);
    assert(claim);
    await db.query("SELECT pg_sleep(0.15)");
    assert.equal(await finishAttempt(claim, success), false);
    assert.equal((await history(id))[0].outcome, null);
    const recovered = await Promise.all([reclaimExpiredLeases(), reclaimExpiredLeases()]);
    assert.deepEqual(recovered.sort(), [0, 1]);
    const fresh = await claimDelivery();
    assert(fresh);
    assert.equal(await finishAttempt(claim, success), false);
    assert(await finishAttempt(fresh, success));
  });

  await t.test("a completion blocked on a row lock must still own the lease when the lock clears", async (t) => {
    const [id] = await enqueue();
    const claim = await claimDelivery(1000);
    assert(claim);
    const locker = await db.connect();
    let finish: Promise<boolean>;
    try {
      await locker.query("BEGIN");
      const { rows: [holder] } = await locker.query(`
        SELECT pg_backend_pid() AS pid FROM deliveries WHERE id = $1 FOR UPDATE
      `, [id]);
      finish = finishAttempt(claim, success);
      const deadline = performance.now() + 2000;
      let waiting = false;
      do {
        const { rows } = await db.query(`
          SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
            AND clock_timestamp() < $2::timestamptz
        `, [holder.pid, claim.leaseExpiresAt]);
        waiting = rows.length > 0;
        if (!waiting) await delay(10);
      } while (!waiting && performance.now() < deadline);
      assert(waiting, "Completion did not reach the row lock during the live lease");
      await locker.query("SELECT pg_sleep_until(lease_expires_at + interval '10 milliseconds') FROM deliveries WHERE id = $1", [id]);
      assert.equal(await reclaimExpiredLeases(), 0);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    assert.equal(await finish, false);
    assert.equal(await reclaimExpiredLeases(), 1);
    const retry = await claimDelivery();
    assert(retry);
    assert(await finishAttempt(retry, success));
    t.diagnostic("Observed a live completion blocked in PostgreSQL, rejected after expiry, then requeued once");
  });

  await t.test("an expired final lease cannot create a fifth demo attempt", async () => {
    const [id] = await enqueue();
    for (let n = 1; n <= 4; n++) {
      const claim = await claimDelivery(1000);
      assert(claim);
      assert.equal(claim.attemptNumber, n);
      if (n < 4) assert(await finishAttempt(claim, { outcome: "http_error", status: 503, retryInMs: 0 }));
    }
    await db.query("SELECT pg_sleep(1.05)");
    assert.equal(await reclaimExpiredLeases(4), 1);
    const last = (await history(id)).at(-1);
    assert.equal(last.state, "failed");
    assert.equal(last.error_code, "lease_expired");
    assert.equal(last.next_attempt_at, null);
    assert.equal(await claimDelivery(), null);
  });

  await t.test("a killed worker is recovered by a fresh worker with no browser or web server", async (t) => {
    const [id] = await enqueue();
    const env = { ...process.env, DATABASE_URL: url.href, WORKER_HEARTBEAT_MS: "1000" };
    const fixture = new URL("./fixtures/controlled-worker.ts", import.meta.url);
    const child = fork(fixture, {
      env, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    async function killChild(worker: typeof child) {
      if (worker.exitCode !== null || worker.signalCode !== null) return;
      const exit = once(worker, "exit");
      worker.kill("SIGKILL");
      await exit;
    }
    t.after(() => killChild(child));
    const [abandoned] = await once(child, "message", { signal: AbortSignal.timeout(10000) }) as [Claim];
    assert.equal(abandoned.deliveryId, id);
    const { rows: [visible] } = await db.query(`
      SELECT lease_expires_at > clock_timestamp() AS live FROM deliveries
      WHERE id = $1 AND state = 'in_flight' FOR UPDATE NOWAIT
    `, [id]);
    assert(visible.live);
    const [started] = await history(id);
    assert.equal(started.attempt_token, abandoned.leaseToken);
    assert.equal(started.finished_at, null);
    await killChild(child);
    assert.equal(await claimDelivery(), null);

    const replacement = fork(fixture, ["--recover-only"], {
      env, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    t.after(() => killChild(replacement));
    const deadline = performance.now() + 10000;
    let recovered: { elapsed: number } | undefined;
    do {
      await delay(40);
      const { rows } = await db.query<{ elapsed: number }>(`
        SELECT round(extract(epoch FROM (updated_at - $2::timestamptz)) * 1000)::int AS elapsed
        FROM deliveries WHERE id = $1 AND state = 'retrying' AND next_attempt_at <= clock_timestamp()
      `, [id, started.started_at]);
      recovered = rows[0];
    } while (!recovered && performance.now() < deadline);
    await killChild(replacement);
    assert(recovered, "The replacement worker did not requeue the abandoned delivery");
    const [lost] = await history(id);
    assert.equal(lost.outcome, "unknown");
    assert.equal(lost.error_code, "lease_expired");
    assert.equal(lost.http_status, null);
    assert.equal(lost.duration_ms, null);
    assert.equal(lost.same_schedule, true);
    assert.equal(lost.lease_token, null);
    assert.equal(lost.version, 2);

    const retry = fork(fixture, {
      env, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    t.after(() => killChild(retry));
    const [next] = await once(retry, "message", { signal: AbortSignal.timeout(10000) }) as [Claim];
    assert.equal(next.deliveryId, id);
    assert.equal(next.attemptNumber, 2);
    assert.notEqual(next.leaseToken, abandoned.leaseToken);
    assert.equal(await finishAttempt(abandoned, success), false);
    retry.send(success);
    const until = performance.now() + 5000;
    while ((await history(id))[1].finished_at === null && performance.now() < until) await delay(20);
    await killChild(retry);
    assert.equal(await finishAttempt(abandoned, { outcome: "http_error", status: 503 }), false);
    const rows = await history(id);
    assert.deepEqual(rows.map(r => r.outcome), ["unknown", "acknowledged"]);
    assert.equal(rows[1].state, "acknowledged");
    assert.equal(rows[1].version, 4);
    assert.equal(rows[1].http_status, 204);
    assert.equal(rows[1].attempt_token, next.leaseToken);
    assert.equal(await claimDelivery(), null);
    t.diagnostic(`SIGKILL after commit, requeued ${recovered.elapsed} ms after first start, ${rows.length} attempts, stale writes rejected before and after completion`);
  });

  await t.test("recovery rolls back on a failed requeue and two scans can drain a backlog", async (t) => {
    const ids = await enqueue(65);
    const claims = await Promise.all(ids.map(() => claimDelivery(100)));
    assert.equal(new Set(claims.map(c => c?.deliveryId)).size, ids.length);
    assert(claims.every(Boolean));
    await db.query("SELECT pg_sleep_until(max(lease_expires_at) + interval '10 milliseconds') FROM deliveries");
    await db.query("ALTER TABLE deliveries ADD CONSTRAINT block_requeue CHECK (state <> 'retrying') NOT VALID");
    await assert.rejects(reclaimExpiredLeases(), { code: "23514" });
    assert.equal((await db.query("SELECT id FROM deliveries WHERE state = 'in_flight'")).rowCount, ids.length);
    assert.equal((await db.query("SELECT delivery_id FROM attempts WHERE finished_at IS NULL")).rowCount, ids.length);
    await db.query("ALTER TABLE deliveries DROP CONSTRAINT block_requeue");
    const released = await Promise.all([reclaimExpiredLeases(), reclaimExpiredLeases()]);
    // Both scans can skip each other's locks, so either can finish below the batch size.
    assert(released.every(count => count > 0 && count <= 50));
    assert.equal(released[0] + released[1], ids.length);
    assert.equal(await reclaimExpiredLeases(), 0);
    const { rows } = await db.query(`
      SELECT d.id FROM deliveries d JOIN attempts a ON (d.session_id, d.id) = (a.session_id, a.delivery_id)
      WHERE d.state = 'retrying' AND d.version = 2 AND d.lease_token IS NULL
        AND a.outcome = 'unknown' AND a.error_code = 'lease_expired'
        AND d.next_attempt_at = a.next_attempt_at AND a.finished_at IS NOT NULL
      ORDER BY d.id
    `);
    assert.deepEqual(rows.map(r => r.id), ids.sort());
    t.diagnostic(`Recovery rollback preserved ${ids.length} open attempts, competing scans released ${released.join(" + ")} with zero remaining expired leases`);
  });
});
