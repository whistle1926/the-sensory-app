/**
 * POST /api/webhooks/stripe — Stripe tells us a checkout has been paid.
 *
 * Signature-checked with the webhook signing secret from Settings →
 * Payments. The event only says WHICH item; settling re-asks Stripe for the
 * session itself, so nothing is marked paid on the event's say-so alone.
 * The /pay link and success pages also check, so a missed webhook is never
 * the only way a payment lands.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyStripeSignature } from "@/lib/stripe";
import type { PayKind } from "@/lib/payment-gateway";
import { settleStripePayment, storeStripeRef } from "@/lib/stripe-pay";

export const dynamic = "force-dynamic";

const KINDS: PayKind[] = ["invoice", "booking", "course"];

export async function POST(req: NextRequest) {
  const raw = await req.text();
  const settings = await prisma.paymentSettings.findUnique({
    where: { id: "default" },
    select: { stripeWebhookSecret: true },
  });
  if (!settings?.stripeWebhookSecret) {
    console.error("[stripe webhook] received but no signing secret configured");
    return NextResponse.json({ error: "Webhook not configured" }, { status: 500 });
  }
  try {
    verifyStripeSignature(raw, req.headers.get("stripe-signature"), settings.stripeWebhookSecret.trim());
  } catch (err) {
    console.error("[stripe webhook] signature check failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  const event = JSON.parse(raw) as {
    type: string;
    data: { object: { id: string; payment_status?: string; metadata?: Record<string, string> } };
  };
  if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") {
    return NextResponse.json({ received: true });
  }

  const s = event.data.object;
  const kind = s.metadata?.kind as PayKind | undefined;
  const id = s.metadata?.id;
  if (!kind || !id || !KINDS.includes(kind)) return NextResponse.json({ received: true });
  if (s.payment_status !== "paid") return NextResponse.json({ received: true });

  try {
    // The payer may have opened several checkouts — point the record at the
    // one that was actually paid, then settle it.
    await storeStripeRef(kind, id, s.id);
    await settleStripePayment(kind, id);
  } catch (err) {
    console.error("[stripe webhook] settle failed:", kind, id, err);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
  return NextResponse.json({ received: true });
}
