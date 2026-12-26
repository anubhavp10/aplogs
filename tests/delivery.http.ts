import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { httpFixture, sender } from "./http-fixture.ts";

test("HTTP ingress through the production worker to both demo receivers", { timeout: 90000 }, async (t) => {
  let worker: ReturnType<typeof fork> | undefined;
  // Cleanup runs in registration order. Stop polling before the fixture drops its schema.
  async function stopWorker() {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, "exit");
      worker.kill();
      await exited;
    }
  }
  t.after(stopWorker);
  const { origin, db, url } = await httpFixture(t);
  const { send, cookie } = await sender(origin);
  const headers = { origin, cookie, "x-aplogs-demo": "1" };

  async function set(receiver: string, mode: string) {
    const response = await fetch(`${origin}/api/demo/receivers/${receiver}?mode=${mode}`, {
      method: "PATCH", headers,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { receiver, mode });
  }

  function startWorker(profile: string) {
    worker = fork(new URL("../src/worker.ts", import.meta.url), {
      env: {
        ...process.env, DATABASE_URL: url.href, NODE_ENV: "production", RECEIVER_ORIGIN: origin,
        RETRY_PROFILE: profile, WORKER_HEARTBEAT_MS: "1000",
      },
      execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
  }
  startWorker("demo");

  async function history(id: string) {
    const { rows } = await db.query(`
      SELECT dest.receiver, d.state, d.id, a.attempt_number, a.outcome, a.http_status, a.duration_ms,
             a.response_preview, a.error_code, a.next_attempt_at,
             (extract(epoch FROM (a.next_attempt_at - a.finished_at)) * 1000)::int AS wait_ms,
             a.started_at >= lag(a.next_attempt_at) OVER (PARTITION BY d.id ORDER BY a.attempt_number) AS on_time
      FROM events e
      JOIN deliveries d ON (d.session_id,d.event_id) = (e.session_id,e.id)
      JOIN destinations dest ON (dest.session_id,dest.id) = (d.session_id,d.destination_id)
      JOIN attempts a ON (a.session_id,a.delivery_id) = (d.session_id,d.id)
      WHERE e.source_event_id = $1 AND a.finished_at IS NOT NULL
      ORDER BY dest.receiver, a.attempt_number
    `, [id]);
    return rows;
  }

  async function waitFor(id: string, complete: (rows: Awaited<ReturnType<typeof history>>) => boolean) {
    const until = performance.now() + 25000;
    do {
      assert.equal(worker?.exitCode, null, "Worker exited early");
      const rows = await history(id);
      if (complete(rows)) return rows;
      await delay(40);
    } while (performance.now() < until);
    assert.fail(`Timed out awaiting ${id} ${JSON.stringify(await history(id))}`);
  }

  async function scenario(id: string, fulfillment: string, audit: string, restore = false) {
    await Promise.all([set("fulfillment", fulfillment), set("audit_log", audit)]);
    const event = await send(id, '{"order_id":"delivery-test"}');
    assert.equal(event.status, 202);
    if (restore) {
      await waitFor(id, rows => rows.some(r => r.http_status === 503));
      await set("fulfillment", "healthy");
    }
    const rows = await waitFor(id, rows => new Set(rows.map(r => r.id)).size === 2 &&
      rows.every(r => ["failed", "acknowledged"].includes(r.state)));
    for (const [receiver, mode] of [["fulfillment", fulfillment], ["audit_log", audit]]) {
      const attempts = rows.filter(r => r.receiver === receiver);
      const expected = mode === "healthy" ? 1 : restore ? 2 : 4;
      assert.equal(attempts.length, expected);
      for (const [i, row] of attempts.entries()) {
        const current = restore && i === 1 ? "healthy" : mode;
        assert.equal(row.attempt_number, i + 1);
        assert.equal(row.http_status, current === "healthy" ? 200 : current === "slow" ? null : 503);
        assert.equal(row.outcome, current === "healthy" ? "acknowledged" : current === "slow" ? "unknown" : "http_error");
        assert.equal(row.state, restore || mode === "healthy" ? "acknowledged" : "failed");
        assert(Number.isInteger(row.duration_ms) && row.duration_ms >= 0);
        if (current === "slow") {
          assert.equal(row.error_code, "deadline_exceeded");
          assert.equal(row.response_preview, null);
          assert(row.duration_ms >= 1450 && row.duration_ms < 2900);
        } else {
          assert.deepEqual(JSON.parse(row.response_preview), { receiver, mode: current });
        }
        if (i > 0) assert.equal(row.on_time, true);
        if (i === expected - 1) assert.equal(row.next_attempt_at, null);
        else assert(row.wait_ms >= 800 * 2 ** i && row.wait_ms <= 1000 * 2 ** i);
      }
      t.diagnostic(`${id} ${receiver} ${attempts.map(a => `${a.http_status ?? a.error_code} (${a.duration_ms}ms) +${a.wait_ms ?? "stop"}`).join(" → ")} ${attempts[0].state}`);
    }
  }

  await scenario("healthy-pair", "healthy", "healthy");
  await scenario("mixed-a", "failing", "slow");
  await scenario("mixed-b", "slow", "failing");
  await scenario("restored", "failing", "healthy", true);
  await delay(600);
  const { rows: [totals] } = await db.query(`
    SELECT count(*)::int AS deliveries, count(*) FILTER (WHERE state = 'failed')::int AS failed,
           count(*) FILTER (WHERE state = 'acknowledged')::int AS acknowledged,
           count(next_attempt_at)::int AS scheduled, (SELECT count(*)::int FROM attempts) AS attempts
    FROM deliveries
  `);
  assert.deepEqual(totals, { deliveries: 8, failed: 4, acknowledged: 4, scheduled: 0, attempts: 21 });
  t.diagnostic(JSON.stringify(totals));

  await stopWorker();
  await set("audit_log", "failing");
  const normal = await send("normal-window", "{}");
  assert.equal(normal.status, 202);
  startWorker("normal");
  let scheduledMs = 0;
  for (let n = 1; n <= 11; n++) {
    const rows = await waitFor("normal-window", rows => rows.length >= n + 1);
    assert.equal(rows.filter(row => row.receiver === "fulfillment").length, 1);
    const attempts = rows.filter(row => row.receiver === "audit_log");
    assert.equal(attempts.length, n);
    const current = attempts[n - 1];
    assert.equal(current.http_status, 503);
    assert.equal(current.attempt_number, n);
    if (n === 11) {
      assert.equal(current.state, "failed");
      assert.equal(current.next_attempt_at, null);
      break;
    }
    const ceiling = Math.min(300000, 5000 * 2 ** (n - 1));
    assert(current.wait_ms >= ceiling * 0.8 && current.wait_ms <= ceiling);
    scheduledMs += current.wait_ms;
    // Keep the original wait on the attempt and advance only the isolated queue clock.
    const due = await db.query(`
      UPDATE deliveries d SET next_attempt_at = clock_timestamp()
      FROM attempts a WHERE (d.session_id,d.id,d.generation) = (a.session_id,a.delivery_id,a.generation)
        AND d.id = $1 AND d.state = 'retrying' AND a.attempt_number = $2
        AND d.next_attempt_at = a.next_attempt_at
    `, [current.id, n]);
    assert.equal(due.rowCount, 1);
  }
  assert(scheduledMs > 1200000);
  t.diagnostic(`Normal profile scheduled ${scheduledMs} ms across ten waits, advanced in PostgreSQL for this test`);
});
