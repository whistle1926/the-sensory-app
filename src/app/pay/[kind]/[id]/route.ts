/**
 * GET /pay/<invoice|booking|course>/<id>?s=<signature>[&m=card|bank]
 * The original long, signed Pay now link — still honoured for links already
 * sent. New links use the short /pay/<code> form. See lib/pay-handler.
 */
import { NextRequest } from "next/server";
import { verifyPaySignature, portalBaseUrl, type PayKind } from "@/lib/payment-gateway";
import { handlePay, payMessage } from "@/lib/pay-handler";

export const dynamic = "force-dynamic";

const KINDS: PayKind[] = ["invoice", "booking", "course"];

export async function GET(req: NextRequest, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind: rawKind, id } = await params;
  const kind = rawKind as PayKind;
  const sig = req.nextUrl.searchParams.get("s");
  if (!KINDS.includes(kind) || !verifyPaySignature(kind, id, sig)) {
    return payMessage("Link not recognised", "This payment link isn't valid. Please use the link from your email, or get in touch and we'll send a new one.", 404);
  }
  const portal = req.nextUrl.searchParams.get("r") === "portal";
  const selfHref = `${portalBaseUrl()}/pay/${kind}/${id}?s=${encodeURIComponent(sig!)}${portal ? "&r=portal" : ""}`;
  return handlePay(req, kind, id, { portal, selfHref });
}
