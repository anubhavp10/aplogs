import type { NextRequest } from "next/server";
import { findReceipt, IngressError } from "../../../../../../ingress.ts";
import { withSource } from "../../../handler.ts";

export async function GET(
  request: NextRequest,
  context: RouteContext<"/api/ingress/[sourceId]/receipts/[receiptId]">,
) {
  const { sourceId, receiptId } = await context.params;
  return withSource(request, sourceId, async (source) => {
    const receipt = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(receiptId)
      ? await findReceipt(source, receiptId)
      : null;
    if (!receipt) throw new IngressError(404, "Receipt not found");
    return Response.json(receipt);
  });
}
