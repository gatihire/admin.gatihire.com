// Event-driven call scheduling with QStash (Upstash).
// Replaces the old 5-minute cron polling:
//  - WhatsApp outreach publishes nudge / human-escalation messages at +4h / +8h,
//  - an opted-in candidate schedules their own call (call_scheduled),
//  - a failed call schedules its own retry at the right time.
// All scheduling is "publish a JSON message to our own endpoint"; QStash delivers
// it (roughly) when due, so nothing has to poll the database.

import { Client } from "@upstash/qstash"
import { supabaseAdmin } from "@/lib/supabase"
import { placeBolnaCall, BOLNA_TERMINAL_STATUSES } from "@/lib/bolna"
import type { DialActor } from "@/lib/call-gate-policy"
import { getProviderPause, pauseCallsForBalance, clearProviderPauseIfPaused } from "@/lib/provider-health"
import { buildAlreadyCollectedUserData } from "@/lib/prompt-user-data"
import { buildResumeInfo } from "@/lib/prompt-user-data"
import {
  buildPlanFromQuestions,
  buildTemplatePlan,
  generateInterviewPlan,
  jobContextFromRow,
  planFromUserData,
  planNeedsRefresh,
  renderInterviewPlan,
  renderLegacyQuestions,
  toBolnaUserData,
  type InterviewPlan,
} from "@/lib/interview-plan"
import {
  buildCandidateInfoFromCollected,
  buildJobRequirementsFromJob,
  evaluatePreScreenWithAI,
  type PreScreenResult,
} from "@/lib/pre-screen"
import { logger } from "@/lib/logger"
import { MAX_TOTAL_CALL_ATTEMPTS } from "@/lib/call-truth"
import { HR_EXACT_TIME_SOURCE, notBeforeSeconds } from "@/lib/hr-exact-schedule-validation"
import { recordHrAction } from "@/lib/hr-action-history"
import { logCandidateActivity } from "@/lib/activity-logger"

/**
 * A stored plan is still usable when Gemini fails if it has at least two topics,
 * bilingual wording, and no process question. This avoids replacing a good v2
 * plan with a generic template just because PLAN_VERSION moved to 3.
 */
function toFiniteNumber(value: unknown): number | null {
  if (value == null || value === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function usableStoredPlan(plan: InterviewPlan): boolean {
  return (
    Array.isArray(plan.topics) &&
    plan.topics.length >= 2 &&
    Boolean(plan.topics[0]?.ask_en) &&
    !plan.topics.some((topic) => /\bkaise\b/i.test(topic.ask))
  )
}

// WhatsApp outreach → human-escalation cadence. No blind AI calls: a silent
// outbound candidate gets one WhatsApp reminder, then goes to a human recruiter.
export function outreachNudgeHours(): number {
  return clampInt(process.env.OUTREACH_NUDGE_HOURS, 4, 1, 24)
}
export function outreachEscalateHours(): number {
  return clampInt(process.env.OUTREACH_ESCALATE_HOURS, 8, 1, 24)
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

// How many failed attempts before we stop auto-retrying a participant.
// Reads from campaign config if available, falls back to env var.
export async function getMaxCallAttempts(campaignId?: string | null): Promise<number> {
  if (campaignId) {
    const { data: campaign } = await supabaseAdmin
      .from("phone_screening_campaigns")
      .select("max_call_attempts")
      .eq("id", campaignId)
      .maybeSingle()
    if (campaign?.max_call_attempts) {
      return Math.max(1, Math.min(MAX_TOTAL_CALL_ATTEMPTS, campaign.max_call_attempts))
    }
  }
  return clampInt(process.env.MAX_CALL_ATTEMPTS, MAX_TOTAL_CALL_ATTEMPTS, 1, MAX_TOTAL_CALL_ATTEMPTS)
}

// Synchronous fallback for callers without campaign context
export const MAX_CALL_ATTEMPTS = MAX_TOTAL_CALL_ATTEMPTS

/**
 * Hard ceiling on how many times we will ever dial one candidate.
 *
 * The automatic ladder and manual HR retries used to draw from separate budgets
 * — the ladder stopped at `MAX_CALL_ATTEMPTS` (10) but the retry button had no
 * ceiling at all, and it even accepted `completed`. Combined that allowed an
 * unbounded number of outbound AI calls to one phone number, which is both a
 * spend risk and a harassment/complaint risk.
 *
 * `call_attempts` is now the single shared budget for every placement path:
 * automatic ladder, WhatsApp "call now", pipeline "Call Now", and manual retry
 * all increment the same counter and all respect this ceiling. Campaign config
 * (`getMaxCallAttempts`) may lower it but never raise it above this.
 *
 * This is intentionally NOT bypassable by `force`. `force` exists to skip
 * accidental-double-dial protection when a human explicitly asks for a call
 * now; it is not a licence to exceed the attempt budget.
 */
export { MAX_TOTAL_CALL_ATTEMPTS }

// QStash accepts delays up to 24 hours.
const MAX_DELAY_SEC = 24 * 60 * 60

// A call that is due this soon is placed directly rather than queued — the
// candidate has usually just told us they are free right now.
const DIRECT_PLACE_WINDOW_SECONDS = 60

// When a direct placement fails, how long until the queued callback retries.
const CALLBACK_RETRY_DELAY_SECONDS = 5 * 60

/**
 * How many times we will try to CREATE a call before handing the row to HR.
 *
 * Separate from `call_attempts` (which only counts calls the provider
 * accepted). Without this ceiling, a row whose creation is refused can be
 * retried forever: the placement never increments anything, so it never leaves
 * the queue and starves every row behind it.
 */
export const MAX_PLACEMENT_ATTEMPTS = 6

/**
 * How often a paused provider is probed with a single real placement.
 * Without this the pause would deadlock: every path refuses to call, so nothing
 * ever discovers that the account was topped up.
 */
const PROVIDER_PAUSE_PROBE_MS = 10 * 60 * 1000

/** 2m, 5m, 15m, 30m, 1h, 2h — enough to ride out a provider blip without
 *  hammering it, and short enough that a topped-up account recovers quickly. */
function placementBackoffMs(attempt: number): number {
  const minutes = [2, 5, 15, 30, 60, 120]
  return (minutes[Math.min(Math.max(attempt - 1, 0), minutes.length - 1)] || 15) * 60 * 1000
}

/**
 * Persist why a call was never created.
 *
 * This is the row that turns "the provider has no balance" from a support
 * mystery into a fact on the candidate card. It also advances the retry clock,
 * which is what stops the queue from retrying the same head forever.
 */
export async function recordPlacementFailure(
  participantId: string,
  failure: {
    error: string
    kind?: string
    retryable?: boolean
    attempt: number
  }
): Promise<void> {
  const now = new Date()
  const nowIso = now.toISOString()
  const exhausted = !failure.retryable || failure.attempt >= MAX_PLACEMENT_ATTEMPTS

  const patch: Record<string, unknown> = {
    placement_attempts: failure.attempt,
    last_placement_error: failure.error.slice(0, 1000),
    last_placement_error_at: nowIso,
    provider_error: failure.error.slice(0, 1000),
    updated_at: nowIso,
  }

  if (exhausted) {
    patch.status = "needs_manual_followup"
    patch.needs_manual_followup = true
    patch.next_placement_retry_at = null
    patch.next_retry_at = null
  } else {
    patch.next_placement_retry_at = new Date(now.getTime() + placementBackoffMs(failure.attempt)).toISOString()
  }

  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update(patch)
    .eq("id", participantId)

  if (error) {
    logger.error("Could not persist placement failure", { participantId, error: error.message })
  }

  logger.warn("Call placement refused", {
    participantId,
    attempt: failure.attempt,
    kind: failure.kind || "unknown",
    exhausted,
    error: failure.error,
  })
}

/** A placement worked — clear the error trail so the card stops apologising. */
async function clearPlacementFailure(participantId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      last_placement_error: null,
      last_placement_error_at: null,
      next_placement_retry_at: null,
      provider_error: null,
    })
    .eq("id", participantId)

  if (error) {
    logger.warn("Could not clear placement failure", { participantId, error: error.message })
  }
}

/** Provider statuses after which a new execution is legitimate. */
function isTerminalProviderStatus(status?: string | null): boolean {
  return BOLNA_TERMINAL_STATUSES.has(String(status || "").toLowerCase())
}

/** Exported so callers can tell "still ringing" from "we never got an answer". */
export { isTerminalProviderStatus }

/** Provider statuses meaning a call is genuinely still open right now. */
export function isLiveProviderStatus(status?: string | null): boolean {
  const s = String(status || "").trim().toLowerCase()
  return !s ? false : ["queued", "initiated", "ringing", "in-progress", "in_progress", "inprogress"].includes(s)
}

function getQStashToken(): string {
  return process.env.QSTASH_TOKEN || ""
}

function getTriggerUrl(): string {
  const base = process.env.PHONE_SCREENING_WEBHOOK_BASE
  return `${base || ""}/api/phone-screening/call/trigger`
}

function getOutreachUrl(): string {
  const base = process.env.PHONE_SCREENING_WEBHOOK_BASE
  return `${base || ""}/api/phone-screening/outreach-followup`
}

/**
 * Schedule a Bolna call for a participant to be fired `delaySeconds` from now.
 * Returns { scheduled: true } on success, { scheduled: false, error } if QStash
 * is not configured or the publish failed.
 */
export async function scheduleBolnaCall(
  participantId: string,
  delaySeconds: number,
  /** @deprecated No calling-hours gate exists; kept for API compatibility. */
  opts?: { bypassCallingHours?: boolean }
): Promise<{ scheduled: boolean; error?: string }> {
  const token = getQStashToken()
  const url = getTriggerUrl()

  if (!token || !url.startsWith("http")) {
    return { scheduled: false, error: "QStash not configured (QSTASH_TOKEN / PHONE_SCREENING_WEBHOOK_BASE)" }
  }

  const delay = Math.max(0, Math.min(MAX_DELAY_SEC, Math.round(delaySeconds)))

  try {
    const client = new Client({ token })
    await client.publishJSON({
      url,
      body: {
        participantId,
      },
      delay,
    })
    logger.info(`Scheduled Bolna call via QStash`, { participantId, delaySec: delay })
    return { scheduled: true }
  } catch (err: any) {
    logger.error("QStash publish failed", { participantId, error: err?.message })
    return { scheduled: false, error: err?.message || "QStash publish failed" }
  }
}

/**
 * Publish a call for an exact instant, rather than "N seconds from now".
 *
 * HR-authored slots are published with `notBefore` so QStash delivers them at
 * the exact agreed instant. There is no calling-hours check to bypass; the
 * attempt budget, in-flight dial and duplicate sibling guards still live in the
 * QStash trigger.
 */
export async function scheduleBolnaCallAt(
  participantId: string,
  dueAt: Date,
  /** @deprecated No calling-hours gate exists; kept for API compatibility. */
  opts?: { bypassCallingHours?: boolean }
): Promise<{ scheduled: boolean; messageId?: string; error?: string }> {
  const token = getQStashToken()
  const url = getTriggerUrl()

  if (!token || !url.startsWith("http")) {
    return { scheduled: false, error: "QStash not configured (QSTASH_TOKEN / PHONE_SCREENING_WEBHOOK_BASE)" }
  }

  const notBefore = notBeforeSeconds(dueAt)
  if (!Number.isFinite(notBefore) || notBefore <= Math.floor(Date.now() / 1000)) {
    return { scheduled: false, error: "Slot must be in the future" }
  }

  try {
    const client = new Client({ token })
    const published = await client.publishJSON({
      url,
      body: {
        participantId,
      },
      notBefore,
    })
    logger.info("Scheduled exact-time Bolna call via QStash", {
      participantId,
      notBefore,
      messageId: published.messageId,
    })
    return { scheduled: true, messageId: published.messageId }
  } catch (err: any) {
    logger.error("Exact-time QStash publish failed", { participantId, error: err?.message })
    return { scheduled: false, error: err?.message || "QStash publish failed" }
  }
}

/** Best-effort cancellation of a queued QStash message. The row guard is the
 *  second layer if this ever fails (a cancelled row is no longer `call_scheduled`). */
export async function cancelBolnaScheduledCall(messageId?: string | null): Promise<boolean> {
  if (!messageId) return false
  const token = getQStashToken()
  if (!token) return false
  try {
    const client = new Client({ token })
    await client.messages.cancel(messageId)
    logger.info("Cancelled queued QStash call", { messageId })
    return true
  } catch (err: any) {
    logger.warn("Could not cancel queued QStash call — row guard will refuse it", {
      messageId,
      error: err?.message,
    })
    return false
  }
}

/**
 * Schedule a WhatsApp outreach follow-up (nudge #1 or human-escalation) for a
 * participant, delivered `delaySeconds` from now by QStash.
 */
export async function scheduleOutreachFollowup(
  participantId: string,
  action: "nudge" | "escalate" | "handover",
  delaySeconds: number
): Promise<{ scheduled: boolean; error?: string }> {
  const token = getQStashToken()
  const url = getOutreachUrl()

  if (!token || !url.startsWith("http")) {
    return { scheduled: false, error: "QStash not configured (QSTASH_TOKEN / PHONE_SCREENING_WEBHOOK_BASE)" }
  }

  const delay = Math.max(0, Math.min(MAX_DELAY_SEC, Math.round(delaySeconds)))

  try {
    const client = new Client({ token })
    await client.publishJSON({
      url,
      body: { participantId, action },
      delay,
    })
    logger.info(`Scheduled outreach follow-up via QStash`, { participantId, action, delaySec: delay })
    return { scheduled: true }
  } catch (err: any) {
    logger.error("QStash outreach publish failed", { participantId, action, error: err?.message })
    return { scheduled: false, error: err?.message || "QStash publish failed" }
  }
}

export interface PlaceCallResult {
  success: boolean
  skipped?: boolean
  error?: string
  /** The other screening row that owns the live call, when `reason` is
   *  `already_calling`. Lets HR open the real result instead of retrying blindly. */
  liveParticipantId?: string
  /** Machine-readable cause when nothing was placed, so callers can tell an
   *  exhausted budget apart from a duplicate dial or a provider rejection. */
  reason?:
    | "dial_blocked"
    /** This person must not be called for this job (lib/callable.ts). */
    | "not_callable"
    | "attempt_cap"
    | "already_calling"
    | "already_booked"
    | "not_due"
    | "not_found"
    | "no_phone"
    | "provider_rejected"
    | "provider_paused"
    | "no_longer_waiting"
    /** The eligibility gate refused. Permanent for this tap: retrying the same
     *  request can never succeed, so callers must not treat it as transient. */
    | "eligibility_blocked"
    /** No usable AI interview plan and BLOCK_DIAL_ON_TEMPLATE_PLAN is on. */
    | "plan_not_ready"
}

interface ParticipantRow {
  id: string
  status: string
  call_attempts: number
  call_payload_json?: Record<string, unknown> | null
  info_data?: Record<string, unknown> | null
  whatsapp_sent_at?: string | null
  next_retry_at?: string | null
  scheduled_call_at?: string | null
  booking_source?: string | null
  screening_context?: any
  campaign_id?: string | null
  placement_attempts?: number | null
  next_placement_retry_at?: string | null
  candidates?: {
    id: string
    name?: string | null
    phone?: string | null
    total_experience?: string | number | null
    location?: string | null
    current_role?: string | null
    resume_text?: string | null
  } | null
  job_id?: string | null
  jobs?: {
    id: string
    title?: string | null
    client_name?: string | null
    skills_must_have?: string[] | null
    /** The JD text. `key_responsibilities` and `daily_work_summary` were dropped
     *  from the table in Feb; the plan generator reads them from here. */
    description?: string | null
    license_type?: string | null
    role_category?: string | null
    city?: string | null
    employment_type?: string | null
    experience_min_years?: number | null
    experience_max_years?: number | null
    salary_min?: number | null
    salary_max?: number | null
    salary_type?: string | null
  } | null
}

/**
 * Place the Bolna call for one participant and persist the placement.
 * When `guard` is true (QStash-triggered path) it first checks the participant is
 * still waiting on this exact step — call_scheduled past the agreed time, or failed
 * with an elapsed retry window — so an at-least-once delivery never double-calls
 * someone who already moved on. whatsapp_sent alone never fires a call.
 */
export async function placeCallForParticipant(
  participantId: string,
  opts?: {
    guard?: boolean
    /** @deprecated Calling is unrestricted; kept so existing callers keep compiling. */
    bypassCallingHours?: boolean
    /** Who asked for the call; drives the phone-number gate. Default: automatic. */
    actor?: DialActor
  }
): Promise<PlaceCallResult> {
  const guard = opts?.guard ?? false
  let actor: DialActor = opts?.actor ?? "system"

  logger.info("placeCallForParticipant called", { participantId, guard })

  const { data: participant, error: partError } = await supabaseAdmin
    .from("phone_screening_participants")
    .select(`
      id, status, call_attempts, call_payload_json, info_data,
      whatsapp_sent_at, next_retry_at, scheduled_call_at, booking_source,
      screening_context, campaign_id, placement_attempts, next_placement_retry_at, job_id,
      candidates: candidate_id (id, name, phone, total_experience, total_experience_years, location, current_role, resume_text),
      jobs: job_id (id, title, client_name, skills_must_have, skills_good_to_have, description,
        license_type, role_category, city, location,
        employment_type, experience_min_years, experience_max_years,
        salary_min, salary_max, salary_type)
    `)
    .eq("id", participantId)
    .maybeSingle()

  if (partError || !participant) {
    logger.warn("Participant not found", { participantId, error: partError?.message })
    return { success: false, reason: "not_found", error: "Participant not found" }
  }

  const row = participant as unknown as ParticipantRow
  const candidate = row.candidates

  // A slot a person booked keeps its owner when the queue fires it. Without
  // this, a callback the candidate asked for at 9:30 pm arrives here as
  // "system" and the night-time hold would move it to the next morning.
  if (!opts?.actor && row.scheduled_call_at) {
    if (row.booking_source === "candidate_requested") actor = "candidate"
    else if (row.booking_source === HR_EXACT_TIME_SOURCE) actor = "hr"
  }

  logger.info("Participant state", { 
    participantId, 
    status: row.status, 
    callAttempts: row.call_attempts,
    scheduledCallAt: row.scheduled_call_at,
    nextRetryAt: row.next_retry_at,
    whatsappSentAt: row.whatsapp_sent_at,
    candidatePhone: candidate?.phone,
    candidateName: candidate?.name
  })

  // A provider-wide outage is not this candidate's problem. Refuse placement
  // without spending their attempt budget, so topping up the provider account
  // resumes them exactly where they were.
  //
  // The pause must not deadlock: nothing else ever attempts a placement while
  // it is set, so after PROBE_INTERVAL_MS we let ONE attempt through. A success
  // clears the switch; a fresh refusal rewrites it (with a new `since`), which
  // schedules the next probe.
  const pause = await getProviderPause()
  if (pause.paused) {
    const sinceMs = pause.since ? new Date(pause.since).getTime() : NaN
    const staleEnoughToProbe =
      !Number.isFinite(sinceMs) || Date.now() - sinceMs > PROVIDER_PAUSE_PROBE_MS
    if (!staleEnoughToProbe) {
      return {
        success: false,
        skipped: true,
        reason: "provider_paused",
        error: pause.reason || "Outbound calling is paused — the voice provider is unavailable",
      }
    }
    logger.info("Probing the voice provider after a pause", { participantId, since: pause.since })
  }

  // Hard attempt budget, checked before anything else so an exhausted budget is
  // never reported as "already calling" or "not due". Applies to every path —
  // automatic ladder, WhatsApp reply, pipeline "Call Now" and manual retry share
  // this one counter, which is what makes the ceiling real.
  const attemptsSoFar = Number(row.call_attempts || 0)
  if (attemptsSoFar >= MAX_TOTAL_CALL_ATTEMPTS) {
    // Flag for HR rather than failing silently. `needs_manual_followup` is the
    // existing hold flag; Phase 2 replaces this with dedicated attention columns
    // (needs_attention / attention_reason / attention_since) plus ownership.
    const now = new Date().toISOString()
    await supabaseAdmin
      .from("phone_screening_participants")
      .update({
        status: "needs_manual_followup",
        needs_manual_followup: true,
        bolna_status: "max_retries",
        next_retry_at: null,
        updated_at: now,
      })
      .eq("id", participantId)
    logger.warn("Call attempt budget exhausted — flagged for manual followup", {
      participantId,
      attempts: attemptsSoFar,
      cap: MAX_TOTAL_CALL_ATTEMPTS,
    })
    return {
      success: false,
      skipped: true,
      reason: "attempt_cap",
      error: `Attempt limit reached (${attemptsSoFar} of ${MAX_TOTAL_CALL_ATTEMPTS}) — flagged for manual followup`,
    }
  }

  if (guard) {
    // No blind calls: only fire when the participant opted in (call_scheduled
    // or scheduled with an elapsed time) or a retry window for an already-attempted
    // call has passed (failed). whatsapp_sent alone NEVER triggers a call.
    if (row.status === "call_scheduled" || row.status === "scheduled") {
      const scheduledTime = row.scheduled_call_at || row.next_retry_at
      // A booking with NO time used to be refused forever ("Callback not due
      // yet"), which is how a row sat in "Call booked" for weeks. If no time
      // was recorded, the honest reading is "it should already have happened".
      if (scheduledTime && new Date(scheduledTime).getTime() > Date.now()) {
        return { success: false, skipped: true, reason: "not_due", error: "Callback not due yet" }
      }
    } else if (row.status === "failed") {
      const maxAttempts = await getMaxCallAttempts(row.campaign_id)
      if (row.call_attempts >= maxAttempts) {
        await supabaseAdmin
          .from("phone_screening_participants")
          .update({ bolna_status: "max_retries", updated_at: new Date().toISOString() })
          .eq("id", participantId)
        return { success: false, skipped: true, reason: "attempt_cap", error: "Max attempts reached" }
      }
      if (!row.next_retry_at || new Date(row.next_retry_at).getTime() > Date.now()) {
        return { success: false, skipped: true, reason: "not_due", error: "Retry not due yet" }
      }
      // A refused placement has its own clock. Respecting it is what lets the
      // queue move past a row that keeps failing instead of retrying the same
      // oldest five every sweep.
      if (row.next_placement_retry_at && new Date(row.next_placement_retry_at).getTime() > Date.now()) {
        return { success: false, skipped: true, reason: "not_due", error: "Placement retry not due yet" }
      }
      if (Number(row.placement_attempts || 0) >= MAX_PLACEMENT_ATTEMPTS) {
        return {
          success: false,
          skipped: true,
          reason: "provider_rejected",
          error: "Call creation failed too many times — flagged for a human",
        }
      }
    } else {
      return {
        success: false,
        skipped: true,
        reason: "no_longer_waiting",
        error: `Participant no longer waiting (${row.status})`,
      }
    }
  }

  if (!candidate?.phone) {
    await supabaseAdmin
      .from("phone_screening_participants")
      .update({ status: "failed", updated_at: new Date().toISOString() })
      .eq("id", participantId)
    return { success: false, reason: "no_phone", error: "Candidate has no phone number" }
  }

  // ── One candidate, one phone ──────────────────────────────────────────────
  // Duplicate participant rows for the same candidate+job are a known artifact
  // of the old dedup gap, and the row is the unit of duplicate protection while
  // the phone number is per candidate. If a sibling row is live with the
  // provider, dialling this one puts two calls in front of the same person.
  // Siblings are compared by candidate, never by row, because that is the real
  // uniqueness.
  if (candidate.id && row.job_id) {
    const { data: siblings } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("id, status, bolna_status")
      .eq("candidate_id", candidate.id)
      .eq("job_id", row.job_id)
      .neq("id", participantId)
      .in("status", ["calling", "in_progress", "in-progress", "queued", "ringing", "initiated"])
      .limit(5)
    const liveSibling = ((siblings || []) as Array<{ id: string; status: string; bolna_status?: string | null }>).find(
      (s) => isLiveProviderStatus(s.bolna_status)
    )
    if (liveSibling) {
      logger.warn("Refusing a duplicate dial — a sibling row for this candidate is live", {
        participantId,
        liveParticipantId: liveSibling.id,
        candidateId: candidate.id,
      })
      return {
        success: false,
        skipped: true,
        reason: "already_calling",
        liveParticipantId: liveSibling.id,
        error: "A call for this candidate is already in progress on another screening row. Open that call's result instead of dialling again.",
      }
    }
  }

  // ── Already screened for this job: no automatic call ──────────────────────
  // 19 Dec report: candidates were rung again after a full conversation,
  // because a duplicate row for the same job kept its own retry clock. The
  // automatic path stops here; a recruiter can still call on purpose.
  if (actor === "system" && candidate.id && row.job_id) {
    const { data: screened } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("id")
      .eq("candidate_id", candidate.id)
      .eq("job_id", row.job_id)
      .neq("id", participantId)
      .eq("status", "completed")
      .or("call_is_partial.is.null,call_is_partial.eq.false")
      .limit(1)
    if (screened && screened.length > 0) {
      await supabaseAdmin
        .from("phone_screening_participants")
        .update({ next_retry_at: null, scheduled_call_at: null, updated_at: new Date().toISOString() })
        .eq("id", participantId)
      logger.info("Automatic call skipped — candidate already screened for this job", {
        participantId,
        screenedParticipantId: (screened[0] as { id: string }).id,
      })
      return {
        success: false,
        skipped: true,
        reason: "no_longer_waiting",
        error: "Already screened for this job on another row",
      }
    }
  }

  // Calling hours live in the phone gate (lib/call-gate-policy.ts): automatic
  // dials wait for 8 am – 9 pm IST; HR and candidate-requested calls do not.

  const payload = row.call_payload_json
  const collected = buildAlreadyCollectedUserData(row.info_data, {
    total_experience: candidate.total_experience ?? undefined,
    location: candidate.location ?? undefined,
  })
  const stored = toBolnaUserData(payload)
  let userData: Record<string, unknown> =
    stored && Object.keys(stored).length > 0
      ? { ...stored, ...collected, participant_id: participantId }
      : { candidate_name: candidate.name || "", ...collected, participant_id: participantId }

  // A retry with an empty payload used to dial anyway: the candidate heard
  // "logistics role" for an HR job and was screened with no questions at all
  // (see docs/ai-call-quality-plan.md Appendix B). Never dial context-free, and
  // never dial with a plan-less payload now that the prompt reads
  // {interview_plan}. Keep recruiter-edited questions by wrapping them.
  const storedPlan = planFromUserData(payload)
  // Plans older than PLAN_VERSION, template plans, and plans without English
  // wording are rebuilt with Gemini from the full job description before
  // dialling. The old branch replaced them with `buildTemplatePlan`, which is
  // why 618 of 832 stored plans began with "Core skill: …".
  const needsPlan = !String(userData.interview_plan || "").trim()
  const stalePlan = !!storedPlan && planNeedsRefresh(storedPlan)
  if (needsPlan || stalePlan) {
    const existingQuestions = String(userData.questions || "")
    const jobContext = jobContextFromRow(row.jobs || { id: row.job_id || "" })
    const candidateContext = {
      id: candidate.id,
      name: candidate.name,
      current_role: candidate.current_role,
      resume_text: candidate.resume_text,
      total_experience: toFiniteNumber(candidate.total_experience),
      total_experience_years: toFiniteNumber((candidate as any).total_experience_years),
      location: candidate.location,
    }

    let plan = storedPlan
    let planSource: string = storedPlan ? "stored" : "none"

    // A recruiter-edited list is authoritative when there is no plan to speak.
    if (!plan && existingQuestions.trim()) {
      plan = buildPlanFromQuestions(existingQuestions, jobContext, candidateContext)
      planSource = "existing_questions"
    }

    if (!plan || stalePlan) {
      if (process.env.REGENERATE_STALE_PLANS === "false") {
        logger.warn("Stale interview plan left in place because REGENERATE_STALE_PLANS=false", {
          participantId,
          jobId: row.job_id,
          version: storedPlan?.version ?? null,
        })
      } else {
        const generated = await generateInterviewPlan(jobContext, candidateContext, row.info_data)
        const generatedOk = generated.source === "gemini" || generated.source === "gemini_retry"
        if (generatedOk) {
          plan = generated.plan
          planSource = generated.source
        } else if (storedPlan && usableStoredPlan(storedPlan)) {
          // Gemini failed but the stored plan is still better than a template.
          plan = storedPlan
          planSource = "stored_after_failed_generation"
        } else {
          plan = generated.plan
          planSource = generated.source
        }
        logger.info("Interview plan refreshed before dialling", {
          participantId,
          jobId: row.job_id,
          previousVersion: storedPlan?.version ?? null,
          source: generated.source,
          validationErrors: generated.errors.slice(0, 3),
          adopted: planSource,
        })
      }
    }

    if (!plan) {
      plan = buildTemplatePlan(jobContext, candidateContext)
      planSource = "template"
    }

    if (
      process.env.BLOCK_DIAL_ON_TEMPLATE_PLAN === "true" &&
      (plan.source === "template" || plan.source === "failed")
    ) {
      logger.error("Refusing to dial without a generated interview plan", {
        participantId,
        jobId: row.job_id,
        source: plan.source,
      })
      return {
        success: false,
        skipped: true,
        reason: "plan_not_ready",
        error: "This job has no usable AI interview plan. Generate or approve questions before calling.",
      }
    }

    const legacy = renderLegacyQuestions(plan)
      .split("\n")
      .map((q, i) => `${i + 1}. ${q.replace(/^\d+\.\s*/, "")}`)
      .join("\n")
    userData = {
      ...userData,
      job_title: userData.job_title || row.jobs?.title || "",
      client_name: userData.client_name || row.jobs?.client_name || "",
      hiring_company_name: userData.hiring_company_name || row.jobs?.client_name || "",
      interview_plan: renderInterviewPlan(plan),
      // The legacy placeholder is rendered from the plan too, so a question the
      // plan dropped (joining, client name, CLRA) cannot survive in a queue row
      // that is still read by the old dashboard prompt.
      questions: legacy,
    }
    logger.warn(
      stalePlan
        ? "Queued interview plan was stale — regenerated before dialling"
        : "Call payload had no interview plan — built one before dialling",
      {
        participantId,
        jobId: row.job_id,
        topics: plan.topics.length,
        fromExistingQuestions: planSource === "existing_questions",
        previousVersion: storedPlan?.version ?? null,
        planSource,
      }
    )
    // Persist it so the next attempt asks exactly the same thing.
    await supabaseAdmin
      .from("phone_screening_participants")
      .update({
        call_payload_json: { ...(payload || {}), ...userData, _interview_plan: plan },
        // Keep the card in step with the call. The plan can differ from the old
        // queued list (banned questions are dropped, a template may replace it),
        // and a card that shows questions the agent will not ask is how HR stops
        // trusting the screen.
        generated_questions: legacy,
        updated_at: new Date().toISOString(),
      })
      .eq("id", participantId)
  }

  const result = await placeBolnaCall({
    to: candidate.phone,
    userData: toBolnaUserData(userData),
    actor,
    participantId,
  })

  if (result.kind === "not_callable") {
    return { success: false, skipped: true, reason: "not_callable", error: result.error }
  }

  if (result.kind === "dial_blocked") {
    // Our own phone gate refused: nothing was dialled, so this is neither a
    // provider failure nor an attempt. Move this row's clock past the hold, or
    // hand it to HR when automatic calling is done for today.
    const retryAfter = result.blocked?.retryAfter ?? null
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (row.status === "failed" || row.status === "call_scheduled" || row.status === "scheduled") {
      patch.next_retry_at = retryAfter ? retryAfter.toISOString() : null
      if (!retryAfter) patch.needs_manual_followup = true
    }
    await supabaseAdmin.from("phone_screening_participants").update(patch).eq("id", participantId)
    return {
      success: false,
      skipped: true,
      reason: "dial_blocked",
      error: result.error || "Call held: this number was dialled recently",
    }
  }

  if (!result.success || !result.executionId) {
    // Nothing was dialled, so `call_attempts` stays untouched — but the reason
    // is now written down, the retry clock advances, and a provider-wide balance
    // failure pauses outbound calling instead of silently failing every row.
    const attempt = Number(row.placement_attempts || 0) + 1

    if (result.kind === "credit_exhausted") {
      await pauseCallsForBalance(result.error || "Voice provider account has no balance")
    }

    await recordPlacementFailure(participantId, {
      error: result.error || "Failed to place call",
      kind: result.kind,
      retryable: result.retryable !== false,
      attempt,
    })

    return {
      success: false,
      reason: result.kind === "credit_exhausted" ? "provider_paused" : "provider_rejected",
      error: result.error || "Failed to place call",
    }
  }

  // The provider accepted it — clear the failure trail and lift a balance pause.
  await clearPlacementFailure(participantId)
  await clearProviderPauseIfPaused()

  const now = new Date().toISOString()
  const attempts = row.call_attempts + 1
  const slotCtx =
    row.screening_context && typeof row.screening_context === "object"
      ? (row.screening_context as any)
      : null
  const wasHrExactSlot =
    row.booking_source === HR_EXACT_TIME_SOURCE ||
    slotCtx?.hrScheduledSlot?.source === HR_EXACT_TIME_SOURCE ||
    !!slotCtx?.hrScheduledSlot?.scheduledAt

  const { snapshotPreviousCallAttempt } = await import("@/lib/call-attempts")
  await snapshotPreviousCallAttempt(participantId, result.executionId)

  await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      status: "calling",
      bolna_execution_id: result.executionId,
      bolna_status: "queued",
      call_attempts: attempts,
      last_attempt_at: now,
      next_retry_at: null,
      scheduled_call_at: null,
      updated_at: now,
    })
    .eq("id", participantId)

  if (wasHrExactSlot) {
    // The exact-time promise has now been honoured. Keep the thread honest:
    // booking → provider accepted, rather than a silent status change.
    await recordHrAction(participantId, {
      action: "schedule",
      status: "started",
      executionId: result.executionId || null,
      detail: "HR-booked exact slot fired",
    })
    await logCandidateActivity({
      jobId: row.job_id || "",
      candidateId: candidate?.id || "",
      participantId,
      eventType: "hr_schedule_placed",
      eventData: {
        executionId: result.executionId || null,
        attempts,
      },
      actor: "system",
    })
  }

  return { success: true }
}

export async function scheduleCall(participant: any, delayMs: number): Promise<void> {
  const delaySeconds = Math.max(0, Math.round(delayMs / 1000));
  await scheduleBolnaCall(participant.id, delaySeconds);
}

/**
 * Place a call now, bypassing QStash entirely. Used by "Call Now" actions where
 * waiting on a queue message means the candidate hears nothing for seconds after
 * saying yes. `placeCallForParticipant` still owns the DB bookkeeping, so this
 * stays consistent with the scheduled path.
 *
 * Duplicate protection: HR buttons, WhatsApp "call me now" replies and bulk
 * actions can all fire for the same candidate. If a call is already with the
 * provider and no outcome has come back yet, we refuse a second execution rather
 * than double-dialling the candidate.
 *
 * `force` skips ONLY the already-*booked* check, for the explicit human "Call Now"
 * action: an HR overriding a future retry/callback slot. It does not skip the
 * in-flight check, because a live execution is not a booking to override — dialling
 * again would put two calls in front of the candidate at once — and it does not skip
 * the hard attempt budget in `placeCallForParticipant`.
 *
 * `bypassCallingHours` is retained on the option type for API compatibility, but
 * there is no calling-hours gate any more, so it has no effect.
 */
export async function placeCallImmediately(
  participantId: string,
  opts?: {
    force?: boolean
    /** Who asked for the call; drives the phone-number gate. Default: automatic. */
    actor?: DialActor
    /** @deprecated Calling is unrestricted; kept so existing callers keep compiling. */
    bypassCallingHours?: boolean
  }
): Promise<PlaceCallResult> {
  const { data: existing } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("bolna_execution_id, bolna_status, next_retry_at, scheduled_call_at")
    .eq("id", participantId)
    .maybeSingle()

  const prior = (existing as
    | { bolna_execution_id?: string | null; bolna_status?: string | null; next_retry_at?: string | null; scheduled_call_at?: string | null }
    | null) || {}

  // Checked before `force` is honoured, and before the attempt budget. If the last
  // permitted call is still ringing, the honest answer is "already calling" — not
  // "attempt limit reached", which would also flag the row for manual followup while
  // the recruiter is in the middle of a call that may still succeed.
  if (prior.bolna_execution_id && isLiveProviderStatus(prior.bolna_status)) {
    return {
      success: false,
      skipped: true,
      reason: "already_calling",
      error: `A call is already with the provider (${prior.bolna_status}) — waiting for its outcome`,
    }
  }

  const booked = [prior.next_retry_at, prior.scheduled_call_at].find((t) => {
    if (!t) return false
    const ms = new Date(t).getTime()
    return Number.isFinite(ms) && ms > Date.now()
  })
  if (booked && !opts?.force) {
    return {
      success: false,
      skipped: true,
      reason: "already_booked",
      error: `A call is already booked for ${new Date(booked).toISOString()}`,
    }
  }

  return placeCallForParticipant(participantId, { guard: false, actor: opts?.actor })
}

/**
 * Schedule a call, preferring a direct placement when it is already due.
 *
 * Every caller previously re-implemented this and each one had a different bug:
 * some recorded a due time but never enqueued the QStash message, so the call was
 * "scheduled" in the database and then silently never happened. This is the one
 * path: try now, and on failure persist the due time AND enqueue the callback.
 */
/**
 * May we place an AI screening call for this participant?
 *
 * Kept here rather than at the call sites so a fourth caller cannot invent its
 * own policy by accident.
 */
/**
 * Statuses that mean a human is mid-decision. Booking over the top of that is
 * how a flagged-for-review candidate ends up being called anyway.
 */
const HOLD_STATUSES = ["needs_review", "info_review_pending", "clarification_requested", "rejected"]

/**
 * The two doors, evaluated against the row we already have.
 *
 * Deliberately pure — no writes, no pre-screen evaluation — so the gate can ask
 * it during call placement without side effects. Evaluating a pre-screen inside
 * a gate is how a candidate becomes eligible in the same breath that decides
 * whether they are eligible.
 */
function clearanceFromContext(
  ctx: Record<string, any>,
  status: string | null
): { cleared: boolean; reason: string } {
  if (ctx.approvalGranted === true) return { cleared: true, reason: "recruiter approved" }
  if (status && HOLD_STATUSES.includes(status)) {
    return { cleared: false, reason: `participant is on hold (${status})` }
  }
  const decision = ctx.preScreenResult?.decision
  if (decision !== "proceed") {
    return {
      cleared: false,
      reason: `pre-screen has not cleared this candidate (decision: ${decision ?? "none"})`,
    }
  }
  return { cleared: true, reason: "pre-screen cleared" }
}

/**
 * May we place an AI screening call for this participant?
 *
 * Kept here rather than at the call sites so a fourth caller cannot invent its
 * own policy by accident.
 */
async function callEligibilityGate(
  participantId: string
): Promise<{ allowed: boolean; reason: string; status: string | null }> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("status, screening_context")
    .eq("id", participantId)
    .maybeSingle()

  if (!data) return { allowed: false, reason: "participant not found", status: null }

  const ctx = (data.screening_context || {}) as Record<string, any>
  // We rang them, missed or lost them, and offered these slots ourselves
  // (lib/call-recovery.ts). Without this, "Call Now" on a missed-call message
  // was refused whenever the call had been placed without a slot offer.
  if (ctx.redialOfferedAt && !(data.status && HOLD_STATUSES.includes(data.status))) {
    return { allowed: true, reason: "slot offered after a call", status: data.status }
  }
  const clearance = clearanceFromContext(ctx, data.status)
  if (!clearance.cleared) return { allowed: false, reason: clearance.reason, status: data.status }

  if (ctx.awaitingScheduleDecision !== true) {
    return {
      allowed: false,
      reason: "no slot was offered after pre-screen cleared",
      status: data.status,
    }
  }

  return { allowed: true, reason: clearance.reason, status: data.status }
}

export type ScheduleOfferResult =
  | { ok: true; alreadyOffered: boolean }
  | { ok: false; reason: string; decision?: string }

const DEFAULT_PRE_SCREEN_CONFIG = {
  salaryTolerancePercent: 40,
  experienceMinPercent: 50,
  experienceMaxPercent: 200,
  maxNoticePeriodDays: 120,
}

/** The same minimum `hasEnoughToScreen` wants, read without importing the flow
 *  module — `info-collector-v2` already imports this file, and importing it
 *  back would close the loop. */
function ctcPairAndNoticeOnFile(info: Record<string, any>, candidate: Record<string, any>): boolean {
  const keys = ["current_ctc", "expected_ctc", "notice_period"]
  return keys.every((k) => {
    const v = info?.[k] ?? candidate?.[k]
    if (v == null) return false
    const t = String(v).trim().toLowerCase()
    return !!t && !["void", "n/a", "na", "-"].includes(t)
  })
}

/**
 * Are we allowed to send a slot picker right now — and if the only missing
 * evidence is a pre-screen that never ran, run it.
 *
 * This exists because every picker-send site was writing nothing at all: the
 * gate requires `awaitingScheduleDecision`, only the three recruiter endpoints
 * ever set it, so a candidate who picked a time was refused and the row sat at
 * `call_scheduled` while Meta retried the webhook. Worse, a picker was sent on
 * paths that had never been pre-screened, so the tap could never succeed no
 * matter what we recorded.
 *
 * Callers send the picker only when this returns `ok`, then call
 * `markScheduleOffer` once the send succeeds.
 */
export async function prepareScheduleOffer(participantId: string): Promise<ScheduleOfferResult> {
  // Cast: the two-level embedded joins are beyond what supabase's generated
  // types can parse, and the webhook reads the same shape as `any`.
  const { data: row } = await supabaseAdmin
    .from("phone_screening_participants")
    .select(
      "id, status, screening_context, info_data, " +
        "candidates:candidate_id (id, total_experience, location, current_ctc, expected_ctc, notice_period), " +
        "jobs:job_id (id, salary_min, salary_max, experience_min_years, experience_max_years, city, location, title)"
    )
    .eq("id", participantId)
    .maybeSingle()
  const data = row as any

  if (!data) return { ok: false, reason: "participant not found" }

  const ctx = (data.screening_context || {}) as Record<string, any>
  const alreadyOffered = ctx.awaitingScheduleDecision === true
  const clearance = clearanceFromContext(ctx, data.status)
  if (clearance.cleared) return { ok: true, alreadyOffered }

  // On hold, or pre-screen ran and did not clear: nothing to offer.
  if (data.status && HOLD_STATUSES.includes(data.status)) {
    return { ok: false, reason: clearance.reason }
  }
  if (ctx.preScreenResult) {
    return { ok: false, reason: clearance.reason, decision: ctx.preScreenResult.decision }
  }

  // No pre-screen has ever run. Evaluate it now if the data supports one.
  const info = (data.info_data || {}) as Record<string, any>
  const candidate = (data.candidates || {}) as Record<string, any>
  if (!ctcPairAndNoticeOnFile(info, candidate)) {
    return { ok: false, reason: "not enough on file to pre-screen" }
  }

  const preScreen: PreScreenResult = await evaluatePreScreenWithAI(
    buildCandidateInfoFromCollected({ ...buildResumeInfo(candidate), ...info }),
    buildJobRequirementsFromJob((data.jobs || {}) as any),
    (ctx.preScreenConfig as any) || DEFAULT_PRE_SCREEN_CONFIG
  )

  const now = new Date().toISOString()
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      screening_context: {
        ...ctx,
        preScreenResult: {
          decision: preScreen.decision,
          reasons: preScreen.reasons,
          summary: preScreen.summary,
          skippedChecks: preScreen.skippedChecks,
          evaluatedAt: now,
        },
      },
      updated_at: now,
    })
    .eq("id", participantId)
  if (error) {
    logger.warn("Could not persist pre-screen result before offering a slot", {
      participantId,
      error: error.message,
    })
    return { ok: false, reason: `pre-screen could not be saved (${error.message})` }
  }

  logger.info("Pre-screen evaluated at slot-offer time", {
    participantId,
    decision: preScreen.decision,
  })

  if (preScreen.decision !== "proceed") {
    return { ok: false, reason: `pre-screen returned ${preScreen.decision}`, decision: preScreen.decision }
  }
  return { ok: true, alreadyOffered: false }
}

/**
 * Record that a human explicitly authorised dialling this candidate — the gate's
 * first door.
 *
 * Every manual placement path (pipeline "Call Now", the retry action, an HR
 * "call_now" screening run) dials the provider directly and used to leave no trace
 * in `screening_context`. That trace is exactly what the gate reads. So when the
 * call was missed and our own missed-call nudge offered [Call Now] buttons, the
 * candidate tapped one and the gate refused it — "pre-screen has not cleared this
 * candidate (decision: none)" — because the human decision that started the thread
 * had never been recorded. The candidate was invited to do something the system
 * then refused, and the webhook 5xx'd so Meta retried the tap repeatedly.
 *
 * Approval is authoritative (it overrides a hold status and the pre-screen), so it
 * is written here in one place rather than re-implemented at each call site.
 */
export async function markRecruiterApproval(
  participantId: string,
  source: string,
  approvedBy?: string | null
): Promise<void> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("screening_context")
    .eq("id", participantId)
    .maybeSingle()

  const ctx = ((data as any)?.screening_context || {}) as Record<string, any>
  const now = new Date().toISOString()
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    // Merge, never replace: the context also carries the pre-screen result and
    // the outstanding-offer marker, and overwriting it is the exact bug that made
    // previously-cleared candidates untappable.
    .update({
      screening_context: {
        ...ctx,
        approvalGranted: true,
        approvalSource: source,
        approvedBy: approvedBy ?? null,
        approvedAt: now,
        interestNeedsApproval: false,
      },
      updated_at: now,
    })
    .eq("id", participantId)

  if (error) {
    logger.warn("Could not record recruiter call approval", {
      participantId,
      source,
      error: error.message,
    })
  }
}

/**
 * Record that a slot picker went out. The gate's second door reads this, so a
 * picker sent without it is a promise the gate will not honour.
 */
export async function markScheduleOffer(participantId: string): Promise<void> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("screening_context")
    .eq("id", participantId)
    .maybeSingle()
  if (!data) return

  const ctx = (data.screening_context || {}) as Record<string, any>
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      screening_context: {
        ...ctx,
        awaitingScheduleDecision: true,
        scheduleOfferAt: new Date().toISOString(),
      },
      updated_at: new Date().toISOString(),
    })
    .eq("id", participantId)
  if (error) {
    logger.warn("Could not record slot offer — the gate will refuse the tap", {
      participantId,
      error: error.message,
    })
  }
}

export async function scheduleOrPlaceCall(
  participantId: string,
  delaySeconds: number,
  /** @deprecated No calling-hours gate exists; kept for API compatibility. */
  opts?: { bypassCallingHours?: boolean }
): Promise<PlaceCallResult & { scheduled?: boolean }> {
  const delay = Math.max(0, Math.round(delaySeconds))

  // Last line of defence before a real phone call happens.
  //
  // Three call sites existed and each had its own idea of when calling was
  // allowed: a pre-screen approval endpoint, the webhook's intent dispatcher,
  // and the form flow when a slot was picked. Whichever one a change reached
  // decided the policy by accident, and the slot flow placed calls with no
  // requirement check at all — the chain was pre-screen -> picker -> tap ->
  // call, so tapping a button was the only approval that ever happened.
  //
  // There are exactly two doors:
  //
  //   1. A recruiter approved them. Explicit and authoritative.
  //   2. Pre-screen cleared them against the job requirement, and we sent a slot
  //      picker afterwards. Evidence-based, so the candidate can self-serve.
  //
  // Anything else is refused, including a scheduling intent the AI inferred from
  // free text. Interest is not consent to be called, and an LLM's confidence
  // score is not a decision.
  const gate = await callEligibilityGate(participantId)
  if (!gate.allowed) {
    logger.warn("Refusing to place AI call — eligibility gate closed", {
      participantId,
      reason: gate.reason,
      status: gate.status,
    })
    return { success: false, skipped: false, scheduled: false, reason: "eligibility_blocked", error: gate.reason }
  }

  if (delay <= DIRECT_PLACE_WINDOW_SECONDS) {
    // Due now: the candidate picked "call me now", so they are the one asking.
    const placed = await placeCallImmediately(participantId, { actor: "candidate" })
    if (placed.success || placed.skipped) return placed

    // Direct placement failed — book a real callback so this is never lost.
    const dueAt = new Date(Date.now() + CALLBACK_RETRY_DELAY_SECONDS * 1000).toISOString()
    const { error: bookErr } = await supabaseAdmin
      .from("phone_screening_participants")
      .update({
        status: "call_scheduled",
        scheduled_call_at: dueAt,
        next_retry_at: dueAt,
        booking_source: "candidate_requested",
        updated_at: new Date().toISOString(),
      })
      .eq("id", participantId)

    const scheduled = await scheduleBolnaCall(participantId, CALLBACK_RETRY_DELAY_SECONDS)

    // If the enqueue itself failed there is nothing waiting to fire. Leaving the
    // row as "call_scheduled" would show HR a booked call that can never happen —
    // exactly the silent stranding this function exists to prevent. Fail the row
    // instead so it surfaces as "no call placed" and HR can retry.
    if (!scheduled.scheduled) {
      await supabaseAdmin
        .from("phone_screening_participants")
        .update({
          status: "failed",
          scheduled_call_at: null,
          next_retry_at: null,
          provider_error: `Call callback could not be queued: ${scheduled.error || "QStash publish failed"}`,
          updated_at: new Date().toISOString(),
        })
        .eq("id", participantId)
      logger.error("Call callback could not be queued", { participantId, error: scheduled.error })
    }

    // A failed booking write means the QStash message will fire into a row whose
    // guard rejects it ("Callback not due yet"), so the candidate is never
    // dialled. Surface it rather than returning a normal result.
    if (bookErr) {
      logger.error("Failed to persist booked callback — call will not fire", {
        participantId,
        error: bookErr.message,
      })
      return { success: false, scheduled: false, error: `Could not book callback: ${bookErr.message}` }
    }

    return {
      success: false,
      scheduled: scheduled.scheduled,
      error: scheduled.error || placed.error,
    }
  }

  const dueAt = new Date(Date.now() + delay * 1000).toISOString()
  const { error: bookErr } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      status: "call_scheduled",
      scheduled_call_at: dueAt,
      booking_source: "candidate_requested",
      updated_at: new Date().toISOString(),
    })
    .eq("id", participantId)

  const result = await scheduleBolnaCall(participantId, delay)

  // Same stranding risk on the delayed path: only keep the booked state if the
  // QStash message actually exists to deliver it.
  if (!result.scheduled) {
    await supabaseAdmin
      .from("phone_screening_participants")
      .update({
        status: "failed",
        scheduled_call_at: null,
        provider_error: `Call could not be scheduled: ${result.error || "QStash publish failed"}`,
        updated_at: new Date().toISOString(),
      })
      .eq("id", participantId)
    logger.error("Call could not be scheduled", { participantId, delaySec: delay, error: result.error })
  }

  if (bookErr) {
    logger.error("Failed to persist scheduled call — callback will not fire", {
      participantId,
      delaySec: delay,
      error: bookErr.message,
    })
    return { success: false, scheduled: false, error: `Could not schedule call: ${bookErr.message}` }
  }

  if (result.scheduled) {
    const { schedulePreCallReminders } = await import("@/lib/call-reminders")
    await schedulePreCallReminders(participantId, new Date(dueAt)).catch(() => {})
  }

  return { success: false, scheduled: result.scheduled, error: result.error }
}
