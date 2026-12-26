import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { httpFixture, sender } from "./http-fixture.ts";

test("production ingress over HTTP and PostgreSQL", { timeout: 90000 }, async (t) => {
  const { origin, db } = await httpFixture(t);

  async function counts(sourceId: string) {
    const { rows } = await db.query(`
      SELECT count(DISTINCT e.id)::int AS events, count(d.id)::int AS deliveries
      FROM events e LEFT JOIN deliveries d ON (d.session_id, d.event_id) = (e.session_id, e.id)
      WHERE e.source_id = $1
    `, [sourceId]);
    return rows[0];
  }

  await t.test("overlapping requests agree on the first committed body and receipt", async (t) => {
    const { send, sourceId, lookup } = await sender(origin);
    const body = '{"order_id":"same"}';
    const lock = await db.connect();
    let waiting = 0;
    const requests = [];
    try {
      await lock.query("BEGIN");
      // Hold the first writer inside fan out so the competing inserts reach the unique index together.
      await lock.query("LOCK TABLE deliveries IN SHARE MODE");
      for (let i = 0; i < 32; i++) requests.push(send("same-id", body));
      const deadline = performance.now() + 3000;
      while (waiting === 0 && performance.now() < deadline) {
        const { rows } = await db.query(`
          SELECT count(*)::int AS waiting FROM pg_locks l
          WHERE NOT l.granted AND l.locktype = 'transactionid'
          AND EXISTS (
            SELECT 1 FROM pg_locks writer JOIN pg_locks gate ON gate.pid = writer.pid
            WHERE writer.transactionid = l.transactionid AND writer.granted
              AND gate.relation = 'deliveries'::regclass AND NOT gate.granted
          )
        `);
        waiting = rows[0].waiting;
        if (!waiting) await delay(10);
      }
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    const responses = await Promise.all(requests);
    assert(waiting > 0, "PostgreSQL did not observe concurrent inserts");
    assert.equal(responses.filter(r => r.status === 202).length, 1);
    assert.equal(responses.filter(r => r.status === 200).length, 31);
    const original = responses[0].data;
    for (const r of responses) assert.deepEqual(r.data, original);
    assert.deepEqual(await lookup(original.receiptId), original);
    assert.deepEqual(await counts(sourceId), { events: 1, deliveries: 2 });
    t.diagnostic(`32 identical requests, ${waiting} observed waiting, 1 new, 31 replays, 1 event, 2 deliveries`);

    const bodies = ['{"value":1}', '{"value":2}'];
    const race = await Promise.all(Array.from({ length: 16 }, (_, i) => send("conflict", bodies[i % 2])));
    const winner = race.findIndex(r => r.status === 202);
    assert(winner >= 0);
    for (const [i, result] of race.entries()) {
      if (i % 2 !== winner % 2) assert.equal(result.status, 409);
      else {
        assert.equal(result.status, i === winner ? 202 : 200);
        assert.deepEqual(result.data, race[winner].data);
      }
    }
    const saved = await db.query("SELECT id, body FROM events WHERE source_id = $1 AND source_event_id = $2",
      [sourceId, "conflict"]);
    assert.equal(saved.rowCount, 1);
    assert.equal(saved.rows[0].id, race[winner].data.receiptId);
    assert.deepEqual(saved.rows[0].body, Buffer.from(bodies[winner % 2]));
    assert.deepEqual(await counts(sourceId), { events: 2, deliveries: 4 });
    t.diagnostic("16 competing requests with two bodies, 1 new, 7 replays, 8 conflicts");
  });

  await t.test("SQL failures during a write or at commit cannot produce a receipt", async (t) => {
    const { send, sourceId } = await sender(origin);
    await db.query(`
      CREATE SEQUENCE fault_hits;
      CREATE FUNCTION reject_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM nextval('fault_hits');
        RAISE EXCEPTION 'Synthetic write failure';
      END $$;
    `);
    const stages = [
      ["event", "CREATE TRIGGER fault BEFORE INSERT ON events"],
      ["delivery", "CREATE TRIGGER fault AFTER INSERT ON deliveries"],
      ["commit", "CREATE CONSTRAINT TRIGGER fault AFTER INSERT ON events DEFERRABLE INITIALLY DEFERRED"],
    ] as const;
    for (const [i, [id, statement]] of stages.entries()) {
      const table = id === "delivery" ? "deliveries" : "events";
      await db.query(`${statement} FOR EACH ROW EXECUTE FUNCTION reject_write()`);
      const body = JSON.stringify({ order_id: id });
      const failed = await send(id, body);
      assert.equal(failed.status, 503);
      // Sequence increments survive rollback and prove the fault actually fired.
      assert.equal(Number((await db.query("SELECT last_value FROM fault_hits")).rows[0].last_value), i + 1);
      assert.deepEqual(await counts(sourceId), { events: i, deliveries: i * 2 });
      await db.query(`DROP TRIGGER fault ON ${table}`);
      const retry = await send(id, body);
      assert.equal(retry.status, 202);
      assert.deepEqual(await counts(sourceId), { events: i + 1, deliveries: (i + 1) * 2 });
      t.diagnostic(`${id} failure: 503, zero additional rows, retry accepted with two deliveries`);
    }
  });

  await t.test("routing changes only affect new events", async (t) => {
    const { send, sourceId, lookup } = await sender(origin);
    const original = await send("before", "{}");
    assert.equal(original.status, 202);
    assert.equal(original.data.deliveries.length, 2);
    const [removed, kept] = original.data.deliveries;
    const deleted = await db.query("DELETE FROM subscriptions WHERE source_id = $1 AND destination_id = $2",
      [sourceId, removed.destinationId]);
    assert.equal(deleted.rowCount, 1);
    const fresh = await send("after", "{}");
    assert.equal(fresh.status, 202);
    assert.equal(fresh.data.deliveries.length, 1);
    assert.equal(fresh.data.deliveries[0].destinationId, kept.destinationId);
    const replay = await send("before", "{}");
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data, original.data);
    assert.deepEqual(await lookup(original.data.receiptId), original.data);
    assert.deepEqual(await counts(sourceId), { events: 2, deliveries: 3 });
    t.diagnostic("Two routes became one, original and replay retained both IDs, new event queued one delivery");
  });

  await t.test("100 individual events commit within ten seconds with complete fan-out", async (t) => {
    const { send, sourceId, lookup } = await sender(origin);
    const inputs = Array.from({ length: 100 }, (_, i) => ({
      id: `burst_${i}`, body: JSON.stringify({ order_id: `order_${i}`, type: "payment.succeeded" }),
    }));
    const start = performance.now();
    const results = await Promise.all(inputs.map(({ id, body }) => send(id, body)));
    const elapsed = performance.now() - start;
    const latencies = results.map(r => r.ms).sort((a, b) => a - b);
    const accepted = results.filter(r => r.status === 202);
    t.diagnostic(`${accepted.length}/100 accepted in ${elapsed.toFixed(1)} ms, p50 ${latencies[49].toFixed(1)} ms, p95 ${latencies[94].toFixed(1)} ms, max ${latencies[99].toFixed(1)} ms`);
    assert.equal(accepted.length, 100);
    assert(elapsed < 10000);
    assert.equal(new Set(results.map(r => r.data.receiptId)).size, 100);

    const { rows } = await db.query(`
      SELECT e.source_event_id, e.id, e.body, d.id AS delivery_id, d.destination_id, d.state, dest.receiver
      FROM events e LEFT JOIN deliveries d ON (e.session_id, e.id) = (d.session_id, d.event_id)
      LEFT JOIN destinations dest ON (d.session_id, d.destination_id) = (dest.session_id, dest.id)
      WHERE e.source_id = $1
    `, [sourceId]);
    assert.equal(rows.length, 200);
    assert.deepEqual(await counts(sourceId), { events: 100, deliveries: 200 });
    for (const [index, { id, body }] of inputs.entries()) {
      const stored = rows.filter(row => row.source_event_id === id);
      const receipt = results[index].data;
      assert.deepEqual(stored.map(r => r.receiver).sort(), ["audit_log", "fulfillment"]);
      assert.equal(receipt.deliveries.length, 2);
      for (const row of stored) {
        assert.equal(row.id, receipt.receiptId);
        assert(row.body.equals(Buffer.from(body)));
        assert.equal(row.state, "pending");
        assert(receipt.deliveries.some((d: { deliveryId: string; destinationId: string }) =>
          d.deliveryId === row.delivery_id && d.destinationId === row.destination_id));
      }
    }
    for (const { data } of results) assert.deepEqual(await lookup(data.receiptId), data);
    t.diagnostic("100 receipt lookups matched all original bytes, 100 events and 200 pending deliveries");
  });
});
