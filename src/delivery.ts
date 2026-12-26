import { database } from "./database.ts";
import type { AttemptResult, Claim } from "./db/queue.ts";

export const policies = {
  normal: { attempts: 11, baseMs: 5000, capMs: 300_000 },
  demo: { attempts: 4, baseMs: 1000, capMs: 8000 },
};

type Policy = typeof policies.normal;
const deadlineMs = 1500;
const previewBytes = 4096;

export function retryAfterMs(value: string | null, now = Date.now()) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  if (!Number.isFinite(date) || new Date(date).toUTCString() !== value) return 0;
  return Math.max(0, date - now);
}

export function retryDelay(policy: Policy, attempt: number, retryAfter = 0) {
  if (attempt >= policy.attempts) return undefined;
  const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** (attempt - 1));
  const jittered = Math.round(ceiling * (0.8 + 0.2 * Math.random()));
  return Math.min(policy.capMs, Math.max(jittered, retryAfter));
}

export function classify(status: number, attempt: number, policy: Policy, retryAfter = 0): AttemptResult {
  if (status >= 200 && status < 300) return { outcome: "acknowledged", status };
  if (status === 408 || status === 429 || status >= 500) {
    return { outcome: "http_error", status, retryInMs: retryDelay(policy, attempt, retryAfter) };
  }
  return { outcome: "http_error", status };
}

async function preview(response: Response, token: string) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const buffer = Buffer.alloc(previewBytes);
  let size = 0;
  try {
    while (size < previewBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, previewBytes - size);
      buffer.set(chunk, size);
      size += chunk.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  // An incomplete character at the byte limit must still fit in PostgreSQL after decoding.
  const text = buffer.toString("utf8", 0, size).replaceAll("\0", "").replaceAll(token, "[redacted]");
  const bytes = Buffer.from(text);
  if (bytes.length <= previewBytes) return text;
  return new TextDecoder().decode(bytes.subarray(0, previewBytes), { stream: true });
}

interface Payload {
  receiver: string;
  body: Buffer;
  contentType: string | null;
  sourceEventId: string;
}

export async function postDelivery(origin: string, claim: Claim, payload: Payload, policy: Policy): Promise<AttemptResult> {
  const signal = AbortSignal.timeout(deadlineMs);
  const start = performance.now();
  try {
    const response = await fetch(new URL(`/api/demo/receivers/${payload.receiver}`, origin), {
      method: "POST",
      signal,
      redirect: "manual",
      headers: {
        authorization: `Bearer ${claim.leaseToken}`,
        "content-type": payload.contentType ?? "application/json",
        "x-event-id": payload.sourceEventId,
        "x-delivery-id": claim.deliveryId,
      },
      body: new Uint8Array(payload.body),
    });
    const responsePreview = await preview(response, claim.leaseToken);
    signal.throwIfAborted();
    const hint = retryAfterMs(response.headers.get("retry-after"));
    return {
      ...classify(response.status, claim.attemptNumber, policy, hint),
      responsePreview,
      durationMs: Math.round(performance.now() - start),
    };
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
    const unavailable = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"];
    // Once bytes may have reached the destination a missing reply leaves the business outcome uncertain.
    const timeout = signal.aborted;
    return {
      outcome: !timeout && unavailable.includes(String(code)) ? "network_error" : "unknown",
      errorCode: timeout ? "deadline_exceeded" : "network_error",
      retryInMs: retryDelay(policy, claim.attemptNumber),
      durationMs: Math.round(performance.now() - start),
    };
  }
}

export function deliverySender(origin: string, policy: Policy) {
  const target = new URL(origin);
  if (target.origin !== origin || (target.protocol !== "https:" &&
    !(target.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)))) {
    throw new Error("RECEIVER_ORIGIN must be a bare HTTPS origin or a local loopback HTTP origin");
  }
  return async (claim: Claim): Promise<AttemptResult> => {
    const { rows: [payload] } = await database().query<Payload>(`
      SELECT dest.receiver, e.body, e.safe_headers->>'content-type' AS "contentType",
             e.source_event_id AS "sourceEventId"
      FROM deliveries d
      JOIN events e ON (e.session_id, e.id) = (d.session_id, d.event_id)
      JOIN destinations dest ON (dest.session_id, dest.id) = (d.session_id, d.destination_id)
      WHERE d.session_id = $1 AND d.id = $2 AND d.lease_token = $3
        AND d.state = 'in_flight' AND d.lease_expires_at > clock_timestamp()
    `, [claim.sessionId, claim.deliveryId, claim.leaseToken]);
    if (!payload) throw new Error("Delivery lease unavailable");
    return postDelivery(origin, claim, payload, policy);
  };
}
