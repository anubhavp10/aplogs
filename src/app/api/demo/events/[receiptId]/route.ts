import { DemoLimit } from "../../../../../demo-limits.ts";
import type { NextRequest } from "next/server";
import { currentSession } from "../../../../../auth.ts";
import { database } from "../../../../../database.ts";
import { workerStatus } from "../../../../../heartbeat.ts";
import { maskCredentials, maskIdentifiers, maskPayload, maskPreview } from "../../../../payload.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const missing = () => Response.json({ error: "Event unavailable" }, { status: 404, headers });

export async function GET(request: NextRequest, context: RouteContext<"/api/demo/events/[receiptId]">) {
  try {
    const session = await currentSession(request);
    if (!session) return Response.json({ error: "Session required" }, { status: 401, headers });
    const { receiptId } = await context.params;
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(receiptId)) return missing();

    // Routing can change after ingress. The deliveries tell us where this event actually went.
    const { rows: [event] } = await database().query(`
      SELECT e.id AS "receiptId", e.source_event_id AS "eventId", e.order_id AS "orderId",
             e.received_at AS "receivedAt", s.name AS source, e.safe_headers AS headers,
             octet_length(e.body) AS bytes, convert_from(e.body, 'UTF8') AS body,
             statement_timestamp() AS now, (SELECT checked_in_at FROM worker_heartbeat WHERE singleton) AS heartbeat,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'id', d.id, 'version', d.version::text,
                 'receiver', dest.receiver, 'state', d.state, 'generation', d.generation,
                 'runId', (
                   SELECT i.run_id FROM recovery_items i WHERE (i.session_id, i.delivery_id, i.generation) =
                       (d.session_id, d.id, d.generation)
                 ),
                 'nextAttemptAt', d.next_attempt_at, 'leaseExpiresAt', d.lease_expires_at,
                 'fulfillment', (
                   SELECT json_build_object('id', f.id, 'createdAt', f.created_at)
                   FROM demo_fulfillments f WHERE (f.session_id, f.delivery_id) = (d.session_id, d.id)
                 ),
                 'attempts', COALESCE((
                   SELECT json_agg(json_build_object(
                     'generation', a.generation, 'number', a.attempt_number, 'startedAt', a.started_at,
                     'finishedAt', a.finished_at, 'outcome', a.outcome, 'status', a.http_status,
                     'fulfillmentAction', r.action, 'durationMs', a.duration_ms, 'error', a.error_code,
                     'preview', a.response_preview, 'nextAttemptAt', a.next_attempt_at
                   ) ORDER BY a.generation DESC, a.attempt_number DESC)
                   FROM attempts a
                   LEFT JOIN demo_fulfillment_receipts r
                     USING (session_id, delivery_id, generation, attempt_number)
                   WHERE (a.session_id, a.delivery_id) = (d.session_id, d.id)
                 ), '[]')
               ) ORDER BY dest.receiver DESC)
               FROM deliveries d
               JOIN destinations dest ON (dest.session_id, dest.id) = (d.session_id, d.destination_id)
               WHERE (d.session_id, d.event_id) = (e.session_id, e.id)
             ), '[]') AS destinations
      FROM events e JOIN sources s ON (s.session_id, s.id) = (e.session_id, e.source_id)
      WHERE e.session_id = $1 AND e.id = $2
    `, [session, receiptId]);
    if (!event) return missing();
    const { heartbeat, now, body, ...details } = event;
    maskIdentifiers(details);
    for (const key of Object.keys(details.headers)) details.headers[key] = maskCredentials(details.headers[key]);
    for (const destination of details.destinations) {
      for (const attempt of destination.attempts) {
        if (attempt.preview) attempt.preview = maskPreview(attempt.preview);
      }
    }
    const payload = maskPayload(body);
    const worker = workerStatus(heartbeat ? now.getTime() - heartbeat.getTime() : null);
    return Response.json({ ...details, now, worker, payload, redacted: payload !== body }, { headers });
  } catch (cause) {
    if (cause instanceof DemoLimit) return cause.response();
    return Response.json({ error: "Event detail unavailable" }, { status: 503, headers });
  }
}
