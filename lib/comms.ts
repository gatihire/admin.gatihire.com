/**
 * The communication layer for client interviews. Every email to a candidate,
 * a client contact or HR goes through here, from PORTAL_FROM (hr@truckinzy.com)
 * with Reply-To hr@, and is logged as a client_events row so admin can show
 * a timeline and failures.
 */
import { supabaseAdmin } from "@/lib/supabase"
import { sendHtmlEmail } from "@/lib/mailer"
import { EMPLOYER_URL, PORTAL_FROM, explainMailError } from "@/lib/portal-share"
import { portalContacts } from "@/lib/portal-share-data"
import { details, esc, layout, p, textOf } from "@/lib/email-kit"
import type { Email } from "@/lib/interview-emails"

export const HR_INBOX = () => (process.env.HR_INBOX || "hr@truckinzy.com").trim()
export const ADMIN_URL = (process.env.ADMIN_PORTAL_URL || "https://admin.gatihire.com").replace(/\/$/, "")
export const TALENT_URL = (process.env.TALENT_URL || process.env.BOARD_APP_BASE_URL || "https://talent.gatihire.com").replace(/\/$/, "")

export type Sent = { email: string; name?: string; ok: boolean; reason: string | null }
type Attach = { filename: string; content: string; contentType: string }

export { esc }
async function log(clientId: string | null, shareCandidateId: string | null, type: string, meta: Record<string, unknown>) {
  if (!clientId) return
  await supabaseAdmin.from("client_events").insert({ client_id: clientId, share_candidate_id: shareCandidateId, type, meta, seen_at: new Date().toISOString(), seen_by: "system" })
}

async function send(to: string, subject: string, html: string, attach?: Attach): Promise<Sent> {
  try {
    await sendHtmlEmail({ to, from: PORTAL_FROM(), subject, html, text: textOf(html), attachments: attach ? [attach] : undefined })
    return { email: to, ok: true, reason: null }
  } catch (e) {
    return { email: to, ok: false, reason: explainMailError(e) }
  }
}

export type Ctx = { clientId: string; shareCandidateId: string | null; interviewId: string; about: string }

export async function notifyCandidate(ctx: Ctx, to: string | null, email: Email, attach?: Attach): Promise<Sent | null> {
  const { subject, html } = email
  if (!to) {
    await log(ctx.clientId, ctx.shareCandidateId, "candidate_email_failed", { interviewId: ctx.interviewId, about: ctx.about, reason: "No email address for the candidate." })
    return { email: "", ok: false, reason: "No email address for the candidate." }
  }
  const r = await send(to, subject, html, attach)
  await log(ctx.clientId, ctx.shareCandidateId, r.ok ? "candidate_email_sent" : "candidate_email_failed", { interviewId: ctx.interviewId, about: ctx.about, email: to, reason: r.reason })
  return r
}

/** Every portal contact of the client; each gets their own email with a sign-in deep link to `path`. */
export async function notifyClient(ctx: Ctx, path: string, build: (c: { first: string; href: string; name: string; email: string }) => Email, attach?: Attach): Promise<Sent[]> {
  const out: Sent[] = []
  for (const c of await portalContacts(ctx.clientId)) {
    const u = new URL("/login", EMPLOYER_URL)
    u.searchParams.set("email", c.email)
    u.searchParams.set("next", path)
    const e = build({ first: c.name.split(" ")[0] || "there", href: u.toString(), name: c.name, email: c.email })
    const r = await send(c.email, e.subject, e.html, attach)
    out.push({ ...r, name: c.name })
  }
  await log(ctx.clientId, ctx.shareCandidateId, out.every((r) => r.ok) ? "email_sent" : "email_failed", { interviewId: ctx.interviewId, about: ctx.about, results: out, email: out.map((r) => r.email).join(", "), reason: out.find((r) => !r.ok)?.reason || null })
  return out
}

/**
 * HR: hr@ (HR_INBOX) + the job's recruiter. Subject is tagged so hr@ can filter.
 * `urgent` puts "Action needed" first.
 */
export async function notifyHr(ctx: Ctx, i: { recruiterEmail?: string | null; subject: string; lines: string[]; urgent?: boolean; next?: string; facts?: [string, unknown][] }) {
  const to = [...new Set([HR_INBOX(), i.recruiterEmail, process.env.ADMIN_NOTIFY_EMAIL].filter(Boolean).map((x) => String(x).toLowerCase()))]
  const html = layout({
    eyebrow: i.urgent ? { text: "Action needed", tone: "bad" } : { text: "FYI", tone: "info" },
    title: i.subject,
    body: i.lines.map((l) => p(esc(l))).join("") + (i.facts?.length ? details(i.facts) : "") + (i.next ? p(`<strong>Next:</strong> ${esc(i.next)}`) : ""),
    cta: { href: `${ADMIN_URL}/client-updates`, label: "Open in admin" },
    footer: "Sent to the GatiHire HR team.",
  })
  const subject = `[GatiHire]${i.urgent ? " ⚠" : ""} ${i.subject}`
  const res: Sent[] = []
  for (const t of to) res.push(await send(t, subject, html))
  return res
}
