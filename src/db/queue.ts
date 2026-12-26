import { transaction } from "../database.ts";

export interface Claim {
  sessionId: string;
  deliveryId: string;
  eventId: string;
  destinationId: string;
  generation: number;
  attemptNumber: number;
  leaseToken: string;
  leaseExpiresAt: Date;
}

export type AttemptResult = { responsePreview?: string; durationMs?: number } & (
  | { outcome: "acknowledged"; status: number; retryInMs?: never }
  | { outcome: "http_error"; status: number; retryInMs?: number }
  | { outcome: "network_error" | "unknown"; errorCode: string; retryInMs?: number }
);

export async function claimDelivery(leaseMs = 30_000, perDestination?: number): Promise<Claim | null> {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 2_147_483_647) {
    throw new RangeError("Invalid delivery lease duration");
  }

  if (perDestination !== undefined && (!Number.isSafeInteger(perDestination) || perDestination < 1)) {
    throw new RangeError("Invalid destination capacity");
  }

  return transaction(async (client) => {
    const { rows: [lease] } = await client.query<Omit<Claim, "attemptNumber">>(`
      WITH full_destinations AS MATERIALIZED (
        SELECT session_id, destination_id FROM deliveries
        WHERE state = 'in_flight' AND $2::integer IS NOT NULL
        GROUP BY session_id, destination_id HAVING count(*) >= $2
      ), due AS (
        SELECT session_id, id FROM deliveries
        WHERE state IN ('pending', 'retrying') AND next_attempt_at <= statement_timestamp()
          AND (session_id, destination_id) NOT IN (SELECT session_id, destination_id FROM full_destinations)
        ORDER BY next_attempt_at, id
        LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE deliveries d
      SET state = 'in_flight', version = version + 1, next_attempt_at = NULL,
          lease_token = gen_random_uuid(), updated_at = statement_timestamp(),
          lease_expires_at = statement_timestamp() + $1 * interval '1 millisecond'
      FROM due WHERE (d.session_id, d.id) = (due.session_id, due.id)
      RETURNING d.session_id AS "sessionId", d.id AS "deliveryId", d.event_id AS "eventId",
                d.destination_id AS "destinationId", d.generation, d.lease_token AS "leaseToken",
                d.lease_expires_at AS "leaseExpiresAt"
    `, [leaseMs, perDestination ?? null]);
    if (!lease) return null;

    // The delivery lock serializes numbering within this generation, even across worker processes.
    const { rows: [attempt] } = await client.query<{ attemptNumber: number }>(`
      INSERT INTO attempts (session_id, delivery_id, generation, attempt_number, lease_token, started_at)
      SELECT d.session_id, d.id, d.generation, COALESCE((
        SELECT MAX(a.attempt_number) FROM attempts a
        WHERE (a.session_id, a.delivery_id, a.generation) = (d.session_id, d.id, d.generation)
      ), 0) + 1, d.lease_token, d.updated_at
      FROM deliveries d WHERE d.session_id = $1 AND d.id = $2
      RETURNING attempt_number AS "attemptNumber"
    `, [lease.sessionId, lease.deliveryId]);
    return { ...lease, attemptNumber: attempt.attemptNumber };
  });
}

export async function finishAttempt(claim: Claim, result: AttemptResult): Promise<boolean> {
  const { sessionId, deliveryId, generation, leaseToken, attemptNumber } = claim;
  const retry = result.retryInMs ?? null;
  if (retry !== null && (!Number.isSafeInteger(retry) || retry < 0)) throw new RangeError("Invalid retry delay");
  const state = result.outcome === "acknowledged" ? "acknowledged" : retry === null ? "failed" : "retrying";

  return transaction(async (client) => {
    // A lock wait can outlive the lease. Check the database clock after we have the lock.
    const owner = await client.query(`
      SELECT id FROM deliveries
      WHERE session_id = $1 AND id = $2 AND generation = $3 AND state = 'in_flight' AND lease_token = $4
      FOR UPDATE
    `, [sessionId, deliveryId, generation, leaseToken]);
    if (!owner.rowCount) return false;

    const updated = await client.query(`
      UPDATE deliveries SET state = $3, version = version + 1, updated_at = statement_timestamp(),
        next_attempt_at = statement_timestamp() + $4 * interval '1 millisecond',
        lease_token = NULL, lease_expires_at = NULL
      WHERE session_id = $1 AND id = $2 AND lease_expires_at > statement_timestamp()
    `, [sessionId, deliveryId, state, retry]);
    if (!updated.rowCount) return false;

    const logged = await client.query(`
      UPDATE attempts a
      SET finished_at = d.updated_at, outcome = $6, http_status = $7, error_code = $8,
          duration_ms = COALESCE($9::integer, floor(extract(epoch FROM (d.updated_at - a.started_at)) * 1000)::integer),
          response_preview = $10,
          next_attempt_at = d.next_attempt_at
      FROM deliveries d
      WHERE (d.session_id, d.id) = (a.session_id, a.delivery_id)
        AND a.session_id = $1 AND a.delivery_id = $2 AND a.generation = $3
        AND a.lease_token = $4 AND a.attempt_number = $5 AND a.finished_at IS NULL
    `, [sessionId, deliveryId, generation, leaseToken, attemptNumber, result.outcome,
      "status" in result ? result.status : null, "errorCode" in result ? result.errorCode : null,
      result.durationMs ?? null, result.responsePreview ?? null]);
    if (logged.rowCount !== 1) throw new Error("Open attempt missing for the current lease");
    if (generation > 0 && state !== "retrying") {
      const completed = await client.query(`
        UPDATE recovery_items SET result = $4, finished_at = d.updated_at
        FROM deliveries d
        WHERE (recovery_items.session_id, recovery_items.delivery_id, recovery_items.generation) =
              (d.session_id, d.id, d.generation)
          AND d.session_id = $1 AND d.id = $2 AND d.generation = $3 AND recovery_items.result IS NULL
      `, [sessionId, deliveryId, generation, state]);
      if (completed.rowCount !== 1) throw new Error("Missing recovery record for this generation");
    }
    return true;
  });
}

export async function reclaimExpiredLeases(maxAttempts = 11): Promise<number> {
  return transaction(async (client) => {
    // A lost worker may already have reached the receiver. Its HTTP result and latency are unknown.
    const { rows: [counts] } = await client.query<{ expired: number; released: number }>(`
      WITH expired AS (
        SELECT session_id, id, generation, lease_token, lease_expires_at
        FROM deliveries WHERE state = 'in_flight' AND lease_expires_at <= statement_timestamp()
        ORDER BY lease_expires_at, id
        LIMIT 50 FOR UPDATE SKIP LOCKED
      ), closed AS (
        UPDATE attempts a
        SET outcome = 'unknown', error_code = 'lease_expired',
            finished_at = e.lease_expires_at,
            next_attempt_at = CASE WHEN a.attempt_number < $1 THEN statement_timestamp() END
        FROM expired e
        WHERE (a.session_id, a.delivery_id, a.generation, a.lease_token) =
              (e.session_id, e.id, e.generation, e.lease_token)
          AND a.finished_at IS NULL
        RETURNING a.session_id, a.delivery_id, a.next_attempt_at
      ), released AS (
        UPDATE deliveries d SET state = CASE WHEN c.next_attempt_at IS NULL THEN 'failed' ELSE 'retrying' END,
          version = version + 1,
          lease_token = NULL, lease_expires_at = NULL,
          next_attempt_at = c.next_attempt_at, updated_at = statement_timestamp()
        FROM closed c WHERE (d.session_id, d.id) = (c.session_id, c.delivery_id)
        RETURNING d.session_id, d.id, d.generation, d.updated_at, d.state
      ), stopped AS (
        UPDATE recovery_items i SET result = 'failed', finished_at = r.updated_at
        FROM released r WHERE r.state = 'failed' AND i.result IS NULL
          AND (i.session_id, i.delivery_id, i.generation) = (r.session_id, r.id, r.generation)
      )
      SELECT (SELECT count(*)::int FROM expired) AS expired, count(*)::int AS released FROM released
    `, [maxAttempts]);
    if (counts.expired !== counts.released) throw new Error("Open attempt missing for an expired lease");
    return counts.released;
  });
}
