import { DemoLimit } from "../../../../../../demo-limits.ts";
import type { NextRequest } from "next/server";
import { currentSession, isDemoMutation, issueSourceKey } from "../../../../../../auth.ts";

export async function POST(request: NextRequest, context: RouteContext<"/api/demo/sources/[sourceId]/key">) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!isDemoMutation(request)) return Response.json({ error: "Invalid request" }, { status: 403, headers });
  try {
    const sessionId = await currentSession(request);
    if (!sessionId) return Response.json({ error: "Session required" }, { status: 401, headers });
    const { sourceId } = await context.params;
    const key = await issueSourceKey(sessionId, sourceId);
    if (!key) return Response.json({ error: "Source unavailable" }, { status: 404, headers });
    return Response.json({ key }, { headers });
  } catch (cause) {
    if (cause instanceof DemoLimit) return cause.response();
    return Response.json({ error: "Demo unavailable" }, { status: 503, headers });
  }
}
