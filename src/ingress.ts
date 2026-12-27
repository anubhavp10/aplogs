import { reserveEvent } from "./demo-limits.ts";
import type { Pool, PoolClient } from "pg";
import type { SourceScope } from "./auth.ts";
import { database, transaction } from "./database.ts";

export interface Webhook {
  eventId: string;
  body: Buffer;
  headers: Record<string, string>;
  orderId: string | null;
}

export class IngressError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Receipt {
  receiptId: string;
  sourceId: string;
  eventId: string;
  receivedAt: Date;
  deliveries: { deliveryId: string; destinationId: string }[];
}

export async function findReceipt(
  source: SourceScope,
  receiptId: string,
  db: Pool | PoolClient = database(),
) {
  // Subscriptions can change after acceptance. The original delivery rows keep the routing decision.
  const { rows } = await db.query<Receipt>(`
    SELECT e.id AS "receiptId", e.source_id AS "sourceId", e.source_event_id AS "eventId",
           e.received_at AS "receivedAt",
           json_agg(json_build_object('deliveryId', d.id, 'destinationId', d.destination_id)
                    ORDER BY d.destination_id) AS deliveries
    FROM events e JOIN deliveries d ON (e.session_id, e.id) = (d.session_id, d.event_id)
    WHERE e.session_id = $1 AND e.source_id = $2 AND e.id = $3
    GROUP BY e.session_id, e.id
  `, [source.sessionId, source.sourceId, receiptId]);
  return rows[0] ?? null;
}

export async function acceptWebhook(source: SourceScope, webhook: Webhook) {
  const { sessionId, sourceId } = source;
  const { eventId, body, headers, orderId } = webhook;
  return transaction(async (client) => {
    const inserted = await client.query<{ id: string }>(`
      INSERT INTO events (session_id, source_id, source_event_id, body, safe_headers, order_id)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (session_id, source_id, source_event_id) DO NOTHING
      RETURNING id
    `, [sessionId, sourceId, eventId, body, headers, orderId]);

    let receiptId: string;
    const created = inserted.rowCount === 1;
    if (created) {
      await reserveEvent(client, sessionId, body.byteLength);
      receiptId = inserted.rows[0].id;
      const queued = await client.query(`
        INSERT INTO deliveries (session_id, event_id, destination_id)
        SELECT session_id, $3, destination_id FROM subscriptions
        WHERE session_id = $1 AND source_id = $2
      `, [sessionId, sourceId, receiptId]);
      if (queued.rowCount === 0) throw new IngressError(422, "Source has no subscribed destinations");
    } else {
      // The insert can wait for another writer. A new statement can see its committed receipt.
      const { rows } = await client.query<{ id: string; matches: boolean }>(`
        SELECT id, body = $4 AS matches FROM events
        WHERE session_id = $1 AND source_id = $2 AND source_event_id = $3
      `, [sessionId, sourceId, eventId, body]);
      if (!rows[0]) throw new Error("Existing event unavailable");
      if (!rows[0].matches) throw new IngressError(409, "Event ID already used with different request bytes");
      receiptId = rows[0].id;
    }

    const receipt = await findReceipt(source, receiptId, client);
    if (!receipt) throw new Error("Incomplete event receipt");
    return { created, receipt };
  });
}
