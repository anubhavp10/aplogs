import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import test from "node:test";
import { requestExample, type Submission, samples, sendSamples } from "../src/app/demo-ingress.ts";
import { httpFixture } from "./http-fixture.ts";

test("demo lab against production HTTP ingress and PostgreSQL", { timeout: 60000 }, async (t) => {
  const { origin, db } = await httpFixture(t);
  const headers = { origin, "x-aplogs-demo": "1" };
  const open = await fetch(`${origin}/api/demo/session`, { method: "POST", headers });
  assert.equal(open.status, 201);
  const cookie = open.headers.get("set-cookie")?.split(";")[0];
  assert(cookie);
  const { source } = await open.json();
  const url = `${origin}/api/ingress/${source.id}`;
  const session = { ...headers, cookie };
  const request = { method: "POST", body: "{}", headers: { ...session, "content-type": "application/json", "x-event-id": "denied" } };

  await t.test("lab access requires this source, a live session and the demo header", async () => {
    const other = await fetch(`${origin}/api/demo/session`, { method: "POST", headers });
    const otherCookie = other.headers.get("set-cookie")?.split(";")[0];
    assert(otherCookie);
    const invalid: Record<string, string>[] = [
      { cookie: otherCookie }, { cookie: "" }, { origin: "https://another.example" },
      { "sec-fetch-site": "cross-site" }, { "x-aplogs-demo": "0" }, { authorization: "Bearer invalid" },
    ];
    for (const changes of invalid) {
      const response = await fetch(url, { ...request, headers: { ...request.headers, ...changes } });
      assert.equal(response.status, 401);
    }
    assert.equal((await fetch(url, { headers: session })).status, 401);
    assert.equal((await db.query("SELECT id FROM events")).rowCount, 0);
  });

  const http = globalThis.fetch;
  const single = samples(1);
  const batch = samples(100);
  const results = new Map<string, Submission>();
  await t.test("the button sender submits one sample and 100 individual events", async (t) => {
    let active = 0;
    let peak = 0;
    let requests = 0;
    // Node has no browser cookie jar. Supply the session that the browser sends automatically.
    t.mock.method(globalThis, "fetch", async (target: string, options: RequestInit) => {
      assert.equal(target, url);
      assert.equal(options.method, "POST");
      requests++;
      peak = Math.max(++active, peak);
      try {
        return await http(target, { ...options, headers: { ...options.headers, cookie, origin } });
      } finally {
        active--;
      }
    });
    for (const events of [single, batch]) {
      const start = performance.now();
      const rows: Submission[] = [];
      await sendSamples(url, source.id, events, row => rows.push(row));
      const ms = performance.now() - start;
      assert.equal(rows.length, events.length);
      const accepted = rows.filter(r => r.status === 202 && r.receiptId && r.deliveries === 2);
      t.diagnostic(`${accepted.length}/${events.length} HTTP 202 in ${ms.toFixed(1)} ms, ${peak} peak requests`);
      assert.equal(accepted.length, events.length);
      assert(ms < 10000);
      for (const row of rows) results.set(row.eventId, row);
    }
    assert.equal(peak, 6);
    assert.equal(requests, 101);
    assert.equal(results.size, 101);
    const { rows } = await db.query(`
      SELECT e.id, e.source_event_id, e.order_id, e.body, e.safe_headers, count(d.id)::int AS deliveries
      FROM events e LEFT JOIN deliveries d ON (d.session_id,d.event_id) = (e.session_id,e.id)
      WHERE e.source_id = $1 GROUP BY e.session_id, e.id
    `, [source.id]);
    assert.equal(rows.length, 101);
    assert.equal(new Set(rows.map(r => r.order_id)).size, 101);
    for (const row of rows) {
      const expected = results.get(row.source_event_id);
      assert(expected);
      assert.equal(row.id, expected.receiptId);
      assert.equal(row.order_id, expected.orderId);
      assert(row.body.equals(Buffer.from(expected.body)));
      assert.equal(row.deliveries, 2);
      assert.equal(row.safe_headers.cookie, undefined);
    }
    t.diagnostic("101 unique orders, all receipt IDs and bytes matched, 202 delivery rows");
  });

  await t.test("a lost reply can be retried without duplicating either delivery", async (t) => {
    let loseReply = true;
    t.mock.method(globalThis, "fetch", async (target: string, options: RequestInit) => {
      const response = await http(target, { ...options, headers: { ...options.headers, cookie, origin } });
      if (loseReply) {
        loseReply = false;
        await response.body?.cancel();
        throw new Error("Reply lost after commit");
      }
      return response;
    });
    const partial: Submission[] = [];
    await sendSamples(url, source.id, batch.slice(0, 2), row => partial.push(row));
    const missing = partial.filter(row => !row.receiptId);
    assert.equal(missing.length, 1);
    assert.equal(missing[0].status, 0);
    assert.equal(partial.filter(row => row.receiptId).length, 1);
    const retried: Submission[] = [];
    await sendSamples(url, source.id, missing, row => retried.push(row));
    assert.equal(retried[0].status, 200);
    assert.equal(retried[0].receiptId, results.get(missing[0].eventId)?.receiptId);
    assert.equal((await db.query("SELECT id FROM events")).rowCount, 101);
    assert.equal((await db.query("SELECT id FROM deliveries")).rowCount, 202);
  });

  const shell = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
  await t.test("the copyable Bash command works independently and replays safely", {
    skip: !existsSync(shell) && "Requires Bash with curl",
  }, async (t) => {
    const response = await http(`${origin}/api/demo/sources/${source.id}/key`, { method: "POST", headers: session });
    assert.equal(response.status, 200);
    const { key } = await response.json();
    const event = samples(1)[0];
    const command = requestExample(url, event);
    assert(!command.includes(key));
    async function run() {
      const child = spawn(shell, ["--noprofile", "--norc", "-s"], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: "test", APLOGS_KEY: key },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const output: Buffer[] = [];
      child.stdout.on("data", data => output.push(data));
      const finished = once(child, "close");
      child.stdin.end(`${command}\n`);
      assert.equal((await finished)[0], 0);
      return JSON.parse(Buffer.concat(output).toString());
    }
    const first = await run();
    assert.equal(first.eventId, event.eventId);
    assert.equal(first.deliveries.length, 2);
    assert.deepEqual(await run(), first);
    assert.equal((await db.query("SELECT id FROM events")).rowCount, 102);
    assert.equal((await db.query("SELECT id FROM deliveries")).rowCount, 204);
    t.diagnostic("Two cURL calls returned the same receipt, one extra event and two delivery rows");
  });

  await t.test("an expired lab cannot submit with the original cookie", async () => {
    await db.query(`
      UPDATE demo_sessions SET expires_at = clock_timestamp()
      WHERE id IN (SELECT session_id FROM sources WHERE id = $1)
    `, [source.id]);
    assert.equal((await http(url, request)).status, 401);
  });
});
