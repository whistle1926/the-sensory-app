import { NextRequest, NextResponse } from "next/server";
import { activeGateway, stripePayUrl } from "@/lib/payment-gateway";
import { randomUUID } from "crypto";
import { sendBookingReferralForm } from "@/lib/booking-referral";
import { computeAvailability } from "@/lib/availability";
import { bookingDayKey } from "@/lib/booking-duration";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { sendLateBookingReminders } from "@/lib/booking-reminder";
import { FireBuddy } from "@/lib/firebuddy";
import { ensureParentAccount } from "@/lib/parent-account";
import { DEPOSIT_SERVICES } from "@/lib/booking-terms";
import {
  getTermsConfig,
  clausesForServiceFromDb,
} from "@/lib/booking-terms-store";
import {
  getEnabledAutomation,
  renderTemplate,
  variablesForBooking,
  buildCalendarLink,
  sendBookingConfirmationEmail,
  sendBookingPendingEmail,
  PRACTICE_ADMIN_EMAIL,
} from "@/lib/booking-automation";
import { sendTransactionalEmail } from "@/lib/email";
import { insertBookingEvent } from "@/lib/google-calendar";

export async function POST(req: NextRequest) {
  const body = await req.json();
  const {
    service,
    date,
    time,
    duration,
    price,
    clientName,
    clientEmail,
    clientPhone,
    notes,
    acceptedTermsVersion,
    acceptedClauses,
  } = body;

  // Slots the client picked. A single appointment posts { date, time };
  // a block posts slots: [{ date, time }, ...]. Normalise both to one
  // array so the rest of the flow doesn't care which it was.
  const rawSlots: Array<{ date?: unknown; time?: unknown }> = Array.isArray(
    body.slots,
  ) && body.slots.length > 0
    ? body.slots
    : [{ date, time }];
  const slots = rawSlots
    .filter(
      (s): s is { date: string; time: string } =>
        !!s && typeof s.date === "string" && typeof s.time === "string",
    )
    .map((s) => ({ date: new Date(s.date), time: s.time }))
    .filter((s) => Number.isFinite(s.date.getTime()));

  if (!service || slots.length === 0 || !clientName || !clientEmail) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  // Two sessions can't be at the same date+time as each other.
  const slotKeys = slots.map((s) => `${s.date.toISOString()}_${s.time}`);
  if (new Set(slotKeys).size !== slotKeys.length) {
    return NextResponse.json(
      { error: "You've picked the same appointment twice — choose different times." },
      { status: 400 },
    );
  }

  // Validate email
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(clientEmail)) {
    return NextResponse.json({ error: "Invalid email address" }, { status: 400 });
  }

  // Staff booking on a client's behalf (manual booking from the admin
  // dashboard, e.g. a phone enquiry) skips the public T&C gate — the
  // parent isn't sitting at the form ticking boxes.
  const session = await auth();
  const isStaffBooking =
    !!session?.user && session.user.role !== "CLIENT";

  // Booking paused ("Enquire only"): the public page shows enquiry links,
  // and this stops anyone posting a booking directly. Staff are unaffected.
  if (!isStaffBooking) {
    const sf = await prisma.storefrontConfig.findUnique({
      where: { id: "default" },
      select: { bookingEnquireOnly: true },
    });
    if (sf?.bookingEnquireOnly) {
      return NextResponse.json(
        { error: "Online booking is paused at the moment — please send us an enquiry and we'll be in touch to arrange a time." },
        { status: 403 },
      );
    }
  }

  const termsCfg = await getTermsConfig();
  if (!isStaffBooking) {
    // Validate T&C agreement: client must have ticked every applicable
    // clause and submitted with the live terms version. We re-derive the
    // expected list server-side so a mischievous client can't strip clauses.
    const expectedClauseIds = (
      await clausesForServiceFromDb(service)
    ).map((c) => c.id);
    const submittedIds: string[] = Array.isArray(acceptedClauses) ? acceptedClauses : [];
    const allTicked = expectedClauseIds.every((id) => submittedIds.includes(id));
    if (!allTicked || acceptedTermsVersion !== termsCfg.version) {
      return NextResponse.json(
        { error: "Please tick all of the terms boxes to confirm your booking." },
        { status: 400 },
      );
    }
  }

  const normalisedEmail = clientEmail.toLowerCase().trim();

  // Resolve the service so we can attribute the booking to its owning
  // associate (or the practice when unassigned). ownerId is snapshotted
  // onto the booking for the per-owner double-book check + admin views.
  const svc = await prisma.bookingService.findUnique({
    where: { slug: service },
    select: {
      id: true,
      ownerId: true,
      pricePence: true,
      durationLabel: true,
      durationMinutes: true,
      minSessions: true,
      maxSessions: true,
      packagePrice: true,
      title: true,
      locationLabel: true,
    },
  });
  // "Other" — a one-off that isn't in the service catalogue (Claire booking in
  // a handwriting assessment, say). Only staff can do this: a public booking
  // must name a real service, or anyone could invent a service and a price.
  // For a custom booking the typed text IS the service label, and the price
  // and length come from what staff entered.
  if (!svc) {
    if (!isStaffBooking) {
      return NextResponse.json({ error: "Unknown service." }, { status: 400 });
    }
    if (typeof service !== "string" || !service.trim() || service.length > 120) {
      return NextResponse.json(
        { error: "Say what the appointment is (up to 120 characters)." },
        { status: 400 },
      );
    }
    if (
      price !== undefined &&
      price !== null &&
      (typeof price !== "number" || !Number.isInteger(price) || price < 0 || price > 500000)
    ) {
      return NextResponse.json({ error: "That price doesn't look right." }, { status: 400 });
    }
    if (duration !== undefined && (typeof duration !== "string" || duration.length > 60)) {
      return NextResponse.json({ error: "Keep the length short, e.g. 60 minutes." }, { status: 400 });
    }
  }

  // A staff member booking manually can hand the appointment to a specific
  // therapist, overriding the service's usual owner — the phone enquiry that
  // Grace will actually see, on a service nobody is assigned to. Only honoured
  // for staff bookings; a public booking always follows the service.
  let ownerId = svc?.ownerId ?? null;
  if (isStaffBooking && typeof body.ownerId === "string" && body.ownerId) {
    const chosen = await prisma.user.findUnique({
      where: { id: body.ownerId },
      select: { id: true, role: true, isAutomation: true },
    });
    if (!chosen || chosen.role === "CLIENT" || chosen.isAutomation) {
      return NextResponse.json(
        { error: "That therapist doesn't exist." },
        { status: 400 },
      );
    }
    ownerId = chosen.id;
  }

  // How many dates is this service allowed in one booking? 1/1 for an
  // ordinary appointment; a block is e.g. 2..5.
  // Staff booking from the back end can book any run of dates (Claire, Nov
  // 2026: a block of small group sessions was refused because the service is
  // set to one date for public bookings).
  const minSessions = isStaffBooking ? 1 : Math.max(1, svc?.minSessions ?? 1);
  // A staff "Other" booking can be a run of dates (same cap as the form).
  const maxSessions = isStaffBooking
    ? 20
    : Math.max(minSessions, svc ? (svc.maxSessions ?? 1) : 10);
  if (slots.length < minSessions || slots.length > maxSessions) {
    return NextResponse.json(
      {
        error:
          minSessions === maxSessions
            ? `Please choose ${minSessions} appointment${minSessions === 1 ? "" : "s"}.`
            : `Please choose between ${minSessions} and ${maxSessions} appointments — you picked ${slots.length}.`,
      },
      { status: 400 },
    );
  }

  // Price + duration come from the SERVICE, not the request. The admin
  // "New booking" form doesn't send them (bookings landed at price=0, so
  // the confirmation email said "Total: £0"), and trusting a public
  // client's `price` would let anyone book at whatever amount they liked.
  // Fall back to the posted values only if the service can't be resolved.
  const resolvedPrice = svc ? svc.pricePence : (price ?? 0);
  const resolvedDuration = svc
    ? svc.durationLabel || `${svc.durationMinutes} minutes`
    : (duration ?? "");

  // Check EVERY requested slot against the SAME owner's calendar. Two
  // different associates can hold the same date/time; one associate can't
  // be booked twice. Owner null = the practice's shared calendar.
  for (const slot of slots) {
    const existing = await prisma.booking.findFirst({
      where: {
        date: slot.date,
        time: slot.time,
        ownerId,
        status: { not: "cancelled" },
      },
    });
    if (existing) {
      const label = slot.date.toLocaleDateString("en-GB", {
        day: "numeric",
        month: "long",
        timeZone: "Europe/London",
      });
      return NextResponse.json(
        {
          error:
            slots.length > 1
              ? `${label} at ${slot.time} has just been taken — please pick another time for that session.`
              : "This time slot is no longer available. Please choose another.",
        },
        { status: 409 },
      );
    }
  }

  // A parent's own booking must also fit the live availability — time off,
  // and appointments that overlap on the therapist's other services. (Staff
  // booking from the back end can still place someone wherever they need.)
  if (!isStaffBooking && svc) {
    for (const slot of slots) {
      const dayKey = bookingDayKey(slot.date);
      const day = new Date(`${dayKey}T00:00:00Z`);
      const free = await computeAvailability(day, day, { serviceId: svc.id, ownerId });
      if (!(free[dayKey] ?? []).includes(slot.time)) {
        return NextResponse.json(
          {
            error:
              slots.length > 1
                ? `${dayKey.split("-").reverse().join("/")} at ${slot.time} isn't available any more — please pick another time for that session.`
                : "This time slot is no longer available. Please choose another.",
          },
          { status: 409 },
        );
      }
    }
  }

  const depositPolicy = DEPOSIT_SERVICES[service];
  const isBlock = slots.length > 1;
  // One id ties a block's sessions together; a single appointment has none.
  const groupId = isBlock ? randomUUID() : null;
  // Each session is priced at the per-session rate; the client pays the
  // sum in a single payment request (see below).
  // A package price covers the whole block: split it across the sessions
  // (any odd penny on the first) so each row still sums to the right total.
  const isPackage = Boolean(svc?.packagePrice) && slots.length > 1;
  const totalPrice = isPackage ? resolvedPrice : resolvedPrice * slots.length;
  const sessionPrice = (i: number) =>
    isPackage
      ? Math.floor(resolvedPrice / slots.length) + (i === 0 ? resolvedPrice % slots.length : 0)
      : resolvedPrice;

  // Earliest slot first, so "session 1 of 5" means what you'd expect and
  // the confirmation lists them in order.
  const ordered = [...slots].sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() || a.time.localeCompare(b.time),
  );

  const created = await prisma.$transaction(
    ordered.map((slot, i) =>
      prisma.booking.create({
        data: {
          service,
          ownerId,
          date: slot.date,
          time: slot.time,
          duration: resolvedDuration,
          price: sessionPrice(i),
          groupId,
          sessionIndex: isBlock ? i + 1 : null,
          clientName,
          clientEmail: normalisedEmail,
          clientPhone: clientPhone || null,
          notes: notes || null,
          acceptedTermsAt: new Date(),
          acceptedTermsVersion: termsCfg.version,
          depositRequired: Boolean(depositPolicy),
          depositAmount: depositPolicy?.amountPence ?? 0,
        },
      }),
    ),
  );
  // The first session represents the booking in emails/redirects.
  const booking = created[0];
  const bookingDate = booking.date;
  const firstTime = booking.time;

  // Notify the owning associate (best-effort) that they have a new
  // booking. Routed to the service owner's email; unassigned/practice
  // services fall back to the practice inbox (EmailSettings.senderEmail)
  // so they still reach someone. Never blocks the booking.
  void notifyOwnerOfBooking({
    ownerId,
    clientName,
    clientEmail: normalisedEmail,
    service,
    date: bookingDate,
    time: firstTime,
    extraSessions: created.length - 1,
  }).catch((err) => console.error("Owner booking notification failed:", err));

  // The daily reminder sweep only looks a day ahead, so anything booked
  // after this morning's run for tomorrow would never get a reminder. Send
  // those now. Best-effort and non-blocking, like the notifications above.
  void sendLateBookingReminders(
    created.map((b) => ({
      id: b.id,
      service: b.service,
      date: b.date,
      time: b.time,
      duration: b.duration,
      clientName: b.clientName,
      clientEmail: b.clientEmail,
    })),
  ).catch((err) => console.error("Late booking reminder failed:", err));

  // Write each session into the owner's Google Calendar if they've connected
  // OAuth write-sync (Settings → Calendar). Best-effort and non-blocking:
  // any failure is swallowed so it can never break the booking; the one-click
  // "Add to Google Calendar" button in the owner email remains the fallback.
  void syncBookingsToGoogleCalendar({
    ownerId,
    bookings: created.map((b) => ({ id: b.id, date: b.date, time: b.time })),
    serviceTitle: svc?.title ?? service,
    durationMinutes: svc?.durationMinutes ?? 60,
    location: svc?.locationLabel ?? undefined,
    clientName,
    clientEmail: normalisedEmail,
    clientPhone: clientPhone || undefined,
    notes: notes || undefined,
  }).catch((err) => console.error("Google Calendar sync failed:", err));

  // Auto-create CLIENT user account (+ password setup token + email)
  let accountCreated = false;
  try {
    const result = await ensureParentAccount({
      email: normalisedEmail,
      name: clientName,
      origin: req.nextUrl.origin,
    });
    accountCreated = result.created;
  } catch (err) {
    // Don't block the booking on user-creation failure
    console.error("Auto-create account failed:", err);
  }

  // Will this booking send the client to pay? Only then do we hold off on
  // the confirmation email. Fetched here (earlier than before) so the email
  // decision below can depend on it.
  const paymentSettings = await prisma.paymentSettings.findUnique({
    where: { id: "default" },
  });
  const willTakePayment =
    Boolean(paymentSettings?.enabled && paymentSettings.apiKey) &&
    totalPrice > 0;

  // Referral form. A parent's own paid booking gets it once they've paid
  // (completeBookingPayment / the Fire webhook). A booking made from the
  // back end, or one with nothing to pay, would otherwise never get it, so
  // send it now. Idempotent and best-effort.
  if (isStaffBooking || !willTakePayment) {
    try {
      await sendBookingReferralForm(booking.id);
    } catch (err) {
      console.error("Referral form send failed:", err);
    }
  }

  // Email the client. A booking that still needs paying gets a "we've got
  // it, slot held, complete payment" note — NOT a confirmation, so nobody
  // is told they're confirmed before they've paid (Grace, Sept 2026). The
  // real confirmation is sent on payment (completeBookingPayment). A free
  // or no-payment booking is confirmed right away, so it gets the
  // confirmation now as before. Best-effort — never fail the booking on it.
  // The "complete payment" email is sent further down, once the Fire payment
  // exists, so it can carry the Pay now link. Sending it first meant a client
  // booked by staff from the back end had no way to pay until the reminder.
  const sendPending = (paymentUrl: string | null) =>
    sendBookingPendingEmail({
      to: normalisedEmail,
      clientName,
      service: svc?.title ?? service,
      date: bookingDate,
      time: firstTime,
      sessionCount: created.length,
      paymentUrl,
      totalPence: totalPrice,
    }).catch((err) => console.error("Booking pending email failed:", err));

  if (!willTakePayment) {
    void sendBookingConfirmationEmail({
      to: normalisedEmail,
      clientName,
      service,
      date: bookingDate,
      time: firstTime,
      duration: resolvedDuration,
      pricePence: totalPrice,
      depositPence: depositPolicy?.amountPence,
      sessions: ordered,
    }).catch((err) => console.error("Booking confirmation email failed:", err));
  }

  // Stripe as the gateway: a signed /pay link (one checkout for the whole
  // block), no Fire request needed.
  if ((await activeGateway()) === "stripe" && totalPrice > 0) {
    const paymentUrl = stripePayUrl("booking", booking.id);
    if (willTakePayment) void sendPending(paymentUrl);
    return NextResponse.json({
      success: true,
      bookingId: booking.id,
      paymentUrl,
      accountCreated,
    });
  }

  if (paymentSettings?.enabled && paymentSettings.apiKey) {
    try {
      const fb = new FireBuddy(paymentSettings.apiKey);
      const origin = req.nextUrl.origin;
      // ONE payment request for the whole booking — for a block that's
      // the total for every session, not one charge per date. The webhook
      // resolves a "group:" reference to all of the block's sessions.
      const payment = await fb.createPayment({
        amount: totalPrice / 100, // pence → pounds
        currency: "GBP",
        description: isBlock
          ? `${svc?.title ?? service} — ${slots.length} sessions — ${clientName}`
          : `${service} — ${clientName}`,
        reference: groupId ? `group:${groupId}` : booking.id,
        email: normalisedEmail,
        returnUrl: `${origin}/book/success?booking=${booking.id}${accountCreated ? "&newAccount=1" : ""}`,
      });

      // Stamp the payment on every session of the booking.
      await prisma.booking.updateMany({
        where: groupId ? { groupId } : { id: booking.id },
        data: { paymentRef: payment.code },
      });

      if (willTakePayment) void sendPending(payment.paymentUrl);

      return NextResponse.json({
        success: true,
        bookingId: booking.id,
        paymentUrl: payment.paymentUrl,
        accountCreated,
      });
    } catch (err) {
      console.error("FireBuddy payment creation failed:", err);
      // Booking is still created — fall through to non-payment response.
      // Still tell the client their slot is held; the email says a payment
      // link will follow rather than pointing at one that doesn't exist.
      if (willTakePayment) void sendPending(null);
    }
  }

  // No payment integration or payment creation failed
  return NextResponse.json({ success: true, bookingId: booking.id, accountCreated });
}

export async function GET() {
  // Staff-only: list all bookings (for future calendar management).
  // Previously this had a doc comment saying "Admin-only" but no
  // auth check — and since /api/* is excluded from the global
  // middleware, anyone hitting the URL got client names, emails,
  // phone numbers and notes for every booking. Now gated.
  const session = await auth();
  if (!session?.user)
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  if (session.user.role === "CLIENT")
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  // Associates (TEAM_MANAGER) see only the bookings for services they
  // own; SUPER_ADMIN sees everything. Legacy/practice bookings (owner
  // null) stay with the admins.
  const ownerScope =
    session.user.role === "SUPER_ADMIN"
      ? {}
      : { ownerId: session.user.id };

  // Bounded + column-scoped: only the fields the calendar/list render,
  // and a hard cap so the payload can't grow without limit as bookings
  // accumulate. 1000 covers well beyond a single practice's live load.
  const bookings = await prisma.booking.findMany({
    orderBy: { date: "asc" },
    where: { status: { not: "cancelled" }, ...ownerScope },
    take: 1000,
    select: {
      id: true,
      service: true,
      date: true,
      time: true,
      duration: true,
      price: true,
      clientName: true,
      clientEmail: true,
      status: true,
      paymentStatus: true,
      referralNotNeeded: true,
    },
  });

  return NextResponse.json(bookings);
}

/**
 * Write each session of a booking into the owning associate's Google
 * Calendar, if they've connected OAuth write-sync. Stores the created event
 * id on each booking row so cancellation can delete it later. Entirely
 * best-effort — never throws, and does nothing if the owner isn't connected
 * or the service is unassigned.
 */
async function syncBookingsToGoogleCalendar(args: {
  ownerId: string | null;
  bookings: Array<{ id: string; date: Date; time: string }>;
  serviceTitle: string;
  durationMinutes: number;
  location?: string;
  clientName: string;
  clientEmail: string;
  clientPhone?: string;
  notes?: string;
}) {
  if (!args.ownerId) return;
  const owner = await prisma.user.findUnique({
    where: { id: args.ownerId },
    select: { googleRefreshToken: true, googleCalendarId: true },
  });
  if (!owner?.googleRefreshToken) return;

  const descriptionLines = [
    `Client: ${args.clientName}`,
    `Email: ${args.clientEmail}`,
    args.clientPhone ? `Phone: ${args.clientPhone}` : null,
    args.notes ? `Notes: ${args.notes}` : null,
    "",
    "Booked via The Sensory Submarine portal.",
  ].filter(Boolean);
  const description = descriptionLines.join("\n");
  const isBlock = args.bookings.length > 1;

  for (let i = 0; i < args.bookings.length; i++) {
    const b = args.bookings[i];
    const summary = isBlock
      ? `${args.serviceTitle} (${i + 1}/${args.bookings.length}) — ${args.clientName}`
      : `${args.serviceTitle} — ${args.clientName}`;
    const eventId = await insertBookingEvent({
      refreshToken: owner.googleRefreshToken,
      calendarId: owner.googleCalendarId,
      summary,
      description,
      location: args.location,
      date: b.date,
      time: b.time,
      durationMinutes: args.durationMinutes,
    });
    if (eventId) {
      await prisma.booking
        .update({ where: { id: b.id }, data: { googleEventId: eventId } })
        .catch(() => {
          /* row update is best-effort; event still exists in Google */
        });
    }
  }
}

/** Email a "new booking" heads-up to the staff member responsible, with a
 *  one-click "Add to Google Calendar" button so it lands in their Google
 *  diary (our email provider can't attach a real .ics invite, so a Google
 *  render link is the reliable no-login way to get it there).
 *
 *  Recipient: the owning associate if the service has one; otherwise the
 *  practice admin inbox (emailSettings.senderEmail) so unassigned/practice
 *  bookings still reach a calendar. Best-effort — returns quietly if there's
 *  no usable recipient. */
async function notifyOwnerOfBooking(args: {
  ownerId: string | null;
  clientName: string;
  clientEmail: string;
  service: string;
  date: Date;
  time: string;
  /** Sessions booked beyond the first — >0 means this was a block, so the
   * therapist knows more dates are in their calendar. */
  extraSessions?: number;
}) {
  // Resolve the recipient: owner if set, else the practice admin inbox.
  let toEmail: string | null = null;
  let toName: string | null = null;
  if (args.ownerId) {
    const owner = await prisma.user.findUnique({
      where: { id: args.ownerId },
      select: { email: true, name: true },
    });
    toEmail = owner?.email ?? null;
    toName = owner?.name ?? null;
  } else {
    const settings = await prisma.emailSettings.findUnique({
      where: { id: "default" },
      select: { senderEmail: true },
    });
    toEmail = settings?.senderEmail ?? null;
    toName = null; // practice inbox — no personal greeting
  }
  if (!toEmail) return;

  const svc = await prisma.bookingService.findUnique({
    where: { slug: args.service },
    select: { title: true, durationMinutes: true },
  });
  const serviceTitle = svc?.title ?? args.service;
  const durationMinutes = svc?.durationMinutes ?? 60;
  // Label the calendar day AS SEEN IN LONDON — the stored instant can sit at
  // 23:00 UTC the night before during BST, so formatting in UTC would show
  // the wrong day. Europe/London keeps it on the day staff actually expect.
  const dateLabel = args.date.toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Europe/London",
  });

  // One-click "add to Google Calendar" for THIS appointment (first session
  // of a block). buildCalendarLink derives the London day + applies
  // ctz=Europe/London, so it's correct across BST/GMT with no date-maths here.
  const calLink = buildCalendarLink({
    title: `${serviceTitle} — ${args.clientName}`,
    date: args.date,
    time: args.time,
    durationMinutes,
  });
  const calButton = `<p style="margin:20px 0;">
  <a href="${calLink}" style="display:inline-block;background:#1a1a2e;color:#fff;text-decoration:none;padding:12px 24px;border-radius:10px;font-weight:600;font-size:14px;">📅 Add to Google Calendar</a>
</p>`;

  const extra = args.extraSessions ?? 0;
  const subject = `New booking: ${serviceTitle} — ${dateLabel} at ${args.time}`;
  // Copy the practice admin inbox (Claire) on every new booking so someone
  // is always watching, even for an associate-owned service. Skip the copy
  // if the owner IS the admin inbox, to avoid a duplicate.
  const recipients = Array.from(new Set([toEmail, PRACTICE_ADMIN_EMAIL]));
  for (const rcpt of recipients) {
  await sendTransactionalEmail({
    to: rcpt,
    subject,
    html: `<p>Hi ${toName?.split(" ")[0] ?? "there"},</p>
<p>You have a new booking for <strong>${serviceTitle}</strong>${
      extra > 0 ? ` — a block of ${extra + 1} sessions` : ""
    }.</p>
<ul>
  <li><strong>${extra > 0 ? "First session" : "When"}:</strong> ${dateLabel} at ${args.time}</li>
  ${extra > 0 ? `<li><strong>Plus:</strong> ${extra} further session${extra === 1 ? "" : "s"} — add each of those from the portal's booking list</li>` : ""}
  <li><strong>Client:</strong> ${args.clientName} (${args.clientEmail})</li>
</ul>
${calButton}
<p style="font-size:12px;color:#777;">It's also on your bookings page in the portal. The button above adds it to your Google Calendar in one click${extra > 0 ? " (the first session — the block's other dates can be added from the portal)" : ""}.</p>`,
  });
  }
}

function formatPrice(pence: number): string {
  return `£${(pence / 100).toFixed(pence % 100 === 0 ? 0 : 2)}`;
}
