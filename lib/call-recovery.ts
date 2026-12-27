import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import { isFinalExecution, type BolnaExecution } from "@/lib/bolna"
import { cxEnabled } from "@/lib/cx-flags"
import { readCallSignals, type CallSignals } from "@/lib/call-signals"
import { classifyEnding, decideNextStep, wasRejected, type CandidateMessage, type NextStep } from "@/lib/call-next-step"
import { describeIst } from "@/lib/callback-time"
import { suppressNumber } from "@/lib/call-guard"
import { sendCallAlert } from "@/lib/call-alerts"
import { appendWhatsappHistory } from "@/lib/whatsapp-history"
import { getWhatsAppService } from "@/lib/whatsapp"
import { sendCxTemplate, type CxTemplate } from "@/lib/cx-templates"
import { logCandidateActivity } from "@/lib/activity-logger"

/**
 * After the call: decide what happens next, do it, and tell the candidate.
 * The rules are in lib/call-next-step.ts; this file only carries them out.
 */
const SELECT = `
  id, status, job_id, candidate_id, call_attempts, verdict_json, screening_context, whatsapp_reply_at,
  candidates: candidate_id (id, name, phone), jobs: job_id (id, title, client_name, status)
`
const DAY = 86_400_000
const HANDOVER_AFTER_SEC = 48 * 3600

export function messageText(
  kind: Exclude<CandidateMessage, null>,
  v: { firstName: string; role: string; callAt: Date | null; now: Date }
): string {
  const hi = v.firstName ? `Hi ${v.firstName}, ` : "Hi, "
  const when = v.callAt ? describeIst(v.callAt, v.now) : null
  switch (kind) {
    case "missed":
      return `${hi}Ayush from Truckinzy here. I tried calling about the ${v.role} role. ${when ? `I'll try again ${when}. ` : ""}Want to pick a better time?`
    case "cut_off":
      return `${hi}sorry, our call about the ${v.role} role got cut off. ${when ? `I'll call you again ${when}. ` : ""}You can also pick a time here.`
    case "callback_saved":
      return `${hi}noted. We'll call you ${when} about the ${v.role} role. The call takes about five minutes.`
    case "pick_time":
      return `${hi}no problem. When should we call you about the ${v.role} role?`
    case "sorry_repeat":
      return `${hi}sorry for calling more than once. We won't ring again on our own. A recruiter will check and message you about the ${v.role} role.`
    case "opt_out_ack":
      return "Understood. We won't call or message you again. If you change your mind, reply START."
    case "not_interested_ack":
      return `${hi}thanks for telling us. We've closed your ${v.role} application. All the best.`
  }
}

const SLOT_BUTTONS = [
  { id: "call_now", title: "Call Now" },
  { id: "in_1_hour", title: "In 1 hour" },
  { id: "tomorrow_morning", title: "Tomorrow morning" },
]

const TEMPLATE_FOR: Partial<Record<Exclude<CandidateMessage, null>, CxTemplate>> = {
  cut_off: "call_cut_off",
  pick_time: "call_choose_time",
  callback_saved: "call_back_confirmed",
}

/** Session text while the 24-hour window is open, the approved template after. */
async function tellCandidate(row: any, step: NextStep, now: Date): Promise<boolean> {
  const kind = step.message
  const phone = row.candidates?.phone
  if (!kind || !phone) return false
  const text = messageText(kind, {
    firstName: String(row.candidates?.name || "").trim().split(/\s+/)[0] || "",
    role: String(row.jobs?.title || "job").trim(),
    callAt: step.callAt,
    now,
  })
  const wa = getWhatsAppService()
  const windowOpen = row.whatsapp_reply_at && now.getTime() - Date.parse(row.whatsapp_reply_at) < DAY - 5 * 60_000
  const offersSlots = kind === "missed" || kind === "cut_off" || kind === "pick_time"

  let result: { success: boolean; messageId?: string | null; error?: string; renderedBody?: string | null } = { success: false, error: "outside the 24-hour window" }
  let template: string | null = null
  if (windowOpen) {
    if (offersSlots) result = await wa.sendInteractiveButtons({ phoneNumber: phone, body: text, buttons: SLOT_BUTTONS })
    else {
      const { sendSessionMessage } = await import("@/lib/info-collector-v2/sender")
      result = await sendSessionMessage(phone, text)
    }
  }
  const own = TEMPLATE_FOR[kind]
  if (!result.success && own) {
    const sent = await sendCxTemplate(own, {
      phone, candidateName: row.candidates?.name, role: row.jobs?.title, company: row.jobs?.client_name,
      when: step.callAt ? describeIst(step.callAt, now) : null,
    })
    if (sent.success) {
      result = sent
      template = own
    }
  }
  if (!result.success && offersSlots) {
    // "We tried calling you, pick a time" is true for all three.
    template = "missed_call_reschedule"
    result = await wa.sendMissedCallReschedule({
      phoneNumber: phone,
      candidateName: row.candidates?.name || "",
      jobTitle: row.jobs?.title || "",
      companyName: row.jobs?.client_name || "",
    })
  }
  if (!result.success && !offersSlots) {
    // The agent already said it on the call.
    logger.info("Follow-up not sent on WhatsApp", { participantId: row.id, kind, reason: result.error })
    return false
  }
  await appendWhatsappHistory(row.id, {
    at: now.toISOString(),
    kind: `after_call_${kind}`,
    direction: "out",
    template: result.success ? template : template || null,
    text: (template && result.renderedBody) || text,
    status: result.success ? "sent" : "failed",
    messageId: result.messageId || null,
    error: result.success ? null : result.error || null,
  } as any)
  return result.success
}

export interface RecoveryInput {
  participantId: string
  execution: BolnaExecution
  classification: string
  now?: Date
}

/** True when this row is on the new journey, so the caller skips the old one. */
export async function recoverAfterCall(input: RecoveryInput): Promise<boolean> {
  const { participantId, execution } = input
  const now = input.now || new Date()
  const { data, error } = await supabaseAdmin.from("phone_screening_participants").select(SELECT).eq("id", participantId).maybeSingle()
  if (error || !data) return false
  const row = data as any
  if (!cxEnabled("recovery", { jobId: row.job_id, candidateId: row.candidate_id })) return false

  if (!isFinalExecution(execution)) {
    logger.info("After-call step waits for the final call data", { participantId, status: execution.status })
    return true
  }

  // The same finished call arrives from the webhook, reconcile and manual sync.
  // The row lock in this UPDATE lets exactly one of them act.
  const executionId = String((execution as any).id || (execution as any).execution_id || "")
  if (!/^[\w-]+$/.test(executionId)) return true
  const ctx = row.screening_context && typeof row.screening_context === "object" ? row.screening_context : {}
  const { data: claimed, error: claimError } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({ screening_context: { ...ctx, recoveredExecutionId: executionId } })
    .eq("id", participantId)
    .or(`screening_context.is.null,screening_context->>recoveredExecutionId.is.null,screening_context->>recoveredExecutionId.neq.${executionId}`)
    .select("id")
  if (claimError) {
    logger.error("Could not claim the after-call step", { participantId, error: claimError.message })
    return false
  }
  if (!claimed?.length) {
    const before = ctx.afterCall?.ending
    if (input.classification === "screened" && ctx.recoveredExecutionId === executionId && before && !["screened", "opted_out", "wrong_person"].includes(before)) {
      await undoWrongStep(participantId, ctx, row.verdict_json, now)
    }
    return true
  }

  const signals = readCallSignals({
    transcript: execution.transcript || "",
    hangupBy: execution.telephony_data?.hangup_by,
    hangupReason: execution.telephony_data?.hangup_reason,
  })
  const durationSec = Number(execution.conversation_duration ?? execution.telephony_data?.duration ?? 0) || 0
  const ending = classifyEnding({ classification: input.classification, durationSec, signals })
  let step = decideNextStep({ ending, signals, callsPlaced: Math.max(1, Number(row.call_attempts || 0)), now })
  // Newest attempt first (snapshotPreviousCallAttempt).
  const previous = Array.isArray(ctx.call_attempt_history) ? ctx.call_attempt_history[0] : null
  const rejectedTwice =
    wasRejected({ status: execution.status, hangupReason: execution.telephony_data?.hangup_reason }) &&
    !!previous && wasRejected({ status: previous.bolna_status, hangupReason: previous.call_hangup_reason })
  if (rejectedTwice && ending === "missed") {
    step = { ...step, callAt: null, handToHr: true, note: "Rejected the call twice. No more automatic calls." }
  }
  // Whole minutes: the queue delivers to the second, and a call that arrives
  // half a second before the row says it is due is refused.
  if (step.callAt) step = { ...step, callAt: new Date(Math.ceil(step.callAt.getTime() / 60_000) * 60_000) }
  // Closed since we dialled: nobody should be rung or offered a slot.
  const closed = row.jobs?.status && String(row.jobs.status).toLowerCase() !== "open"
  if (closed && !["screened", "opted_out", "wrong_person"].includes(ending)) {
    step = { ...step, callAt: null, message: null, handToHr: false, note: `${step.note} The job is closed, so nothing more is planned.` }
  }

  if (step.suppress && row.candidates?.phone) {
    const saved = await suppressNumber({ phone: row.candidates.phone, reason: step.suppress, source: "call", participantId, said: signalQuote(signals) })
    if (!saved) await sendCallAlert("opt_out_not_saved", { participantId, note: step.note })
  }

  // Row first, then the message: a tap on "Call Now" must find the new state.
  const patch: Record<string, unknown> = {
    updated_at: now.toISOString(),
    screening_context: {
      ...ctx,
      recoveredExecutionId: executionId,
      afterCall: { ending, note: step.note, callAt: step.callAt?.toISOString() || null, at: now.toISOString() },
      // We rang them, so their tap on a slot is honoured (callEligibilityGate).
      ...(step.message && !step.suppress && step.message !== "not_interested_ack" && step.message !== "sorry_repeat" ? { redialOfferedAt: now.toISOString() } : {}),
    },
    verdict_json: {
      ...(row.verdict_json && typeof row.verdict_json === "object" ? row.verdict_json : {}),
      _call_signals: { ...signals, ending, agent_id: execution.agent_id || null, note: step.note },
    },
  }
  if (ending === "screened") {
    // Nothing to change: the interview is done.
  } else if (step.callAt && step.message === "callback_saved") {
    Object.assign(patch, {
      status: "call_scheduled",
      scheduled_call_at: step.callAt.toISOString(),
      next_retry_at: null,
      booking_source: "candidate_requested",
      callback_preference: signals.callbackText,
      needs_manual_followup: false,
    })
  } else {
    Object.assign(patch, {
      next_retry_at: step.callAt?.toISOString() || null,
      scheduled_call_at: null,
      needs_manual_followup: step.handToHr,
    })
    if (step.callAt) Object.assign(patch, { status: "failed", booking_source: "auto_retry" })
    else if (step.waitForReply) patch.status = "failed"
    else if (ending === "opted_out" || ending === "not_interested") patch.status = "not_interested"
    else if (ending === "wrong_person") patch.status = "needs_manual_followup"
    else if (ending === "missed" && step.handToHr) patch.status = "unreachable"
  }
  if (ending === "opted_out" && row.status === "completed") delete patch.status
  const { error: writeError } = await supabaseAdmin.from("phone_screening_participants").update(patch).eq("id", participantId)
  if (writeError) {
    logger.error("After-call step could not be saved", { participantId, ending, error: writeError.message })
    await sendCallAlert("after_call_failed", { participantId, note: writeError.message })
    return true
  }

  // The row's clock is the safety net: the watchdog fires it if this is lost.
  if (step.callAt) {
    const { scheduleBolnaCallAt } = await import("@/lib/scheduled-call")
    const queued = await scheduleBolnaCallAt(participantId, step.callAt)
    if (queued.messageId) {
      // Kept so a later, better reading of this call can cancel it.
      const context = patch.screening_context as any
      context.afterCall.messageId = queued.messageId
      await supabaseAdmin.from("phone_screening_participants").update({ screening_context: context }).eq("id", participantId)
    }
    if (step.message === "callback_saved") {
      const { schedulePreCallReminders } = await import("@/lib/call-reminders")
      await schedulePreCallReminders(participantId, step.callAt)
    }
  }

  if (ending !== "screened") {
    const told = await tellCandidate(row, step, now).catch((e: any) => {
      logger.error("After-call message failed", { participantId, error: e?.message })
      return false
    })
    if (step.waitForReply) {
      const { scheduleOutreachFollowup } = await import("@/lib/scheduled-call")
      const waiting = told && (await scheduleOutreachFollowup(participantId, "handover", HANDOVER_AFTER_SEC)).scheduled
      // Nobody will answer a message that never arrived: HR takes it now.
      if (!waiting) await supabaseAdmin.from("phone_screening_participants").update({ needs_manual_followup: true }).eq("id", participantId)
    }
    await appendWhatsappHistory(participantId, {
      at: now.toISOString(),
      kind: "after_call",
      direction: "internal",
      text: `${step.note}${step.callAt ? ` Next call: ${describeIst(step.callAt, now)}.` : ""}`,
    } as any)
  }
  if (step.callAt) {
    await logCandidateActivity({
      jobId: row.job_id || "",
      candidateId: row.candidate_id || "",
      participantId,
      eventType: "callback_scheduled",
      eventData: { scheduled_at: step.callAt.toISOString(), ending, preference: signals.callbackText },
    })
  }

  if (signals.agentEndedEarly) await sendCallAlert("agent_hung_up", { participantId, note: "The agent ended the call before the candidate had spoken twice." })
  else if (signals.helloTurns >= 3) await sendCallAlert("cannot_hear", { participantId, note: `The candidate said hello ${signals.helloTurns + 1} times.` })
  return true
}

/**
 * A later reading of the same call says the interview was finished. Take back
 * the retry the first reading booked. No second message: the thank-you follows.
 */
async function undoWrongStep(participantId: string, ctx: any, verdict: any, now: Date): Promise<void> {
  const note = `Corrected: the interview was finished (first read as "${ctx.afterCall.ending}"). No more calls.`
  const { messageId, ...first } = ctx.afterCall
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      status: "completed",
      next_retry_at: null,
      scheduled_call_at: null,
      booking_source: null,
      needs_manual_followup: false,
      screening_context: { ...ctx, redialOfferedAt: null, afterCall: { ending: "screened", note, corrected: true, first, callAt: null, at: now.toISOString() } },
      ...(verdict?._call_signals ? { verdict_json: { ...verdict, _call_signals: { ...verdict._call_signals, ending: "screened", note } } } : {}),
      updated_at: now.toISOString(),
    })
    .eq("id", participantId)
  if (error) {
    logger.error("Could not correct the after-call step", { participantId, error: error.message })
    await sendCallAlert("after_call_failed", { participantId, note: error.message })
    return
  }
  if (messageId) {
    const { cancelBolnaScheduledCall } = await import("@/lib/scheduled-call")
    await cancelBolnaScheduledCall(messageId)
  }
  await appendWhatsappHistory(participantId, { at: now.toISOString(), kind: "after_call", direction: "internal", text: note } as any)
}

/** 48 hours after "choose a time" with no answer: a recruiter takes over. */
export async function handOverIfStillWaiting(participantId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("status, scheduled_call_at, next_retry_at, screening_context, jobs: job_id (status)")
    .eq("id", participantId)
    .maybeSingle()
  const row = data as any
  const after = row?.screening_context?.afterCall
  if (!row || row.status !== "failed" || row.scheduled_call_at || row.next_retry_at || after?.ending !== "callback") return false
  const left = HANDOVER_AFTER_SEC - (Date.now() - Date.parse(after.at || "")) / 1000
  if (row.jobs?.status && String(row.jobs.status).toLowerCase() !== "open") return false
  if (left > 600) {
    // The queue holds a message for 24 hours at most, so 48 takes two steps.
    const { scheduleOutreachFollowup } = await import("@/lib/scheduled-call")
    if ((await scheduleOutreachFollowup(participantId, "handover", left)).scheduled) return false
  }
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({ needs_manual_followup: true, updated_at: new Date().toISOString() })
    .eq("id", participantId)
  if (error) throw new Error(error.message)
  await appendWhatsappHistory(participantId, { at: new Date().toISOString(), kind: "after_call", direction: "internal", text: "No time chosen in 48 hours. A recruiter should follow up." } as any)
  return true
}

function signalQuote(s: CallSignals): string {
  return s.optedOut ? "Asked on the call not to be contacted again" : s.wrongPerson ? "Said this is the wrong number" : ""
}
