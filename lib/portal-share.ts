/**
 * Sharing candidates with a client through employer.gatihire.com.
 * Used by POST /api/jobs/[id]/client-share and the Share window.
 */
import type { ClientCard } from "@/lib/client-card"
import { sendHtmlEmail } from "@/lib/mailer"

export const EMPLOYER_URL = (process.env.EMPLOYER_PORTAL_URL || "https://employer.gatihire.com").replace(/\/$/, "")
export const PORTAL_FROM = () =>
  process.env.PORTAL_EMAIL_FROM || process.env.SHORTLIST_EMAIL_FROM || process.env.EMAIL_FROM || "GatiHire <recruiting@truckinzy.com>"

// ── proof: is there enough for the client to judge this candidate? ─────────

export type ProofKey = "cv" | "whatsapp" | "call"
export interface Proof {
  cv: boolean
  whatsapp: boolean
  call: boolean
  /** None of the three: HR must write a one-line note before sharing. */
  needsNote: boolean
}

export function proofOf(card: ClientCard | null | undefined): Proof {
  const cv = !!card && typeof card.resume_fit?.score === "number"
  const whatsapp = !!card && card.facts.some((f) => f.source === "whatsapp")
  const call = !!card && !!card.call?.available && !!card.call.verdict
  return { cv, whatsapp, call, needsNote: !cv && !whatsapp && !call }
}

// ── email ───────────────────────────────────────────────────────────────────

export function signInLink(email: string, jobId?: string) {
  const u = new URL("/login", EMPLOYER_URL)
  u.searchParams.set("email", email)
  if (jobId) u.searchParams.set("next", `/roles/${jobId}`)
  return u.toString()
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

export interface ShareEmailInput {
  contactName: string
  contactEmail: string
  clientName: string
  jobId: string
  jobTitle: string
  location: string | null
  candidates: Array<{ name: string; role: string | null; note: string | null }>
  senderName: string | null
}

export function shareEmailSubject(i: Pick<ShareEmailInput, "jobTitle" | "candidates">) {
  const n = i.candidates.length
  return `${n} new candidate${n === 1 ? "" : "s"} shortlisted — ${i.jobTitle}`
}

/** No phone numbers, emails or CVs in the email: everything is behind sign-in. */
export function shareEmailHtml(i: ShareEmailInput) {
  const first = (i.contactName || "").split(" ")[0] || "there"
  const link = signInLink(i.contactEmail, i.jobId)
  const rows = i.candidates
    .map(
      (c) => `<tr><td style="padding:10px 0;border-top:1px solid #eee">
        <div style="font-weight:700;color:#1c1917">${esc(c.name)}</div>
        ${c.role ? `<div style="color:#57534e;font-size:13px">${esc(c.role)}</div>` : ""}
        ${c.note ? `<div style="color:#44403c;font-size:13px;margin-top:4px">“${esc(c.note)}”</div>` : ""}
      </td></tr>`
    )
    .join("")
  return `<!doctype html><html><body style="margin:0;background:#faf7f2;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #eee;border-radius:14px;padding:28px">
    <div style="font-weight:800;color:#d97706;letter-spacing:-.01em;margin-bottom:18px">GatiHire</div>
    <p style="margin:0 0 12px;color:#1c1917">Hi ${esc(first)},</p>
    <p style="margin:0 0 16px;color:#1c1917">We've shortlisted <b>${i.candidates.length}</b> candidate${i.candidates.length === 1 ? "" : "s"} for <b>${esc(i.jobTitle)}</b>${i.location ? ` (${esc(i.location)})` : ""} at ${esc(i.clientName)}. Each profile shows why we picked them: CV match, what they told us, and their AI screening call.</p>
    <table style="width:100%;border-collapse:collapse;margin:0 0 20px">${rows}</table>
    <a href="${esc(link)}" style="display:inline-block;background:#1c1917;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px">Review candidates</a>
    <p style="margin:18px 0 0;color:#78716c;font-size:12.5px">Sign in with this email address; we'll send you a 6-digit code. Move each candidate to interview, hold, or reject with a reason — your GatiHire team sees it straight away.</p>
    ${i.senderName ? `<p style="margin:14px 0 0;color:#78716c;font-size:12.5px">Questions? Reply to this email or contact ${esc(i.senderName)}.</p>` : ""}
  </div></body></html>`
}

/** A provider error in words HR can act on. */
export function explainMailError(err: unknown): string {
  const m = String((err as any)?.message || err || "").toLowerCase()
  const code = Number((err as any)?.responseCode || 0)
  if (/missing smtp|postmark_server_token/.test(m)) return "Email isn't set up on the server (no SMTP or Postmark settings)."
  if (/no recipients/.test(m)) return "No email address on file."
  if (/invalid login|535|username and password|authentication/.test(m)) return "The mail server rejected our login — check SMTP settings."
  if (code === 550 || /recipient|mailbox|does not exist|user unknown|no such user|550|553|inactive/.test(m)) return "The address doesn't exist or bounced — check the spelling with the client."
  if (/quota|rate|too many|421|452|limit/.test(m)) return "The mail provider is limiting sends right now — retry in a few minutes."
  if (/timeout|econnrefused|enotfound|network|etimedout|socket/.test(m)) return "Couldn't reach the mail server — retry in a minute."
  return "The mail provider refused the message."
}

export interface RecipientResult {
  contactId: string
  name: string
  email: string
  ok: boolean
  reason: string | null
  at: string
}

/** Sends to each contact separately (each gets their own sign-in link). Never throws. */
export async function sendShareEmails(
  contacts: Array<{ id: string; name: string; email: string }>,
  base: Omit<ShareEmailInput, "contactName" | "contactEmail">,
  cc: string[]
): Promise<RecipientResult[]> {
  const out: RecipientResult[] = []
  for (const c of contacts) {
    const at = new Date().toISOString()
    if (!c.email) {
      out.push({ contactId: c.id, name: c.name, email: "", ok: false, reason: "No email address on file.", at })
      continue
    }
    const input = { ...base, contactName: c.name, contactEmail: c.email }
    const send = () =>
      sendHtmlEmail({
        to: c.email,
        cc: cc.filter((e) => e && e.toLowerCase() !== c.email.toLowerCase()),
        from: PORTAL_FROM(),
        subject: shareEmailSubject(input),
        html: shareEmailHtml(input),
      })
    try {
      try {
        await send()
      } catch (first) {
        // One retry for transient failures; a bad address fails the same way twice.
        await new Promise((r) => setTimeout(r, 700))
        await send()
      }
      out.push({ contactId: c.id, name: c.name, email: c.email, ok: true, reason: null, at })
    } catch (err) {
      out.push({ contactId: c.id, name: c.name, email: c.email, ok: false, reason: explainMailError(err), at })
    }
  }
  return out
}


/** "Ravi Kumar's profile was updated" — one candidate, deep-linked. */
export function updateEmailHtml(i: { contactName: string; contactEmail: string; jobId: string; jobTitle: string; candidateName: string; shareCandidateId: string; note: string | null }) {
  const first = (i.contactName || "").split(" ")[0] || "there"
  const u = new URL("/login", EMPLOYER_URL)
  u.searchParams.set("email", i.contactEmail)
  u.searchParams.set("next", `/roles/${i.jobId}?c=${i.shareCandidateId}`)
  return `<!doctype html><html><body style="margin:0;background:#faf7f2;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #eee;border-radius:14px;padding:28px">
    <div style="font-weight:800;color:#d97706;margin-bottom:18px">GatiHire</div>
    <p style="margin:0 0 12px;color:#1c1917">Hi ${esc(first)},</p>
    <p style="margin:0 0 16px;color:#1c1917">We've updated <b>${esc(i.candidateName)}</b>'s profile for <b>${esc(i.jobTitle)}</b>.</p>
    ${i.note ? `<p style="margin:0 0 16px;color:#44403c">“${esc(i.note)}”</p>` : ""}
    <a href="${esc(u.toString())}" style="display:inline-block;background:#1c1917;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px">See what changed</a>
  </div></body></html>`
}

// ── reminders ───────────────────────────────────────────────────────────────

/** Days 1 and 2 by email; after that it's a Today item (call). */
export const MAX_REMINDERS = 2

/** Sunday in India is not a working day. */
export function isWorkingDayIST(now = new Date()) {
  const day = new Date(now.getTime() + 330 * 60_000).getUTCDay()
  return day !== 0
}

/**
 * Which reminder (1 or 2) is due for a role, or null.
 * oldestPendingAt: the oldest candidate still waiting; sent: reminders so far.
 */
export function reminderDue(oldestPendingAt: string, sent: number, lastSentAt: string | null, now = new Date()): 1 | 2 | null {
  if (sent >= MAX_REMINDERS) return null
  const ageH = (now.getTime() - new Date(oldestPendingAt).getTime()) / 3_600_000
  if (lastSentAt && (now.getTime() - new Date(lastSentAt).getTime()) / 3_600_000 < 20) return null
  if (sent === 0 && ageH >= 24) return 1
  if (sent === 1 && ageH >= 48) return 2
  return null
}

export function reminderEmailHtml(i: { contactName: string; contactEmail: string; jobId: string; jobTitle: string; pending: number; nth: 1 | 2 }) {
  const first = (i.contactName || "").split(" ")[0] || "there"
  const link = signInLink(i.contactEmail, i.jobId)
  const lead = i.nth === 1
    ? `<b>${i.pending}</b> candidate${i.pending === 1 ? " is" : "s are"} waiting for your review for <b>${esc(i.jobTitle)}</b>.`
    : `A gentle nudge: <b>${i.pending}</b> candidate${i.pending === 1 ? " is" : "s are"} still waiting for <b>${esc(i.jobTitle)}</b>. Good candidates often take other offers within a week.`
  return `<!doctype html><html><body style="margin:0;background:#faf7f2;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #eee;border-radius:14px;padding:28px">
    <div style="font-weight:800;color:#d97706;margin-bottom:18px">GatiHire</div>
    <p style="margin:0 0 12px;color:#1c1917">Hi ${esc(first)},</p>
    <p style="margin:0 0 16px;color:#1c1917">${lead} Each decision takes about a minute: interview, hold, or reject with a reason.</p>
    <a href="${esc(link)}" style="display:inline-block;background:#1c1917;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px">Review candidates</a>
  </div></body></html>`
}
