import { NextRequest, NextResponse } from "next/server";
import { activeGateway, payLink } from "@/lib/payment-gateway";
import { sendInvoiceReceipt } from "@/lib/payment-receipt";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { recordAudit } from "@/lib/audit";
import { FireBuddy } from "@/lib/firebuddy";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  if (session.user.role === "CLIENT") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { invoiceId } = await params;

  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: { items: true, client: true },
  });

  if (!invoice) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // While Stripe (or "let the client choose") is on, the link staff copy or
  // WhatsApp for an unpaid, already-sent invoice is our /pay page — even if
  // the email that went out carried a Fire link (which still works too).
  if (invoice.paymentUrl && invoice.status !== "paid" && invoice.status !== "cancelled" && (await activeGateway()) !== "fire") {
    return NextResponse.json({ ...invoice, paymentUrl: await payLink("invoice", invoice.id) });
  }
  return NextResponse.json(invoice);
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  if (session.user.role === "CLIENT") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { invoiceId } = await params;

  const existing = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: { items: true },
  });

  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const body = await req.json();

  // ── Mark UNPAID (reverse a mistaken mark-paid) ─────────────────────
  // A paid invoice is otherwise locked, but it must be possible to undo
  // a payment that was recorded in error (e.g. before the funds actually
  // landed in the Fire account). The ONLY change allowed on a paid
  // invoice is reverting it to unpaid — everything else stays blocked.
  // This fully reverses the mark-paid side effects so the books match
  // reality: clear paidAt, remove the income-tracker credit, and revert
  // the FireBuddy mirror back to "sent".
  if (existing.status === "paid") {
    const meaningfulKeys = Object.keys(body).filter(
      (k) => body[k] !== undefined,
    );
    const onlyUnpay =
      body.status === "sent" &&
      meaningfulKeys.every((k) => k === "status");
    // Showing/hiding the contact block changes nothing financial, so it's
    // allowed on a paid invoice (a school may want it re-printed).
    const onlyContactToggle =
      meaningfulKeys.length > 0 && meaningfulKeys.every((k) => k === "showContactDetails");
    if (onlyContactToggle) {
      const updated = await prisma.invoice.update({
        where: { id: invoiceId },
        data: { showContactDetails: body.showContactDetails === true },
        include: { items: true, client: true },
      });
      return NextResponse.json(updated);
    }
    if (!onlyUnpay) {
      return NextResponse.json(
        { error: "Cannot edit a paid invoice. Mark it unpaid first if needed." },
        { status: 400 },
      );
    }

    const reverted = await prisma.invoice.update({
      where: { id: invoiceId },
      data: { status: "sent", paidAt: null, paidMethod: null },
      include: { items: true, client: true },
    });

    // 1. Remove the income-tracker credit so private income isn't
    //    inflated by a payment that didn't actually arrive.
    try {
      await prisma.incomeEntry.deleteMany({
        where: { source: "INVOICE", reference: invoiceId },
      });
    } catch (err) {
      console.error("[invoice/PATCH] income tracker reversal failed:", err);
    }

    // 2. Revert the FireBuddy mirror back to "sent" (best-effort).
    if (reverted.firebuddyInvoiceId) {
      try {
        const settings = await prisma.paymentSettings.findUnique({
          where: { id: "default" },
        });
        if (settings?.apiKey) {
          const fb = new FireBuddy(settings.apiKey);
          await fb.updateInvoice(reverted.firebuddyInvoiceId, { status: "sent" });
        }
      } catch (err) {
        console.error("[invoice/PATCH] FireBuddy un-pay mirror failed:", err);
      }
    }

    // 3. Audit the reversal.
    await recordAudit({
      actorId: session.user.id,
      actorLabel: `${session.user.name ?? "?"} <${session.user.email ?? "?"}>`,
      action: "invoice.send",
      targetType: "invoice",
      targetId: invoiceId,
      meta: {
        action: "mark.unpaid.manual",
        invoiceNumber: existing.invoiceNumber,
        previousStatus: "paid",
        total: existing.total,
        currency: existing.currency,
      },
      req,
    });

    return NextResponse.json(reverted);
  }
  const { clientName, clientEmail, clientAddress, clientId, dueDate, notes, status, items, bankTransfer, showContactDetails, paidMethod, paidAt } = body;

  // Build the update payload
  const data: Record<string, unknown> = {};

  if (clientName !== undefined) data.clientName = clientName.trim();
  if (clientEmail !== undefined) data.clientEmail = clientEmail.toLowerCase().trim();
  if (clientAddress !== undefined)
    data.clientAddress = typeof clientAddress === "string" && clientAddress.trim()
      ? clientAddress.trim()
      : null;
  if (bankTransfer !== undefined) data.bankTransfer = bankTransfer === true;
  if (showContactDetails !== undefined) data.showContactDetails = showContactDetails === true;
  if (clientId !== undefined) data.clientId = clientId || null;
  if (dueDate !== undefined) data.dueDate = new Date(dueDate);
  if (notes !== undefined) data.notes = notes || null;
  if (status !== undefined) {
    const validStatuses = ["draft", "sent", "paid", "overdue", "cancelled"];
    if (!validStatuses.includes(status)) {
      return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    }
    data.status = status;
    if (status === "paid") {
      // When the money actually arrived. Admin can back-date a manual
      // mark (a bank transfer noticed days later); anything unparseable
      // or in the future falls back to now.
      const when = typeof paidAt === "string" ? new Date(paidAt) : null;
      data.paidAt =
        when && !Number.isNaN(when.getTime()) && when.getTime() <= Date.now() + 864e5
          ? when
          : new Date();
      // Record HOW it was paid. A manual mark is off-Fire by definition
      // (Fire-confirmed payments come in via sync/webhook as "fire"), so
      // capture cash / bank_transfer / card / other; default to "other".
      const validMethods = ["fire", "cash", "bank_transfer", "card", "other"];
      data.paidMethod = validMethods.includes(paidMethod) ? paidMethod : "other";
    }
  }

  // If items are provided, full-replace and recalculate totals
  if (Array.isArray(items)) {
    if (items.length === 0) {
      return NextResponse.json({ error: "At least one item is required" }, { status: 400 });
    }

    for (const item of items) {
      if (!item.description || typeof item.description !== "string") {
        return NextResponse.json({ error: "Each item must have a description" }, { status: 400 });
      }
      if (typeof item.quantity !== "number" || item.quantity < 1) {
        return NextResponse.json({ error: "Each item must have a valid quantity" }, { status: 400 });
      }
      // Negative = a discount line, as on create.
      if (typeof item.unitPrice !== "number" || !Number.isFinite(item.unitPrice)) {
        return NextResponse.json({ error: "Each item must have a valid unitPrice" }, { status: 400 });
      }
    }
    const editSubtotal = items.reduce(
      (sum: number, i: { quantity: number; unitPrice: number }) => sum + i.quantity * i.unitPrice,
      0,
    );
    if (editSubtotal < 0) {
      return NextResponse.json({ error: "The total can't be negative — check the discount amount." }, { status: 400 });
    }

    const calculatedItems = items.map((item: { description: string; quantity: number; unitPrice: number }) => ({
      description: item.description,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      amount: item.quantity * item.unitPrice,
    }));

    const subtotal = calculatedItems.reduce((sum: number, item: { amount: number }) => sum + item.amount, 0);

    // Tax: re-apply the existing invoice's rate (proportionally) unless the client
    // sent a new taxRate value. We derive it from the existing stored tax/subtotal,
    // falling back to 0 when the old subtotal is 0 to avoid divide-by-zero.
    let tax = 0;
    const dataWithTax = data as { taxRate?: unknown };
    if (typeof dataWithTax.taxRate === "number" && dataWithTax.taxRate > 0) {
      tax = Math.round((subtotal * (dataWithTax.taxRate as number)) / 100);
      // Strip the transient taxRate key — it's not a column on Invoice.
      delete dataWithTax.taxRate;
    } else if (typeof dataWithTax.taxRate === "number" && dataWithTax.taxRate === 0) {
      tax = 0;
      delete dataWithTax.taxRate;
    } else if (existing.subtotal > 0 && existing.tax > 0) {
      const existingRate = (existing.tax / existing.subtotal) * 100;
      tax = Math.round((subtotal * existingRate) / 100);
    }
    const total = subtotal + tax;

    const invoice = await prisma.$transaction(async (tx) => {
      // Delete all existing items
      await tx.invoiceItem.deleteMany({ where: { invoiceId } });

      // Update invoice with new totals and create new items
      return tx.invoice.update({
        where: { id: invoiceId },
        data: {
          ...data,
          subtotal,
          tax,
          total,
          items: { create: calculatedItems },
        },
        include: { items: true, client: true },
      });
    });

    return NextResponse.json(invoice);
  }

  // No items change — just update fields
  const invoice = await prisma.invoice.update({
    where: { id: invoiceId },
    data,
    include: { items: true, client: true },
  });

  // Status transitions are worth recording.
  if (data.status === "cancelled" && existing.status !== "cancelled") {
    await recordAudit({
      actorId: session.user.id,
      actorLabel: `${session.user.name ?? "?"} <${session.user.email ?? "?"}>`,
      action: "invoice.cancel",
      targetType: "invoice",
      targetId: invoiceId,
      meta: {
        invoiceNumber: existing.invoiceNumber,
        previousStatus: existing.status,
      },
      req,
    });
  }

  // ── Manual mark-as-paid: do everything the FireBuddy webhook
  //    would have done if it had fired. Patrick added this fallback
  //    after seeing a paid invoice that the webhook hadn't picked
  //    up. Mirrors src/app/api/webhooks/firebuddy/route.ts so the
  //    two paths produce the same final state.
  if (data.status === "paid" && existing.status !== "paid") {
    // 1. Credit the private income tracker (idempotent on source+ref).
    if (invoice.total > 0) {
      try {
        await prisma.incomeEntry.upsert({
          where: { source_reference: { source: "INVOICE", reference: invoice.id } },
          update: {
            amount: invoice.total,
            description: `${invoice.invoiceNumber} — ${invoice.clientName}`,
          },
          create: {
            amount: invoice.total,
            source: "INVOICE",
            reference: invoice.id,
            description: `${invoice.invoiceNumber} — ${invoice.clientName}`,
            occurredAt: new Date(),
          },
        });
      } catch (err) {
        console.error("[invoice/PATCH] income tracker credit failed:", err);
      }
    }

    // 2. Mirror the paid status to FireBuddy Accounting (if we
    //    created an invoice there at send-time). Best-effort —
    //    payment is already recorded locally.
    if (invoice.firebuddyInvoiceId) {
      try {
        const settings = await prisma.paymentSettings.findUnique({
          where: { id: "default" },
        });
        if (settings?.apiKey) {
          const fb = new FireBuddy(settings.apiKey);
          await fb.updateInvoice(invoice.firebuddyInvoiceId, { status: "paid" });
        }
      } catch (err) {
        console.error("[invoice/PATCH] FireBuddy mirror update failed:", err);
      }
    }

    // 3. Audit so we can tell apart webhook vs manual marks.
    await recordAudit({
      actorId: session.user.id,
      actorLabel: `${session.user.name ?? "?"} <${session.user.email ?? "?"}>`,
      action: "invoice.send", // closest existing verb; "mark.paid" specific verb is overkill for v1
      targetType: "invoice",
      targetId: invoiceId,
      meta: {
        action: "mark.paid.manual",
        invoiceNumber: existing.invoiceNumber,
        previousStatus: existing.status,
        total: invoice.total,
        currency: invoice.currency,
      },
      req,
    });

    // Receipt to the client (Claire, Nov 2026). On by default; the
    // Mark paid form can untick it.
    if (body.sendReceipt !== false) {
      const receiptSent = await sendInvoiceReceipt(invoice.id);
      return NextResponse.json({ ...invoice, receiptSent });
    }
  }

  return NextResponse.json(invoice);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  if (session.user.role === "CLIENT") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { invoiceId } = await params;

  const existing = await prisma.invoice.findUnique({
    where: { id: invoiceId },
  });

  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (existing.status === "paid") {
    return NextResponse.json({ error: "Cannot delete a paid invoice" }, { status: 400 });
  }

  await prisma.invoice.delete({ where: { id: invoiceId } });

  await recordAudit({
    actorId: session.user.id,
    actorLabel: `${session.user.name ?? "?"} <${session.user.email ?? "?"}>`,
    action: "invoice.delete",
    targetType: "invoice",
    targetId: invoiceId,
    meta: {
      invoiceNumber: existing.invoiceNumber,
      total: existing.total,
      currency: existing.currency,
      clientId: existing.clientId,
      previousStatus: existing.status,
    },
    req,
  });

  return NextResponse.json({ success: true });
}
