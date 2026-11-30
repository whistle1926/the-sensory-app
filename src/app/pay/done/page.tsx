/**
 * Where Stripe returns an invoice payer. Confirms the payment with Stripe
 * there and then (so it doesn't wait on the webhook) and says thank you.
 */
import { prisma } from "@/lib/prisma";
import { checkInvoiceFirePayment, checkInvoiceStripePayment } from "@/lib/invoice-reconcile";

export const dynamic = "force-dynamic";

export default async function PayDonePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const cancelled = sp.cancelled === "1";
  let title = "Thank you";
  let body = "Your payment has been received. A receipt is on its way to your inbox.";

  if (sp.kind === "invoice" && sp.id) {
    const inv = await prisma.invoice.findUnique({
      where: { id: sp.id },
      select: { invoiceNumber: true, status: true },
    });
    if (!inv) {
      title = "Not found";
      body = "We couldn't find that invoice.";
    } else if (cancelled) {
      title = "Payment not completed";
      body = `No payment was taken for ${inv.invoiceNumber}. You can use the Pay now link in your email whenever you're ready.`;
    } else {
      const paid =
        inv.status === "paid" ||
        (await checkInvoiceStripePayment(sp.id).catch(() => false)) ||
        (await checkInvoiceFirePayment(sp.id).catch(() => false));
      if (paid) {
        title = "Thank you — payment received";
        body = `${inv.invoiceNumber} is now paid. A receipt is on its way to your inbox.`;
      } else {
        title = "Payment processing";
        body = `We're just confirming your payment for ${inv.invoiceNumber}. You'll get a receipt by email as soon as it's through.`;
      }
    }
  }

  return (
    <div style={{ minHeight: "100vh", background: "#FFF8EC", fontFamily: "Arial, Helvetica, sans-serif", color: "#12235B" }}>
      <div style={{ maxWidth: 520, margin: "0 auto", padding: "60px 16px" }}>
        <div style={{ background: "#fff", border: "3px solid #12235B", borderRadius: 24, padding: 32, textAlign: "center" }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/logo.jpg" alt="The Sensory Submarine" width={90} style={{ display: "block", margin: "0 auto 16px" }} />
          <h1 style={{ fontSize: 22, margin: "0 0 10px" }}>{title}</h1>
          <p style={{ fontSize: 15, lineHeight: 1.6, color: "#3D4A6B", margin: 0 }}>{body}</p>
          <p style={{ fontSize: 13, color: "#6B7794", margin: "20px 0 0" }}>
            Questions? Email <a href="mailto:admin@thesensorysubmarine.com">admin@thesensorysubmarine.com</a>
          </p>
        </div>
      </div>
    </div>
  );
}
