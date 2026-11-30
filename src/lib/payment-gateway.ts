/**
 * Which payment gateway makes "Pay now" links: Fire (default) or Stripe.
 * Set in Settings → Payments (Paddy, Nov 2026: Stripe alongside Fire).
 *
 * With Stripe, the link we email/redirect to is our own signed
 * `/pay/<kind>/<id>` URL. Each click opens a fresh Stripe Checkout (Stripe
 * sessions expire after 24h; invoices sit in inboxes for weeks), and an
 * already-paid item just says so.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { prisma } from "./prisma";

/** "both" = our /pay page lets the client pick card (Stripe) or bank (Fire). */
export type Gateway = "fire" | "stripe" | "both";
export type PayKind = "invoice" | "booking" | "course";

/** Stripe only counts once its secret key is saved; "both" also needs Fire
 * switched on — otherwise it falls back to whichever one works. */
export async function activeGateway(): Promise<Gateway> {
  const s = await prisma.paymentSettings.findUnique({
    where: { id: "default" },
    select: { gateway: true, stripeSecretKey: true, enabled: true, apiKey: true },
  });
  const stripeOk = Boolean(s?.stripeSecretKey?.trim());
  const fireOk = Boolean(s?.enabled && s?.apiKey);
  if (s?.gateway === "both") return stripeOk && fireOk ? "both" : stripeOk ? "stripe" : "fire";
  return s?.gateway === "stripe" && stripeOk ? "stripe" : "fire";
}

function secret(): string {
  const s = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!s) throw new Error("AUTH_SECRET is not set");
  return s;
}

function sign(kind: PayKind, id: string): string {
  return createHmac("sha256", secret()).update(`pay:${kind}:${id}`).digest("base64url").slice(0, 32);
}

export function verifyPaySignature(kind: PayKind, id: string, sig: string | null): boolean {
  if (!sig) return false;
  const a = Buffer.from(sign(kind, id));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function portalBaseUrl(): string {
  return (
    (process.env.NEXTAUTH_URL ?? process.env.AUTH_URL ?? process.env.NEXT_PUBLIC_BASE_URL ?? "").replace(/\/$/, "") ||
    "https://portal.thesensorysubmarine.com"
  );
}

/** The signed "Pay now" link for a Stripe payment. */
export function stripePayUrl(kind: PayKind, id: string): string {
  return `${portalBaseUrl()}/pay/${kind}/${id}?s=${sign(kind, id)}`;
}

/** Is this stored payment link one of ours (Stripe), rather than Fire's? */
export function isStripePayUrl(url: string | null | undefined): boolean {
  return Boolean(url && /\/pay\/(invoice|booking|course)\//.test(url));
}
