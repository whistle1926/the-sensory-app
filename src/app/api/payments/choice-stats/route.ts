/**
 * GET /api/payments/choice-stats — on the "choose how to pay" page, how many
 * clients picked card vs bank, and how many of each went on to pay that way.
 * Staff only. Last 90 days.
 */
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { activeGateway } from "@/lib/payment-gateway";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  if (session.user.role === "CLIENT") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const since = new Date(Date.now() - 90 * 864e5);
  const choices = await prisma.paymentChoice.findMany({
    where: { createdAt: { gte: since } },
    select: { kind: true, itemId: true, method: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  const ids = (k: string) => [...new Set(choices.filter((c) => c.kind === k).map((c) => c.itemId))];
  const [invoices, bookings, purchases] = await Promise.all([
    prisma.invoice.findMany({ where: { id: { in: ids("invoice") } }, select: { id: true, status: true, paidMethod: true } }),
    prisma.booking.findMany({ where: { id: { in: ids("booking") } }, select: { id: true, paymentStatus: true, paidMethod: true } }),
    prisma.coursePurchase.findMany({ where: { id: { in: ids("course") } }, select: { id: true, paymentStatus: true, paymentRef: true } }),
  ]);
  // How each item was actually paid: "card" (Stripe), "bank" (Fire) or null.
  const paidVia = new Map<string, "card" | "bank" | null>();
  const via = (m: string | null | undefined) => (m === "stripe" ? "card" : m === "fire" ? "bank" : null);
  for (const i of invoices) paidVia.set(`invoice:${i.id}`, i.status === "paid" ? via(i.paidMethod) : null);
  for (const b of bookings) paidVia.set(`booking:${b.id}`, b.paymentStatus === "paid" ? via(b.paidMethod) : null);
  for (const p of purchases)
    paidVia.set(`course:${p.id}`, p.paymentStatus === "paid" ? (p.paymentRef?.startsWith("stripe:") ? "card" : "bank") : null);

  const stat = (method: "card" | "bank") => {
    const items = new Set(choices.filter((c) => c.method === method).map((c) => `${c.kind}:${c.itemId}`));
    const paid = [...items].filter((k) => paidVia.get(k) === method).length;
    return { chose: items.size, paid };
  };

  return NextResponse.json({
    gateway: await activeGateway(),
    since: choices[0]?.createdAt ?? null,
    people: new Set(choices.map((c) => `${c.kind}:${c.itemId}`)).size,
    card: stat("card"),
    bank: stat("bank"),
  });
}
