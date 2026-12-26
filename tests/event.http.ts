import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import type { EventView } from "../src/app/event-detail.tsx";
import { database } from "../src/database.ts";
import { claimDelivery, finishAttempt } from "../src/db/queue.ts";
import { sender, workerFixture } from "./http-fixture.ts";

test("event history over real ingress, PostgreSQL and receivers", { timeout: 45000 }, async t => {
  const { origin, url, startWorker, stopWorker } = await workerFixture(t);
  const store = await sender(origin);
  const other = await sender(origin);
  process.env.DATABASE_URL = url.href;
  t.after(() => database().end());

  const body = '{ "order_id":"F-14", "id":9007199254740993, "id":2, "note":"</pre><script>alert(1)</script> 🐙" }';
  const { receiptId } = (await store.send("shared-id", body)).data;
  const foreign = (await other.send("shared-id", '{"order_id":"private"}')).data.receiptId;

  async function read(id = receiptId, cookie = store.cookie, status = 200): Promise<EventView> {
    const res = await fetch(`${origin}/api/demo/events/${id}`, { headers: { cookie } });
    assert.equal(res.status, status);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    return res.json();
  }

  await t.test("only the owning session can read a receipt", async () => {
    await read(receiptId, "", 401);
    await read(receiptId, other.cookie, 404);
    await read(foreign, store.cookie, 404);
    await read("bad-id", store.cookie, 404);
    assert.equal((await read(foreign, other.cookie)).orderId, "private");
  });

  await t.test("inbox links resolve the original bytes and both queued routes", async () => {
    const inbox = await fetch(`${origin}/api/demo/inbox`, { headers: { cookie: store.cookie } });
    const { deliveries } = await inbox.json();
    assert.deepEqual(deliveries.map((d: { receiptId: string }) => d.receiptId), [receiptId, receiptId]);
    const view = await read();
    assert.equal(view.payload, body);
    assert.equal(view.redacted, false);
    assert.equal(view.bytes, Buffer.byteLength(body));
    assert.equal(view.eventId, "shared-id");
    assert(Date.parse(view.receivedAt) <= Date.parse(view.now));
    assert.deepEqual(Object.keys(view.headers).sort(), ["content-type", "user-agent"]);
    assert.deepEqual(view.destinations.map(d => [d.receiver, d.state, d.attempts]), [
      ["fulfillment", "pending", []], ["audit_log", "pending", []],
    ]);
  });

  async function waitFor(state: string) {
    const deadline = performance.now() + 16000;
    do {
      const view = await read();
      if (view.destinations[0]?.state === state && view.destinations[1]?.state === "acknowledged") return view;
      await pause(100);
    } while (performance.now() < deadline);
    assert.fail(`Timed out waiting for ${state}`);
  }

  await t.test("the 503 and its retry time survive recovery alongside a single successful sibling", async () => {
    await store.setMode("fulfillment", "failing");
    startWorker("normal");
    const live = await waitFor("retrying");
    const first = live.destinations[0].attempts[0];
    assert.equal(first.status, 503);
    assert(first.preview && Buffer.byteLength(first.preview) <= 4096);
    assert(first.finishedAt && first.nextAttemptAt);
    assert.equal(first.nextAttemptAt, live.destinations[0].nextAttemptAt);
    assert(Date.parse(first.nextAttemptAt) > Date.parse(first.finishedAt));
    assert.equal(live.destinations[1].attempts[0].status, 200);
    await store.setMode("fulfillment", "healthy");
    const complete = await waitFor("acknowledged");
    const [main, sibling] = complete.destinations;
    assert.equal(main.nextAttemptAt, null);
    assert.deepEqual(main.attempts.map(a => [a.number, a.status]), [[2, 200], [1, 503]]);
    assert.deepEqual(main.attempts[1], first);
    assert(Date.parse(main.attempts[0].startedAt) >= Date.parse(first.nextAttemptAt));
    assert.equal(sibling.attempts.length, 1);
    assert(main.attempts.every(a => a.durationMs !== null && a.durationMs >= 0));
    assert.doesNotMatch(JSON.stringify(complete), /leaseToken|lease_token|authorization|aps_|apk_/i);
    t.diagnostic(`Fulfillment 503 then 200 after ${Date.parse(main.attempts[0].startedAt) - Date.parse(first.finishedAt)} ms, Audit Log 200 once`);
    await stopWorker();
  });

  await t.test("running and unknown attempts keep their own error, timing and redacted body", async () => {
    const result = await store.send("masked", '{"order_id":"A","secret":{"x":"sensitive"},"ok":1}');
    const id = result.data.receiptId;
    const claim = await claimDelivery();
    assert(claim);
    const current = (await read(id)).destinations.find(d => d.state === "in_flight");
    assert(current);
    assert.equal(current.attempts[0].finishedAt, null);
    assert.equal(current.attempts[0].durationMs, null);
    assert(await finishAttempt(claim, { outcome: "unknown", errorCode: "deadline_exceeded", retryInMs: 60000 }));
    const view = await read(id);
    const latest = view.destinations.find(d => d.state === "retrying");
    assert(latest);
    assert.equal(latest.attempts[0].error, "deadline_exceeded");
    assert.equal(latest.attempts[0].status, null);
    assert.equal(latest.attempts[0].nextAttemptAt, latest.nextAttemptAt);
    assert(view.redacted);
    assert.doesNotMatch(JSON.stringify(view), /sensitive/);
    assert.equal(JSON.parse(view.payload).ok, 1);
  });
});
