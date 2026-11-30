"use client";

/**
 * "Card or bank?" results from the /pay choice page — how many clients
 * picked each, and how many went on to pay that way. Shown on Payment
 * requests once there's something to show (Paddy, Dec 2026).
 */
import { useEffect, useState } from "react";

interface Stats {
  gateway: "fire" | "stripe" | "both";
  since: string | null;
  people: number;
  card: { chose: number; paid: number };
  bank: { chose: number; paid: number };
}

function pct(paid: number, chose: number): string {
  return chose ? `${Math.round((paid / chose) * 100)}%` : "—";
}

export function PaymentChoiceStats() {
  const [s, setS] = useState<Stats | null>(null);
  useEffect(() => {
    fetch("/api/payments/choice-stats", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then(setS)
      .catch(() => {});
  }, []);
  if (!s || (s.gateway !== "both" && s.people === 0)) return null;

  const row = (label: string, sub: string, v: { chose: number; paid: number }) => (
    <div className="flex-1 rounded-xl bg-muted/40 p-3">
      <p className="text-sm font-semibold">{label}</p>
      <p className="text-xs text-muted-foreground">{sub}</p>
      <p className="mt-2 text-2xl font-bold ds-tabular">{pct(v.paid, v.chose)}</p>
      <p className="text-xs text-muted-foreground">
        {v.paid} paid of {v.chose} who chose it
      </p>
    </div>
  );

  return (
    <div data-help="payment-choice-stats" className="rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-sm)]">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">Card or bank? — how clients choose to pay</h2>
        <span className="text-xs text-muted-foreground">
          {s.people === 0
            ? "No choices yet — figures appear as clients use the new Pay now page."
            : `${s.people} client${s.people === 1 ? "" : "s"} in the last 90 days`}
        </span>
      </div>
      {s.people > 0 && (
        <div className="mt-3 flex flex-col gap-3 sm:flex-row">
          {row("Pay by card", "Stripe", s.card)}
          {row("Pay by bank", "Fire", s.bank)}
        </div>
      )}
    </div>
  );
}
