import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import { MAX_CALL_ATTEMPTS } from "@/lib/scheduled-call"
import { getBolnaExecution } from "@/lib/bolna"

type CallAttemptSnapshot = {
  attempt: number
  bolna_execution_id: string | null
  status: string | null
  bolna_status: string | null
  classification_outcome: string | null
  call_ended_at: string | null
  call_duration_seconds: number | null
  recording_url: string | null
  transcript_raw: string | null
  ai_score: number | null
  ai_recommendation: string | null
  ai_summary: string | null
  verdict_json: any
  hangup_by: string | null
  call_hangup_reason: string | null
  call_disconnect_reason: string | null
  call_is_partial?: boolean | null
}

function extractClassificationFromVerdict(vj: any): string | null {
  if (!vj) return null
  try {
    const obj = typeof vj === "string" ? JSON.parse(vj) : vj
    return obj?._classification_outcome || obj?.classification_outcome || null
  } catch {
    return null
  }
}

/**
 * Save the previous call before a new one replaces it on the row. Runs when a
 * call is PLACED: by the time a call ends, its id is already on the row and
 * the earlier one can no longer be told apart.
 */
export async function snapshotPreviousCallAttempt(participantId: string, incomingExecutionId?: string | null): Promise<void> {
  try {
    const { data: p } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("id, screening_context, verdict_json, ai_score, ai_recommendation, ai_summary, recording_url, call_duration_seconds, call_ended_at, call_hangup_reason, call_disconnect_reason, hangup_by, status, bolna_status, bolna_execution_id, call_attempts, transcript_raw, call_is_partial")
      .eq("id", participantId)
      .maybeSingle()
    if (!p) return

    const incoming = incomingExecutionId ? String(incomingExecutionId) : null
    const currentExec = p.bolna_execution_id ? String(p.bolna_execution_id) : null
    // Same execution sync/update: do not create duplicate history
    if (incoming && currentExec && incoming === currentExec) return

    // Only snapshot if there is evidence of a previous ended call/result
    const hasPreviousResult = !!(
      p.call_ended_at || p.recording_url || p.transcript_raw || p.verdict_json || p.ai_summary ||
      (p.bolna_status && ["completed","failed","stopped","canceled","no-answer","busy","error","call-disconnected"].includes(String(p.bolna_status).toLowerCase()))
    )
    if (!hasPreviousResult) return

    const ctx = (p.screening_context && typeof p.screening_context === "object" && !Array.isArray(p.screening_context))
      ? { ...(p.screening_context as any) }
      : {}
    const history: CallAttemptSnapshot[] = Array.isArray(ctx.call_attempt_history) ? [...ctx.call_attempt_history] : []

    // Avoid duplicating the same execution snapshot
    if (currentExec && history.some(h => h?.bolna_execution_id && String(h.bolna_execution_id) === currentExec)) return

    // A missed call leaves the older call's recording and result on the row.
    // They belong to that older attempt, not to this one.
    const inherited =
      (!!p.recording_url && history.some((h) => h?.recording_url === p.recording_url)) ||
      (!!p.transcript_raw && history.some((h) => h?.transcript_raw === p.transcript_raw))
    // Already saved before its id was cleared, and no call since.
    if (!currentExec && inherited) return
    const own = <T,>(v: T): T | null => (inherited ? null : v ?? null)

    const attemptNum = Math.max(1, Number(p.call_attempts || 1))
    const snapshot: CallAttemptSnapshot = {
      attempt: attemptNum,
      bolna_execution_id: currentExec,
      status: p.status ?? null,
      bolna_status: p.bolna_status ?? null,
      classification_outcome: own(extractClassificationFromVerdict(p.verdict_json)),
      call_ended_at: p.call_ended_at ?? null,
      call_duration_seconds: own(p.call_duration_seconds),
      recording_url: own(p.recording_url),
      transcript_raw: own(p.transcript_raw),
      ai_score: own(p.ai_score),
      ai_recommendation: own(p.ai_recommendation),
      ai_summary: own(p.ai_summary),
      verdict_json: own(p.verdict_json),
      hangup_by: p.hangup_by ?? null,
      call_hangup_reason: p.call_hangup_reason ?? null,
      call_disconnect_reason: p.call_disconnect_reason ?? null,
      call_is_partial: p.call_is_partial ?? null,
    }

    // Keep every dialled attempt (up to the hard cap) so HR can see that calls
    // 1 and 2 went out even when the candidate never spoke on them.
    history.unshift(snapshot)
    ctx.call_attempt_history = history.slice(0, MAX_CALL_ATTEMPTS)

    await supabaseAdmin
      .from("phone_screening_participants")
      .update({ screening_context: ctx, updated_at: new Date().toISOString() })
      .eq("id", participantId)
  } catch (err) {
    logger.warn("Failed to snapshot previous call attempt", { participantId, error: (err as any)?.message })
  }
}

/**
 * Recording of an earlier call. Calls before 27 Dec are missing from the
 * history, so ask Bolna, but only play a call that was with this candidate.
 */
export async function recordingUrlForAttempt(row: any, executionId: string): Promise<string | null> {
  if (!/^[\w-]{8,64}$/.test(executionId)) return null
  const history = row?.screening_context?.call_attempt_history
  const saved = Array.isArray(history) ? history.find((h: any) => String(h?.bolna_execution_id || "") === executionId) : null
  if (saved?.recording_url) return String(saved.recording_url)

  const { data: known } = await supabaseAdmin
    .from("candidate_activity")
    .select("id")
    .eq("participant_id", row.id)
    .contains("event_data", { execution_id: executionId })
    .limit(1)
  const execution = await getBolnaExecution(executionId)
  if (!execution) return null
  if (!saved && !known?.length) {
    const last10 = (v: unknown) => String(v || "").replace(/\D/g, "").slice(-10)
    const dialled = last10(execution.telephony_data?.to_number || (execution as any).user_number)
    if (dialled.length !== 10 || dialled !== last10(row.candidates?.phone)) return null
  }
  return execution.telephony_data?.recording_url || (execution as any).recording_url || null
}
