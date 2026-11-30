/**
 * Resolve what a Stripe "Pay now" link is for, and settle it once paid.
 *
 * One place that knows how much an invoice / booking (or block) / course
 * order costs and which rows carry its paymentRef, so the /pay redirect and
 * the Stripe webhook agree.
 */
import { prisma } from "./prisma";
import { STRIPE_REF_PREFIX } from "./stripe";
import type { PayKind } from "./payment-gateway";
import { checkBookingPayment } from "./booking-payment-check";
import { checkCoursePayment } from "./course-payment-check";
import { checkInvoiceFirePayment, checkInvoiceStripePayment } from "./invoice-reconcile";

export interface PayTarget {
  state: "payable" | "paid" | "cancelled" | "nothing";
  amountPence: number;
  currency: string;
  description: string;
  email: string | null;
  /** The stored paymentRef (any session already opened). */
  currentRef: string | null;
  /** The Fire payment code already made for this item, if any. */
  fireRef: string | null;
  /** The Fire reference format the webhook understands. */
  fireReference: string;
  /** Where Stripe sends the payer after paying / backing out. */
  successPath: string;
  cancelPath: string;
  label: string;
}

export async function resolvePayTarget(kind: PayKind, id: string, opts: { portal?: boolean } = {}): Promise<PayTarget | null> {
  if (kind === "invoice") {
    const inv = await prisma.invoice.findUnique({ where: { id } });
    if (!inv) return null;
    return {
      state: inv.status === "paid" ? "paid" : inv.status === "cancelled" ? "cancelled" : inv.total > 0 ? "payable" : "nothing",
      amountPence: inv.total,
      currency: inv.currency || "GBP",
      description: `Invoice ${inv.invoiceNumber} — The Sensory Submarine`,
      email: inv.clientEmail,
      currentRef: inv.stripeSessionRef,
      fireRef: inv.paymentRef && !inv.paymentRef.startsWith("stripe:") ? inv.paymentRef : null,
      fireReference: `invoice:${inv.id}`,
      successPath: `/pay/done?kind=invoice&id=${inv.id}`,
      cancelPath: `/pay/done?kind=invoice&id=${inv.id}&cancelled=1`,
      label: `Invoice ${inv.invoiceNumber}`,
    };
  }

  if (kind === "booking") {
    const b = await prisma.booking.findUnique({ where: { id } });
    if (!b) return null;
    const sessions = b.groupId
      ? await prisma.booking.findMany({ where: { groupId: b.groupId }, orderBy: [{ date: "asc" }, { time: "asc" }] })
      : [b];
    const live = sessions.filter((x) => x.status !== "cancelled");
    const total = sessions.reduce((t, x) => t + x.price, 0);
    const svc = await prisma.bookingService.findUnique({ where: { slug: b.service }, select: { title: true } });
    const title = svc?.title ?? b.service;
    return {
      state: sessions.some((x) => x.paymentStatus === "paid")
        ? "paid"
        : live.length === 0
          ? "cancelled"
          : total > 0
            ? "payable"
            : "nothing",
      amountPence: total,
      currency: "GBP",
      description: sessions.length > 1 ? `${title} — ${sessions.length} sessions — ${b.clientName}` : `${title} — ${b.clientName}`,
      email: b.clientEmail,
      currentRef: sessions.find((x) => x.stripeSessionRef)?.stripeSessionRef ?? null,
      fireRef: sessions.map((x) => x.paymentRef).find((r) => r && !r.startsWith("stripe:")) ?? null,
      fireReference: b.groupId ? `group:${b.groupId}` : b.id,
      successPath: `/book/success?booking=${sessions[0].id}`,
      cancelPath: `/book`,
      label: title,
    };
  }

  // course
  const p = await prisma.coursePurchase.findUnique({
    where: { id },
    include: { course: { select: { id: true, title: true } }, user: { select: { email: true } } },
  });
  if (!p) return null;
  const rows = p.groupId
    ? await prisma.coursePurchase.findMany({ where: { groupId: p.groupId }, include: { course: { select: { title: true } } } })
    : [p];
  // Course amounts are stored in whole pounds/euros.
  const total = rows.reduce((t, r) => t + r.amount * 100, 0);
  return {
    state: rows.every((r) => r.paymentStatus === "paid") ? "paid" : total > 0 ? "payable" : "nothing",
    amountPence: total,
    currency: p.currency || "GBP",
    description: rows.length > 1 ? `${p.course.title} + ${rows.length - 1} more` : `${p.course.title} — CPD course`,
    email: p.user?.email ?? null,
    currentRef: p.stripeSessionRef,
    fireRef: p.paymentRef && !p.paymentRef.startsWith("stripe:") ? p.paymentRef : null,
    fireReference: p.groupId ? `courseGroup:${p.groupId}` : `course:${p.id}`,
    successPath: opts.portal
      ? `/portal/training/${p.course.id}/purchased?purchase=${p.id}`
      : `/courses/thanks?purchase=${p.id}`,
    cancelPath: opts.portal ? `/portal/training/${p.course.id}` : `/courses`,
    label: p.course.title,
  };
}

/** Stamp a Fire payment code on every row the payment covers. */
export async function storeFireRef(kind: PayKind, id: string, code: string): Promise<void> {
  if (kind === "invoice") {
    await prisma.invoice.update({ where: { id }, data: { paymentRef: code } });
  } else if (kind === "booking") {
    const b = await prisma.booking.findUnique({ where: { id }, select: { groupId: true } });
    await prisma.booking.updateMany({ where: b?.groupId ? { groupId: b.groupId } : { id }, data: { paymentRef: code } });
  } else {
    const p = await prisma.coursePurchase.findUnique({ where: { id }, select: { groupId: true } });
    await prisma.coursePurchase.updateMany({ where: p?.groupId ? { groupId: p.groupId } : { id }, data: { paymentRef: code } });
  }
}

/** Stamp a Stripe session on every row the payment covers. */
export async function storeStripeRef(kind: PayKind, id: string, sessionId: string): Promise<void> {
  const ref = `${STRIPE_REF_PREFIX}${sessionId}`;
  if (kind === "invoice") {
    await prisma.invoice.update({ where: { id }, data: { stripeSessionRef: ref } });
  } else if (kind === "booking") {
    const b = await prisma.booking.findUnique({ where: { id }, select: { groupId: true } });
    await prisma.booking.updateMany({ where: b?.groupId ? { groupId: b.groupId } : { id }, data: { stripeSessionRef: ref } });
  } else {
    const p = await prisma.coursePurchase.findUnique({ where: { id }, select: { groupId: true } });
    await prisma.coursePurchase.updateMany({ where: p?.groupId ? { groupId: p.groupId } : { id }, data: { stripeSessionRef: ref } });
  }
}

/**
 * Settle whatever the stored Stripe session paid for — the same "it's paid"
 * steps a Fire payment runs (receipts, confirmations, enrolment, income).
 * Each check re-asks Stripe, so a forged call can't mark anything paid.
 */
export async function settleStripePayment(kind: PayKind, id: string): Promise<boolean> {
  if (kind === "invoice") return (await checkInvoiceStripePayment(id)) || (await checkInvoiceFirePayment(id));
  if (kind === "booking") return (await checkBookingPayment(id)).paid;
  const p = await prisma.coursePurchase.findUnique({ where: { id }, select: { groupId: true } });
  const ids = p?.groupId
    ? (await prisma.coursePurchase.findMany({ where: { groupId: p.groupId }, select: { id: true } })).map((r) => r.id)
    : [id];
  let any = false;
  for (const rid of ids) {
    try {
      if ((await checkCoursePayment(rid)).paid) any = true;
    } catch (err) {
      console.error("[stripe] course line settle failed:", rid, err);
    }
  }
  return any;
}
