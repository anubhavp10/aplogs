import { database } from "../../../database.ts";
import { workerStatus } from "../../../heartbeat.ts";

export const dynamic = "force-dynamic";

export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    const { rows } = await database().query(`
      SELECT checked_in_at, EXTRACT(EPOCH FROM (clock_timestamp() - checked_in_at)) * 1000 AS age_ms
      FROM worker_heartbeat WHERE singleton
    `);
    const last = rows[0];
    const worker = workerStatus(last ? Number(last.age_ms) : null);
    return Response.json(
      { database: "ok", worker, lastHeartbeat: last?.checked_in_at ?? null },
      { headers, status: worker === "ok" ? 200 : 503 },
    );
  } catch (error) {
    const starting = error instanceof Error && "code" in error && error.code === "42P01";
    return Response.json(
      { database: starting ? "ok" : "unavailable", worker: starting ? "starting" : "unknown" },
      { headers, status: 503 },
    );
  }
}
