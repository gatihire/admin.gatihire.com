import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { logger } from "@/lib/logger"
import { MAX_TOTAL_CALL_ATTEMPTS } from "@/lib/call-truth"
import { getBolnaExecution, BOLNA_TERMINAL_STATUSES } from "@/lib/bolna"
import {
  persistBolnaExecutionId,
  handleCompletedExecution,
  handleFailedExecution,
} from "@/lib/bolna-execution"
import { updateParticipantSafely } from "@/lib/participant-update"
import {
  buildPlanFromQuestions,
  renderInterviewPlan,
  renderLegacyQuestions,
  questionRuleErrors,
} from "@/lib/interview-plan"

export const runtime = "nodejs"

// Belt-and-braces on-view healing. The cron + webhook are the primary paths,
// but HR must never stare at "On the call now" for a call that already ended
// because a webhook was lost. When the sheet is opened for a stale non-terminal
// row, ask Bolna right then and apply the same terminal handling.
const VIEW_STUCK_AFTER_MS = 2 * 60 * 1000
const VIEW_MAX_CALL_MS = 90 * 60 * 1000
const VIEW_UNKNOWN_EXECUTION_MS = 60 * 60 * 1000
const NON_TERMINAL_STATUSES = new Set([
  "calling",
  "in_progress",
  "in-progress",
  "initiated",
  "queued",
  "ringing",
  "call-disconnected",
  "call_disconnected",
])

async function healStaleOnView(participant: any): Promise<boolean> {
  try {
    const status = String(participant?.status || "").toLowerCase()
    if (!NON_TERMINAL_STATUSES.has(status)) return false

    const started = participant?.call_started_at || participant?.last_attempt_at || participant?.updated_at
    const startedMs = started ? new Date(started).getTime() : NaN
    if (!Number.isFinite(startedMs)) return false
    const ageMs = Date.now() - startedMs
    if (ageMs < VIEW_STUCK_AFTER_MS) return false

    const execId = participant?.bolna_execution_id as string | undefined
    const nowIso = new Date().toISOString()

    if (!execId) {
      if (ageMs < VIEW_UNKNOWN_EXECUTION_MS) return false
      await updateParticipantSafely(participant.id, {
        status: "failed",
        bolna_status: "unknown",
        needs_manual_followup: true,
        call_ended_at: nowIso,
        ai_summary:
          "No calling-provider execution is linked to this screening, so its outcome cannot be confirmed. HR should review and send the call again.",
        verdict_json: {
          summary: "No calling-provider execution is linked to this screening.",
          _classification_outcome: "not_screened",
          _repair: "on_view_missing_execution",
        },
        updated_at: nowIso,
      }, { source: "on_view_missing_execution" })
      return true
    }

    const execution = await getBolnaExecution(execId)

    if (!execution?.status) {
      if (ageMs < VIEW_UNKNOWN_EXECUTION_MS) return false
      await updateParticipantSafely(participant.id, {
        status: "failed",
        bolna_status: "unknown",
        needs_manual_followup: true,
        call_ended_at: nowIso,
        ai_summary:
          "The calling provider has no record of this call, so its outcome cannot be confirmed. HR should review and send the call again.",
        verdict_json: {
          summary: "The calling provider has no record of this call.",
          _classification_outcome: "not_screened",
          _repair: "on_view_unknown_execution",
        },
        updated_at: nowIso,
      }, { source: "on_view_unknown_execution", executionId: execId })
      return true
    }

    if (BOLNA_TERMINAL_STATUSES.has(execution.status)) {
      if (execution.id) await persistBolnaExecutionId(participant.id, execution.id)
      if (execution.status === "completed") {
        await handleCompletedExecution(participant.id, execution)
      } else {
        await handleFailedExecution(participant, execution)
      }
      return true
    }

    if (ageMs > VIEW_MAX_CALL_MS) {
      await updateParticipantSafely(participant.id, {
        status: "failed",
        bolna_status: execution.status,
        needs_manual_followup: true,
        call_ended_at: nowIso,
        ai_summary: `The call stayed "${execution.status}" at the provider for over ${Math.round(VIEW_MAX_CALL_MS / 60000)} minutes with no outcome. HR should review and send the call again.`,
        verdict_json: {
          summary: "Call stalled at the provider with no outcome.",
          _classification_outcome: "not_screened",
          _repair: "on_view_stalled_call",
        },
        updated_at: nowIso,
      }, { source: "on_view_stalled_call", executionId: execId })
      return true
    }

    return false
  } catch (err: any) {
    logger.warn("On-view Bolna heal failed", {
      participantId: participant?.id,
      error: err?.message,
    })
    return false
  }
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.view")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const { id } = await params

  const loadParticipant = async () => {
    const { data, error } = await supabaseAdmin
      .from("phone_screening_participants")
      .select(`
        *,
        candidates: candidate_id (id, name, email, phone, current_role, current_company, total_experience, location, technical_skills, resume_text),
        jobs: job_id (id, title, client_name)
      `)
      .eq("id", id)
      .maybeSingle()
    return { participant: data as any, error }
  }

  let { participant, error: pError } = await loadParticipant()

  if (pError || !participant) {
    return NextResponse.json({ error: "Participant not found" }, { status: 404 })
  }

  // Heal a stale "calling now" row before rendering the sheet.
  if (await healStaleOnView(participant)) {
    const refreshed = await loadParticipant()
    if (refreshed.participant) participant = refreshed.participant
  }

  const { data: transcripts } = await supabaseAdmin
    .from("call_transcripts")
    .select("*")
    .eq("participant_id", id)
    .order("start_time_sec", { ascending: true })

  // Fallback: if no parsed transcripts, parse transcript_raw on-the-fly
  let finalTranscripts = transcripts || []
  if (finalTranscripts.length === 0 && participant.transcript_raw) {
    const raw = participant.transcript_raw as string
    const aiPatterns = /^(assistant|ai|agent|bot|system|hiring manager|recruiter):\s*(.*)$/i
    const candidatePatterns = /^(user|candidate|human|applicant|interviewee|respondent):\s*(.*)$/i
    const segments: { speaker: string; text: string }[] = []
    for (const rawLine of raw.split("\n")) {
      const line = rawLine.trim()
      if (!line) continue
      const aiMatch = line.match(aiPatterns)
      const candidateMatch = line.match(candidatePatterns)
      if (aiMatch) {
        if (aiMatch[2].trim()) segments.push({ speaker: "ai", text: aiMatch[2].trim() })
      } else if (candidateMatch) {
        if (candidateMatch[2].trim()) segments.push({ speaker: "candidate", text: candidateMatch[2].trim() })
      } else {
        const last = segments[segments.length - 1]
        if (last) last.text = `${last.text} ${line}`
      }
    }
    // If still no segments, treat entire raw as single AI block
    if (segments.length === 0 && raw.trim()) {
      segments.push({ speaker: "ai", text: raw.trim() })
    }
    finalTranscripts = segments.map((s, i) => ({
      id: `raw-${i}`,
      participant_id: id,
      speaker: s.speaker,
      text: s.text,
      start_time_sec: null,
      end_time_sec: null,
      created_at: null,
    }))
  }

  const { data: answers } = await supabaseAdmin
    .from("screening_answers")
    .select("*")
    .eq("participant_id", id)

  // Reconstruct a dial-by-dial timeline from the activity log. Older rows did
  // not persist a per-attempt record, but the events still tell HR when each
  // call went out and whether it was busy, missed or answered.
  const { data: callActivity } = await supabaseAdmin
    .from("candidate_activity")
    .select("event_type, event_data, created_at")
    .eq("participant_id", id)
    .in("event_type", ["call_attempted", "call_in_progress", "call_ended", "call_completed", "call_missed"])
    .order("created_at", { ascending: true })
    .limit(200)

  const activityAttempts: any[] = []
  let bucket: any | null = null
  for (const ev of callActivity || []) {
    const d = ev.event_data && typeof ev.event_data === "object" ? ev.event_data as any : {}
    if (ev.event_type === "call_attempted" && d.bolna_status === "initiated") {
      bucket = {
        attempt: activityAttempts.length + 1,
        started_at: ev.created_at,
        ended_at: null,
        duration_seconds: null,
        execution_id: null,
        classification_outcome: null,
        reason: null,
        outcome: null,
      }
      activityAttempts.push(bucket)
      continue
    }
    if (!bucket) continue
    if (ev.event_type === "call_ended" || ev.event_type === "call_completed") {
      bucket.ended_at = ev.created_at
      bucket.duration_seconds = d.duration_sec ?? null
      bucket.execution_id = d.execution_id ?? null
      bucket.classification_outcome = d.classification ?? null
      bucket.reason = d.hangup_reason ?? null
      bucket.outcome = ev.event_type === "call_completed"
        ? "Interview finished"
        : d.classification === "not_screened" || d.classification === "incomplete"
        ? "Ended before screening finished — no score"
        : `Call ended — ${d.duration_sec ?? 0}s`
    } else if (ev.event_type === "call_missed") {
      // The final "max retries reached" event is an outcome of the previous
      // dial, not another dialled attempt.
      if (d.maxRetriesReached && bucket.outcome) continue
      bucket.reason = d.reason ?? bucket.reason
      bucket.outcome = d.reason === "busy"
        ? "Busy — no screening took place"
        : d.reason ? `Not answered (${d.reason})` : "Not answered"
      if (!bucket.ended_at) bucket.ended_at = ev.created_at
    }
  }

  // Build call attempt results for UI (per-call tabs + summary cards above)
  const vj = participant?.verdict_json && typeof participant.verdict_json === "string"
    ? (() => { try { return JSON.parse(participant.verdict_json) } catch { return participant.verdict_json } })()
    : participant?.verdict_json
  const currentAttempt = {
    attempt: Math.max(1, Number(participant?.call_attempts || 1)),
    is_current: true,
    bolna_execution_id: participant?.bolna_execution_id || null,
    status: participant?.status || null,
    bolna_status: participant?.bolna_status || null,
    classification_outcome: (vj as any)?._classification_outcome || (participant as any)?.classification_outcome || null,
    call_ended_at: participant?.call_ended_at || null,
    call_duration_seconds: participant?.call_duration_seconds ?? null,
    recording_url: participant?.recording_url || null,
    transcript_raw: participant?.transcript_raw || null,
    transcripts: finalTranscripts,
    answers: answers || [],
    ai_score: participant?.ai_score ?? null,
    ai_recommendation: participant?.ai_recommendation || null,
    ai_summary: participant?.ai_summary || null,
    verdict_json: participant?.verdict_json || null,
    hangup_by: participant?.hangup_by || null,
    call_hangup_reason: participant?.call_hangup_reason || null,
    call_disconnect_reason: participant?.call_disconnect_reason || null,
    call_is_partial: participant?.call_is_partial ?? null,
  }

  const history = Array.isArray((participant as any)?.screening_context?.call_attempt_history)
    ? ((participant as any).screening_context.call_attempt_history as any[])
    : []
  const historyAttempts = history
    .filter((h) => h && (h.call_ended_at || h.bolna_execution_id || h.transcript_raw || h.verdict_json || h.ai_summary || h.recording_url))
    .map((h) => ({ ...h, is_current: false, transcripts: undefined, answers: undefined }))

  // Show every dialled attempt up to the hard cap. A call that was placed but
  // never produced a transcript still counts: HR needs to see that call 1 and
  // call 2 went out, not just the last one. Older rows have no stored history,
  // so fill those gaps with an explicitly-labelled placeholder rather than
  // inventing a transcript.
  const seenExec = new Set<string>()
  const callResults: any[] = []
  for (const a of [currentAttempt, ...historyAttempts]) {
    const key = a?.bolna_execution_id ? String(a.bolna_execution_id) : `a-${a?.attempt}-${a?.call_ended_at || ""}`
    if (seenExec.has(key)) continue
    seenExec.add(key)
    callResults.push(a)
    if (callResults.length >= MAX_TOTAL_CALL_ATTEMPTS) break
  }
  // Ensure chronological/attempt labels are sensible (1st, 2nd, 3rd … by attempt or order)
  callResults.sort((a, b) => (Number(a?.attempt || 0) - Number(b?.attempt || 0)) || (String(a?.call_ended_at || "").localeCompare(String(b?.call_ended_at || ""))))
  const knownAttempts = new Set(callResults.map((a) => Number(a?.attempt)).filter((n) => Number.isFinite(n)))
  // Calls from before attempts were saved: the activity log still has their ids,
  // so the recording can be played from Bolna.
  const loggedCalls = activityAttempts.filter((a) => a.execution_id && !seenExec.has(String(a.execution_id)))
  for (let n = 1; n < Number(participant?.call_attempts || 0); n++) {
    if (knownAttempts.has(n)) continue
    const at = loggedCalls.findIndex((a) => a.attempt === n)
    const logged = at >= 0 ? loggedCalls.splice(at, 1)[0] : null
    callResults.push({
      attempt: n,
      is_current: false,
      no_record: true,
      recording_on_bolna: !!logged?.duration_seconds,
      bolna_execution_id: logged?.execution_id || null,
      status: null,
      bolna_status: null,
      classification_outcome: logged?.classification_outcome || null,
      call_ended_at: logged?.ended_at || null,
      call_duration_seconds: logged?.duration_seconds ?? null,
      recording_url: null,
      transcript_raw: null,
      transcripts: [],
      answers: [],
      ai_score: null,
      ai_recommendation: null,
      ai_summary: null,
      verdict_json: null,
      hangup_by: null,
      call_hangup_reason: null,
      call_disconnect_reason: null,
      call_is_partial: null,
    })
  }
  callResults.sort((a, b) => Number(a?.attempt || 0) - Number(b?.attempt || 0))

  return NextResponse.json({
    ...participant,
    transcripts: finalTranscripts,
    answers: answers || [],
    call_attempt_history: history,
    call_activity_attempts: activityAttempts,
    call_results: callResults,
  })
}

/**
 * Save recruiter-edited screening questions.
 *
 * This route did not exist: the sidebar's "Edit questions" box PATCHed here,
 * got a 405, and still showed "Questions updated" — so HR could rewrite the
 * questions, be told the change was saved, and then listen to a call that asked
 * the old ones. Two rules keep that from coming back:
 *
 *  1. The call payload is rebuilt HERE, from the edited text, through the same
 *     rule checker the generator uses. The client is never trusted to hand us a
 *     plan, and an edited question that breaks a rule (client name, joining
 *     question, two asks in one) is reported back rather than spoken.
 *  2. What was actually saved is what the response returns, so the UI can show
 *     the real list instead of the draft HR typed.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const { id } = await params
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  // Questions are the only editable field. Anything else in the body — notably
  // a client-supplied `call_payload_json` — is ignored on purpose.
  const raw = (body as any).generated_questions ?? (body as any).questions
  if (typeof raw !== "string" || !raw.trim()) {
    return NextResponse.json({ error: "generated_questions is required" }, { status: 400 })
  }

  const { data: participant, error: loadError } = await supabaseAdmin
    .from("phone_screening_participants")
    .select(`
      id, status, call_payload_json, generated_questions,
      jobs: job_id (*),
      candidates: candidate_id (id, name, current_role, total_experience, location, resume_text)
    `)
    .eq("id", id)
    .maybeSingle()

  if (loadError || !participant) {
    return NextResponse.json({ error: "Participant not found" }, { status: 404 })
  }

  const job = (participant as any).jobs || {}
  const candidate = (participant as any).candidates || null

  const edited = raw
    .split("\n")
    .map((q: string) => q.replace(/^\d+\.\s*/, "").trim())
    .filter(Boolean)

  if (edited.length === 0) {
    return NextResponse.json({ error: "At least one question is required" }, { status: 400 })
  }

  // Tell HR exactly which lines the rules refused, and why, before we replace
  // them. Silently dropping a question is how someone ends up believing their
  // wording is on the call when it is not.
  const dropped = edited
    .map((question: string) => ({ question, reasons: questionRuleErrors(question, job, candidate) }))
    .filter((row) => row.reasons.length > 0)

  const plan = buildPlanFromQuestions(edited.join("\n"), job, candidate)
  const finalQuestions = renderLegacyQuestions(plan)
  const usedTemplate = plan.topics.every(
    (t) => !edited.some((q) => q.toLowerCase() === t.ask.toLowerCase())
  )

  const { error: writeError } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      generated_questions: finalQuestions,
      call_payload_json: {
        ...((participant as any).call_payload_json || {}),
        // Both placeholders are rendered from the same plan, so the call and the
        // card cannot disagree even if the old dashboard prompt is still installed.
        questions: finalQuestions,
        interview_plan: renderInterviewPlan(plan),
        _interview_plan: plan,
      },
      updated_at: new Date().toISOString(),
    })
    .eq("id", id)

  if (writeError) {
    logger.error("Failed to save edited screening questions", {
      participantId: id,
      error: writeError.message,
    })
    return NextResponse.json({ error: "Failed to save questions" }, { status: 500 })
  }

  const questions = finalQuestions
    .split("\n")
    .map((q) => q.replace(/^\d+\.\s*/, ""))
    .filter(Boolean)

  const status = String((participant as any).status || "")
  const callInProgress = ["calling", "in_progress", "in-progress", "initiated", "queued", "ringing"].includes(status)

  logger.info("Screening questions edited", {
    participantId: id,
    edited: edited.length,
    saved: questions.length,
    dropped: dropped.length,
    usedTemplate,
    callInProgress,
  })

  return NextResponse.json({
    ok: true,
    questions,
    dropped,
    used_template: usedTemplate,
    // Edits change the payload, so they land on the next attempt — not on a call
    // that is already connected.
    applies_to: callInProgress ? "next_call" : "this_call",
    call_in_progress: callInProgress,
  })
}
