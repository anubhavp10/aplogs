import { maskIdentifiers } from "../../../../payload.ts";
import { DemoLimit } from "../../../../../demo-limits.ts";
import type { NextRequest } from "next/server";
import { currentSession, isDemoMutation } from "../../../../../auth.ts";
import { batchLimit, confirmRecovery, previewRecovery } from "../../../../../db/recovery.ts";
import { IngressError } from "../../../../../ingress.ts";
import { readBytes } from "../../../ingress/webhook.ts";

const headers = { "Cache-Control": "private, no-store" };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const invalid = () => Response.json({ error: "Invalid recovery scope" }, { status: 400, headers });

export async function POST(request: NextRequest, context: RouteContext<"/api/demo/recovery/[action]">) {
  if (!isDemoMutation(request)) return Response.json({ error: "Invalid request" }, { status: 403, headers });
  try {
    const session = await currentSession(request);
    if (!session) return Response.json({ error: "Session required" }, { status: 401, headers });
    const { action } = await context.params;
    const receiver = request.nextUrl.searchParams.get("receiver");
    if (receiver !== "fulfillment" && receiver !== "audit_log") return invalid();
    if (action === "preview") {
      const preview = await previewRecovery(session, receiver);
      preview.items.forEach(maskIdentifiers);
      return Response.json(preview, { headers });
    }
    if (action !== "confirm") return invalid();
    const body = JSON.parse((await readBytes(request)).toString("utf8"));
    if (!body || typeof body.id !== "string" || !uuid.test(body.id) || !Array.isArray(body.ids) ||
        !body.ids.length || body.ids.length > batchLimit || body.count !== body.ids.length ||
        !body.ids.every((id: unknown) => typeof id === "string" && uuid.test(id)) ||
        new Set(body.ids).size !== body.ids.length) return invalid();

    const result = await confirmRecovery(session, receiver, body.id, body.ids);
    if (result === "missing") return Response.json({ error: "Preview unavailable" }, { status: 404, headers });
    if (result === "expired") return Response.json({ error: "Preview expired" }, { status: 410, headers });
    if (result === "conflict" || result === "stale") {
      return Response.json({ error: result }, { status: 409, headers });
    }
    return Response.json(result, { status: 202, headers });
  } catch (error) {
    if (error instanceof DemoLimit) return error.response();
    if (error instanceof IngressError) return Response.json({ error: error.message }, { status: error.status, headers });
    if (error instanceof SyntaxError) return invalid();
    return Response.json({ error: "Recovery unavailable" }, { status: 503, headers });
  }
}
