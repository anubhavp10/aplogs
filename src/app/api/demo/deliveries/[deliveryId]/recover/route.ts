import { DemoLimit } from "../../../../../../demo-limits.ts";
import type { NextRequest } from "next/server";
import { currentSession, isDemoMutation } from "../../../../../../auth.ts";
import { recoverDelivery } from "../../../../../../db/recovery.ts";

const headers = { "Cache-Control": "private, no-store" };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export async function POST(request: NextRequest, context: RouteContext<"/api/demo/deliveries/[deliveryId]/recover">) {
  if (!isDemoMutation(request)) return Response.json({ error: "Invalid request" }, { status: 403, headers });
  try {
    const session = await currentSession(request);
    if (!session) return Response.json({ error: "Session required" }, { status: 401, headers });
    const { deliveryId } = await context.params;
    const key = request.headers.get("idempotency-key") ?? "";
    const version = request.nextUrl.searchParams.get("version") ?? "";
    if (!uuid.test(deliveryId) || !uuid.test(key) || !/^(0|[1-9]\d{0,18})$/.test(version)) {
      return Response.json({ error: "Invalid confirmation" }, { status: 400, headers });
    }
    const result = await recoverDelivery(session, deliveryId, version, key);
    if (result === "missing") return Response.json({ error: "Delivery unavailable" }, { status: 404, headers });
    if (result === "conflict") return Response.json({ error: "Review the latest delivery" }, { status: 409, headers });
    return Response.json(result, { status: 202, headers });
  } catch (cause) {
    if (cause instanceof DemoLimit) return cause.response();
    return Response.json({ error: "Recovery unavailable" }, { status: 503, headers });
  }
}
