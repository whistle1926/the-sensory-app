/**
 * Minimal Stripe client — plain REST over fetch, no SDK (dependency freeze,
 * Aug 2026). Only what the portal needs: Checkout Sessions for one-off
 * payments, reading them back, and verifying webhook signatures.
 *
 * Amounts are in the smallest unit (pence / cents), as everywhere in Stripe.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { prisma } from "./prisma";

const API = "https://api.stripe.com/v1";

export interface StripeSession {
  id: string;
  url: string | null;
  /** "open" | "complete" | "expired" */
  status: string;
  /** "paid" | "unpaid" | "no_payment_required" */
  payment_status: string;
  amount_total: number | null;
  currency: string | null;
  metadata: Record<string, string>;
  payment_intent: string | null;
}

/** Flatten nested params into Stripe's form encoding (a[b][0][c]=…). */
export function encode(obj: Record<string, unknown>, prefix = "", out: string[] = []): string[] {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item && typeof item === "object") encode(item as Record<string, unknown>, `${key}[${i}]`, out);
        else out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else if (typeof v === "object") {
      encode(v as Record<string, unknown>, key, out);
    } else {
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return out;
}

async function stripeCall<T>(
  secretKey: string,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: body ? encode(body).join("&") : undefined,
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!res.ok) {
    throw new Error(`Stripe ${res.status}: ${data.error?.message ?? "request failed"}`);
  }
  return data;
}

/** The Stripe secret key, if Stripe is set up. */
export async function stripeKey(): Promise<string | null> {
  const s = await prisma.paymentSettings.findUnique({
    where: { id: "default" },
    select: { stripeSecretKey: true },
  });
  return s?.stripeSecretKey?.trim() || null;
}

export async function createCheckoutSession(
  secretKey: string,
  opts: {
    amountPence: number;
    currency: string;
    description: string;
    email?: string | null;
    successUrl: string;
    cancelUrl: string;
    /** Identifies what is being paid for — read back by the webhook. */
    metadata: Record<string, string>;
  },
): Promise<StripeSession> {
  return stripeCall<StripeSession>(secretKey, "POST", "/checkout/sessions", {
    mode: "payment",
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: opts.currency.toLowerCase(),
          unit_amount: opts.amountPence,
          product_data: { name: opts.description.slice(0, 250) },
        },
      },
    ],
    customer_email: opts.email || undefined,
    client_reference_id: `${opts.metadata.kind}:${opts.metadata.id}`.slice(0, 200),
    metadata: opts.metadata,
    payment_intent_data: {
      description: opts.description.slice(0, 250),
      metadata: opts.metadata,
    },
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
  });
}

export async function getCheckoutSession(secretKey: string, id: string): Promise<StripeSession> {
  return stripeCall<StripeSession>(secretKey, "GET", `/checkout/sessions/${encodeURIComponent(id)}`);
}

/** Our paymentRef for a Stripe session. Fire codes never contain a colon. */
export const STRIPE_REF_PREFIX = "stripe:";
export function isStripeRef(ref: string | null | undefined): boolean {
  return Boolean(ref?.startsWith(STRIPE_REF_PREFIX));
}

/** Has the Stripe session behind this paymentRef been paid? Never throws. */
export async function fetchStripeStatus(
  ref: string,
): Promise<{ paid: boolean; status: string; amountPence: number | null; currency: string | null }> {
  const key = await stripeKey();
  if (!key) return { paid: false, status: "stripe not configured", amountPence: null, currency: null };
  try {
    const s = await getCheckoutSession(key, ref.slice(STRIPE_REF_PREFIX.length));
    return {
      paid: s.payment_status === "paid",
      status: s.payment_status === "paid" ? "paid" : s.status,
      amountPence: s.amount_total,
      currency: s.currency,
    };
  } catch (err) {
    console.error("[stripe] status lookup failed:", err);
    return { paid: false, status: "could not reach Stripe", amountPence: null, currency: null };
  }
}

/**
 * Verify a Stripe webhook's `Stripe-Signature` header against the raw body.
 * Throws if it doesn't match or is older than 5 minutes.
 */
export function verifyStripeSignature(rawBody: string, header: string | null, secret: string): void {
  if (!header) throw new Error("missing Stripe-Signature");
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || sigs.length === 0) throw new Error("malformed Stripe-Signature");
  const age = Math.abs(Date.now() / 1000 - Number(t));
  if (!Number.isFinite(age) || age > 300) throw new Error("Stripe signature too old");
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const ok = sigs.some((s) => {
    const got = Buffer.from(s, "hex");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!ok) throw new Error("Stripe signature mismatch");
}
