import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { migrate } from "../src/db/migrate.ts";

async function startServer(t: TestContext, url: URL) {
  const cli = createRequire(import.meta.url).resolve("next/dist/bin/next");
  const server = spawn(process.execPath, [cli, "start", "-H", "127.0.0.1", "-p", "0"], {
    env: { ...process.env, NODE_ENV: "production", DATABASE_URL: url.href, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
  });

  let origin = "";
  for await (const line of createInterface({ input: server.stdout })) {
    const address = line.match(/http:\/\/127\.0\.0\.1:\d+/);
    if (address) origin = address[0];
    if (origin && line.includes("Ready")) return origin;
  }
  throw new Error("Next.js exited before the HTTP test started");
}

export async function httpFixture(t: TestContext) {
  assert(process.env.TEST_DATABASE_URL, "Set TEST_DATABASE_URL to a separate PostgreSQL test database");
  const url = new URL(process.env.TEST_DATABASE_URL);
  const schema = `aplogs_http_${randomUUID().replaceAll("-", "")}`;
  url.searchParams.set("options", `-c search_path=${schema}`);
  const db = new Pool({ connectionString: url.href });
  await db.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    try {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await db.end();
    }
  });
  assert.equal((await db.query("SELECT current_schema() AS name")).rows[0].name, schema);
  await migrate(db);
  const origin = await startServer(t, url);
  const { rows: [server] } = await db.query("SHOW server_version");
  t.diagnostic(`PostgreSQL ${server.server_version} with Node ${process.version} on loopback`);
  return { origin, db, url };
}

export async function sender(origin: string) {
  const headers = { origin, "x-aplogs-demo": "1" };
  const response = await fetch(`${origin}/api/demo/session`, { method: "POST", headers });
  assert.equal(response.status, 201);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert(cookie);
  const { source } = await response.json();
  const issued = await fetch(`${origin}/api/demo/sources/${source.id}/key`, {
    method: "POST", headers: { ...headers, cookie },
  });
  assert.equal(issued.status, 200);
  const { key } = await issued.json();
  const authorization = `Bearer ${key}`;
  const url = `${origin}/api/ingress/${source.id}`;

  async function send(id: string, body: string) {
    const start = performance.now();
    const result = await fetch(url, {
      method: "POST", body,
      headers: { authorization, "content-type": "application/json", "x-event-id": id },
    });
    const data = await result.json();
    const ms = performance.now() - start;
    const location = result.headers.get("location");
    if (result.ok) {
      assert.equal(data.sourceId, source.id);
      assert.equal(data.eventId, id);
      assert.equal(location, `/api/ingress/${source.id}/receipts/${data.receiptId}`);
    } else {
      assert.equal(location, null);
      assert.equal(data.receiptId, undefined);
    }
    return { status: result.status, data, ms };
  }

  async function lookup(id: string) {
    const result = await fetch(`${url}/receipts/${id}`, { headers: { authorization } });
    assert.equal(result.status, 200);
    return result.json();
  }
  return { sourceId: source.id, cookie, send, lookup };
}
