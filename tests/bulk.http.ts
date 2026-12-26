import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import type { Preview } from "../src/app/bulk-recovery.tsx";
import type { EventView } from "../src/app/event-detail.tsx";
import { database } from "../src/database.ts";
import { claimDelivery, finishAttempt } from "../src/db/queue.ts";
import { sender, workerFixture } from "./http-fixture.ts";

test("destination scoped recovery over HTTP and PostgreSQL", { timeout: 100000 }, async t => {
  const { origin, db, url, startWorker, stopWorker } = await workerFixture(t);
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

  async function waitFor(ids: string[], receiver: string, state: string) {
    const deadline = performance.now() + 30000;
    do {
      const { rows: [progress] } = await db.query(`
        SELECT count(*)::int AS done FROM deliveries d
        JOIN destinations dest ON (d.session_id, d.destination_id) = (dest.session_id, dest.id)
        WHERE d.event_id = ANY($1::uuid[]) AND dest.receiver = $2 AND d.state = $3
      `, [ids, receiver, state]);
      if (progress.done === ids.length) return;
      await pause(100);
    } while (performance.now() < deadline);
    assert.fail(`Expected ${ids.length} ${state} deliveries to ${receiver}`);
  }

  startWorker("demo");
  for (const receiver of ["fulfillment", "audit_log"] as const) {
    await t.test(`scope ${receiver} and replay eight concurrent confirmations once`, async () => {
      await shop.setMode(receiver, "failing");
      const sibling = receiver === "fulfillment" ? "audit_log" : "fulfillment";
      const receipts: string[] = [];
      for (let n = 0; n < 4; n++) {
        const body = JSON.stringify({ order_id: n === 2 ? undefined : n < 2 ? "repeated" : "excluded", private: "hidden" });
        const res = await shop.send(`${receiver}-${n}`, body);
        assert.equal(res.status, 202);
        receipts.push(res.data.receiptId);
      }
      await waitFor(receipts, receiver, "failed");
      await waitFor(receipts, sibling, "acknowledged");
      const before = await Promise.all(receipts.map(history));
      const view = await preview(receiver);
      assert.equal(view.items.length, 4);
      assert.equal(view.mode, "failing");
      assert(view.items.every(row => row.status === 503 && !row.uncertain));
      assert.doesNotMatch(JSON.stringify(view), /hidden|lease_token|authorization/i);
      const picked = view.items.filter(row => row.orderId !== "excluded");
      const scope = selection(view, picked.map(row => row.id));
      assert.equal(scope.count, 3);
      assert.equal(new Set(picked.flatMap(row => row.orderId ? [row.orderId] : [])).size, 1);
      assert.equal(picked.filter(row => !row.orderId).length, 1);
      assert.equal((await post("confirm", receiver, scope, other.cookie)).status, 404);
      assert.equal((await post("confirm", sibling, scope)).status, 404);
      assert.equal((await post("confirm", receiver, scope, "")).status, 401);
      assert.equal((await post("confirm", receiver, scope, shop.cookie, "https://elsewhere.example")).status, 403);
      assert.equal((await post("confirm", receiver, { ...scope, count: 1 })).status, 400);
      assert.equal((await post("confirm", receiver, selection(view, []))).status, 400);
      assert.equal((await post("confirm", receiver, selection(view, [picked[0].id, picked[0].id]))).status, 400);
      const healthy = before[0].destinations.find(d => d.receiver === sibling);
      assert(healthy);
      assert.equal((await post("confirm", receiver, selection(view, [healthy.id]))).status, 409);
      assert.deepEqual(await Promise.all(receipts.map(history)).then(events => events.map(e => e.destinations)),
        before.map(e => e.destinations));

      await shop.setMode(receiver, "healthy");
      const submitted = await Promise.all(Array.from({ length: 8 }, () => post("confirm", receiver, scope)));
      assert.deepEqual(submitted.map(res => res.status), Array(8).fill(202));
      const confirmations = await Promise.all(submitted.map(res => res.json()));
      const run = confirmations[0];
      assert(run.runId);
      assert.equal(run.queued, 3);
      assert.equal(run.skipped, 0);
      assert(confirmations.every(c => c.runId === run.runId));
      assert.equal((await post("confirm", receiver, selection(view))).status, 409);
      await waitFor(receipts.slice(0, 3), receiver, "acknowledged");
      const after = await Promise.all(receipts.map(history));
      for (const [index, event] of after.entries()) {
        const route = event.destinations.find(d => d.receiver === receiver);
        const original = before[index].destinations.find(d => d.receiver === receiver);
        assert(route && original);
        assert.equal(route.id, original.id);
        assert.deepEqual(event.destinations.find(d => d.receiver === sibling), before[index].destinations.find(d => d.receiver === sibling));
        assert.deepEqual(route.attempts.slice(index === 3 ? 0 : 1), original.attempts);
        assert.equal(route.generation, index === 3 ? 0 : 1);
        assert.deepEqual(route.attempts.map(a => a.status), index === 3 ? [503,503,503,503] : [200,503,503,503,503]);
      }
      const replay = await post("confirm", receiver, selection(view, scope.ids.toReversed()));
      assert.deepEqual(await replay.json(), run);
      const { rows } = await db.query("SELECT delivery_id, result FROM recovery_items WHERE run_id = $1", [run.runId]);
      assert.deepEqual(rows.map(r => r.delivery_id).sort(), scope.ids.toSorted());
      assert(rows.every(r => r.result === "acknowledged"));
      t.diagnostic(`${receiver} 4 failures, 3 retried and acknowledged, 1 excluded, ${sibling} 4 original 200s only, 8 concurrent confirmations returned 1 run`);
    });
  }
  await stopWorker();

  await t.test("a stale failure, a late arrival and a changed version stay outside the run", async () => {
    const receiver = "fulfillment";
    const original = await preview(receiver);
    const { receiptId } = (await shop.send("late", "{}")).data;
    const claims = [await claimDelivery(), await claimDelivery()];
    for (const claim of claims) {
      assert(claim);
      assert(await finishAttempt(claim, { outcome: "unknown", errorCode: "deadline_exceeded" }));
    }
    const late = await history(receiptId);
    const target = late.destinations.find(d => d.receiver === receiver);
    assert(target);
    assert.equal((await post("confirm", receiver, selection(original, [target.id]))).status, 409);
    const scope = await preview(receiver);
    assert.equal(scope.items.length, 2);
    assert.equal(scope.mode, "healthy");
    assert.equal(scope.items.filter(r => r.uncertain).length, 1);
    assert.equal((await post("confirm", receiver, selection(original))).status, 202);
    assert.equal((await readState(target.id)), "failed");
    const claimed = await claimDelivery();
    assert(claimed);
    assert(await finishAttempt(claimed, { outcome: "http_error", status: 422 }));
    assert.equal((await post("confirm", receiver, selection(await preview(receiver), [randomUUID()]))).status, 409);
    const snapshot = selection(await preview(receiver), [target.id]);
    const res = await post("confirm", receiver, selection(scope));
    assert.equal(res.status, 202);
    const result = await res.json();
    assert.equal(result.queued, 1);
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.skippedIds, [claimed.deliveryId]);
    assert.equal(await readState(claimed.deliveryId), "failed");
    assert.equal(await readState(target.id), "pending");
    const stale = await post("confirm", receiver, snapshot);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, "stale");
    assert.equal(await readState(claimed.deliveryId), "failed");
    assert.deepEqual(await (await post("confirm", receiver, selection(scope))).json(), result);
    const current = await claimDelivery();
    assert(current);
    assert(await finishAttempt(current, { outcome: "acknowledged", status: 204 }));
    assert.deepEqual((await history(receiptId)).destinations.find(d => d.receiver !== receiver),
      late.destinations.find(d => d.receiver !== receiver));
  });

  async function readState(id: string) {
    const { rows: [delivery] } = await db.query("SELECT state FROM deliveries WHERE id = $1", [id]);
    return delivery.state;
  }

  await t.test("expired previews, atomic rollback, overlapping selections and a batch across inbox pages", async t => {
    const receiver = "audit_log";
    const ids: string[] = [];
    for (let n = 0; n < 100; n++) {
      const res = await shop.send(`group-${n}`, JSON.stringify({ order_id: "group" }));
      assert.equal(res.status, 202);
      ids.push(res.data.receiptId);
    }
    for (let i = 0; i < 200; i++) {
      const claim = await claimDelivery();
      assert(claim);
      const { rows: [route] } = await db.query("SELECT receiver FROM destinations WHERE id = $1", [claim.destinationId]);
      if (route.receiver === receiver) assert(await finishAttempt(claim, { outcome: "http_error", status: 422 }));
      else assert(await finishAttempt(claim, { outcome: "acknowledged", status: 200 }));
    }
    const expired = await preview(receiver);
    await db.query("UPDATE recovery_previews SET expires_at = now() WHERE id = $1", [expired.id]);
    assert.equal((await post("confirm", receiver, selection(expired))).status, 410);
    const a = await preview(receiver);
    const b = await preview(receiver);
    const failed = a.items.filter(item => item.orderId === "group").map(row => row.id);
    assert.equal(failed.length, 100);
    const before = (await db.query("SELECT count(*) FROM recovery_runs")).rows;
    await db.query("ALTER TABLE recovery_items ADD CONSTRAINT reject_batch CHECK (false) NOT VALID");
    try {
      assert.equal((await post("confirm", receiver, selection(a, failed))).status, 503);
      assert.deepEqual((await db.query("SELECT count(*) FROM recovery_runs")).rows, before);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM deliveries WHERE id = ANY($1) AND state = 'failed'", [failed])).rows[0].n, 100);
    } finally {
      await db.query("ALTER TABLE recovery_items DROP CONSTRAINT reject_batch");
    }
    const [one, two] = await Promise.all([post("confirm", receiver, selection(a, failed)), post("confirm", receiver, selection(b, failed.toReversed()))]);
    assert.deepEqual([one.status, two.status].sort(), [202, 409]);
    startWorker("demo");
    await waitFor(ids, receiver, "acknowledged");
    await stopWorker();
    const { rows: [evidence] } = await db.query(`
      SELECT count(*)::int AS attempts, count(DISTINCT a.delivery_id)::int AS deliveries,
        count(*) FILTER (WHERE a.generation = 1 AND dest.receiver = $2 AND a.http_status = 200)::int AS recovered,
        count(*) FILTER (WHERE a.generation > 0 AND dest.receiver <> $2)::int AS sibling_retries
      FROM attempts a JOIN deliveries d ON (a.session_id, a.delivery_id) = (d.session_id, d.id)
      JOIN destinations dest ON (dest.session_id, dest.id) = (d.session_id, d.destination_id)
      WHERE d.event_id = ANY($1)
    `, [ids, receiver]);
    assert.deepEqual(evidence, { attempts: 300, deliveries: 200, recovered: 100, sibling_retries: 0 });
    t.diagnostic(JSON.stringify(evidence));
  });
});
