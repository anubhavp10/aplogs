import { transaction } from "../database.ts";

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

    const { rows: [item] } = await client.query(`
      WITH queued AS (
        UPDATE deliveries SET state = 'pending', generation = generation + 1, version = version + 1,
          next_attempt_at = statement_timestamp(), updated_at = statement_timestamp()
        WHERE session_id = $1 AND id = $2 AND state = 'failed' AND version = $3
        RETURNING session_id, destination_id, id, generation
      )
      INSERT INTO recovery_items (session_id, destination_id, run_id, delivery_id, selected_version, generation)
      SELECT session_id, destination_id, $4, id, $3, generation FROM queued
      RETURNING generation
    `, [session, deliveryId, version, run.id]);
    if (!item) throw new Error("Recovery could not queue the locked delivery");
    return { runId: run.id, generation: item.generation };
  });
}
