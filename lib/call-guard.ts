import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import { toE164 } from "@/lib/phone"
import { decideCallable, type CallableDecision } from "@/lib/callable"
import type { DialActor } from "@/lib/call-gate-policy"
import { cxEnabled } from "@/lib/cx-flags"

/**
 * The one check in front of every call. It runs inside placeBolnaCall, so a new
 * call path cannot forget it. The phone gate (lib/call-gate.ts) answers "may we
 * ring this number NOW"; this answers "may we ring this person for this job".
 */
export type SuppressionReason = "opted_out" | "wrong_person"

const isMissingTable = (e: any) => e?.code === "42P01" || e?.code === "PGRST205"

/** Throws on a real database error: the caller must not dial on "I don't know". */
export async function getSuppression(phoneE164: string): Promise<SuppressionReason | null> {
  if (!phoneE164) return null
  const { data, error } = await supabaseAdmin
    .from("contact_suppressions")
    .select("reason")
    .eq("phone_e164", phoneE164)
    .is("lifted_at", null)
    .maybeSingle()
  if (error) {
    if (isMissingTable(error)) {
      logger.warn("contact_suppressions is not migrated; opt-outs are not enforced")
      return null
    }
    throw new Error(`Do-not-contact list unavailable: ${error.message}`)
  }
  return ((data as any)?.reason as SuppressionReason) || null
}

export async function suppressNumber(input: {
  phone: string
  reason: SuppressionReason
  source: "call" | "whatsapp" | "hr"
  participantId?: string | null
  said?: string | null
}): Promise<boolean> {
  const phone = toE164(input.phone)
  if (!phone) return false
  const { error } = await supabaseAdmin.from("contact_suppressions").upsert({
    phone_e164: phone,
    reason: input.reason,
    source: input.source,
    participant_id: input.participantId || null,
    said: input.said ? input.said.slice(0, 300) : null,
    created_at: new Date().toISOString(),
    lifted_at: null,
  })
  if (error) logger.error("Could not record a do-not-contact request", { participantId: input.participantId, error: error.message })

  // Even if the list could not be written, stop everything already queued.
  const { data: cands } = await supabaseAdmin.from("candidates").select("id").eq("phone_e164", phone).limit(50)
  const ids = ((cands || []) as Array<{ id: string }>).map((c) => c.id)
  if (ids.length) {
    await supabaseAdmin
      .from("phone_screening_participants")
      .update({ next_retry_at: null, scheduled_call_at: null, updated_at: new Date().toISOString() })
      .in("candidate_id", ids)
      .or("next_retry_at.not.is.null,scheduled_call_at.not.is.null")
  }
  return !error
}

/** The person wrote START, or asked us to call. */
export async function liftSuppression(phone: string): Promise<void> {
  const e164 = toE164(phone)
  if (!e164) return
  await supabaseAdmin
    .from("contact_suppressions")
    .update({ lifted_at: new Date().toISOString() })
    .eq("phone_e164", e164)
    .eq("reason", "opted_out")
    .is("lifted_at", null)
}

export interface GuardResult {
  decision: CallableDecision
  jobId: string | null
  candidateId: string | null
}

/** Null when the row cannot be found (test calls, no participant). */
export async function guardPlacement(input: {
  participantId: string
  phoneE164: string
  actor: DialActor
}): Promise<GuardResult | null> {
  const { data, error } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("id, candidate_id, job_id, candidates:candidate_id (id, name), jobs:job_id (id, status)")
    .eq("id", input.participantId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) return null
  const row = data as any
  const who = { jobId: row.job_id as string | null, candidateId: row.candidate_id as string | null }
  if (!cxEnabled("guards", who)) return { decision: { ok: true }, ...who }

  const [suppressed, screened] = await Promise.all([
    getSuppression(input.phoneE164),
    who.candidateId && who.jobId
      ? supabaseAdmin
          .from("phone_screening_participants")
          .select("id")
          .eq("candidate_id", who.candidateId)
          .eq("job_id", who.jobId)
          .eq("status", "completed")
          .gte("call_duration_seconds", 120)
          .or("call_is_partial.is.null,call_is_partial.eq.false")
          .limit(1)
      : Promise.resolve({ data: [] as any[] }),
  ])

  const decision = decideCallable({
    actor: input.actor,
    suppressed,
    jobStatus: row.jobs?.status ?? null,
    candidateName: row.candidates?.name ?? null,
    phoneE164: input.phoneE164,
    alreadyScreened: ((screened as any).data || []).length > 0,
  })
  if (decision.ok && suppressed === "opted_out" && input.actor === "candidate") await liftSuppression(input.phoneE164)
  return { decision, ...who }
}

/** States where the row is still waiting for something from us. */
const WAITING = [
  "pending", "whatsapp_sent", "whatsapp_delivered", "whatsapp_read", "interested", "call_me_now",
  "scheduled", "call_scheduled", "failed", "info_requested", "info_received", "rescheduled", "needs_manual_followup",
]

/** Record why, and stop the clocks, so the row is not picked up again every sweep. */
export async function recordNotCallable(participantId: string, decision: Extract<CallableDecision, { ok: false }>): Promise<void> {
  const now = new Date().toISOString()
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      status: decision.reason === "opted_out" ? "not_interested" : decision.handToHr ? "needs_manual_followup" : "failed",
      needs_manual_followup: decision.handToHr,
      next_retry_at: null,
      scheduled_call_at: null,
      next_placement_retry_at: null,
      last_placement_error: decision.message,
      last_placement_error_at: now,
      updated_at: now,
    })
    .eq("id", participantId)
    .in("status", WAITING)
  if (error) logger.error("Could not record why a call was refused", { participantId, reason: decision.reason, error: error.message })
}
