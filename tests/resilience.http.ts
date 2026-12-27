import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import type { Preview } from "../src/app/bulk-recovery.tsx";
import type { EventView } from "../src/app/event-detail.tsx";
import { database } from "../src/database.ts";
import { type Claim, finishAttempt } from "../src/db/queue.ts";
import { sender, workerFixture } from "./http-fixture.ts";

async function waitFor<T>(label: string, read: () => Promise<T | undefined>, timeout = 20000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await pause(75);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

test("a production worker dies after the receiver commits and a new worker recovers its lease", { timeout: 75000 }, async t => {
  const { db, origin, url, startWorker } = await workerFixture(t);
  process.env.DATABASE_URL = url.href;
  t.after(() => database().end());
  const shop = await sender(origin);
  await shop.setMode("fulfillment", "process_then_timeout");
  const { receiptId } = (await shop.send("crash-after-write", "{}")).data;
  assert(receiptId);
  const worker = startWorker("normal");
  const original = await waitFor("the committed receiver write with an open attempt", async () => {
    const { rows } = await db.query<Claim & { record: string }>(`
      SELECT d.session_id AS "sessionId", d.id AS "deliveryId", d.event_id AS "eventId",
             d.destination_id AS "destinationId", d.generation, d.lease_token AS "leaseToken",
             d.lease_expires_at AS "leaseExpiresAt", a.attempt_number AS "attemptNumber", f.id AS record
      FROM demo_fulfillments f JOIN deliveries d ON (f.session_id, f.delivery_id) = (d.session_id, d.id)
      JOIN attempts a ON (a.session_id, a.delivery_id, a.lease_token) = (d.session_id, d.id, d.lease_token)
      WHERE d.event_id = $1 AND d.state = 'in_flight' AND a.finished_at IS NULL
    `, [receiptId]);
    return rows[0];
  });
  const exited = once(worker, "exit");
  assert(worker.kill("SIGKILL"));
  await exited;
  assert.equal((await db.query("SELECT id FROM demo_fulfillments")).rowCount, 1);
  const replacement = startWorker("normal");
  assert.notEqual(replacement.pid, worker.pid);
  const attempts = await waitFor("the replacement worker to acknowledge", async () => {
    const { rows } = await db.query(`
      SELECT a.outcome, a.error_code, a.http_status, a.started_at, a.finished_at, r.action, a.response_preview
      FROM attempts a LEFT JOIN demo_fulfillment_receipts r
        USING (session_id, delivery_id, generation, attempt_number)
      WHERE a.delivery_id = $1 ORDER BY a.attempt_number
    `, [original.deliveryId]);
    if (rows.at(-1)?.outcome === "acknowledged") return rows;
  }, 45000);
  assert.deepEqual(attempts.map(a => [a.outcome, a.error_code, a.http_status, a.action]), [
    ["unknown", "lease_expired", null, "created"],
    ["acknowledged", null, 200, "reused"],
  ]);
  const [lost, retry] = attempts;
  assert.equal(lost.finished_at.getTime(), original.leaseExpiresAt.getTime());
  assert(retry.started_at >= original.leaseExpiresAt);
  assert.equal(JSON.parse(retry.response_preview).fulfillmentId, original.record);
  assert.equal((await db.query("SELECT id FROM demo_fulfillments")).rowCount, 1);
  assert.equal(await finishAttempt(original, { outcome: "http_error", status: 503 }), false);
  const stale = await fetch(`${origin}/api/demo/receivers/fulfillment`, {
    method: "POST", body: "{}",
    headers: { authorization: `Bearer ${original.leaseToken}`, "x-delivery-id": original.deliveryId },
  });
  assert.equal(stale.status, 401);
  const { rows } = await db.query(`
    SELECT state, generation FROM deliveries WHERE event_id = $1 ORDER BY id
  `, [receiptId]);
  assert.deepEqual(rows, Array(2).fill({ state: "acknowledged", generation: 0 }));
  t.diagnostic(`Recovered in ${retry.finished_at - lost.started_at} ms, lease expired after ${lost.finished_at - lost.started_at} ms, stale completion refused, stale HTTP ${stale.status}, one fulfillment`);
});

test("a short outage on either receiver heals on the normal schedule without replay", { timeout: 50000 }, async t => {
  const { origin, db, startWorker } = await workerFixture(t);
  const shop = await sender(origin);
  startWorker("normal");
  for (const receiver of ["fulfillment", "audit_log"]) {
    await shop.setMode(receiver, "failing");
    const { receiptId } = (await shop.send(`outage-${receiver}`, "{}")).data;
    assert(receiptId);
    async function history() {
      const { rows } = await db.query(`
        SELECT dest.receiver, d.state, a.generation, a.http_status, a.started_at, a.finished_at, a.next_attempt_at
        FROM deliveries d JOIN destinations dest ON (d.session_id, d.destination_id) = (dest.session_id, dest.id)
        JOIN attempts a ON (d.session_id, d.id) = (a.session_id, a.delivery_id)
        WHERE d.event_id = $1 ORDER BY a.attempt_number
      `, [receiptId]);
      return rows;
    }
    await waitFor("a scheduled retry", async () => {
      const rows = await history();
      return rows.find(a => a.receiver === receiver && a.state === "retrying");
    });
    await shop.setMode(receiver, "healthy");
    const final = await waitFor("automatic recovery", async () => {
      const rows = await history();
      if (rows.length >= 3 && rows.every(r => r.state === "acknowledged")) return rows;
    });
    const affected = final.filter(a => a.receiver === receiver);
    const sibling = final.filter(a => a.receiver !== receiver);
    assert.deepEqual(affected.map(a => a.http_status), [503, 200]);
    assert.deepEqual(sibling.map(a => a.http_status), [200]);
    assert(final.every(a => a.generation === 0));
    const [first, next] = affected;
    assert(next.started_at >= first.next_attempt_at);
    assert(sibling[0].finished_at < next.started_at);
    t.diagnostic(`${receiver} 503 to 200 in ${next.finished_at - first.finished_at} ms, sibling HTTP 200 once`);
  }
  assert.equal((await db.query("SELECT * FROM recovery_runs")).rowCount, 0);
});

test("single and bulk replays of one failed version create only one new generation", { timeout: 55000 }, async t => {
  const { origin, db, startWorker, stopWorker } = await workerFixture(t);
  const shop = await sender(origin);
  await shop.setMode("fulfillment", "failing");
  const { receiptId } = (await shop.send("replay-race", "{}")).data;
  assert(receiptId);
  startWorker("demo");
  async function history(): Promise<EventView> {
    const response = await fetch(`${origin}/api/demo/events/${receiptId}`, { headers: { cookie: shop.cookie } });
    assert.equal(response.status, 200);
    return response.json();
  }
  const target = await waitFor("exhausted fulfillment and healthy audit", async () => {
    const { destinations } = await history();
    if (destinations.some(d => d.receiver === "audit_log" && d.state === "acknowledged")) {
      return destinations.find(d => d.receiver === "fulfillment" && d.state === "failed");
    }
  });
  await stopWorker();
  assert.deepEqual(target.attempts.map(a => a.status), [503, 503, 503, 503]);
  await shop.setMode("fulfillment", "healthy");
  const headers = { origin, cookie: shop.cookie, "x-aplogs-demo": "1", "content-type": "application/json" };
  const bulk = `${origin}/api/demo/recovery`;
  const res = await fetch(`${bulk}/preview?receiver=fulfillment`, { method: "POST", headers });
  assert.equal(res.status, 200);
  const preview: Preview = await res.json();
  const ids = preview.items.map(item => item.id);
  assert.deepEqual(ids, [target.id]);
  const body = JSON.stringify({ id: preview.id, ids, count: ids.length });
  const key = randomUUID();
  function confirm(single: boolean) {
    if (single) {
      return fetch(`${origin}/api/demo/deliveries/${target.id}/recover?version=${target.version}`, {
        method: "POST", headers: { ...headers, "idempotency-key": key },
      });
    }
    return fetch(`${bulk}/confirm?receiver=fulfillment`, { method: "POST", headers, body });
  }

  const responses = await Promise.all(Array.from({ length: 16 }, (_, i) => confirm(i % 2 === 0)));
  const winner = responses[0].status === 202;
  const runs = new Set<string>();
  for (const [i, response] of responses.entries()) {
    assert.equal(response.status, (i % 2 === 0) === winner ? 202 : 409);
    if (response.status === 202) runs.add((await response.json()).runId);
  }
  assert.equal(runs.size, 1);
  startWorker("demo");
  const routes = await waitFor("one acknowledged replay", async () => {
    const { destinations } = await history();
    if (destinations.every(d => d.state === "acknowledged")) return destinations;
  });
  const main = routes.find(d => d.receiver === "fulfillment");
  const sibling = routes.find(d => d.receiver === "audit_log");
  assert(main && sibling);
  assert.equal(main.generation, 1);
  assert.deepEqual(main.attempts.map(a => a.status), [200, 503, 503, 503, 503]);
  assert.deepEqual(sibling.attempts.map(a => a.status), [200]);
  assert.equal(sibling.generation, 0);
  const repeat = await confirm(winner);
  assert.equal(repeat.status, 202);
  assert(runs.has((await repeat.json()).runId));
  assert.equal((await confirm(!winner)).status, 409);
  assert.equal((await db.query("SELECT * FROM recovery_runs")).rowCount, 1);
  assert.equal((await db.query("SELECT * FROM recovery_items WHERE result = 'acknowledged'")).rowCount, 1);
  assert.equal((await db.query("SELECT * FROM attempts WHERE generation > 0")).rowCount, 1);
  t.diagnostic(`16 competing submissions, ${winner ? "single" : "bulk"} won, 8 HTTP 202, 8 HTTP 409, one replay, no sibling retries`);
});
