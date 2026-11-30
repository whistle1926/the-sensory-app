/**
 * GET /pay/<invoice|booking|course>/<id>?s=<signature>
 *
 * The "Pay now" link when Stripe is the gateway. Opens a Stripe Checkout
 * for whatever is owed right now and redirects there. Reuses an open
 * checkout if there is one; if it's already paid, says so instead.
 * Public — the signature in the link is the authorisation.
 */
import { NextRequest, NextResponse } from "next/server";
import { verifyPaySignature, portalBaseUrl, type PayKind } from "@/lib/payment-gateway";
import { createCheckoutSession, getCheckoutSession, isStripeRef, stripeKey, STRIPE_REF_PREFIX } from "@/lib/stripe";
import { resolvePayTarget, settleStripePayment, storeStripeRef } from "@/lib/stripe-pay";

export const dynamic = "force-dynamic";

const KINDS: PayKind[] = ["invoice", "booking", "course"];

function page(title: string, body: string, status = 200) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#FFF8EC;font-family:Arial,Helvetica,sans-serif;color:#12235B;">
<div style="max-width:520px;margin:60px auto;padding:32px;background:#fff;border:3px solid #12235B;border-radius:24px;text-align:center;">
<img src="/brand/logo.jpg" alt="The Sensory Submarine" width="90" style="display:block;margin:0 auto 16px;"/>
<h1 style="font-size:22px;margin:0 0 10px;">${title}</h1><p style="font-size:15px;line-height:1.6;color:#3D4A6B;margin:0;">${body}</p>
<p style="font-size:13px;color:#6B7794;margin:20px 0 0;">Questions? Email <a href="mailto:admin@thesensorysubmarine.com">admin@thesensorysubmarine.com</a></p>
</div></body></html>`;
  return new NextResponse(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind: rawKind, id } = await params;
  const kind = rawKind as PayKind;
  if (!KINDS.includes(kind) || !verifyPaySignature(kind, id, req.nextUrl.searchParams.get("s"))) {
    return page("Link not recognised", "This payment link isn't valid. Please use the link from your email, or get in touch and we'll send a new one.", 404);
  }

  const key = await stripeKey();
  if (!key) return page("Payments unavailable", "Online card payments aren't available right now. Please get in touch and we'll sort it out.", 503);

  const target = await resolvePayTarget(kind, id, { portal: req.nextUrl.searchParams.get("r") === "portal" });
  if (!target) return page("Not found", "We couldn't find what this link is for. Please get in touch.", 404);

  const base = portalBaseUrl();
  const done = (path: string) => NextResponse.redirect(`${base}${path}`, 303);

  if (target.state === "paid") return done(target.successPath);
  if (target.state === "cancelled") return page("No longer due", `${target.label} has been cancelled, so there's nothing to pay.`);
  if (target.state === "nothing") return page("Nothing to pay", `There's nothing to pay for ${target.label}.`);

  try {
    // Already opened a checkout? Reuse it while it's open (and paid ones
    // get settled on the spot).
    if (isStripeRef(target.currentRef)) {
      const existing = await getCheckoutSession(key, target.currentRef!.slice(STRIPE_REF_PREFIX.length)).catch(() => null);
      if (existing?.payment_status === "paid") {
        await settleStripePayment(kind, id);
        return done(target.successPath);
      }
      if (existing?.status === "open" && existing.url && existing.amount_total === target.amountPence) {
        return NextResponse.redirect(existing.url, 303);
      }
    }

    const session = await createCheckoutSession(key, {
      amountPence: target.amountPence,
      currency: target.currency,
      description: target.description,
      email: target.email,
      successUrl: `${base}${target.successPath}`,
      cancelUrl: `${base}${target.cancelPath}`,
      metadata: { kind, id },
    });
    await storeStripeRef(kind, id, session.id);
    if (!session.url) throw new Error("Stripe returned no checkout URL");
    return NextResponse.redirect(session.url, 303);
  } catch (err) {
    console.error("[pay] stripe checkout failed:", kind, id, err);
    return page("Something went wrong", "We couldn't open the payment page just now. Please try again in a minute, or get in touch.", 502);
  }
}
