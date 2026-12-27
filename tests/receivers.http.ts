import assert from "node:assert/strict";
import test from "node:test";
import { database } from "../src/database.ts";
import { claimDelivery, finishAttempt } from "../src/db/queue.ts";
import { httpFixture } from "./http-fixture.ts";

test("receiver simulator over HTTP and PostgreSQL", { timeout: 60000 }, async (t) => {
  const { origin, db, url: connection } = await httpFixture(t);
  const base = `${origin}/api/demo`;
  const demo = { origin, "x-aplogs-demo": "1" };
  async function open() {
    const response = await fetch(`${base}/session`, { method: "POST", headers: demo });
    assert.equal(response.status, 201);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert(cookie);
    const { source, receiverModes } = await response.json();
    assert.deepEqual(receiverModes, { fulfillment: "healthy", audit_log: "healthy" });
    return { cookie, id: source.id };
  }
  const first = await open();
  const second = await open();
  const headers = { ...demo, cookie: first.cookie };
  const url = (name: string) => `${base}/receivers/${name}`;

  async function set(name: string, mode: string) {
    const response = await fetch(`${url(name)}?mode=${mode}`, { method: "PATCH", headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { receiver: name, mode });
  }

  async function probe(name: string, mode: string) {
    const start = performance.now();
    const response = await fetch(url(name), { method: "POST", headers, body: '{"order_id":"probe"}' });
    assert.deepEqual(await response.json(), { receiver: name, mode });
    const ms = performance.now() - start;
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(response.status, mode === "failing" ? 503 : 200);
    if (mode === "slow") assert(ms >= 2990, `Slow responded early at ${ms} ms`);
    return `${mode} HTTP ${response.status} in ${ms.toFixed(1)} ms`;
  }

  await t.test("both receivers answer independently in every mode pairing", async (t) => {
    const modes = ["healthy", "failing", "slow"];
    for (const left of modes) {
      for (const right of modes) {
        await Promise.all([set("fulfillment", left), set("audit_log", right)]);
        const [a, b] = await Promise.all([probe("fulfillment", left), probe("audit_log", right)]);
        t.diagnostic(`Fulfillment ${a}, Audit Log ${b}`);
      }
    }
    assert.equal((await db.query("SELECT count(*)::int AS count FROM events")).rows[0].count, 0);
  });

  await t.test("settings survive reload, stay private and recover independently", async () => {
    await set("fulfillment", "failing");
    async function restore(cookie: string) {
      const response = await fetch(`${base}/session`, { headers: { cookie } });
      assert.equal(response.status, 200);
      return (await response.json()).receiverModes;
    }
    assert.deepEqual(await restore(first.cookie), { fulfillment: "failing", audit_log: "slow" });
    assert.deepEqual(await restore(second.cookie), { fulfillment: "healthy", audit_log: "healthy" });
    await set("audit_log", "healthy");
    await probe("fulfillment", "failing");
    await set("fulfillment", "healthy");
    await Promise.all([probe("fulfillment", "healthy"), probe("audit_log", "healthy")]);
  });

  await t.test("a worker lease only reaches the assigned receiver until completion", async (t) => {
    process.env.DATABASE_URL = connection.href;
    t.after(() => database().end());
    await db.query(`
      WITH accepted AS (
        INSERT INTO events(session_id, source_id, source_event_id, body)
        SELECT session_id, id, 'lease-test', '{}' FROM sources WHERE id = $1
        RETURNING session_id, id
      )
      INSERT INTO deliveries(session_id, event_id, destination_id)
      SELECT a.session_id, a.id, d.id FROM accepted a JOIN destinations d USING (session_id)
    `, [second.id]);
    const receivers = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const claim = await claimDelivery();
      assert(claim);
      const { rows: [dest] } = await db.query(
        "SELECT receiver FROM destinations WHERE session_id = $1 AND id = $2",
        [claim.sessionId, claim.destinationId],
      );
      receivers.add(dest.receiver);
      const send = async (name: string) => {
        const response = await fetch(url(name), {
          method: "POST", headers: { authorization: `Bearer ${claim.leaseToken}` }, body: "{}",
        });
        await response.text();
        return response.status;
      };
      assert.equal(await send(dest.receiver === "fulfillment" ? "audit_log" : "fulfillment"), 401);
      assert.equal(await send(dest.receiver), 200);
      assert(await finishAttempt(claim, { outcome: "acknowledged", status: 200 }));
      assert.equal(await send(dest.receiver), 401);
    }
    assert.equal(receivers.size, 2);
  });

  await t.test("reject unsafe controls, oversized requests and expired sessions", async () => {
    const target = url("fulfillment");
    const patch = { method: "PATCH", headers };
    for (const query of ["", "?mode=broken", "?mode=slow&mode=healthy"]) {
      assert.equal((await fetch(target + query, patch)).status, 400);
    }
    assert.equal((await fetch(`${url("audit_log")}?mode=process_then_timeout`, patch)).status, 400);
    assert.equal((await fetch(`${url("other")}?mode=healthy`, patch)).status, 404);
    assert.equal((await fetch(`${target}?mode=failing`, { ...patch, headers: demo })).status, 401);
    assert.equal((await fetch(`${target}?mode=failing`, {
      ...patch, headers: { ...headers, origin: "https://other.example" },
    })).status, 403);
    const post = { method: "POST", headers, body: "{}" };
    assert.equal((await fetch(target, { ...post, headers: demo })).status, 401);
    assert.equal((await fetch(target, { ...post, body: "x".repeat(262145) })).status, 413);
    await db.query(`
      UPDATE demo_sessions SET expires_at = clock_timestamp() - interval '1 second'
      WHERE id = (SELECT session_id FROM sources WHERE id = $1)
    `, [first.id]);
    assert.equal((await fetch(target, post)).status, 401);
    assert.equal((await fetch(`${target}?mode=slow`, patch)).status, 401);
  });
});
