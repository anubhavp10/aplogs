import { DemoLimit } from "../../../demo-limits.ts";
import type { NextRequest } from "next/server";
import { authenticateSource, type SourceScope } from "../../../auth.ts";
import { IngressError } from "../../../ingress.ts";

export async function withSource(
  request: NextRequest,
  sourceId: string,
  handle: (source: SourceScope) => Promise<Response>,
) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const source = await authenticateSource(request, sourceId);
    if (!source) {
      return Response.json({ error: "Invalid source credentials" }, {
        status: 401,
        headers: { ...headers, "WWW-Authenticate": "Bearer" },
      });
    }
    const response = await handle(source);
    response.headers.set("Cache-Control", headers["Cache-Control"]);
    return response;
  } catch (error) {
    if (error instanceof DemoLimit) return error.response();
    if (error instanceof IngressError) {
      return Response.json({ error: error.message }, { status: error.status, headers });
    }
    return Response.json({ error: "Ingress unavailable. Retry using the same event ID and body." }, {
      status: 503,
      headers,
    });
  }
}
