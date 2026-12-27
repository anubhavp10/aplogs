import { maskIdentifiers } from "../../../payload.ts";
import { DemoLimit } from "../../../../demo-limits.ts";
import type { NextRequest } from "next/server";
import { currentSession } from "../../../../auth.ts";
import { database } from "../../../../database.ts";
import { workerStatus } from "../../../../heartbeat.ts";
import { pageSize } from "../../../inbox-data.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const unavailable = () => Response.json({ error: "Report unavailable" }, { status: 404, headers });

export async function GET(request: NextRequest) {
  try {
    const session = await currentSession(request);
    if (!session) return Response.json({ error: "Session required" }, { status: 401, headers });
    const params = request.nextUrl.searchParams;
    const run = params.get("run");
    const page = Number(params.get("page") ?? 1);
    if (run !== null && !uuid.test(run)) return unavailable();
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 || (run && page !== 1)) {
      return Response.json({ error: "Invalid page" }, { status: 400, headers });
    }

    // Read scope and progress in one snapshot so a worker completion cannot split the totals and rows.
    const { rows: [view] } = await database().query(`
      WITH matching AS MATERIALIZED (
        SELECT r.session_id, r.destination_id, r.id, r.created_at, dest.receiver
        FROM recovery_runs r JOIN destinations dest ON (dest.session_id, dest.id) = (r.session_id, r.destination_id)
        WHERE r.session_id = $1 AND ($2::uuid IS NULL OR r.id = $2)
      ), recent AS (
        SELECT m.*, p.confirmed_ids, p.id IS NOT NULL AS bulk
        FROM (SELECT * FROM matching ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4) m
        LEFT JOIN recovery_previews p ON (p.session_id, p.destination_id, p.run_id) =
                                         (m.session_id, m.destination_id, m.id)
      ), selection AS (
        SELECT r.session_id, r.destination_id, r.id, i.delivery_id, i.generation, i.result, i.finished_at
        FROM recent r JOIN recovery_items i ON (i.session_id, i.destination_id, i.run_id) =
                                               (r.session_id, r.destination_id, r.id)
        UNION ALL
        SELECT r.session_id, r.destination_id, r.id, s.delivery_id, NULL, NULL, NULL
        FROM recent r CROSS JOIN LATERAL unnest(r.confirmed_ids) s(delivery_id)
        WHERE NOT EXISTS (
          SELECT 1 FROM recovery_items i WHERE (i.session_id, i.destination_id, i.run_id, i.delivery_id) =
            (r.session_id, r.destination_id, r.id, s.delivery_id)
        )
      ), scoped AS MATERIALIZED (
        SELECT s.*, e.id AS receipt, e.order_id, e.source_event_id,
               COALESCE(s.result, CASE WHEN s.generation IS NULL THEN 'skipped'
                                       WHEN d.generation = s.generation THEN d.state END) AS state,
               CASE WHEN s.result IS NULL AND d.generation = s.generation THEN d.next_attempt_at END AS due
        FROM selection s
        JOIN deliveries d ON (d.session_id, d.destination_id, d.id) = (s.session_id, s.destination_id, s.delivery_id)
        JOIN events e ON (e.session_id, e.id) = (d.session_id, d.event_id)
      ), summaries AS (
        SELECT session_id, destination_id, id, count(*)::int AS selected,
          count(generation)::int AS queued,
          count(*) FILTER (WHERE result = 'acknowledged')::int AS acknowledged,
          count(*) FILTER (WHERE result = 'failed')::int AS failed,
          count(DISTINCT order_id) FILTER (WHERE generation IS NOT NULL)::int AS orders,
          count(*) FILTER (WHERE generation IS NOT NULL AND order_id IS NULL)::int AS "withoutOrder",
          CASE WHEN count(result) = count(generation) THEN max(finished_at) END AS "finishedAt"
        FROM scoped GROUP BY session_id, destination_id, id
      ), reports AS (
        SELECT r.receiver, r.bulk, r.created_at AS "createdAt", r.id AS "runId",
               s.selected, s.queued, s.acknowledged, s.failed, s.orders, s."withoutOrder", s."finishedAt"
        FROM recent r JOIN summaries s USING (session_id, destination_id, id)
      )
      SELECT statement_timestamp() AS now, (SELECT checked_in_at FROM worker_heartbeat WHERE singleton) AS heartbeat,
        (SELECT count(*)::int FROM matching) AS total,
        (SELECT json_agg(r ORDER BY r."createdAt" DESC, r."runId" DESC) FROM reports r) AS reports,
        CASE WHEN $2 IS NOT NULL THEN (
          SELECT json_agg(json_build_object(
            'id', s.delivery_id, 'receiptId', s.receipt, 'orderId', s.order_id, 'eventId', s.source_event_id,
            'generation', s.generation, 'state', s.state, 'nextAttemptAt', s.due, 'finishedAt', s.finished_at,
            'attempts', COALESCE(a.history, '[]'), 'uncertain', COALESCE(a.uncertain, false),
            'previous', a.previous
          ) ORDER BY s.order_id NULLS LAST, s.source_event_id, s.delivery_id)
          FROM scoped s
          LEFT JOIN LATERAL (
            SELECT json_agg(json_build_object(
              'number', a.attempt_number, 'startedAt', a.started_at, 'outcome', a.outcome,
              'status', a.http_status, 'error', a.error_code, 'durationMs', a.duration_ms
            ) ORDER BY a.attempt_number) FILTER (WHERE a.generation = s.generation) AS history,
            bool_or(a.outcome = 'unknown') AS uncertain,
            (array_agg(json_build_object(
              'number', a.attempt_number, 'generation', a.generation, 'outcome', a.outcome,
              'status', a.http_status, 'error', a.error_code
            ) ORDER BY a.attempt_number DESC) FILTER (WHERE a.generation = s.generation - 1))[1] AS previous
            FROM attempts a WHERE (a.session_id, a.delivery_id) = (s.session_id, s.delivery_id)
              AND a.generation <= s.generation
          ) a ON true
        ) END AS items
    `, [session, run, run ? 1 : pageSize, (page - 1) * pageSize]);
    if (run && !view.reports) return unavailable();
    const { now, heartbeat, total, reports, items } = view;
    const worker = workerStatus(heartbeat ? now.getTime() - heartbeat.getTime() : null);
    items?.forEach(maskIdentifiers);
    return Response.json({ now, worker, total, reports: reports ?? [], ...(run && { items }) }, { headers });
  } catch (cause) {
    if (cause instanceof DemoLimit) return cause.response();
    return Response.json({ error: "Reports unavailable" }, { status: 503, headers });
  }
}
