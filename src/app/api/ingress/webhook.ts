import { maskCredentials } from "../../payload.ts";
import { IngressError, type Webhook } from "../../../ingress.ts";

const bodyLimit = 256 * 1024;

export async function readBytes(request: Request) {
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d+$/.test(length)) throw new IngressError(400, "Invalid Content-Length");
  if (Number(length) > bodyLimit) throw new IngressError(413, "Body exceeds 256 KiB");
  if (!request.body) throw new IngressError(400, "Body required");

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > bodyLimit) {
        await reader.cancel();
        throw new IngressError(413, "Body exceeds 256 KiB");
      }
      if (value.byteLength) chunks.push(value);
    }
  } catch (error) {
    if (error instanceof IngressError) throw error;
    throw new IngressError(400, "Incomplete request body");
  } finally {
    reader.releaseLock();
  }
  if (length !== null && Number(length) !== size) throw new IngressError(400, "Content-Length mismatch");
  return Buffer.concat(chunks, size);
}

function parseOrderId(body: Buffer): string | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new IngressError(400, "Expected UTF-8 JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new IngressError(400, "Expected a JSON object");
  }
  if (!Object.hasOwn(value, "order_id")) return null;
  const id = (value as { order_id: unknown }).order_id;
  if (id === null) return null;
  if (Number.isSafeInteger(id)) return String(id);
  if (typeof id !== "string" || !id.trim() || !id.isWellFormed() || id.includes("\0") || Buffer.byteLength(id) > 255) {
    throw new IngressError(400, "Invalid order_id");
  }
  return id;
}

export async function readWebhook(request: Request): Promise<Webhook> {
  const eventId = request.headers.get("x-event-id");
  if (!eventId || !/^[\x21-\x7e]{1,255}$/.test(eventId) || eventId.includes(",")) {
    throw new IngressError(400, "X-Event-Id must contain 1 to 255 visible ASCII characters without commas");
  }
  const type = request.headers.get("content-type") ?? "";
  const encoding = request.headers.get("content-encoding");
  if (!/^application\/(?:[a-z0-9._-]+\+)?json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type)
    || (encoding && encoding.toLowerCase() !== "identity")) {
    throw new IngressError(415, "Expected uncompressed application/json");
  }
  const headers: Record<string, string> = { "content-type": type };
  const agent = request.headers.get("user-agent");
  if (agent) headers["user-agent"] = agent;
  // PostgreSQL adds spaces after the two colons and the comma when checking the JSONB limit.
  if (Buffer.byteLength(JSON.stringify(headers)) + 3 > 4096) {
    throw new IngressError(431, "Request metadata too large");
  }

  if (agent) headers["user-agent"] = maskCredentials(agent);
  const body = await readBytes(request);
  return { eventId, body, headers, orderId: parseOrderId(body) };
}
