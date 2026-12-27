import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { nextAction, pageSize, responseLabel, type Snapshot } from "../src/app/inbox-data.ts";
import { database } from "../src/database.ts";
import { claimDelivery, finishAttempt } from "../src/db/queue.ts";
import { sender, workerFixture } from "./http-fixture.ts";

test("incident inbox over real ingress, PostgreSQL and the worker", { timeout: 65000 }, async (t) => {
  const { origin, db, url, startWorker, stopWorker } = await workerFixture(t);
  const store = await sender(origin);
  const other = await sender(origin);
  process.env.DATABASE_URL = url.href;
  t.after(() => database().end());

  async function read(query = "", cookie = store.cookie, expected = 200): Promise<Snapshot> {
    const response = await fetch(`${origin}/api/demo/inbox?${query}`, { headers: { cookie } });
    assert.equal(response.status, expected, `GET inbox ${query}`);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    return response.json();
  }

  async function waitFor(condition: (view: Snapshot) => boolean, query = "") {
    const deadline = performance.now() + 18000;
    do {
      const view = await read(query);
      if (condition(view)) return view;
      await pause(75);
    } while (performance.now() < deadline);
    assert.fail("Worker did not reach expected inbox state");
  }

  await t.test("empty, unauthenticated and invalid requests", async () => {
    await read("", "", 401);
    const empty = await read();
    assert.equal(empty.total, 0);
    assert.equal(empty.worker, "starting");
    assert.equal(empty.heartbeat, null);
    assert.equal(empty.destinations.length, 2);
    assert(empty.destinations.every(d => d.total === 0));
    for (const query of ["page=0", "page=1.1", "state=constructor", "receiver=unknown", "q=%00", `q=${"a".repeat(256)}`]) {
      await read(query, store.cookie, 400);
    }
  });

  await t.test("a live 503 retries at the stored time while the sibling succeeds, then recovers", async () => {
    await store.setMode("fulfillment", "failing");
    assert.equal((await store.send("transient", '{"order_id":"resumes"}')).status, 202);
    const queued = await read();
    assert.equal(queued.total, 2);
    assert(queued.deliveries.every(d => d.state === "pending" && d.attempt === null));
    startWorker("normal");
    const view = await waitFor(v => v.deliveries[0]?.state === "retrying" && v.deliveries[1]?.state === "acknowledged");
    const first = view.deliveries[0];
    assert.equal(view.worker, "ok");
    assert.equal(first.status, 503);
    assert.equal(responseLabel(first), "HTTP 503");
    assert.equal(first.attempt, 1);
    assert.equal(first.otherState, "acknowledged");
    assert.equal(view.destinations[0].orders, 1);
    assert(first.nextAttemptAt);
    const wait = Date.parse(first.nextAttemptAt) - Date.parse(first.updatedAt);
    assert(wait >= 4000 && wait <= 5000);
    assert.equal(Date.parse(view.destinations[0].nextRetry ?? ""), Date.parse(first.nextAttemptAt));
    assert.match(nextAction(first, Date.parse(view.now), true), /Retry in/);
    assert.equal(nextAction(first, Date.parse(first.nextAttemptAt), true), "Retry due");
    await store.setMode("fulfillment", "healthy");
    const recovered = await waitFor(v => v.total === 2 && v.deliveries.every(d => d.state === "acknowledged"));
    const retry = recovered.deliveries.find(d => d.receiver === "fulfillment");
    assert.equal(retry?.attempt, 2);
    assert.equal(retry?.status, 200);
    assert.equal(retry?.nextAttemptAt, null);
    assert.equal(recovered.deliveries.find(d => d.receiver === "audit_log")?.attempt, 1);
    assert(recovered.destinations.every(d => d.orders === 0 && d.retrying === 0));
    const { rows: [actual] } = await db.query(`
      SELECT extract(epoch FROM (b.started_at - a.next_attempt_at)) * 1000 AS late
      FROM attempts a JOIN attempts b USING(session_id, delivery_id, generation)
      WHERE a.attempt_number = 1 AND b.attempt_number = 2
    `);
    assert(Number(actual.late) >= 0);
    t.diagnostic(`HTTP 503 to 200 on attempt two, delay ${wait} ms, started ${Math.round(Number(actual.late))} ms after due, sibling HTTP 200 once`);
    await stopWorker();
  });

  await t.test("stale check-in preserves the inbox, and a fresh check-in clears the warning", async () => {
    await db.query("UPDATE worker_heartbeat SET checked_in_at = now() - interval '1 hour'");
    const stale = await read();
    assert.equal(stale.worker, "stale");
    assert.equal(stale.total, 2);
    assert.equal((await fetch(`${origin}/api/ready`)).status, 503);
    await db.query("UPDATE worker_heartbeat SET checked_in_at = clock_timestamp()");
    assert.equal((await read()).worker, "ok");
  });

  await t.test("orders, unknown outcomes and retry times stay scoped and filterable", async () => {
    for (const [id, body] of [
      ["fail-a", '{"order_id":"A_10%","private":"never show this"}'],
      ["fail-b", '{"order_id":"A_10%"}'], ["uncertain", "{}"], ["sending", '{"order_id":"B20"}'],
    ]) {
      assert.equal((await store.send(id, body)).status, 202);
    }
    const claims = [];
    for (let i = 0; i < 8; i++) {
      const claim = await claimDelivery();
      assert(claim);
      claims.push(claim);
      const { rows: [details] } = await db.query(`
        SELECT dest.receiver, e.source_event_id AS event FROM events e
        JOIN destinations dest USING (session_id) WHERE e.id = $1 AND dest.id = $2
      `, [claim.eventId, claim.destinationId]);
      if (details.receiver === "audit_log") {
        assert(await finishAttempt(claim, { outcome: "acknowledged", status: 204 }));
      } else if (details.event === "uncertain") {
        assert(await finishAttempt(claim, { outcome: "unknown", errorCode: "deadline_exceeded", retryInMs: 60000 }));
      } else if (details.event !== "sending") {
        assert(await finishAttempt(claim, { outcome: "http_error", status: 422, responsePreview: "excluded preview" }));
      }
    }
    const view = await read();
    const [dest, sibling] = view.destinations;
    assert.equal(view.total, 10);
    assert.equal(dest.receiver, "fulfillment");
    assert.equal(dest.failed, 2);
    assert.equal(dest.orders, 1);
    assert.equal(dest.withoutOrder, 1);
    assert.equal(dest.retrying, 1);
    assert.equal(dest.inFlight, 1);
    assert.equal(sibling.acknowledged, 5);
    assert.deepEqual(view.deliveries.slice(0, 4).map(r => r.state), ["failed", "failed", "retrying", "in_flight"]);
    const uncertain = view.deliveries[2];
    const clock = Date.parse(view.now);
    const stopped = view.deliveries[0];
    assert.equal(stopped.nextAttemptAt, null);
    assert.match(nextAction(stopped, clock, true), /request/);
    assert.match(nextAction({ ...stopped, outcome: "unknown", status: null }, clock, true), /before resending/);
    assert.match(nextAction({ ...stopped, state: "pending" }, clock, false), /worker/);
    assert.equal(uncertain.outcome, "unknown");
    assert.equal(uncertain.otherState, "acknowledged");
    assert.equal(uncertain.error, "deadline_exceeded");
    assert(uncertain.nextAttemptAt);
    assert.match(responseLabel(uncertain), /timed out/i);
    assert.match(nextAction(uncertain, clock, true), /Retry in/);
    const flight = view.deliveries[3];
    assert(flight.leaseExpiresAt);
    assert.match(nextAction(flight, Date.parse(flight.leaseExpiresAt), true), /lease recovery/);
    assert.equal(flight.attempt, 1);
    assert.equal(flight.outcome, null);
    const raw = JSON.stringify(view);
    for (const claim of claims) assert(!raw.includes(claim.leaseToken));
    assert(!raw.includes("excluded preview") && !raw.includes("never show this"));
    assert.equal((await read("q=A_10%25")).total, 4);
    assert.equal((await read("state=failed&receiver=fulfillment")).total, 2);
    assert.equal((await read("q=UnCeRtAiN&receiver=audit_log")).total, 1);
    assert.equal((await read("q=no-match")).total, 0);
    const foreign = await read(`sessionId=${claims[0].sessionId}`, other.cookie);
    assert.equal(foreign.total, 0);
    assert(foreign.destinations.every(d => d.orders === 0 && d.total === 0));
    assert.equal((await read("", other.cookie)).deliveries.length, 0);
    t.diagnostic("Two stopped deliveries for one order, one unknown retry with no order ID, one sending, five healthy siblings");
  });

  await t.test("bounded pages cover a burst exactly once and leave session totals intact", async () => {
    const count = 242;
    for (let start = 0; start < count; start += 50) {
      const requests = Array.from({ length: Math.min(50, count - start) }, (_, i) =>
        store.send(`burst-${start + i}`, JSON.stringify({ order_id: `mobile-${start + i}` })));
      const sent = await Promise.all(requests);
      assert(sent.every(r => r.status === 202));
    }
    const total = count * 2;
    const pages = Math.ceil(total / pageSize);
    const ids = new Set<string>();
    for (let i = 0; i < pages; i++) {
      const page = await read(`q=burst-&page=${i + 1}`);
      assert.equal(page.total, total);
      assert.equal(page.deliveries.length, Math.min(pageSize, total - i * pageSize));
      assert(page.deliveries.every(d => d.state === "pending"));
      for (const row of page.deliveries) ids.add(row.id);
    }
    assert.equal(ids.size, total);
    assert.equal((await read()).total, total + 10);
    assert.equal((await read(`q=burst-&page=${pages + 1}`)).deliveries.length, 0);
    assert.equal((await read("q=mobile-241")).total, 2);
    assert.equal((await read("q=not-in-this-batch")).total, 0);
    t.diagnostic(`${ids.size} unique delivery IDs across ${pages} pages, zero gaps or duplicates`);
    await db.query("UPDATE demo_sessions SET expires_at = clock_timestamp() WHERE id = (SELECT session_id FROM sources WHERE id = $1)", [store.sourceId]);
    await read("", store.cookie, 401);
  });
});
