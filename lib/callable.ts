import type { DialActor } from "@/lib/call-gate-policy"

/** May we ring this person for this job at all? Pure; the loader is lib/call-guard.ts. */
export type NotCallableReason = "opted_out" | "wrong_person" | "job_closed" | "name_missing" | "phone_invalid" | "already_screened"

export interface CallableInput {
  actor: DialActor
  suppressed: "opted_out" | "wrong_person" | null
  /** Null when the row has no job. */
  jobStatus: string | null
  candidateName: string | null
  phoneE164: string | null
  /** A finished screening for this candidate and job. */
  alreadyScreened: boolean
}

export type CallableDecision = { ok: true } | { ok: false; reason: NotCallableReason; message: string; handToHr: boolean }

export function hasUsableName(name: string | null | undefined): boolean {
  const first = String(name || "").trim().split(/\s+/)[0]?.replace(/[^\p{L}\p{M}]/gu, "") || ""
  return first.length >= 2 && !/^(unknown|candidate|name|null|undefined|test|na|none)$/i.test(first)
}

/** The provider only dials +91 and +1; Indian mobiles start 6–9. */
export function isDialableNumber(e164: string | null | undefined): boolean {
  const p = String(e164 || "")
  if (p.startsWith("+91")) return /^\+91[6-9]\d{9}$/.test(p)
  if (p.startsWith("+1")) return /^\+1[2-9]\d{9}$/.test(p)
  // Other countries go to the international agent; let the provider decide.
  return /^\+[2-9]\d{7,14}$/.test(p)
}

export function decideCallable(i: CallableInput): CallableDecision {
  const no = (reason: NotCallableReason, message: string, handToHr: boolean): CallableDecision => ({ ok: false, reason, message, handToHr })
  // The candidate asking us to call is new consent; it lifts their own opt-out only.
  if (i.suppressed === "wrong_person") return no("wrong_person", "This number belongs to someone else. Add the candidate's correct number.", true)
  if (i.suppressed === "opted_out" && i.actor !== "candidate") return no("opted_out", "This person asked us not to call or message again.", false)
  if (!isDialableNumber(i.phoneE164)) return no("phone_invalid", "The phone number is not valid. Fix it before calling.", true)
  if (i.jobStatus && i.jobStatus.toLowerCase() !== "open") return no("job_closed", "This job is not open. Reopen it to call candidates.", false)
  if (!hasUsableName(i.candidateName)) return no("name_missing", "The candidate's name is missing. Add it before calling.", true)
  if (i.alreadyScreened && i.actor === "system") return no("already_screened", "Already interviewed for this job.", false)
  return { ok: true }
}
