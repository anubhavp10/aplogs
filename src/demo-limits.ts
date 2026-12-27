import type { PoolClient } from "pg";
import { database } from "./database.ts";

const perMinute = { creation: 30, control: 60, ingress: 300, read: 600 };

export class DemoLimit extends Error {
  private readonly temporary: boolean;

  constructor(message: string, temporary = true) {
    super(message);
    this.temporary = temporary;
  }

  response() {
    return Response.json({ error: this.message }, {
      status: 429,
      headers: { "Cache-Control": "private, no-store", ...(this.temporary && { "Retry-After": "60" }) },
    });
  }
}

export async function reserveRequest(kind: keyof typeof perMinute, session: string, db: Pick<PoolClient, "query"> = database()) {
  // All web processes share the same window. The row lock also serializes simultaneous requests at the limit.
  const result = await db.query(`
    INSERT INTO demo_request_windows AS w (bucket, resets_at, used)
    VALUES ($1, statement_timestamp() + interval '1 minute', 1)
    ON CONFLICT (bucket) DO UPDATE SET
      used = CASE WHEN w.resets_at <= statement_timestamp() THEN 1 ELSE w.used + 1 END,
      resets_at = CASE WHEN w.resets_at <= statement_timestamp() THEN excluded.resets_at ELSE w.resets_at END
    WHERE w.used < $2 OR w.resets_at <= statement_timestamp()
  `, [`${kind}:${session}`, perMinute[kind]]);
  if (!result.rowCount) throw new DemoLimit("Demo request limit reached. Retry in one minute.");
}

export async function reserveEvent(client: PoolClient, session: string, bytes: number) {
  // Only a new event spends storage. A rollback returns the capacity along with the event.
  const result = await client.query(`
    UPDATE demo_sessions SET accepted_events = accepted_events + 1, payload_bytes = payload_bytes + $2
    WHERE id = $1 AND accepted_events < 1000 AND payload_bytes + $2 <= 33554432
  `, [session, bytes]);
  if (!result.rowCount) throw new DemoLimit("This demo has reached its storage limit. Existing receipts are still available.", false);
}
