import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import type { Preview } from "../src/app/bulk-recovery.tsx";
import type { ReportView } from "../src/app/reports.tsx";
import type { EventView } from "../src/app/event-detail.tsx";
import { database } from "../src/database.ts";
import { claimDelivery, finishAttempt } from "../src/db/queue.ts";
import { sender, workerFixture } from "./http-fixture.ts";

test("reloadable recovery reports with both HTTP receivers and PostgreSQL", { timeout: 100000 }, async t => {
  const { origin, url, startWorker, stopWorker } = await workerFixture(t);
  const shop = await sender(origin);
  const other = await sender(origin);
  process.env.DATABASE_URL = url.href;
  t.after(() => database().end());

  function post(action: string, receiver: string, body?: unknown, cookie = shop.cookie, site = origin) {
    return fetch(`${origin}/api/demo/recovery/${action}?receiver=${receiver}`, {
      method: "POST", headers: { origin: site, cookie, "x-aplogs-demo": "1", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function preview(receiver: string): Promise<Preview> {
    const res = await post("preview", receiver);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    return res.json();
  }

  function selection(view: Preview, ids = view.items.map(item => item.id)) {
    return { id: view.id, ids, count: ids.length };
  }

  async function history(receipt: string): Promise<EventView> {
    const res = await fetch(`${origin}/api/demo/events/${receipt}`, { headers: { cookie: shop.cookie } });
    assert.equal(res.status, 200);
    return res.json();
  }

  async function request(path: string, cookie = shop.cookie, status = 200) {
    const res = await fetch(`${origin}/api/demo/reports${path}`, { headers: { cookie } });
    assert.equal(res.status, status, path);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(res.headers.get("vary")?.includes("Cookie"), true);
    return res.json();
  }

  async function report(runId: string) {
    const view: ReportView = await request(`?run=${runId}`);
    assert(view.items);
    assert.equal(view.reports.length, 1);
    assert.equal(view.reports[0].runId, runId);
    return { summary: view.reports[0], items: view.items };
  }

  async function waitForRun(runId: string) {
    const deadline = performance.now() + 30000;
    do {
      const view = await report(runId);
      if (view.summary.finishedAt) return view;
      await pause(150);
    } while (performance.now() < deadline);
    assert.fail("Recovery did not finish in the demo window");
  }

  async function single(receiptId: string, receiver: string) {
    const row = (await history(receiptId)).destinations.find(d => d.receiver === receiver);
    assert(row);
    const response = await fetch(`${origin}/api/demo/deliveries/${row.id}/recover?version=${row.version}`, {
      method: "POST", headers: { origin, cookie: shop.cookie, "x-aplogs-demo": "1", "idempotency-key": randomUUID() },
    });
    assert.equal(response.status, 202);
    return (await response.json()).runId;
  }

  await request("", "", 401);
  await request("?run=invalid", shop.cookie, 404);
  await request(`?run=${randomUUID()}`, shop.cookie, 404);
  await request("?page=0", shop.cookie, 400);
  assert.deepEqual((await request("")).reports, []);

  // Seed a permanent failure on both routes before starting the production worker.
  const receipts: string[] = [];
  for (const [i, order] of ["shared", "shared", "single", null, "stale", "excluded"].entries()) {
    const result = await shop.send(`event-${i}`, JSON.stringify({ order_id: order, note: "payload-private" }));
    assert.equal(result.status, 202);
    receipts.push(result.data.receiptId);
    for (let n = 0; n < 2; n++) {
      const claim = await claimDelivery();
      assert(claim);
      assert(await finishAttempt(claim, { outcome: "http_error", status: 422, responsePreview: "preview-private" }));
    }
  }
  const baseline = await history(receipts[0]);
  const snapshots = [];
  for (const receiver of ["fulfillment", "audit_log"] as const) {
    const view = await preview(receiver);
    const picked = view.items.filter(item => item.orderId !== "excluded");
    const earlier = await single(receipts[4], receiver);
    const pending = await report(earlier);
    assert.equal(pending.summary.bulk, false);
    assert.equal(pending.items[0].state, "pending");
    assert.deepEqual(pending.items[0].attempts, []);
    assert.equal(pending.items[0].previous?.status, 422);
    const res = await post("confirm", receiver, selection(view, picked.map(row => row.id)));
    assert.equal(res.status, 202);
    const { runId } = await res.json();
    const first = await report(runId);
    assert.equal(first.summary.receiver, receiver);
    assert.equal(first.summary.bulk, true);
    assert.equal(first.summary.selected, 5);
    assert.equal(first.summary.queued, 4);
    assert.equal(first.summary.orders, 2);
    assert.equal(first.summary.withoutOrder, 1);
    assert.equal(first.summary.finishedAt, null);
    assert.equal(first.summary.acknowledged + first.summary.failed, 0);
    assert.equal(first.items.filter(i => i.state === "skipped").length, 1);
    assert.equal(first.items.find(i => i.state === "skipped")?.orderId, "stale");
    assert(first.items.every(i => i.attempts.length === 0));
    assert.doesNotMatch(JSON.stringify(first), /payload-private|preview-private|lease_token|idempotency|authorization/i);
    assert.deepEqual(await report(runId), first);
    await request(`?run=${runId}`, other.cookie, 404);
    snapshots.push(first);
  }

  const { data: extra } = await shop.send("after-confirmation", '{"order_id":"late"}');
  assert(extra.receiptId);
  for (let i = 0; i < 12; i++) {
    const claim = await claimDelivery();
    assert(claim);
    assert(await finishAttempt(claim, { outcome: "http_error", status: 503, retryInMs: 1500 }));
  }
  for (const view of snapshots) {
    const { items, summary } = await report(view.summary.runId);
    assert.equal(summary.queued, 4);
    assert.equal(summary.finishedAt, null);
    assert.equal(items.filter(i => i.state === "retrying" && i.nextAttemptAt).length, 4);
    assert(items.every(i => i.orderId !== "late"));
  }

  await shop.setMode("fulfillment", "healthy");
  await shop.setMode("audit_log", "healthy");
  startWorker("demo");
  const completed = await Promise.all(snapshots.map(s => waitForRun(s.summary.runId)));
  // The next claim can still pick up work outside the two bulk reports.
  for (const id of [receipts[4], extra.receiptId]) {
    const deadline = performance.now() + 30000;
    while ((await history(id)).destinations.some(d => d.state !== "acknowledged")) {
      assert(performance.now() < deadline, "Outstanding delivery did not finish");
      await pause(150);
    }
  }
  await stopWorker();
  for (const { items, summary } of completed) {
    assert.equal(summary.acknowledged, 4);
    assert.equal(summary.failed, 0);
    assert(summary.finishedAt);
    for (const item of items) {
      if (item.state === "skipped") {
        assert.equal(item.generation, null);
        assert.deepEqual(item.attempts, []);
        assert.equal(item.previous, null);
        continue;
      }
      assert.equal(item.state, "acknowledged");
      assert.equal(item.generation, 1);
      assert.deepEqual([item.previous?.generation, item.previous?.number, item.previous?.status], [0, 1, 422]);
      assert.deepEqual(item.attempts.map(a => [a.number, a.status]), [[1, 503], [2, 200]]);
      const dest = (await history(item.receiptId)).destinations.find(d => d.receiver === summary.receiver);
      assert(dest);
      assert.equal(dest.runId, summary.runId);
      assert.deepEqual(dest.attempts.filter(a => a.generation === item.generation).map(a => a.number), [2, 1]);
      assert.equal(dest.attempts.at(-1)?.status, 422);
    }
    assert.deepEqual(await report(summary.runId), { summary, items });
    t.diagnostic(`${summary.receiver} selected 5, queued 4, skipped 1, distinct orders 2, missing 1, 4 worker HTTP 200s`);
  }
  assert.equal((await history(receipts[0])).payload, baseline.payload);
  const index = await request("");
  assert.equal(index.total, 4);
  assert.equal(index.reports.filter((r: { bulk: boolean }) => r.bulk).length, 2);
  assert.equal(index.items, undefined);
  assert.equal((await request("", other.cookie)).total, 0);

  await t.test("later success cannot change a failed or unknown recovery", async () => {
    const first = await single(receipts[5], "fulfillment");
    const open = await claimDelivery();
    assert(open);
    const inFlight = await report(first);
    assert.equal(inFlight.items[0].state, "in_flight");
    assert.equal(inFlight.items[0].attempts[0].outcome, null);
    assert(await finishAttempt(open, { outcome: "unknown", errorCode: "deadline_exceeded" }));
    const stopped = await report(first);
    assert.equal(stopped.summary.failed, 1);
    assert.equal(stopped.items[0].uncertain, true);
    assert.equal(stopped.items[0].attempts[0].status, null);
    assert.equal(stopped.items[0].attempts[0].error, "deadline_exceeded");
    const second = await single(receipts[5], "fulfillment");
    startWorker("demo");
    const next = await waitForRun(second);
    await stopWorker();
    assert.equal(next.summary.acknowledged, 1);
    assert.equal(next.items[0].generation, 2);
    assert.equal(next.items[0].previous?.outcome, "unknown");
    assert.equal(next.items[0].uncertain, true);
    assert.deepEqual(next.items[0].attempts.map(a => a.status), [200]);
    assert.deepEqual(await report(first), stopped);
    assert.equal((await request("")).reports[0].runId, second);
    t.diagnostic("Run 1 stayed unknown after run 2 acknowledged the same delivery");
  });
});
