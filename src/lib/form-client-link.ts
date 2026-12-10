/**
 * File a form submission in the matching child's client folder.
 *
 * For forms that aren't referral forms (they don't create a client) but
 * belong with one — the OT Assessment questionnaires, the Teacher
 * Information Form (Grace, Dec 2026: "when it has been completed by a
 * parent… can it also be saved under the client so all their documents
 * are together"). Turned on per form with `settings.fileToClient`.
 *
 * Matching, most to least certain:
 *   1. the email the link was sent to / the submitter's email → the
 *      client's parent/carer email (or their portal parent's email);
 *      several children on one email are told apart by the child's name;
 *   2. otherwise the child's name (first + last) — and date of birth when
 *      the form asks — must match exactly one client. A first name alone
 *      only counts together with a matching date of birth.
 * No confident match → left unfiled (it's still under Forms → entries).
 */
import { randomBytes } from "crypto";
import { prisma } from "./prisma";
import type { FormField } from "./forms";

type Data = Record<string, unknown>;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

function fieldValue(fields: FormField[], data: Data, test: (f: FormField) => boolean): string | null {
  for (const f of fields) {
    if (!test(f)) continue;
    const v = data[f.id];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

/** Pull the child's name, date of birth and any email out of a submission. */
export function childDetails(fields: FormField[], data: Data) {
  const label = (f: FormField) => (f.label ?? "").toLowerCase();
  const name = fieldValue(fields, data, (f) => /child/.test(label(f)) && /name/.test(label(f)));
  const dob = fieldValue(fields, data, (f) => /date of birth|\bdob\b/.test(label(f)));
  const emailRaw = fieldValue(fields, data, (f) => f.type === "email" || /e-?mail/.test(label(f)));
  const email = emailRaw?.match(/[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+/)?.[0]?.toLowerCase() ?? null;
  return { name, dob, email };
}

function sameDay(a: Date, iso: string): boolean {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  return a.toISOString().slice(0, 10) === d.toISOString().slice(0, 10);
}

export async function findClientForSubmission(
  fields: FormField[],
  data: Data,
  emails: Array<string | null | undefined>,
): Promise<string | null> {
  const { name, dob, email } = childDetails(fields, data);
  const allEmails = [...new Set([...emails, email].filter((e): e is string => Boolean(e)).map((e) => e.toLowerCase()))];
  const parts = (name ?? "").split(/\s+/).filter(Boolean);
  const first = parts[0] ? norm(parts[0]) : "";
  const last = parts.length > 1 ? norm(parts[parts.length - 1]) : "";
  const nameMatches = (c: { firstName: string; lastName: string }) =>
    Boolean(first) && norm(c.firstName).startsWith(first) && (!last || norm(c.lastName) === last);

  const select = { id: true, firstName: true, lastName: true, dateOfBirth: true } as const;

  // 1. By email.
  if (allEmails.length) {
    const byEmail = await prisma.client.findMany({
      where: {
        OR: allEmails.flatMap((e) => [
          { parentCarerEmail: { equals: e, mode: "insensitive" as const } },
          { parent: { email: { equals: e, mode: "insensitive" as const } } },
        ]),
      },
      select,
    });
    if (byEmail.length === 1) return byEmail[0].id;
    if (byEmail.length > 1) {
      const narrowed = byEmail.filter((c) => nameMatches(c) && (!dob || sameDay(c.dateOfBirth, dob)));
      if (narrowed.length === 1) return narrowed[0].id;
    }
  }

  // 2. By the child's name (+ date of birth).
  if (!first) return null;
  const candidates = await prisma.client.findMany({
    where: { firstName: { startsWith: parts[0], mode: "insensitive" } },
    select,
  });
  let hits = candidates.filter(nameMatches);
  if (dob) hits = hits.filter((c) => sameDay(c.dateOfBirth, dob));
  else if (!last) return null; // a first name on its own isn't enough
  return hits.length === 1 ? hits[0].id : null;
}

/**
 * File one submission under its client, if we can tell who it is.
 * Returns the client id, or null when left unfiled. Never throws.
 */
export async function fileSubmissionToClient(opts: {
  submissionId: string;
  formId: string;
  fields: FormField[];
  data: Data;
  inviteId?: string | null;
  inviteEmail?: string | null;
  submitterEmail?: string | null;
}): Promise<string | null> {
  try {
    const clientId = await findClientForSubmission(opts.fields, opts.data, [opts.inviteEmail, opts.submitterEmail]);
    if (!clientId) return null;
    if (opts.inviteId) {
      await prisma.formInvite.update({ where: { id: opts.inviteId }, data: { clientId } });
    } else {
      const sub = await prisma.formSubmission.findUnique({ where: { id: opts.submissionId }, select: { submittedAt: true } });
      const invite = await prisma.formInvite.create({
        data: {
          formId: opts.formId,
          clientId,
          email: opts.submitterEmail ?? opts.inviteEmail ?? "",
          token: randomBytes(18).toString("base64url"),
          sentAt: sub?.submittedAt ?? new Date(),
          openedAt: sub?.submittedAt ?? new Date(),
        },
      });
      await prisma.formSubmission.update({ where: { id: opts.submissionId }, data: { inviteId: invite.id } });
    }
    return clientId;
  } catch (err) {
    console.error("[form-client-link] filing failed:", opts.submissionId, err);
    return null;
  }
}
