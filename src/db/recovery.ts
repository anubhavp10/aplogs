import type { PoolClient } from "pg";
import { database, transaction } from "../database.ts";
import type { Receiver } from "../app/receiver-controls.tsx";

export const batchLimit = 1000;

async function queueFailures(client: PoolClient, session: string, destination: string, runId: string,
  versions: Record<string, string>) {
  const { rows } = await client.query<{ id: string; generation: number }>(`
    WITH eligible AS MATERIALIZED (
      SELECT d.id, d.version
      FROM jsonb_each_text($4::jsonb) selected
      JOIN deliveries d ON d.id = selected.key::uuid AND d.version = selected.value::bigint
      WHERE d.session_id = $1 AND d.destination_id = $2 AND d.state = 'failed'
      ORDER BY d.id FOR UPDATE OF d
    ), queued AS (
      UPDATE deliveries d SET state = 'pending', generation = d.generation + 1, version = d.version + 1,
        next_attempt_at = statement_timestamp(), updated_at = statement_timestamp()
      FROM eligible e WHERE d.session_id = $1 AND d.destination_id = $2 AND d.id = e.id
        AND d.state = 'failed' AND d.version = e.version
      RETURNING d.session_id, d.destination_id, d.id, e.version, d.generation
    )
    INSERT INTO recovery_items (session_id, destination_id, run_id, delivery_id, selected_version, generation)
    SELECT session_id, destination_id, $3, id, version, generation FROM queued
    RETURNING delivery_id AS id, generation
  `, [session, destination, runId, versions]);
  return rows;
}

export async function recoverDelivery(session: string, deliveryId: string, version: string, key: string) {
  return transaction(async client => {
    const { rows: [delivery] } = await client.query(`
      SELECT destination_id, state, version
      FROM deliveries WHERE session_id = $1 AND id = $2 FOR UPDATE
    `, [session, deliveryId]);
    if (!delivery) return "missing";

    // Check for a lost confirmation reply even if the worker already finished that run.
    const { rows: [prior] } = await client.query(`
      SELECT r.id, i.generation, i.delivery_id, i.selected_version
      FROM recovery_runs r
      JOIN recovery_items i ON (i.session_id, i.destination_id, i.run_id) = (r.session_id, r.destination_id, r.id)
      WHERE r.session_id = $1 AND r.idempotency_key = $2
    `, [session, key]);
    if (prior) {
      if (prior.delivery_id !== deliveryId || prior.selected_version !== version) return "conflict";
      return { runId: prior.id, generation: prior.generation };
    }
    if (delivery.state !== "failed" || delivery.version !== version) return "conflict";

    const { rows: [run] } = await client.query(`
      INSERT INTO recovery_runs (session_id, destination_id, idempotency_key)
      VALUES ($1, $2, $3) ON CONFLICT (session_id, idempotency_key) DO NOTHING
      RETURNING id
    `, [session, delivery.destination_id, key]);
    if (!run) return "conflict";

    const [item] = await queueFailures(client, session, delivery.destination_id, run.id, { [deliveryId]: version });
    if (!item) throw new Error("Recovery could not queue the locked delivery");
    return { runId: run.id, generation: item.generation };
  });
}

export async function previewRecovery(session: string, receiver: Receiver) {
  const { rows: [snapshot] } = await database().query(`
    WITH expired AS (
      DELETE FROM recovery_previews
      WHERE session_id = $1 AND run_id IS NULL AND expires_at <= statement_timestamp()
    ), failures AS MATERIALIZED (
      SELECT d.id, d.destination_id, dest.mode, d.version::text AS version, d.updated_at,
             e.source_event_id AS "eventId", e.order_id AS "orderId",
             count(*) OVER ()::int AS total
      FROM deliveries d
      JOIN destinations dest ON (dest.session_id, dest.id) = (d.session_id, d.destination_id)
      JOIN events e ON (e.session_id, e.id) = (d.session_id, d.event_id)
      WHERE d.session_id = $1 AND dest.receiver = $2 AND d.state = 'failed'
      ORDER BY d.updated_at DESC, d.id LIMIT $3
    ), saved AS (
      INSERT INTO recovery_previews (session_id, destination_id, versions)
      SELECT $1, destination_id, jsonb_object_agg(id, version)
      FROM failures GROUP BY destination_id RETURNING id, expires_at
    )
    SELECT saved.id, saved.expires_at AS "expiresAt", f.mode, f.total,
      json_agg(json_build_object(
        'id', f.id, 'eventId', f."eventId", 'orderId', f."orderId",
        'failedAt', f.updated_at, 'status', a.http_status, 'error', a.error_code,
        'outcome', a.outcome, 'uncertain', COALESCE(a.uncertain, false)
      ) ORDER BY f.updated_at DESC, f.id) AS items
    FROM saved CROSS JOIN failures f
    LEFT JOIN LATERAL (
      SELECT http_status, error_code, outcome, bool_or(outcome = 'unknown') OVER () AS uncertain
      FROM attempts WHERE session_id = $1 AND delivery_id = f.id
      ORDER BY generation DESC, attempt_number DESC LIMIT 1
    ) a ON true
    GROUP BY saved.id, saved.expires_at, f.mode, f.total
  `, [session, receiver, batchLimit]);
  return snapshot ? { ...snapshot, receiver } : { receiver, total: 0, items: [] };
}

function receipt(runId: string, selected: string[], queued: { id: string }[]) {
  const accepted = new Set(queued.map(item => item.id));
  const skippedIds = selected.filter(id => !accepted.has(id));
  return { runId, queued: accepted.size, skipped: skippedIds.length, skippedIds };
}

export async function confirmRecovery(session: string, receiver: Receiver, previewId: string, ids: string[]) {
  return transaction(async client => {
    // The preview lock makes concurrent submissions observe the first committed selection and result.
    const { rows: [preview] } = await client.query(`
      SELECT p.destination_id, p.versions, p.run_id, p.confirmed_ids,
             p.expires_at <= clock_timestamp() AS expired
      FROM recovery_previews p
      JOIN destinations dest ON (dest.session_id, dest.id) = (p.session_id, p.destination_id)
      WHERE p.session_id = $1 AND p.id = $2 AND dest.receiver = $3
      FOR UPDATE OF p
    `, [session, previewId, receiver]);
    if (!preview) return "missing";
    const selected = ids.toSorted();
    if (preview.run_id) {
      if (selected.join() !== preview.confirmed_ids.join()) return "conflict";
      const { rows } = await client.query<{ id: string }>(`
        SELECT delivery_id AS id FROM recovery_items
        WHERE (session_id, destination_id, run_id) = ($1, $2, $3)
      `, [session, preview.destination_id, preview.run_id]);
      return receipt(preview.run_id, selected, rows);
    }
    if (preview.expired) return "expired";
    if (selected.some(id => !Object.hasOwn(preview.versions, id))) return "conflict";

    const versions = Object.fromEntries(selected.map(id => [id, preview.versions[id]]));
    const { rows: [run] } = await client.query(`
      INSERT INTO recovery_runs (session_id, destination_id, idempotency_key)
      VALUES ($1, $2, gen_random_uuid()) RETURNING id
    `, [session, preview.destination_id]);
    const queued = await queueFailures(client, session, preview.destination_id, run.id, versions);
    if (!queued.length) {
      await client.query("DELETE FROM recovery_runs WHERE session_id = $1 AND destination_id = $2 AND id = $3",
        [session, preview.destination_id, run.id]);
      return "stale";
    }
    await client.query(`
      UPDATE recovery_previews SET run_id = $3, confirmed_ids = $4
      WHERE session_id = $1 AND id = $2
    `, [session, previewId, run.id, selected]);
    return receipt(run.id, selected, queued);
  });
}
