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

export const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
export const HR_INBOX = () => (process.env.HR_INBOX || "hr@truckinzy.com").trim()
export const ADMIN_URL = (process.env.ADMIN_PORTAL_URL || "https://admin.gatihire.com").replace(/\/$/, "")
export const TALENT_URL = (process.env.TALENT_URL || process.env.BOARD_APP_BASE_URL || "https://talent.gatihire.com").replace(/\/$/, "")

export type Sent = { email: string; name?: string; ok: boolean; reason: string | null }
type Attach = { filename: string; content: string; contentType: string }

/** Plain, light email shell (matches the portal). */
export function shell(greeting: string, body: string, cta?: { href: string; label: string; color?: string }) {
  return `<!doctype html><html><body style="margin:0;background:#f7f6f3;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e7e4dd;border-radius:14px;padding:28px;color:#1c1b19">
    <div style="font-weight:600;color:#d97706;margin-bottom:18px">GatiHire</div>
    ${greeting ? `<p style="margin:0 0 12px">Hi ${esc(greeting)},</p>` : ""}${body}
    ${cta ? `<a href="${esc(cta.href)}" style="display:inline-block;background:${cta.color || "#0f5c4d"};color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px;margin-top:6px">${esc(cta.label)}</a>` : ""}
  </div></body></html>`
}

export const button = (href: string, label: string, color = "#0f5c4d") =>
  `<a href="${esc(href)}" style="display:block;background:${color};color:#fff;text-decoration:none;font-weight:600;padding:12px 16px;border-radius:10px;margin:0 0 8px;text-align:center">${esc(label)}</a>`
export const quietLink = (href: string, label: string) =>
  `<a href="${esc(href)}" style="color:#57534e;font-size:14px">${esc(label)}</a>`

async function log(clientId: string | null, shareCandidateId: string | null, type: string, meta: Record<string, unknown>) {
  if (!clientId) return
  await supabaseAdmin.from("client_events").insert({ client_id: clientId, share_candidate_id: shareCandidateId, type, meta, seen_at: new Date().toISOString(), seen_by: "system" })
}

async function send(to: string, subject: string, html: string, attach?: Attach): Promise<Sent> {
  try {
    await sendHtmlEmail({ to, from: PORTAL_FROM(), subject, html, attachments: attach ? [attach] : undefined })
    return { email: to, ok: true, reason: null }
  } catch (e) {
    return { email: to, ok: false, reason: explainMailError(e) }
  }
}

export type Ctx = { clientId: string; shareCandidateId: string | null; interviewId: string; about: string }

export async function notifyCandidate(ctx: Ctx, to: string | null, subject: string, html: string, attach?: Attach): Promise<Sent | null> {
  if (!to) {
    await log(ctx.clientId, ctx.shareCandidateId, "candidate_email_failed", { interviewId: ctx.interviewId, about: ctx.about, reason: "No email address for the candidate." })
    return { email: "", ok: false, reason: "No email address for the candidate." }
  }
  const r = await send(to, subject, html, attach)
  await log(ctx.clientId, ctx.shareCandidateId, r.ok ? "candidate_email_sent" : "candidate_email_failed", { interviewId: ctx.interviewId, about: ctx.about, email: to, reason: r.reason })
  return r
}

/** Every portal contact of the client; each gets their own email (sign-in link pre-filled). */
export async function notifyClient(ctx: Ctx, subject: string, body: (c: { name: string; email: string }) => string, cta: { label: string; path: string }, attach?: Attach): Promise<Sent[]> {
  const out: Sent[] = []
  for (const c of await portalContacts(ctx.clientId)) {
    const u = new URL("/login", EMPLOYER_URL)
    u.searchParams.set("email", c.email)
    u.searchParams.set("next", cta.path)
    const r = await send(c.email, subject, shell(c.name.split(" ")[0] || "there", body(c), { href: u.toString(), label: cta.label }), attach)
    out.push({ ...r, name: c.name })
  }
  await log(ctx.clientId, ctx.shareCandidateId, out.every((r) => r.ok) ? "email_sent" : "email_failed", { interviewId: ctx.interviewId, about: ctx.about, results: out, email: out.map((r) => r.email).join(", "), reason: out.find((r) => !r.ok)?.reason || null })
  return out
}

/**
 * HR: hr@ (HR_INBOX) + the job's recruiter. Subject is tagged so hr@ can filter.
 * `urgent` puts "Action needed" first.
 */
export async function notifyHr(ctx: Ctx, i: { recruiterEmail?: string | null; subject: string; lines: string[]; urgent?: boolean; next?: string }) {
  const to = [...new Set([HR_INBOX(), i.recruiterEmail, process.env.ADMIN_NOTIFY_EMAIL].filter(Boolean).map((x) => String(x).toLowerCase()))]
  const html = shell("", `
    ${i.urgent ? `<p style="margin:0 0 12px;color:#b42318;font-weight:600">Action needed</p>` : ""}
    ${i.lines.map((l) => `<p style="margin:0 0 8px">${esc(l)}</p>`).join("")}
    ${i.next ? `<p style="margin:12px 0 16px;color:#57534e"><b>Next:</b> ${esc(i.next)}</p>` : ""}`,
    { href: `${ADMIN_URL}/client-updates`, label: "Open Client updates" })
  const subject = `[GatiHire]${i.urgent ? " ⚠" : ""} ${i.subject}`
  const res: Sent[] = []
  for (const t of to) res.push(await send(t, subject, html))
  return res
}
