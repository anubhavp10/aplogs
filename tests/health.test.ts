import assert from "node:assert/strict";
import test from "node:test";
import { GET } from "../src/app/api/health/route.ts";
import { workerStatus } from "../src/heartbeat.ts";

test("health identifies the web process independently of the worker", async () => {
  const response = GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { service: "aplogs-web", status: "ok" });
});

test("worker health expires after three missed check-ins", () => {
  const interval = Number(process.env.WORKER_HEARTBEAT_MS ?? 10_000);
  assert.equal(workerStatus(null), "starting");
  assert.equal(workerStatus(interval * 3 - 1), "ok");
  assert.equal(workerStatus(interval * 3), "stale");
});
