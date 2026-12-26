import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { POST } from "../src/app/api/ingress/[sourceId]/route.ts";
import { GET } from "../src/app/api/ingress/[sourceId]/receipts/[receiptId]/route.ts";
import { readWebhook } from "../src/app/api/ingress/webhook.ts";
import { cookieName, createSession, issueSourceKey } from "../src/auth.ts";
import { database } from "../src/database.ts";
import { migrate } from "../src/db/migrate.ts";

const base = "https://aplogs.test/api/ingress";
const json = { "content-type": "application/json" };
const skip = process.env.TEST_DATABASE_URL ? false : "Set TEST_DATABASE_URL for PostgreSQL tests";

test("body limits work with or without a declared length", async () => {
  const headers = { ...json, "x-event-id": "evt_limit" };
  const exact = `{"a":"${"a".repeat(262144 - 8)}"}`;
  const full = new Request(base, { method: "POST", headers, body: exact });
  assert.equal((await readWebhook(full)).body.length, 262144);
  const oversized = new Request(base, {
    method: "POST",
    headers: { ...headers, "content-length": "262145" },
    body: "{}",
  });
  await assert.rejects(readWebhook(oversized), { status: 413 });
  assert.equal(oversized.bodyUsed, false);

  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(65536));
    },
    cancel() {
      cancelled = true;
    },
  });
  const chunked = new NextRequest(base, { method: "POST", headers, body: stream, duplex: "half" });
  await assert.rejects(readWebhook(chunked), { status: 413 });
  assert(cancelled);
});

test("transactional webhook acceptance", { skip }, async (t) => {
  const schema = `ingress_test_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(process.env.TEST_DATABASE_URL as string);
  url.searchParams.set("options", `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.href;
  const db = database();
  await db.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    try {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await db.end();
    }
  });
  await migrate(db);

  async function setup() {
    const { id, token } = await createSession();
    const { rows } = await db.query("SELECT id FROM sources WHERE session_id = $1", [id]);
    const sourceId: string = rows[0].id;
    const key = await issueSourceKey(id, sourceId);
    assert(key);
    return { id, token, sourceId, key };
  }
  const a = await setup();
  const b = await setup();
  const eventId = "evt_A-123";
  const body = '{ "order_id": "order_1", "note": "café" }\r\n';
  const headers = {
    ...json,
    authorization: `Bearer ${a.key}`,
    "x-event-id": eventId,
    "user-agent": "Aplogs test",
    "x-private": "synthetic",
  };
  const context = { params: Promise.resolve({ sourceId: a.sourceId }) };
  function send(data = body, overrides: Record<string, string> = {}) {
    const request = new NextRequest(`${base}/${a.sourceId}`, {
      method: "POST", headers: { ...headers, ...overrides }, body: data,
    });
    return POST(request, context);
  }

  function lookup(source: typeof a, receiptId: string) {
    const params = Promise.resolve({ sourceId: source.sourceId, receiptId });
    const request = new NextRequest(`${base}/${source.sourceId}/receipts/${receiptId}`, {
      headers: { authorization: `Bearer ${source.key}` },
    });
    return GET(request, { params });
  }

  await t.test("validation failures persist nothing and credentials are checked first", async () => {
    assert.equal((await send("broken", { authorization: "" })).status, 401);
    assert.equal((await send(body, { cookie: `${cookieName}=${b.token}` })).status, 401);
    assert.equal((await send(body, { "x-event-id": "" })).status, 400);
    assert.equal((await send(body, { "x-event-id": "a".repeat(256) })).status, 400);
    assert.equal((await send(body, { "x-event-id": "a,b" })).status, 400);
    assert.equal((await send(body, { "content-type": "text/plain" })).status, 415);
    assert.equal((await send(body, { "content-encoding": "gzip" })).status, 415);
    assert.equal((await send(body, { "user-agent": "a".repeat(4096) })).status, 431);
    assert.equal((await send("x".repeat(262145))).status, 413);
    for (const invalid of ["", "[", "null", "[]", '{"order_id":"  "}']) {
      assert.equal((await send(invalid)).status, 400);
    }
    assert.equal((await db.query("SELECT * FROM events")).rowCount, 0);
  });

  const accepted = await send();
  assert.equal(accepted.status, 202);
  const receipt = await accepted.json();
  const location = `/api/ingress/${a.sourceId}/receipts/${receipt.receiptId}`;
  assert.equal(accepted.headers.get("location"), location);

  await t.test("a receipt matches the committed bytes and both independent pending rows", async () => {
    assert.equal(receipt.eventId, eventId);
    assert.equal(receipt.sourceId, a.sourceId);
    assert.equal(receipt.deliveries.length, 2);
    const { rows } = await db.query(`
      SELECT body, safe_headers, received_at, order_id FROM events WHERE session_id = $1 AND id = $2
    `, [a.id, receipt.receiptId]);
    assert.deepEqual(rows[0].body, Buffer.from(body));
    assert.equal(rows[0].order_id, "order_1");
    assert.equal(rows[0].received_at.toISOString(), receipt.receivedAt);
    assert.deepEqual(rows[0].safe_headers, { ...json, "user-agent": "Aplogs test" });
    const saved = await db.query(`
      SELECT id AS "deliveryId", destination_id AS "destinationId" FROM deliveries
      WHERE session_id = $1 AND event_id = $2 AND state = 'pending' AND next_attempt_at <= now()
      ORDER BY destination_id
    `, [a.id, receipt.receiptId]);
    assert.deepEqual(saved.rows, receipt.deliveries);
    assert.equal(new Set(saved.rows.map((r) => r.destinationId)).size, 2);
  });

  await t.test("lookup and replays return the same receipt without leaking payload or credentials", async () => {
    const lookupResponse = await lookup(a, receipt.receiptId);
    assert.equal(lookupResponse.status, 200);
    assert.match(lookupResponse.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await lookupResponse.json(), receipt);
    assert.equal((await lookup(b, receipt.receiptId)).status, 404);
    assert.equal((await lookup(a, "bad-id")).status, 404);
    assert.equal((await lookup(a, randomUUID())).status, 404);
    const retry = await send(body, { "user-agent": "another client" });
    assert.equal(retry.status, 200);
    assert.equal(retry.headers.get("location"), location);
    assert.deepEqual(await retry.json(), receipt);
    assert.equal((await send(body.trim())).status, 409);
    assert.equal((await db.query("SELECT id FROM events")).rowCount, 1);
    assert.equal((await db.query("SELECT id FROM deliveries")).rowCount, 2);
  });

  await t.test("two sources in the same demo can reuse an event ID but cannot read each other's receipts", async () => {
    const { rows } = await db.query(`
      INSERT INTO sources (session_id, name) VALUES ($1, 'Second source') RETURNING id
    `, [a.id]);
    const sourceId = rows[0].id;
    const key = await issueSourceKey(a.id, sourceId);
    assert(key);
    await db.query(`
      INSERT INTO subscriptions (session_id, source_id, destination_id)
      SELECT session_id, $2, destination_id FROM subscriptions WHERE session_id = $1 AND source_id = $3
    `, [a.id, sourceId, a.sourceId]);
    const request = new NextRequest(`${base}/${sourceId}`, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${key}` },
      body: "{}",
    });
    const response = await POST(request, { params: Promise.resolve({ sourceId }) });
    assert.equal(response.status, 202);
    const second = await response.json();
    assert.equal(second.eventId, receipt.eventId);
    assert.notEqual(second.receiptId, receipt.receiptId);
    assert.equal((await lookup(a, second.receiptId)).status, 404);
    assert.equal((await lookup({ ...a, sourceId, key }, receipt.receiptId)).status, 404);
  });

  await t.test("an unroutable request rolls back and leaves its ID available", async () => {
    await db.query("DELETE FROM subscriptions WHERE session_id = $1", [a.id]);
    const failed = await send("{}", { "x-event-id": "no-route" });
    assert.equal(failed.status, 422);
    assert.equal(failed.headers.has("location"), false);
    assert.equal((await db.query("SELECT id FROM events WHERE source_event_id = 'no-route'")).rowCount, 0);
    assert.equal((await send()).status, 200);
    assert.deepEqual(await (await lookup(a, receipt.receiptId)).json(), receipt);
    await db.query(`
      INSERT INTO subscriptions (session_id, source_id, destination_id)
      SELECT session_id, $2, id FROM destinations WHERE session_id = $1 LIMIT 1
    `, [a.id, a.sourceId]);
    const rerouted = await send("{}", { "x-event-id": "no-route" });
    assert.equal(rerouted.status, 202);
    assert.equal((await rerouted.json()).deliveries.length, 1);
    assert.deepEqual((await (await send()).json()), receipt);
  });
});
