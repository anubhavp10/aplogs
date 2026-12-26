import type { NextRequest } from "next/server";
import { acceptWebhook } from "../../../../ingress.ts";
import { withSource } from "../handler.ts";
import { readWebhook } from "../webhook.ts";

export async function GET(request: NextRequest, context: RouteContext<"/api/ingress/[sourceId]">) {
  const { sourceId } = await context.params;
  return withSource(request, sourceId, async (source) => Response.json({ sourceId: source.sourceId }));
}

export async function POST(request: NextRequest, context: RouteContext<"/api/ingress/[sourceId]">) {
  const { sourceId } = await context.params;
  return withSource(request, sourceId, async (source) => {
    const webhook = await readWebhook(request);
    const { created, receipt } = await acceptWebhook(source, webhook);
    return Response.json(receipt, {
      status: created ? 202 : 200,
      headers: { Location: `/api/ingress/${source.sourceId}/receipts/${receipt.receiptId}` },
    });
  });
}
