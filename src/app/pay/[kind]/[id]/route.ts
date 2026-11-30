/**
 * GET /pay/<invoice|booking|course>/<id>?s=<signature>[&m=card|bank]
 *
 * The "Pay now" link. Public — the signature in the link is the
 * authorisation.
 *
 *  - Gateway "both" and no choice yet → a short page: Pay by card (Stripe)
 *    or Pay by bank (Fire). The choice is logged so we can see which
 *    converts better (Paddy, Dec 2026).
 *  - m=card (or gateway "stripe") → a Stripe Checkout for what's owed now,
 *    reusing an open one.
 *  - m=bank (or gateway "fire") → the item's Fire payment page, reusing its
 *    Fire link while it's still live.
 * Already paid / cancelled items just say so.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { activeGateway, verifyPaySignature, portalBaseUrl, type PayKind } from "@/lib/payment-gateway";
import { createCheckoutSession, getCheckoutSession, isStripeRef, stripeKey, STRIPE_REF_PREFIX } from "@/lib/stripe";
import { resolvePayTarget, settleStripePayment, storeFireRef, storeStripeRef, type PayTarget } from "@/lib/stripe-pay";
import { FireBuddy } from "@/lib/firebuddy";
import { fetchFireStatus } from "@/lib/fire-payment-status";

export const dynamic = "force-dynamic";

const KINDS: PayKind[] = ["invoice", "booking", "course"];
const FIRE_PAY_BASE = "https://payments.fire.com/";
const DEAD = /fail|abandon|cancel|expire|reject|declin|not found/i;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function shell(title: string, inner: string, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} — The Sensory Submarine</title></head>
<body style="margin:0;background:#FFF8EC;font-family:Arial,Helvetica,sans-serif;color:#12235B;">
<div style="max-width:520px;margin:0 auto;padding:40px 16px;">
<div style="background:#fff;border:3px solid #12235B;border-radius:24px;padding:28px 24px;text-align:center;box-shadow:6px 6px 0 #FFC93C;">
<img src="/brand/logo.jpg" alt="The Sensory Submarine" width="84" style="display:block;margin:0 auto 14px;"/>
${inner}
<p style="font-size:13px;color:#6B7794;margin:22px 0 0;">Questions? Email <a href="mailto:admin@thesensorysubmarine.com" style="color:#12235B;">admin@thesensorysubmarine.com</a></p>
</div></div></body></html>`;
  return new NextResponse(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

function message(title: string, body: string, status = 200) {
  return shell(title, `<h1 style="font-size:22px;margin:0 0 10px;">${esc(title)}</h1><p style="font-size:15px;line-height:1.6;color:#3D4A6B;margin:0;">${esc(body)}</p>`, status);
}

function money(pence: number, currency: string): string {
  return (pence / 100).toLocaleString("en-GB", { style: "currency", currency: currency.toUpperCase() });
}

function choicePage(t: PayTarget, baseHref: string) {
  const btn = (href: string, bg: string, fg: string, title: string, sub: string) =>
    `<a href="${esc(href)}" style="display:block;text-decoration:none;margin:12px 0 0;padding:16px 18px;border:3px solid #12235B;border-radius:18px;background:${bg};color:${fg};text-align:left;">
      <span style="display:block;font-size:17px;font-weight:800;">${esc(title)} &rarr;</span>
      <span style="display:block;font-size:13px;margin-top:4px;opacity:.85;">${esc(sub)}</span></a>`;
  return shell(
    "Choose how to pay",
    `<p style="font-size:14px;color:#6B7794;margin:0;">You are paying</p>
     <p style="font-size:32px;font-weight:800;margin:4px 0 2px;">${esc(money(t.amountPence, t.currency))}</p>
     <p style="font-size:15px;color:#3D4A6B;margin:0 0 18px;">${esc(t.label)}</p>
     <p style="font-size:15px;font-weight:700;margin:0;">How would you like to pay?</p>
     ${btn(`${baseHref}&m=card`, "#E71D57", "#fff", "Pay by card", "Visa, Mastercard, Apple Pay or Google Pay")}
     ${btn(`${baseHref}&m=bank`, "#fff", "#12235B", "Pay by bank", "Straight from your banking app — no card needed")}
     <p style="font-size:12px;color:#6B7794;margin:16px 0 0;">Both are secure. Card payments are handled by Stripe, bank payments by Fire.</p>`,
  );
}

async function logChoice(kind: PayKind, id: string, method: "card" | "bank") {
  await prisma.paymentChoice.create({ data: { kind, itemId: id, method } }).catch((err) => console.error("[pay] choice log failed:", err));
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind: rawKind, id } = await params;
  const kind = rawKind as PayKind;
  const sig = req.nextUrl.searchParams.get("s");
  if (!KINDS.includes(kind) || !verifyPaySignature(kind, id, sig)) {
    return message("Link not recognised", "This payment link isn't valid. Please use the link from your email, or get in touch and we'll send a new one.", 404);
  }

  const portal = req.nextUrl.searchParams.get("r") === "portal";
  const target = await resolvePayTarget(kind, id, { portal });
  if (!target) return message("Not found", "We couldn't find what this link is for. Please get in touch.", 404);

  const base = portalBaseUrl();
  const done = (path: string) => NextResponse.redirect(`${base}${path}`, 303);
  if (target.state === "paid") return done(target.successPath);
  if (target.state === "cancelled") return message("No longer due", `${target.label} has been cancelled, so there's nothing to pay.`);
  if (target.state === "nothing") return message("Nothing to pay", `There's nothing to pay for ${target.label}.`);

  // Paid already through either route? Settle it rather than charge twice.
  if (await settleStripePayment(kind, id).catch(() => false)) return done(target.successPath);

  const gateway = await activeGateway();
  const asked = req.nextUrl.searchParams.get("m");
  const method: "card" | "bank" | null =
    gateway === "stripe" ? "card" : gateway === "fire" ? "bank" : asked === "card" || asked === "bank" ? asked : null;

  if (!method) {
    const self = `${base}/pay/${kind}/${id}?s=${encodeURIComponent(sig!)}${portal ? "&r=portal" : ""}`;
    return choicePage(target, self);
  }
  if (gateway === "both") await logChoice(kind, id, method);

  try {
    if (method === "card") {
      const key = await stripeKey();
      if (!key) return message("Card payments unavailable", "Card payments aren't available right now — please choose Pay by bank, or get in touch.", 503);
      if (isStripeRef(target.currentRef)) {
        const existing = await getCheckoutSession(key, target.currentRef!.slice(STRIPE_REF_PREFIX.length)).catch(() => null);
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
    }

    // Bank (Fire): reuse a live Fire link, otherwise make one.
    const settings = await prisma.paymentSettings.findUnique({ where: { id: "default" }, select: { apiKey: true, enabled: true } });
    if (!settings?.enabled || !settings.apiKey) {
      return message("Bank payments unavailable", "Bank payments aren't available right now — please choose Pay by card, or get in touch.", 503);
    }
    if (target.fireRef) {
      const st = await fetchFireStatus(target.fireRef);
      if (!DEAD.test(st.status) && st.status !== "payments not configured") {
        return NextResponse.redirect(`${FIRE_PAY_BASE}${target.fireRef}`, 303);
      }
    }
    const payment = await new FireBuddy(settings.apiKey).createPayment({
      amount: target.amountPence / 100,
      currency: target.currency.toUpperCase() as "GBP" | "EUR" | "USD",
      description: target.description,
      reference: target.fireReference,
      email: target.email ?? undefined,
      returnUrl: `${base}${target.successPath}`,
    });
    await storeFireRef(kind, id, payment.code);
    return NextResponse.redirect(payment.paymentUrl, 303);
  } catch (err) {
    console.error("[pay] checkout failed:", kind, id, method, err);
    return message("Something went wrong", "We couldn't open the payment page just now. Please try again in a minute, or get in touch.", 502);
  }
}
