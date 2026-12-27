import { maskIdentifiers } from "../../../payload.ts";
import { DemoLimit } from "../../../../demo-limits.ts";
import type { NextRequest } from "next/server";
import { currentSession } from "../../../../auth.ts";
import { database } from "../../../../database.ts";
import { workerStatus } from "../../../../heartbeat.ts";
import { pageSize, states } from "../../../inbox-data.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

export async function GET(request: NextRequest) {
  try {
    const session = await currentSession(request);
    if (!session) return Response.json({ error: "Session required" }, { status: 401, headers });
    const params = request.nextUrl.searchParams;
    const state = params.get("state");
    const receiver = params.get("receiver");
    const search = params.get("q")?.trim() ?? "";
    const page = Number(params.get("page") ?? 1);
    if ((state !== null && !Object.hasOwn(states, state)) ||
        (receiver !== null && !["fulfillment", "audit_log"].includes(receiver)) ||
        search.length > 255 || search.includes("\0") || !Number.isSafeInteger(page) || page < 1 || page > 1000000) {
      return Response.json({ error: "Invalid inbox filter" }, { status: 400, headers });
    }

    // Summary and page share one snapshot so a completion cannot appear in two states on the same refresh.
    const { rows: [snapshot] } = await database().query(`
      WITH inbox AS MATERIALIZED (
        SELECT d.id, d.session_id, d.event_id, d.generation, d.state, d.updated_at, d.next_attempt_at,
               d.lease_expires_at, dest.receiver, e.order_id, e.source_event_id, e.received_at
        FROM deliveries d
        JOIN events e ON (e.session_id, e.id) = (d.session_id, d.event_id)
        JOIN destinations dest ON (dest.session_id, dest.id) = (d.session_id, d.destination_id)
        WHERE d.session_id = $1
      ), destinations_summary AS (
        SELECT dest.receiver,
          count(i.id)::int AS total,
          count(*) FILTER (WHERE i.state = 'failed')::int AS failed,
          count(*) FILTER (WHERE i.state = 'retrying')::int AS retrying,
          count(*) FILTER (WHERE i.state = 'pending')::int AS pending,
          count(*) FILTER (WHERE i.state = 'in_flight')::int AS "inFlight",
          count(*) FILTER (WHERE i.state = 'acknowledged')::int AS acknowledged,
          count(DISTINCT i.order_id) FILTER (WHERE i.state IN ('failed','retrying'))::int AS orders,
          count(*) FILTER (WHERE i.state IN ('failed','retrying') AND i.order_id IS NULL)::int AS "withoutOrder",
          min(i.next_attempt_at) FILTER (WHERE i.state = 'retrying') AS "nextRetry"
        FROM destinations dest LEFT JOIN inbox i ON i.receiver = dest.receiver
        WHERE dest.session_id = $1 GROUP BY dest.receiver
        ORDER BY failed DESC, retrying DESC, pending DESC, "inFlight" DESC, dest.receiver DESC
      ), matches AS (
        SELECT *, CASE state WHEN 'failed' THEN 1 WHEN 'retrying' THEN 2 WHEN 'in_flight' THEN 3
                             WHEN 'pending' THEN 4 ELSE 5 END AS priority
        FROM inbox
        WHERE ($2::text IS NULL OR receiver = $2) AND ($3::text IS NULL OR state = $3)
          AND ($4 = '' OR strpos(lower(order_id), lower($4)) > 0 OR strpos(lower(source_event_id), lower($4)) > 0)
      ), selected AS (
        SELECT * FROM matches
        ORDER BY priority, next_attempt_at, updated_at DESC, id
        LIMIT $5 OFFSET $6
      ), results AS (
        SELECT i.id, i.event_id AS "receiptId", i.priority, i.receiver, i.state, i.order_id AS "orderId", i.source_event_id AS "eventId",
               i.received_at AS "receivedAt", i.updated_at AS "updatedAt", i.next_attempt_at AS "nextAttemptAt",
               i.lease_expires_at AS "leaseExpiresAt", a.attempt_number AS attempt, a.outcome,
               a.http_status AS status, a.error_code AS error, a.duration_ms AS "durationMs",
               sibling.receiver AS "otherReceiver", sibling.state AS "otherState"
        FROM selected i
        LEFT JOIN LATERAL (
          SELECT attempt_number, outcome, http_status, error_code, duration_ms
          FROM attempts WHERE (session_id, delivery_id, generation) = (i.session_id, i.id, i.generation)
          ORDER BY attempt_number DESC LIMIT 1
        ) a ON true
        LEFT JOIN inbox sibling ON sibling.event_id = i.event_id AND sibling.id <> i.id
      )
      SELECT statement_timestamp() AS now,
             (SELECT checked_in_at FROM worker_heartbeat WHERE singleton) AS heartbeat,
             (SELECT json_agg(s) FROM destinations_summary s) AS destinations,
             (SELECT count(*)::int FROM matches) AS total,
             (SELECT json_agg(to_jsonb(r) - 'priority' ORDER BY r.priority, r."nextAttemptAt", r."updatedAt" DESC, r.id)
                FROM results r) AS deliveries
    `, [session, receiver, state, search, pageSize, (page - 1) * pageSize]);
    const { now, heartbeat, destinations, total, deliveries } = snapshot;
    const worker = workerStatus(heartbeat ? now.getTime() - heartbeat.getTime() : null);
    deliveries?.forEach(maskIdentifiers);
    return Response.json({ now, worker, heartbeat, destinations: destinations ?? [], total, deliveries: deliveries ?? [] }, { headers });
  } catch (cause) {
    if (cause instanceof DemoLimit) return cause.response();
    return Response.json({ error: "Inbox unavailable" }, { status: 503, headers });
  }
}
