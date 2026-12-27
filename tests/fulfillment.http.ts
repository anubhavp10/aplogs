import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { database } from "../src/database.ts";
import { claimDelivery, finishAttempt } from "../src/db/queue.ts";
import type { EventView } from "../src/app/event-detail.tsx";
import { sender, workerFixture } from "./http-fixture.ts";

test("a lost Fulfillment reply leaves one verifiable record and an independent Audit Log", { timeout: 45000 }, async t => {
  const { origin, db, startWorker } = await workerFixture(t);
  const shop = await sender(origin);
  const other = await sender(origin);
  await shop.setMode("fulfillment", "process_then_timeout");
  const probe = await fetch(`${origin}/api/demo/receivers/fulfillment`, {
    method: "POST", body: "{}", headers: { cookie: shop.cookie, origin, "x-aplogs-demo": "1" },
  });
  assert.equal(probe.status, 200);
  assert.equal((await probe.json()).probe, true);
  assert.equal((await db.query("SELECT * FROM demo_fulfillments")).rowCount, 0);

  const body = '{"order_id":"demo-18"}';
  const { receiptId } = (await shop.send("timeout-order", body)).data;
  assert(receiptId);
  const endpoint = `${origin}/api/demo/events/${receiptId}`;
  assert.equal((await fetch(endpoint, { headers: { cookie: other.cookie } })).status, 404);
  startWorker("demo");
  async function read(): Promise<EventView> {
    const response = await fetch(endpoint, { headers: { cookie: shop.cookie } });
    assert.equal(response.status, 200);
    return response.json();
  }
  const until = Date.now() + 20000;
  let view = await read();
  while (view.destinations.some(d => d.state !== "acknowledged") && Date.now() < until) {
    await delay(100);
    view = await read();
  }
  const main = view.destinations.find(d => d.receiver === "fulfillment");
  const audit = view.destinations.find(d => d.receiver === "audit_log");
  assert(main?.fulfillment && audit);
  assert.equal(main.state, "acknowledged");
  assert.deepEqual(main.attempts.map(a => [a.number, a.outcome, a.error, a.status, a.fulfillmentAction]), [
    [2, "acknowledged", null, 200, "reused"],
    [1, "unknown", "deadline_exceeded", null, "created"],
  ]);
  const [retry, first] = main.attempts;
  assert(first.finishedAt && first.durationMs && first.durationMs >= 1400);
  assert(Date.parse(main.fulfillment.createdAt) <= Date.parse(first.finishedAt));
  assert(retry.preview);
  assert.equal(JSON.parse(retry.preview).fulfillmentId, main.fulfillment.id);
  assert.equal(audit.fulfillment, null);
  assert.deepEqual(audit.attempts.map(a => [a.status, a.fulfillmentAction]), [[200, null]]);
  assert.equal((await shop.send("timeout-order", body)).data.receiptId, receiptId);
  assert.equal((await db.query("SELECT id FROM demo_fulfillments")).rowCount, 1);
  assert.equal((await db.query("SELECT * FROM demo_fulfillment_receipts")).rowCount, 2);
  assert.equal((await read()).destinations.find(d => d.id === main.id)?.fulfillment?.id, main.fulfillment.id);
  t.diagnostic(`Fulfillment deadline ${first.durationMs} ms, retry HTTP 200 in ${retry.durationMs} ms, Audit Log HTTP 200 in ${audit.attempts[0].durationMs} ms, one record ${main.fulfillment.id}`);
});

test("concurrent copies share one effect and stale leases cannot fulfill", { timeout: 30000 }, async t => {
  const { origin, db, url } = await workerFixture(t);
  process.env.DATABASE_URL = url.href;
  t.after(() => database().end());
  const shop = await sender(origin);
  await shop.setMode("fulfillment", "process_then_timeout");
  await shop.send("copies", "{}");
  const claims = await Promise.all([claimDelivery(), claimDelivery()]);
  const { rows: [dest] } = await db.query("SELECT id FROM destinations WHERE receiver = 'fulfillment'");
  const claim = claims.find(c => c?.destinationId === dest.id);
  assert(claim);
  const { leaseToken } = claim;
  async function send(id: string) {
    const response = await fetch(`${origin}/api/demo/receivers/fulfillment`, {
      method: "POST", body: "{}",
      headers: { authorization: `Bearer ${leaseToken}`, "x-delivery-id": id, "x-event-id": "copies" },
    });
    return { status: response.status, data: await response.json() };
  }
  assert.equal((await send(dest.id)).status, 401);
  assert.equal((await db.query("SELECT * FROM demo_fulfillments")).rowCount, 0);
  const results = await Promise.all(Array.from({ length: 8 }, () => send(claim.deliveryId)));
  for (const r of results) {
    assert.equal(r.status, 200);
    assert.equal(r.data.action, "created");
    assert.equal(r.data.fulfillmentId, results[0].data.fulfillmentId);
  }
  assert.equal((await db.query("SELECT * FROM demo_fulfillments")).rowCount, 1);
  assert.equal((await db.query("SELECT * FROM demo_fulfillment_receipts")).rowCount, 1);
  assert(await finishAttempt(claim, { outcome: "acknowledged", status: 200 }));
  assert.equal((await send(claim.deliveryId)).status, 401);
});
