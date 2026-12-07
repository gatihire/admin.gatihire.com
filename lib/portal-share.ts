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
  /** Details every client expects that this candidate's profile lacks (flagged in the Share window). */
  missing: MissingFact[]
}

/** What a client always needs to decide on a candidate (7 Dec). key = candidates column. */
export const REQUIRED_FACTS = [
  { key: "current_ctc", label: "Current salary", placeholder: "e.g. 6.5 LPA" },
  { key: "expected_ctc", label: "Expected salary", placeholder: "e.g. 8 LPA" },
  { key: "notice_period", label: "Notice period", placeholder: "e.g. 30 days / Immediate" },
  { key: "location", label: "Current location", placeholder: "e.g. Gurugram" },
  { key: "total_experience_years", label: "Total experience (years)", placeholder: "e.g. 5" },
] as const
export type MissingFact = { key: (typeof REQUIRED_FACTS)[number]["key"]; label: string; placeholder: string }

export function missingFacts(card: ClientCard | null | undefined): MissingFact[] {
  if (!card) return REQUIRED_FACTS.map((f) => ({ ...f }))
  const has = (label: string) => (card.facts || []).some((f) => f.label === label && String(f.value || "").trim())
  const present: Record<MissingFact["key"], boolean> = {
    current_ctc: has("Current CTC"),
    expected_ctc: has("Expected CTC"),
    notice_period: has("Notice period"),
    location: !!String(card.headline?.location || "").trim(),
    total_experience_years: (card.headline?.experience_years ?? 0) > 0,
  }
  return REQUIRED_FACTS.filter((f) => !present[f.key]).map((f) => ({ ...f }))
}

export function proofOf(card: ClientCard | null | undefined): Proof {
  const cv = !!card && typeof card.resume_fit?.score === "number"
  const whatsapp = !!card && card.facts.some((f) => f.source === "whatsapp")
  const call = !!card && !!card.call?.available && !!card.call.verdict
  return { cv, whatsapp, call, needsNote: !cv && !whatsapp && !call, missing: missingFacts(card) }
}

// ── email ───────────────────────────────────────────────────────────────────

export function signInLink(email: string, jobId?: string) {
  const u = new URL("/login", EMPLOYER_URL)
  u.searchParams.set("email", email)
  if (jobId) u.searchParams.set("next", `/roles/${jobId}`)
  return u.toString()
}

import { b, esc, items, layout, note, p } from "@/lib/email-kit"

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
  return `${n} new candidate${n === 1 ? "" : "s"} for ${i.jobTitle}`
}

/** No phone numbers, emails or CVs in the email: everything is behind sign-in. */
export function shareEmailHtml(i: ShareEmailInput) {
  const first = (i.contactName || "").split(" ")[0] || "there"
  const n = i.candidates.length
  return layout({
    preheader: `${i.clientName} · ${i.jobTitle}${i.location ? ` · ${i.location}` : ""}`,
    title: `${n} new candidate${n === 1 ? "" : "s"} for ${i.jobTitle}`,
    greeting: first,
    body:
      p(`We've shortlisted ${n === 1 ? "a candidate" : `${n} candidates`} for ${b(i.jobTitle)}${i.location ? ` in ${esc(i.location)}` : ""}.`) +
      items(i.candidates.map((c) => ({ title: c.name, sub: c.role, note: c.note }))) +
      p("Each profile shows the CV match, their answers and the screening call.", { muted: true, small: true }),
    cta: { href: signInLink(i.contactEmail, i.jobId), label: "Review candidates" },
    footer: "Reply to this email with any questions.",
  })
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
  return layout({
    title: `${i.candidateName}'s profile was updated`,
    greeting: first,
    body: p(`We've updated ${b(i.candidateName)}'s profile for ${b(i.jobTitle)}.`) + (i.note ? note(i.note, "GatiHire") : ""),
    cta: { href: u.toString(), label: "See what changed" },
  })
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
  const who = `${i.pending} candidate${i.pending === 1 ? " is" : "s are"}`
  return layout({
    title: i.nth === 1 ? `${who} waiting for your review` : `${who} still waiting`,
    greeting: first,
    body: p(`${esc(who)} waiting for ${b(i.jobTitle)}.`) +
      p(i.nth === 1 ? "Each decision takes about a minute: interview, hold or not a fit." : "Good candidates often take other offers within a week.", { muted: true }),
    cta: { href: signInLink(i.contactEmail, i.jobId), label: "Review candidates" },
  })
}
