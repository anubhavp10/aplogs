import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import type { EventView } from "../src/app/event-detail.tsx";
import { database } from "../src/database.ts";
import { claimDelivery, finishAttempt, reclaimExpiredLeases } from "../src/db/queue.ts";
import { sender, workerFixture } from "./http-fixture.ts";

type Route = EventView["destinations"][number];

test("single delivery recovery with PostgreSQL and both HTTP receivers", { timeout: 90000 }, async t => {
  const { origin, url, db, startWorker, stopWorker } = await workerFixture(t);
  const store = await sender(origin);
  const stranger = await sender(origin);
  process.env.DATABASE_URL = url.href;
  t.after(() => database().end());

  async function read(id: string): Promise<EventView> {
    const res = await fetch(`${origin}/api/demo/events/${id}`, { headers: { cookie: store.cookie } });
    assert.equal(res.status, 200);
    return res.json();
  }

  async function waitFor(id: string, ready: (routes: Route[]) => boolean) {
    const deadline = performance.now() + 20000;
    do {
      const event = await read(id);
      if (ready(event.destinations)) return event;
      await pause(100);
    } while (performance.now() < deadline);
    assert.fail("Worker did not reach the expected state");
  }

  async function confirm(route: Route, key = randomUUID(), cookie = store.cookie, site = origin) {
    return fetch(`${origin}/api/demo/deliveries/${route.id}/recover?version=${route.version}`, {
      method: "POST", headers: { origin: site, cookie, "x-aplogs-demo": "1", "idempotency-key": key },
    });
  }

  async function results(id: string) {
    const { rows } = await db.query(`
      SELECT generation, result, finished_at IS NOT NULL AS done FROM recovery_items
      WHERE delivery_id = $1 ORDER BY generation
    `, [id]);
    return rows;
  }

  startWorker("demo");
  for (const receiver of ["fulfillment", "audit_log"] as const) {
    await t.test(`exhaust ${receiver}, then restore it without changing the sibling`, async () => {
      await store.setMode(receiver, "failing");
      const body = JSON.stringify({ order_id: `retry-${receiver}`, amount: 1500 });
      const { receiptId } = (await store.send(receiver, body)).data;
      const stopped = await waitFor(receiptId, routes => routes.every(r => r.state === "failed" || r.state === "acknowledged"));
      const target = stopped.destinations.find(r => r.receiver === receiver);
      const sibling = stopped.destinations.find(r => r.receiver !== receiver);
      assert(target && sibling);
      assert.deepEqual(target.attempts.map(a => a.status), [503, 503, 503, 503]);
      assert.deepEqual(sibling.attempts.map(a => a.status), [200]);
      assert.equal((await confirm(sibling)).status, 409);
      assert.equal((await confirm(target, randomUUID(), stranger.cookie)).status, 404);
      assert.equal((await confirm(target, randomUUID(), "")).status, 401);
      assert.equal((await confirm(target, randomUUID(), store.cookie, "https://foreign.example")).status, 403);
      assert.equal((await confirm({ ...target, version: "0" })).status, 409);
      assert.deepEqual(await results(target.id), []);

      await store.setMode(receiver, "healthy");
      const key = randomUUID();
      const confirmations = await Promise.all(Array.from({ length: 8 }, () => confirm(target, key)));
      assert(confirmations.every(res => res.status === 202));
      const runs = await Promise.all(confirmations.map(res => res.json()));
      assert.equal(new Set(runs.map(r => r.runId)).size, 1);
      assert.equal(runs[0].generation, 1);
      assert.equal((await confirm(target)).status, 409);
      assert.equal((await confirm(sibling, key)).status, 409);

      const recovered = await waitFor(receiptId, routes => routes.every(r => r.state === "acknowledged"));
      const route = recovered.destinations.find(r => r.receiver === receiver);
      assert(route);
      assert.equal(route.id, target.id);
      assert.equal(recovered.payload, body);
      assert.equal(route.generation, 1);
      assert.deepEqual(route.attempts.slice(1), target.attempts);
      assert.deepEqual(route.attempts.map(a => [a.generation, a.number, a.status]),
        [[1, 1, 200], [0, 4, 503], [0, 3, 503], [0, 2, 503], [0, 1, 503]]);
      assert.deepEqual(recovered.destinations.find(r => r.id === sibling.id), sibling);
      assert.deepEqual(await (await confirm(target, key)).json(), runs[0]);
      assert.deepEqual(await results(target.id), [{ generation: 1, result: "acknowledged", done: true }]);
      assert.deepEqual(await results(sibling.id), []);
      t.diagnostic(`${receiver} attempts ${route.attempts.toReversed().map(a => a.status).join(", ")}, ${sibling.receiver} ${sibling.attempts.length} attempt, ${runs.length} confirmations, 1 run`);
    });
  }
  await stopWorker();

  await t.test("one of two failed siblings recovers through an expired lease and a later run", async () => {
    const { receiptId } = (await store.send("both", '{"order_id":"both"}')).data;
    const queued = await read(receiptId);
    assert.equal((await confirm(queued.destinations[0])).status, 409);
    for (let i = 0; i < 2; i++) {
      const claim = await claimDelivery();
      assert(claim);
      assert(await finishAttempt(claim, { outcome: "unknown", errorCode: "deadline_exceeded" }));
    }
    const [target, sibling] = (await read(receiptId)).destinations;
    // Force a failure after the queue update so a partial commit would be visible.
    await db.query("ALTER TABLE recovery_items ADD CONSTRAINT block_test_run CHECK (false) NOT VALID");
    try {
      assert.equal((await confirm(target)).status, 503);
      assert.deepEqual((await read(receiptId)).destinations, [target, sibling]);
      assert.deepEqual(await results(target.id), []);
      const { rows } = await db.query(`
        SELECT id FROM recovery_runs r WHERE NOT EXISTS (
          SELECT 1 FROM recovery_items i WHERE i.run_id = r.id
        )
      `);
      assert.equal(rows.length, 0);
    } finally {
      await db.query("ALTER TABLE recovery_items DROP CONSTRAINT block_test_run");
    }
    const confirmations = await Promise.all([confirm(target), confirm(target)]);
    assert.deepEqual(confirmations.map(r => r.status).sort(), [202, 409]);
    const lost = await claimDelivery(100);
    assert(lost);
    assert.equal(lost.deliveryId, target.id);
    assert.equal((await confirm((await read(receiptId)).destinations[0])).status, 409);
    await pause(130);
    assert.equal(await reclaimExpiredLeases(1), 1);
    assert.deepEqual(await results(target.id), [{ generation: 1, result: "failed", done: true }]);
    assert.equal((await confirm(target)).status, 409);
    const [failed] = (await read(receiptId)).destinations;
    assert.equal(failed.attempts[0].outcome, "unknown");
    const key = randomUUID();
    assert.equal((await confirm(failed, key)).status, 202);
    assert.equal((await confirm(sibling, key)).status, 409);
    const claim = await claimDelivery();
    assert(claim);
    assert.equal(await finishAttempt(lost, { outcome: "acknowledged", status: 200 }), false);
    assert(await finishAttempt(claim, { outcome: "http_error", status: 503, retryInMs: 0 }));
    assert.deepEqual((await results(target.id))[1], { generation: 2, result: null, done: false });
    const retrying = (await read(receiptId)).destinations[0];
    assert.equal(retrying.state, "retrying");
    assert.equal((await confirm(retrying)).status, 409);
    const finalClaim = await claimDelivery();
    assert(finalClaim);
    assert.equal(finalClaim.attemptNumber, 2);
    assert(await finishAttempt(finalClaim, { outcome: "acknowledged", status: 204 }));
    const final = await read(receiptId);
    assert.deepEqual(final.destinations[1], sibling);
    assert.deepEqual(final.destinations[0].attempts.map(a => a.generation), [2, 2, 1, 0]);
    assert.deepEqual(await results(target.id), [
      { generation: 1, result: "failed", done: true },
      { generation: 2, result: "acknowledged", done: true },
    ]);
  });
});
