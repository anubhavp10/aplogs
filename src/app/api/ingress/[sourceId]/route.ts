import type { NextRequest } from "next/server";
import { authenticateSource } from "../../../../auth.ts";

export async function GET(request: NextRequest, context: RouteContext<"/api/ingress/[sourceId]">) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const { sourceId } = await context.params;
    const source = await authenticateSource(request, sourceId);
    if (!source) {
      return Response.json({ error: "Invalid source credentials" }, {
        status: 401,
        headers: { ...headers, "WWW-Authenticate": "Bearer" },
      });
    }
    return Response.json({ sourceId: source.sourceId }, { headers });
  } catch {
    return Response.json({ error: "Authentication unavailable" }, { status: 503, headers });
  }
}
