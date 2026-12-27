import { DemoLimit } from "../../../../../demo-limits.ts";
import { setTimeout as delay } from "node:timers/promises";
import type { NextRequest } from "next/server";
import { currentSession, isDemoMutation } from "../../../../../auth.ts";
import { database } from "../../../../../database.ts";
import { fulfill } from "../../../../../db/fulfillment.ts";
import { IngressError } from "../../../../../ingress.ts";
import { readBytes } from "../../../ingress/webhook.ts";

type Context = RouteContext<"/api/demo/receivers/[receiver]">;
const headers = { "Cache-Control": "private, no-store" };

function error(status: number, message: string) {
  return Response.json({ error: message }, { status, headers });
}

export async function PATCH(request: NextRequest, context: Context) {
  if (!isDemoMutation(request)) return error(403, "Invalid request");
  const { receiver } = await context.params;
  const modes = request.nextUrl.searchParams.getAll("mode");
  const mode = modes[0];
  const scenario = receiver === "fulfillment" && mode === "process_then_timeout";
  if (modes.length !== 1 || !(scenario || ["healthy", "failing", "slow"].includes(mode))) {
    return error(400, "Invalid receiver mode");
  }
  try {
    const session = await currentSession(request);
    if (!session) return error(401, "Session required");
    const result = await database().query(`
      UPDATE destinations dest SET mode = $3
      FROM demo_sessions s
      WHERE dest.session_id = s.id AND s.id = $1 AND dest.receiver = $2 AND s.expires_at > clock_timestamp()
    `, [session, receiver, mode]);
    if (!result.rowCount) return error(404, "Receiver unavailable");
    return Response.json({ receiver, mode }, { headers });
  } catch (cause) {
    if (cause instanceof DemoLimit) return cause.response();
    return error(503, "Could not save receiver mode");
  }
}

async function receiverMode(request: NextRequest, receiver: string) {
  const authorization = request.headers.get("authorization");
  if (authorization !== null) {
    // Only a live lease can call its own destination without a browser cookie.
    const token = /^Bearer ([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(authorization);
    if (!token) return null;
    const { rows } = await database().query(`
      SELECT dest.mode, d.lease_token AS token, f.id AS existing
      FROM deliveries d
      LEFT JOIN demo_fulfillments f ON (f.session_id, f.delivery_id) = (d.session_id, d.id)
      JOIN destinations dest ON (dest.session_id, dest.id) = (d.session_id, d.destination_id)
      JOIN demo_sessions s ON s.id = d.session_id
      WHERE d.lease_token = $1 AND d.state = 'in_flight' AND d.lease_expires_at > clock_timestamp()
        AND dest.receiver = $2 AND s.expires_at > clock_timestamp()
    `, [token[1], receiver]);
    return rows[0];
  }
  const session = await currentSession(request);
  if (!session) return null;
  const { rows } = await database().query(`
    SELECT mode FROM destinations WHERE session_id = $1 AND receiver = $2
  `, [session, receiver]);
  return rows[0];
}

export async function POST(request: NextRequest, context: Context) {
  if (!request.headers.has("authorization") && !isDemoMutation(request)) return error(403, "Invalid request");
  const { receiver } = await context.params;
  try {
    const target = await receiverMode(request, receiver);
    if (!target) return error(401, "Receiver access required");
    const { mode, token, existing } = target;
    await readBytes(request);
    const scenario = mode === "process_then_timeout";
    if (scenario && !token) return Response.json({ receiver, mode, probe: true }, { headers });
    if (scenario || (existing && mode === "healthy")) {
      const record = await fulfill(token, request.headers.get("x-delivery-id"));
      if (!record) return error(401, "Delivery identity required");
      if (record.action === "created" && scenario) {
        await delay(3000, undefined, { signal: request.signal });
      }
      return Response.json({ receiver, mode, ...record }, { headers });
    }
    if (mode === "slow") await delay(3000, undefined, { signal: request.signal });
    if (mode === "failing") return Response.json({ receiver, mode }, { status: 503, headers });
    if (mode !== "slow" && mode !== "healthy") return error(503, "Unsupported receiver mode");
    return Response.json({ receiver, mode }, { headers });
  } catch (cause) {
    if (cause instanceof DemoLimit) return cause.response();
    if (cause instanceof IngressError) return error(cause.status, cause.message);
    return error(503, "Receiver unavailable");
  }
}
