import { transaction } from "../database.ts";

export async function fulfill(token: string, deliveryId: string | null) {
  return transaction(async client => {
    const { rows: [attempt] } = await client.query(`
      SELECT d.session_id, d.id, a.generation, a.attempt_number
      FROM deliveries d
      JOIN attempts a ON (a.session_id, a.delivery_id, a.lease_token) = (d.session_id, d.id, d.lease_token)
      JOIN destinations dest ON (dest.session_id, dest.id) = (d.session_id, d.destination_id)
      JOIN demo_sessions s ON s.id = d.session_id
      WHERE d.lease_token = $1 AND d.id::text = $2 AND dest.receiver = 'fulfillment'
        AND d.state = 'in_flight' AND a.finished_at IS NULL
        AND d.lease_expires_at > clock_timestamp() AND s.expires_at > clock_timestamp()
      FOR UPDATE OF d
    `, [token, deliveryId]);
    if (!attempt) return null;

    const key = [attempt.session_id, attempt.id];
    const inserted = await client.query(`
      INSERT INTO demo_fulfillments (session_id, delivery_id) VALUES ($1, $2)
      ON CONFLICT (session_id, delivery_id) DO NOTHING RETURNING id
    `, key);
    const { rows: [record] } = inserted.rowCount ? inserted : await client.query(`
      SELECT id FROM demo_fulfillments WHERE session_id = $1 AND delivery_id = $2
    `, key);

    // Concurrent copies of the first request should all lose their reply.
    const identity = [...key, attempt.generation, attempt.attempt_number];
    await client.query(`
      INSERT INTO demo_fulfillment_receipts (session_id, delivery_id, generation, attempt_number, action)
      VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING
    `, [...identity, inserted.rowCount ? "created" : "reused"]);
    const { rows: [receipt] } = await client.query(`
      SELECT action FROM demo_fulfillment_receipts
      WHERE (session_id, delivery_id, generation, attempt_number) = ($1, $2, $3, $4)
    `, identity);
    return { fulfillmentId: record.id, action: receipt.action };
  });
}
