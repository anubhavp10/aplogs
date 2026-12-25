import type { PoolClient } from "pg";
import { database } from "../database.ts";

export async function seedRouting(client: PoolClient, sessionId: string) {
  await client.query("INSERT INTO demo_sessions (id) VALUES ($1) ON CONFLICT DO NOTHING", [sessionId]);
  await client.query("INSERT INTO sources (session_id, name) VALUES ($1, 'Demo Store') ON CONFLICT DO NOTHING", [
    sessionId,
  ]);
  await client.query(`
    INSERT INTO destinations (session_id, receiver)
    VALUES ($1, 'fulfillment'), ($1, 'audit_log')
    ON CONFLICT DO NOTHING
  `, [sessionId]);
  await client.query(`
    INSERT INTO subscriptions (session_id, source_id, destination_id)
    SELECT s.session_id, s.id, d.id
    FROM sources s JOIN destinations d USING (session_id)
    WHERE s.session_id = $1 AND s.name = 'Demo Store' AND d.receiver IN ('fulfillment', 'audit_log')
    ON CONFLICT DO NOTHING
  `, [sessionId]);
}

if (import.meta.main) {
  const db = database();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await seedRouting(client, "00000000-0000-4000-8000-000000000001");
    await client.query("COMMIT");
    console.log("Demo Store routes to Fulfillment and Audit Log");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await db.end();
  }
}
