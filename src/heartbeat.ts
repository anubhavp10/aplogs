export const heartbeatMs = Number(process.env.WORKER_HEARTBEAT_MS ?? 10_000);
if (!Number.isInteger(heartbeatMs) || heartbeatMs < 1000 || heartbeatMs > 2_147_483_647) {
  throw new Error("WORKER_HEARTBEAT_MS must be an integer from 1000 to 2147483647");
}

export function workerStatus(ageMs: number | null) {
  if (ageMs === null) return "starting";
  return ageMs < heartbeatMs * 3 ? "ok" : "stale";
}
