import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { GET as read, POST as open } from "../src/app/api/demo/session/route.ts";
import { POST as issue } from "../src/app/api/demo/sources/[sourceId]/key/route.ts";
import { GET as verify } from "../src/app/api/ingress/[sourceId]/route.ts";
import { isDemoMutation } from "../src/auth.ts";
import { database } from "../src/database.ts";
import { migrate } from "../src/db/migrate.ts";

const origin = "https://aplogs.test";
const demoHeaders = { origin, host: "aplogs.test", "x-aplogs-demo": "1" };

function demoRequest(cookie = "") {
  return new NextRequest(`${origin}/api/demo/session`, {
    method: "POST",
    headers: { ...demoHeaders, cookie },
  });
}

async function start() {
  const response = await open(demoRequest());
  assert.equal(response.status, 201);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const header = response.headers.get("set-cookie") ?? "";
  assert.match(header, /HttpOnly/i);
  assert.match(header, /SameSite=Strict/i);
  assert.match(header, /Path=\//);
  if (process.env.NODE_ENV === "production") assert.match(header, /__Host-aplogs=.*; Secure/i);
  const cookie = header.split(";")[0];
  const data = await response.json();
  assert.deepEqual(data.receivers, ["fulfillment", "audit_log"]);
  assert.equal(data.source.hasKey, false);
  assert.equal(data.source.name, "Demo Store");
  return { cookie, id: data.source.id as string };
}

function keyRequest(cookie: string, id: string) {
  return issue(demoRequest(cookie), { params: Promise.resolve({ sourceId: id }) });
}

function probe(id: string, key?: string, cookie = "") {
  const headers = new Headers({ cookie });
  if (key) headers.set("authorization", `Bearer ${key}`);
  return verify(new NextRequest(`${origin}/api/ingress/${id}`, { headers }), {
    params: Promise.resolve({ sourceId: id }),
  });
}

test("loopback origins work with Next's normalized URL and reject foreign ports", () => {
  const request = new NextRequest("http://localhost:3461/api/demo/session", {
    method: "POST",
    headers: {
      ...demoHeaders,
      origin: "http://127.0.0.1:3461",
      host: "127.0.0.1:3461",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isDemoMutation(request), true);
  request.headers.set("origin", "http://127.0.0.1:3462");
  assert.equal(isDemoMutation(request), false);
  request.headers.set("origin", "http://127.0.0.1:3461");
  request.headers.set("sec-fetch-site", "cross-site");
  assert.equal(isDemoMutation(request), false);
});

const skip = process.env.TEST_DATABASE_URL ? false : "Set TEST_DATABASE_URL to run the PostgreSQL checks";

test("demo credentials in PostgreSQL", { skip }, async (t) => {
  const schema = `auth_test_${randomUUID().replaceAll("-", "")}`;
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

  await t.test("a routing failure leaves no session or cookie behind", async () => {
    await db.query("ALTER TABLE subscriptions ADD CHECK (false)");
    const response = await open(demoRequest());
    assert.equal(response.status, 503);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.equal((await db.query("SELECT id FROM demo_sessions")).rowCount, 0);
    await db.query("ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_check");
  });

  const [a, b] = await Promise.all([start(), start()]);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.cookie, b.cookie);

  await t.test("reopening a demo preserves its routes and ignores caller supplied IDs", async () => {
    const response = await open(demoRequest(a.cookie));
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.equal((await response.json()).source.id, a.id);
    const request = new NextRequest(`${origin}/api/demo/session?sourceId=${a.id}`, {
      headers: { cookie: b.cookie },
    });
    const own = await read(request);
    assert.equal((await own.json()).source.id, b.id);
    assert.equal((await db.query("SELECT * FROM subscriptions")).rowCount, 4);
  });

  await t.test("foreign origins and missing browser credentials cannot change a source", async () => {
    const cross = demoRequest(a.cookie);
    cross.headers.set("origin", "https://elsewhere.test");
    assert.equal((await open(cross)).status, 403);
    assert.equal((await issue(cross, { params: Promise.resolve({ sourceId: a.id }) })).status, 403);
    const form = demoRequest(a.cookie);
    form.headers.delete("x-aplogs-demo");
    assert.equal((await open(form)).status, 403);
    assert.equal((await keyRequest("", a.id)).status, 401);
    assert.equal((await keyRequest(b.cookie, a.id)).status, 404);
    assert.equal((await keyRequest(b.cookie, randomUUID())).status, 404);
    assert.equal((await keyRequest(b.cookie, "invalid")).status, 404);
  });

  const issued = await keyRequest(a.cookie, a.id);
  assert.equal(issued.status, 200);
  assert.match(issued.headers.get("cache-control") ?? "", /no-store/);
  const { key } = await issued.json();

  await t.test("bearer authentication is bound to the source and any supplied session", async () => {
    assert.equal((await probe(a.id, key)).status, 200);
    assert.equal((await probe(a.id, key, a.cookie)).status, 200);
    for (const response of [
      await probe(a.id),
      await probe(a.id, undefined, a.cookie),
      await probe(a.id, key, b.cookie),
      await probe(b.id, key),
      await probe("invalid", key),
      await probe(a.id, `${key}extra`),
      await probe(a.id, a.cookie.split("=")[1]),
    ]) {
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("www-authenticate"), "Bearer");
      assert.equal((await response.text()).includes(key), false);
    }
    assert.equal((await read(demoRequest(`${b.cookie.split("=")[0]}=${key}`))).status, 401);
    assert.equal((await keyRequest(b.cookie, a.id)).status, 404);
    assert.equal((await probe(a.id, key)).status, 200);
  });

  await t.test("only digests persist and session reads never reissue a key", async () => {
    const token = a.cookie.split("=")[1];
    const { rows } = await db.query(`
      SELECT d.token_hash, s.key_hash FROM sources s JOIN demo_sessions d ON d.id = s.session_id
      WHERE s.id = $1
    `, [a.id]);
    assert.deepEqual(rows[0].token_hash, createHash("sha256").update(token).digest());
    assert.deepEqual(rows[0].key_hash, createHash("sha256").update(key).digest());
    const response = await read(demoRequest(a.cookie));
    const body = await response.text();
    assert.equal(body.includes(token), false);
    assert.equal(body.includes(key), false);
    assert.equal(JSON.parse(body).source.hasKey, true);
  });

  await t.test("replacement invalidates the first key and expiry invalidates both credentials", async () => {
    const replacement = await keyRequest(a.cookie, a.id);
    const next = (await replacement.json()).key;
    assert.equal((await probe(a.id, key)).status, 401);
    assert.equal((await probe(a.id, next)).status, 200);
    await db.query(`
      UPDATE demo_sessions SET expires_at = now() - interval '1 second'
      WHERE id = (SELECT session_id FROM sources WHERE id = $1)
    `, [a.id]);
    assert.equal((await probe(a.id, next)).status, 401);
    assert.equal((await read(demoRequest(a.cookie))).status, 401);
    assert.equal((await keyRequest(a.cookie, a.id)).status, 401);
    const fresh = await open(demoRequest(a.cookie));
    assert.equal(fresh.status, 201);
    assert.notEqual((await fresh.json()).source.id, a.id);
    assert.equal((await read(demoRequest(b.cookie))).status, 200);
  });
});
