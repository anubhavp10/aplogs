import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { httpFixture, sender, workerFixture } from "./http-fixture.ts";

test("demo reads, controls and recovery stay private across two live sessions", { timeout: 60000 }, async t => {
  let logs = "";
  const { origin, db, startWorker, stopWorker } = await workerFixture(t, line => { logs += line; });
  const a = await sender(origin);
  const b = await sender(origin);
  const demo = `${origin}/api/demo`;
  const ingress = `${origin}/api/ingress/${a.sourceId}`;
  const headers = { cookie: a.cookie, origin, "x-aplogs-demo": "1", "content-type": "application/json" };
  const other = { ...headers, cookie: b.cookie };
  const marker = `apk_${"w".repeat(43)}`;
  const secret = "synthetic-password-canary";
  const body = JSON.stringify({ order_id: marker, nested: { password: secret }, visible: "<b>demo</b>" });
  const eventId = `evt-${marker}`;
  const post = { method: "POST", headers };
  const foreign = { method: "POST", headers: other };
  const preview = `${demo}/recovery/preview?receiver=fulfillment`;
  const confirm = `${demo}/recovery/confirm?receiver=fulfillment`;
  async function safe(response: Response, status = 200) {
    assert.equal(response.status, status);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const text = await response.text();
    assert(!text.includes(marker) && !text.includes(secret), "Credential appeared in a demo view");
    return JSON.parse(text);
  }

  await a.setMode("fulfillment", "failing");
  const accepted = await fetch(ingress, {
    method: "POST", body,
    headers: { authorization: a.authorization, "x-event-id": eventId, "content-type": "application/json",
      "user-agent": marker, "x-api-key": secret, cookie: a.cookie },
  });
  assert.equal(accepted.status, 202);
  const { receiptId } = await accepted.json();
  assert(receiptId);
  const detail = `${demo}/events/${receiptId}`;
  const owner = { headers: { cookie: a.cookie } };
  const visitor = { headers: { cookie: b.cookie } };
  const own = await safe(await fetch(detail, owner));
  assert.equal(JSON.parse(own.payload).visible, "<b>demo</b>");
  assert.equal(own.redacted, true);
  assert.equal(own.headers["user-agent"], "[redacted]");
  const { rows: [saved] } = await db.query("SELECT body, safe_headers FROM events WHERE id = $1", [receiptId]);
  assert.equal(saved.body.toString(), body);
  assert.deepEqual(Object.keys(saved.safe_headers).sort(), ["content-type", "user-agent"]);
  assert.equal(saved.safe_headers["user-agent"], "[redacted]");
  assert.equal((await fetch(detail, visitor)).status, 404);
  assert.equal((await fetch(ingress, { headers: { authorization: b.authorization } })).status, 401);
  assert.equal((await fetch(`${ingress}/receipts/${receiptId}`, { headers: { authorization: b.authorization } })).status, 401);
  assert.equal((await fetch(`${origin}/api/ingress/${b.sourceId}/receipts/${receiptId}`, {
    headers: { authorization: b.authorization },
  })).status, 404);
  assert.equal((await fetch(`${demo}/sources/${a.sourceId}/key`, foreign)).status, 404);
  assert.equal((await fetch(`${demo}/receivers/fulfillment?mode=healthy`, {
    method: "PATCH", headers: { ...headers, origin: "https://outside.invalid" },
  })).status, 403);
  assert.equal((await fetch(`${demo}/receivers/fulfillment?mode=healthy`, {
    method: "PATCH", headers: { ...headers, "sec-fetch-site": "cross-site" },
  })).status, 403);
  const theirSession = await safe(await fetch(`${demo}/session`, visitor));
  assert.equal(theirSession.receiverModes.fulfillment, "healthy");
  assert.equal((await safe(await fetch(`${demo}/inbox`, visitor))).total, 0);
  assert.equal((await safe(await fetch(`${demo}/inbox`, owner))).total, 2);
  assert.equal((await fetch(`${demo}/receivers/audit_log?mode=process_then_timeout`, {
    method: "PATCH", headers,
  })).status, 400);
  assert.equal((await fetch(`${demo}/receivers/fulfillment`, {
    method: "POST", headers: { authorization: a.authorization }, body: "{}",
  })).status, 401);

  startWorker("demo");
  const deadline = performance.now() + 25000;
  let delivery: { id: string; version: string } | undefined;
  do {
    const view = await safe(await fetch(detail, owner));
    delivery = view.destinations.find((d: { state: string }) => d.state === "failed");
    if (delivery) break;
    await pause(250);
  } while (performance.now() < deadline);
  await stopWorker();
  assert(delivery);
  const row = `${demo}/deliveries/${delivery.id}/recover?version=${delivery.version}`;
  assert.equal((await fetch(row, { ...foreign, headers: { ...other, "idempotency-key": randomUUID() } })).status, 404);
  const view = await safe(await fetch(preview, post));
  assert.equal(view.items.length, 1);
  assert.equal((await safe(await fetch(preview, foreign))).items.length, 0);
  const tooMany = Array.from({ length: 1001 }, () => randomUUID());
  const oversized = JSON.stringify({ id: view.id, count: tooMany.length, ids: tooMany });
  assert.equal((await fetch(confirm, { ...post, body: oversized })).status, 400);
  const selection = JSON.stringify({ id: view.id, count: 1, ids: [delivery.id] });
  assert.equal((await fetch(confirm, { ...foreign, body: selection })).status, 404);
  assert.equal((await fetch(confirm, { ...post, body: "x".repeat(262145) })).status, 413);
  assert.equal((await db.query("SELECT id FROM recovery_runs")).rowCount, 0);
  const { runId } = await safe(await fetch(confirm, { ...post, body: selection }), 202);
  assert(runId);
  const report = `${demo}/reports?run=${runId}`;
  assert.equal((await safe(await fetch(report, owner))).items.length, 1);
  assert.equal((await fetch(report, visitor)).status, 404);
  assert.equal((await safe(await fetch(`${demo}/reports`, visitor))).total, 0);
  assert.equal((await db.query("SELECT * FROM recovery_runs")).rowCount, 1);
  await db.query("UPDATE demo_sessions SET expires_at = now() - interval '1 second' WHERE id = (SELECT session_id FROM sources WHERE id = $1)", [a.sourceId]);
  for (const path of [detail, report, `${demo}/inbox`, `${demo}/session`]) {
    assert.equal((await fetch(path, owner)).status, 401);
  }
  assert.equal((await fetch(preview, post)).status, 401);
  assert.equal((await fetch(ingress, { headers: { authorization: a.authorization } })).status, 401);
  assert.equal((await fetch(`${demo}/session`, visitor)).status, 200);
  assert(logs.includes("aplogs-worker") && logs.includes("Next.js"));
  for (const value of [secret, marker, a.authorization.slice(7), a.cookie.split("=")[1]]) {
    assert(!logs.includes(value), "A synthetic credential reached the application logs");
  }
  t.diagnostic("Two sessions, two HTTP destinations, masked detail, inbox, preview and report, no canaries in captured web or worker logs");
});

test("demo budgets are atomic, shared by credentials and independent across sessions", { timeout: 60000 }, async t => {
  const { origin, db } = await httpFixture(t);
  const a = await sender(origin);
  const b = await sender(origin);
  const demo = `${origin}/api/demo`;
  const headers = { origin, "x-aplogs-demo": "1" };
  const { rows: [source] } = await db.query("SELECT session_id FROM sources WHERE id = $1", [a.sourceId]);
  const session = source.session_id;
  const url = `${origin}/api/ingress/${a.sourceId}`;
  function send(id: string, body = "{}", extra = {}) {
    return fetch(url, {
      method: "POST", body,
      headers: { authorization: a.authorization, "x-event-id": id, "content-type": "application/json", ...extra },
    });
  }

  function limited(response: Response) {
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  }

  async function setUsage(bucket: string, used: number) {
    const result = await db.query("UPDATE demo_request_windows SET used = $2 WHERE bucket = $1", [bucket, used]);
    assert.equal(result.rowCount, 1);
  }

  await t.test("request boundaries and fanout", async () => {
    const full = JSON.stringify({ data: "x".repeat(262133) });
    assert.equal(Buffer.byteLength(full), 262144);
    assert.equal((await send("a".repeat(255), full)).status, 202);
    assert.equal((await send("overflow", `${full} `)).status, 413);
    assert.equal((await send("metadata", "{}", { "user-agent": "x".repeat(4096) })).status, 431);
    assert.equal((await send("b".repeat(256))).status, 400);
    assert.equal((await send("encoded", "{}", { "content-encoding": "gzip" })).status, 415);
    assert.equal((await db.query("SELECT id FROM events")).rowCount, 1);
  });

  await t.test("concurrent requests spend the last slot only once", async () => {
    const bucket = `ingress:${session}`;
    await setUsage(bucket, 299);
    const replies = await Promise.all(Array.from({ length: 12 }, (_, n) => send(`race-${n}`)));
    assert.equal(replies.filter(r => r.status === 202).length, 1);
    for (const reply of replies) if (reply.status !== 202) limited(reply);
    limited(await fetch(url, {
      method: "POST", body: "{}",
      headers: { ...headers, cookie: a.cookie, "x-event-id": "lab", "content-type": "application/json" },
    }));
    assert.equal((await db.query("SELECT id FROM events")).rowCount, 2);
    assert.equal((await db.query("SELECT id FROM deliveries")).rowCount, 4);
    assert.equal((await b.send("independent", "{}")).status, 202);
    await db.query("UPDATE demo_request_windows SET resets_at = now() - interval '1 second' WHERE bucket = $1", [bucket]);
    assert.equal((await send("reset")).status, 202);
    t.diagnostic("1 accepted, 11 HTTP 429, same demo cookie 429, other demo and reopened window 202");
  });

  await t.test("storage caps roll back fanout while existing receipts stay available", async () => {
    const { rows: [usage] } = await db.query(`
      SELECT s.accepted_events = count(e.id) AS count_ok, s.payload_bytes = sum(octet_length(e.body)) AS bytes_ok
      FROM demo_sessions s JOIN events e ON e.session_id = s.id WHERE s.id = $1 GROUP BY s.id
    `, [session]);
    assert.deepEqual(usage, { count_ok: true, bytes_ok: true });
    await db.query("UPDATE demo_sessions SET accepted_events = 999, payload_bytes = 33554430 WHERE id = $1", [session]);
    const over = await send("over", "{} ");
    assert.equal(over.status, 429);
    assert.equal(over.headers.get("retry-after"), null);
    const last = await send("last");
    assert.equal(last.status, 202);
    const receipt = await last.json();
    const retry = await send("last");
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), receipt);
    assert.equal((await send("last", "{} ")).status, 409);
    await db.query("UPDATE demo_sessions SET payload_bytes = 0 WHERE id = $1", [session]);
    assert.equal((await send("one-too-many")).status, 429);
    assert.equal((await a.lookup(receipt.receiptId)).receiptId, receipt.receiptId);
    assert.equal((await db.query("SELECT id FROM events WHERE session_id = $1", [session])).rowCount, 4);
    assert.equal((await db.query("SELECT id FROM deliveries WHERE session_id = $1", [session])).rowCount, 8);
  });

  await t.test("independent controls, reads and public creation windows", async () => {
    const change = () => fetch(`${demo}/receivers/fulfillment?mode=healthy`, {
      method: "PATCH", headers: { ...headers, cookie: a.cookie },
    });
    const read = () => fetch(`${demo}/session`, { headers: { cookie: a.cookie } });
    await change();
    await read();
    await setUsage(`control:${session}`, 59);
    assert.equal((await change()).status, 200);
    limited(await change());
    await setUsage(`read:${session}`, 599);
    assert.equal((await read()).status, 200);
    limited(await read());
    assert.equal((await fetch(`${demo}/session`, { headers: { cookie: b.cookie } })).status, 200);
    await setUsage("creation:public", 29);
    const open = () => fetch(`${demo}/session`, { method: "POST", headers });
    const last = await open();
    assert.equal(last.status, 201);
    const cookie = last.headers.get("set-cookie");
    assert(cookie);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert(cookie.toLowerCase().includes(flag.toLowerCase()));
    const blocked = await open();
    limited(blocked);
    assert.equal(blocked.headers.get("set-cookie"), null);
    assert.equal((await db.query("SELECT id FROM demo_sessions")).rowCount, 3);
    assert.equal((await db.query("SELECT id FROM sources")).rowCount, 3);
  });
});
