import { NextRequest, NextResponse } from "next/server";
import { fileSubmissionToClient } from "@/lib/form-client-link";
import { createHash } from "crypto";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  sanitiseFormFields,
  sanitiseFormSettings,
  validateSubmission,
  extractSubmitterContact,
  type FormField,
  type SubmissionData,
  type UploadedFile,
} from "@/lib/forms";
import { sendTransactionalEmail, escapeHtml } from "@/lib/email";
import { brandedEmail } from "@/lib/email-layout";
import { ingestReferralSubmission } from "@/lib/referral-intake";

// Lightweight in-memory IP rate limit — good enough for a single Vercel
// instance. Resets when the function cold-starts; if abuse becomes a real
// problem we switch to Upstash or a DB-backed sliding window.
const RECENT_HITS = new Map<string, number[]>();
const WINDOW_MS = 60_000;
const MAX_IN_WINDOW = 5;

function rateLimit(key: string): { ok: boolean; retryAfter?: number } {
  const now = Date.now();
  const arr = (RECENT_HITS.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (arr.length >= MAX_IN_WINDOW) {
    return { ok: false, retryAfter: Math.ceil((arr[0] + WINDOW_MS - now) / 1000) };
  }
  arr.push(now);
  RECENT_HITS.set(key, arr);
  return { ok: true };
}

function hashIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 32);
}

function ipFromRequest(req: NextRequest): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  const realIp = req.headers.get("x-real-ip");
  if (realIp) return realIp.trim();
  return "unknown";
}

function valueToHtml(value: unknown): string {
  if (value === null || value === undefined) return "<em>(blank)</em>";
  if (typeof value === "string") return escapeHtml(value).replace(/\n/g, "<br/>");
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map((v) => escapeHtml(String(v))).join(", ");
  if (typeof value === "object") {
    const v = value as UploadedFile;
    if (v.url && v.filename) {
      return `<a href="${escapeHtml(v.url)}">${escapeHtml(v.filename)}</a>`;
    }
  }
  return escapeHtml(String(value));
}

function buildNotificationHtml(
  formTitle: string,
  fields: FormField[],
  clean: SubmissionData,
): string {
  const rows = fields
    .filter((f) => f.type !== "heading" && f.type !== "paragraph")
    .map((f) => {
      const label = escapeHtml(f.label || f.type);
      const value = valueToHtml(clean[f.id]);
      return `<tr><td style="padding:6px 12px;border-bottom:1px solid #eee;font-weight:600;vertical-align:top;color:#555">${label}</td><td style="padding:6px 12px;border-bottom:1px solid #eee">${value}</td></tr>`;
    })
    .join("");

  return brandedEmail({
    heading: escapeHtml(formTitle),
    bodyHtml: `
      <p style="margin:0 0 12px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#888888;">New submission</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">${rows}</table>`,
  });
}

function renderTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) =>
    vars[key] !== undefined ? vars[key] : `{{${key}}}`,
  );
}

function buildAutoReplyHtml(subject: string, body: string, vars: Record<string, string>): string {
  const rendered = renderTemplate(body, vars);
  return brandedEmail({
    heading: escapeHtml(renderTemplate(subject, vars)),
    bodyHtml: `<div style="white-space:pre-wrap;">${escapeHtml(rendered)}</div>`,
  });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;

  const form = await prisma.form.findUnique({ where: { slug } });
  if (!form || !form.isPublished) {
    return NextResponse.json(
      { error: "This form is no longer accepting responses." },
      { status: 404 },
    );
  }

  // If the form requires login, reject any unauthenticated POST. The client
  // should have been gated before getting here, but this is the hard guarantee.
  const settings = sanitiseFormSettings(form.settings);
  if (settings.requireLogin) {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json(
        { error: "This form requires you to be signed in." },
        { status: 401 },
      );
    }
  }

  const ip = ipFromRequest(req);
  const rl = rateLimit(`${form.id}:${ip}`);
  if (!rl.ok) {
    return NextResponse.json(
      { error: "Too many submissions — please wait a moment and try again." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfter ?? 60) } },
    );
  }

  const body = await req.json().catch(() => ({}));

  // Honeypot — bots fill any field named "website" that isn't in our schema.
  if (typeof body?.website === "string" && body.website.trim() !== "") {
    // Respond 200 so bots don't adapt; but skip all work.
    return NextResponse.json({ ok: true });
  }

  const fields = sanitiseFormFields(form.fields);
  const { ok, clean, errors } = validateSubmission(fields, body?.data);
  if (!ok) {
    return NextResponse.json(
      { error: "Some fields need attention.", fieldErrors: errors },
      { status: 400 },
    );
  }

  const { submitterEmail, submitterName } = extractSubmitterContact(
    fields,
    clean,
  );

  // Associate with an invite token if one was provided.
  let inviteId: string | null = null;
  let inviteClientId: string | null = null;
  let inviteEmail: string | null = null;
  if (typeof body?.token === "string" && body.token) {
    const invite = await prisma.formInvite.findUnique({
      where: { token: body.token },
    });
    if (invite && invite.formId === form.id) {
      inviteId = invite.id;
      inviteClientId = invite.clientId;
      inviteEmail = invite.email;
    }
  }

  const submission = await prisma.formSubmission.create({
    data: {
      formId: form.id,
      inviteId,
      data: clean as unknown as object,
      fieldsSnapshot: fields as unknown as object,
      submitterEmail,
      submitterName,
      ipHash: hashIp(ip),
    },
  });

  // Referral intake — if this form is flagged to create a client, and
  // the submission isn't already tied to an existing client, auto-create/
  // reuse the client and file the submission in their folder. Emailed
  // referral links (Forms → Send, or after a booking) carry an invite with
  // no client yet, so those count as untied too. Best-effort: never block
  // the parent's submission.
  if (settings.createsClient && !inviteClientId) {
    await ingestReferralSubmission({
      submissionId: submission.id,
      formId: form.id,
      fields,
      data: clean as unknown as Record<string, unknown>,
      origin: req.nextUrl.origin,
      existingInviteId: inviteId ?? undefined,
      programme: settings.clientProgramme,
      // OT Club families don't need a portal login out of the blue.
      linkParent: !settings.clientProgramme,
    });
  }

  // Supplementary forms (OT Assessment questionnaires, Teacher Information):
  // file the answers in the child's client folder when we can tell who
  // the child is. Best-effort.
  if (settings.fileToClient && !settings.createsClient && !inviteClientId) {
    await fileSubmissionToClient({
      submissionId: submission.id,
      formId: form.id,
      fields,
      data: clean as unknown as Record<string, unknown>,
      inviteId,
      inviteEmail,
      submitterEmail,
    });
  }

  // Email notifications — best-effort. Never roll back the DB write.
  // (`settings` is already sanitised earlier in the function.)
  const tplVars: Record<string, string> = {
    formTitle: form.title,
    submitterName: submitterName ?? "",
    submitterEmail: submitterEmail ?? "",
  };

  if (settings.notifyEmails && settings.notifyEmails.length > 0) {
    const html = buildNotificationHtml(form.title, fields, clean);
    for (const to of settings.notifyEmails) {
      try {
        await sendTransactionalEmail({
          to,
          subject: `New submission — ${form.title}`,
          html,
          replyTo: submitterEmail ?? settings.replyToEmail,
        });
      } catch (err) {
        console.error("[form-notify]", err);
      }
    }
  }

  if (
    settings.autoReply?.enabled &&
    settings.autoReply.subject &&
    settings.autoReply.body &&
    submitterEmail
  ) {
    try {
      await sendTransactionalEmail({
        to: submitterEmail,
        subject: renderTemplate(settings.autoReply.subject, tplVars),
        html: buildAutoReplyHtml(
          settings.autoReply.subject,
          settings.autoReply.body,
          tplVars,
        ),
        replyTo: settings.replyToEmail,
      });
    } catch (err) {
      console.error("[form-autoreply]", err);
    }
  }

  return NextResponse.json({
    ok: true,
    submissionId: submission.id,
    successMessage:
      settings.successMessage ?? "Thanks — we've got your response.",
  });
}
