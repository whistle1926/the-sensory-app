/**
 * GET /pay/<code>[?m=card|bank] — the short Pay now link. The code is a
 * random 8-character key saved against the item (see payLink()).
 */
import { NextRequest } from "next/server";
import { portalBaseUrl, resolvePayCode } from "@/lib/payment-gateway";
import { handlePay, payMessage } from "@/lib/pay-handler";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const hit = await resolvePayCode(code);
  if (!hit) {
    return payMessage("Link not recognised", "This payment link isn't valid. Please use the link from your email, or get in touch and we'll send a new one.", 404);
  }
  const portal = req.nextUrl.searchParams.get("r") === "portal";
  const selfHref = `${portalBaseUrl()}/pay/${code}?${portal ? "r=portal" : "x=1"}`;
  return handlePay(req, hit.kind, hit.id, { portal, selfHref });
}
