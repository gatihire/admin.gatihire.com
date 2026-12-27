import { recoverAfterCall } from "@/lib/call-recovery"
import { snapshotPreviousCallAttempt } from "@/lib/call-attempts"
import { cxEnabled } from "@/lib/cx-flags"
import { sendCallRatingRequest } from "@/lib/call-rating"
import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import { evaluateCallQuality } from "@/lib/ai-learning"
import { getWhatsAppService } from "@/lib/whatsapp"
import { scheduleBolnaCall, MAX_CALL_ATTEMPTS } from "@/lib/scheduled-call"
import { enrichTranscript } from "@/lib/transcript-enrichment"
import {
  bandFromVerdict,
  scoreFromVerdict,
  scoreIsHeuristic,
  applyEnrichedVerdict,
  isSubstantiveInterruptedCall,
  isCapTimeout,
} from "@/lib/call-scoring"
import { logCandidateActivity } from "@/lib/activity-logger"
import { toE164 } from "@/lib/phone"
import { appendWhatsappHistory } from "@/lib/whatsapp-history"
import { describeTemplate } from "@/lib/whatsapp-thread-shared"
import {
  getBolnaExecution,
  findLatestExecutionByPhone,
  isFinalExecution,
  BOLNA_TERMINAL_STATUSES,
  type BolnaExecution,
} from "@/lib/bolna"
import { generateFallbackSummary } from "@/lib/fallback-summary"
import { updateParticipantSafely } from "@/lib/participant-update"
import { analyzeCallCoverage, type CallCoverage } from "@/lib/call-coverage"
import { truthfulSummary, truthfulVerdictSummary } from "@/lib/summary-truth"
import { planFromUserData } from "@/lib/interview-plan"
import { analyzeAndStoreInterview } from "@/lib/interview-analysis"
import { enqueueRecordingArchive } from "@/lib/recording-archive"
import { HR_EXACT_TIME_SOURCE } from "@/lib/hr-exact-schedule-validation"

// Terminal-execution handling shared by the live webhook and the manual
// sync/reconcile recovery routes. Everything here must be idempotent enough to
// re-run on an execution whose webhook was missed.

export interface ParsedVerdict {
  score?: number
  recommendation?: string
  next_round_ready?: boolean
  verdict_explanation?: string
  pluses?: string[]
  minuses?: string[]
  relocation_willing?: string
  current_salary?: string
  expected_salary?: string
  salary_manipulation_risk?: string
  salary_notes?: string
  callback_requested?: boolean
  callback_time?: string
  callback_preference_text?: string
  key_answers?: Record<string, string>
  summary?: string
  [key: string]: unknown
}

export function extractVerdictFromTranscript(transcript: string): ParsedVerdict | null {
  if (!transcript) return null
  // Bolna appends its own metadata to the transcript that is also a JSON object —
  // `{"General":{"Call Summary":{"subjective":"…"}}}` — and the transcript can
  // wrap the verdict in markdown fences. Both tripped the old regex-parse,
  // which stored that blob as verdict_json and silently dropped score and
  // recommendation, so 19/23 completed calls ended up with no worst verdict.
  const clean = transcript.replace(/```(?:json)?/gi, "").replace(/```/g, "")

  const attempts: string[] = []
  const match = clean.match(/\{[\s\S]*\}/)
  if (match) attempts.push(match[0])
  const firstBrace = clean.indexOf("{")
  const lastBrace = clean.lastIndexOf("}")
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    attempts.push(clean.slice(firstBrace, lastBrace + 1))
  }

  for (const text of attempts) {
    if (!text) continue
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && looksLikeVerdict(parsed)) {
        return parsed as ParsedVerdict
      }
    } catch {
      // Try the next candidate string.
    }
  }
  return null
}

/** Arbitrary JSON is not a verdict — Bolna's own `General/Call Summary` blob
 *  is JSON too. Only accept objects that carry the verdict's vocabulary. */
export function looksLikeVerdict(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return [
    "score", "recommendation", "next_round_ready", "verdict_explanation",
    "pluses", "minuses", "relocation_willing", "current_salary",
    "expected_salary", "salary_manipulation_risk", "salary_notes",
    "callback_requested", "callback_time", "callback_preference_text",
    "key_answers", "summary",
  ].some((k) => k in obj)
}

/** Normalize a verdict so a score and a recommendation always travel together,
 *  and translate every alias ("pass", "review", "strong_fit", …) into the one
 *  value the column's CHECK constraint accepts. */
export function normalizeVerdict(pending: ParsedVerdict | Record<string, unknown>): ParsedVerdict {
  const raw = pending as ParsedVerdict
  const recommendation = raw.recommendation
    ? bandFromVerdict(String(raw.recommendation)) ?? undefined
    : undefined
  const score =
    typeof raw.score === "number" ? Math.max(0, Math.min(10, Number(raw.score))) : undefined

  // One present implies the other. The band score comes from the shared table so
  // "good_fit" is 7, not the 6 that used to make every decent call look mediocre.
  const resolvedScore =
    score ?? scoreFromVerdict(raw.recommendation ? String(raw.recommendation) : undefined) ?? undefined
  const resolvedRecommendation =
    recommendation ??
    (score !== undefined ? (score >= 8 ? "advance" : score >= 5 ? "further_review" : "not_a_fit")
      : raw.recommendation)

  return { ...raw, score: resolvedScore, recommendation: resolvedRecommendation }
}

export function transcriptToSegments(
  transcript: string
): { speaker: "ai" | "candidate"; text: string }[] {
  if (!transcript) return []
  const segments: { speaker: "ai" | "candidate"; text: string }[] = []

  // Patterns for AI speaker
  const aiPatterns = /^(assistant|ai|agent|bot|system|hiring manager|recruiter|ai screener|screener):\s*(.*)$/i
  // Patterns for candidate/user speaker
  const candidatePatterns = /^(user|candidate|human|applicant|interviewee|respondent):\s*(.*)$/i

  const lines = transcript.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    const line = rawLine.trim()
    if (!line) continue

    const aiMatch = line.match(aiPatterns)
    const candidateMatch = line.match(candidatePatterns)

    if (aiMatch) {
      if (aiMatch[2] && aiMatch[2].trim()) {
        segments.push({ speaker: "ai", text: aiMatch[2].trim() })
      } else if (i + 1 < lines.length) {
        // Label on its own line, next line is the speech
        const nextLine = lines[i + 1].trim()
        if (nextLine && !/^(assistant|ai|agent|bot|system|hiring manager|recruiter|ai screener|screener|user|candidate|human|applicant|interviewee|respondent):/i.test(nextLine) && !/^Candidate$/i.test(nextLine) && !/^AI Screener$/i.test(nextLine)) {
          segments.push({ speaker: "ai", text: nextLine })
          i++ // skip next line
          continue
        }
      }
      continue
    } else if (candidateMatch) {
      if (candidateMatch[2] && candidateMatch[2].trim()) {
        segments.push({ speaker: "candidate", text: candidateMatch[2].trim() })
      } else if (i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim()
        if (nextLine && !/^(assistant|ai|agent|bot|system|hiring manager|recruiter|ai screener|screener|user|candidate|human|applicant|interviewee|respondent):/i.test(nextLine) && !/^Candidate$/i.test(nextLine) && !/^AI Screener$/i.test(nextLine)) {
          segments.push({ speaker: "candidate", text: nextLine })
          i++
          continue
        }
      }
      continue
    } else if (/^AI Screener$/i.test(line)) {
      // Label on its own line
      if (i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim()
        if (nextLine && !/^Candidate$/i.test(nextLine) && !/^AI Screener$/i.test(nextLine)) {
          segments.push({ speaker: "ai", text: nextLine })
          i++
          continue
        }
      }
      continue
    } else if (/^Candidate$/i.test(line)) {
      // Label on its own line
      if (i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim()
        if (nextLine && !/^Candidate$/i.test(nextLine) && !/^AI Screener$/i.test(nextLine)) {
          segments.push({ speaker: "candidate", text: nextLine })
          i++
          continue
        }
      }
      continue
    } else {
      // Continuation of the previous speaker's line.
      const last = segments[segments.length - 1]
      if (last) {
        last.text = `${last.text} ${line}`
      } else {
        // No previous speaker, might be candidate response
        segments.push({ speaker: "candidate", text: line })
      }
    }
  }

  // If no segments were parsed but transcript has content, treat entire thing as AI speech
  if (segments.length === 0 && transcript.trim()) {
    segments.push({ speaker: "ai", text: transcript.trim() })
  }

  return segments
}

function parseCallbackTime(
  callbackTime: string | undefined,
  timezone: string | undefined
): string | null {
  if (!callbackTime) return null
  const match = callbackTime.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/)
  if (!match) return null
  const [, y, m, d, hh, mm] = match
  try {
    const iso = new Date(
      Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm))
    ).toISOString()
    if (!timezone || timezone === "UTC") return iso
    // Interpret the local wall-clock time in the candidate's timezone.
    const local = new Date(
      `${y}-${m}-${d}T${hh}:${mm}:00${timezoneOffsetSuffix(timezone)}`
    )
    if (!isNaN(local.getTime())) return local.toISOString()
    return iso
  } catch {
    return null
  }
}

function timezoneOffsetSuffix(timezone: string): string {
  // Only handle simple fixed-offset names like "Asia/Kolkata" -> +05:30, "UTC" -> Z
  const offsets: Record<string, string> = {
    "Asia/Kolkata": "+05:30",
    "Asia/Karachi": "+05:00",
    "Asia/Dhaka": "+06:00",
    "Asia/Kathmandu": "+05:45",
    "Asia/Colombo": "+05:30",
    "Asia/Bangkok": "+07:00",
    "Asia/Singapore": "+08:00",
    "Asia/Dubai": "+04:00",
    "Asia/Riyadh": "+03:00",
  }
  return offsets[timezone] || "Z"
}

async function writeScreeningAnswers(
  participantId: string,
  verdict: ParsedVerdict
): Promise<void> {
  const rows: {
    participant_id: string
    question_key: string
    question_text: string
    answer_text: string
  }[] = []

  const salaryMap: Record<string, string> = {
    current_salary: "What is your current monthly/annual salary?",
    expected_salary: "What is your expected salary for this role?",
    salary_manipulation_risk: "Any red flags in salary expectations?",
  }

  for (const [key, questionText] of Object.entries(salaryMap)) {
    const value = verdict[key]
    if (typeof value === "string" && value) {
      rows.push({
        participant_id: participantId,
        question_key: key,
        question_text: questionText,
        answer_text: value,
      })
    }
  }

  if (verdict.relocation_willing) {
    rows.push({
      participant_id: participantId,
      question_key: "relocation_willing",
      question_text: "Are you willing to relocate or commute for this role?",
      answer_text: String(verdict.relocation_willing),
    })
  }

  for (const [key, value] of Object.entries(verdict.key_answers || {})) {
    if (typeof value === "string" && value) {
      rows.push({
        participant_id: participantId,
        question_key: key,
        question_text: key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
        answer_text: value,
      })
    }
  }

  if (rows.length > 0) {
    // Same rerun-safety as transcripts: replace instead of stacking duplicates.
    const { error: clearError } = await supabaseAdmin
      .from("screening_answers")
      .delete()
      .eq("participant_id", participantId)
    if (clearError) {
      logger.warn("Failed to replace Bolna screening answers", { participantId, error: clearError.message })
    }

    const { error } = await supabaseAdmin.from("screening_answers").insert(rows)
    if (error) {
      logger.warn("Failed to write Bolna screening answers", { participantId, error: error.message })
    }
  }
}

export async function writeTranscriptSegments(
  participantId: string,
  transcript: string
): Promise<void> {
  const segments = transcriptToSegments(transcript)
  if (segments.length === 0) return

  const rows = segments.map((s) => ({
    participant_id: participantId,
    speaker: s.speaker,
    text: s.text,
  }))

  // Replace, don't append: handleCompletedExecution is intentionally re-runnable
  // (webhook retry, reconcile, on-view heal). Blind inserts stacked the same
  // transcript several times in the sheet.
  const { error: clearError } = await supabaseAdmin
    .from("call_transcripts")
    .delete()
    .eq("participant_id", participantId)
  if (clearError) {
    logger.warn("Failed to replace Bolna transcript", { participantId, error: clearError.message })
  }

  const { error } = await supabaseAdmin.from("call_transcripts").insert(rows)
  if (error) {
    logger.warn("Failed to write Bolna transcript", { participantId, error: error.message })
  }
}

/**
 * Build a verdict from the transcript when Bolna's own extraction gave us
 * nothing. Every call must leave a summary behind — a recruiter opening a
 * candidate whose call produced no JSON cannot tell a short conversation from a
 * broken one, and that is exactly what was happening on the failed-call path.
 *
 * Returns the patch keys to merge, or null when generation failed.
 */
async function buildFallbackVerdictPatch(
  participantId: string,
  transcript: string
): Promise<Record<string, unknown> | null> {
  if (!transcript) return null
  try {
    const { data: participantMeta } = await supabaseAdmin
      .from("phone_screening_participants")
      .select(`
        candidate_id, job_id, call_duration_seconds,
        candidates: candidate_id (id, name, phone, current_role),
        jobs: job_id (id, title, client_name)
      `)
      .eq("id", participantId)
      .single()

    if (!participantMeta) return null
    const fallback = await generateFallbackSummary(
      participantId,
      transcript,
      participantMeta.candidates as any,
      participantMeta.jobs as any,
      (participantMeta as any).call_duration_seconds ?? null
    )
    if (!fallback) return null

    await writeScreeningAnswers(participantId, fallback as any)
    const rating = String(fallback.overall_verdict).toLowerCase()
    const recommendation = bandFromVerdict(rating) ?? "further_review"
    // Score comes from the verdict table, not from confidence: "pass" is 8,
    // "review" 6, "fail" 2. Short-call penalties are applied below.
    const wordCount = transcript.split(/\s+/).filter(w => w.length > 0).length
    const unavailablePattern = /unavailable|not available|couldn't speak|immediately terminated|hung up|disconnected|call back later/i.test(transcript)
    // Same evidence rule as the verdict path: two substantive answers (10+ words)
    // and 60+ candidate words. One answer cannot evidence two topics.
    const candidateSegments = transcriptToSegments(transcript).filter(
      (s) => s.speaker === "candidate" && s.text && s.text.trim()
    )
    const substantiveAnswers = candidateSegments.filter(
      (s) => s.text.trim().split(/\s+/).filter(Boolean).length >= 10
    ).length
    const candidateWordCount = candidateSegments.reduce(
      (total, s) => total + s.text.trim().split(/\s+/).filter(Boolean).length,
      0
    )
    let derivedScore = scoreFromVerdict(rating) ?? 6
    if (wordCount < 50 || unavailablePattern) derivedScore = 2
    else if (wordCount < 100) derivedScore = Math.min(derivedScore, 4)
    const score = derivedScore
    const insufficient =
      wordCount < 50 || unavailablePattern || substantiveAnswers < 2 || candidateWordCount < 60
    const vj: any = { ...(fallback as any) }
    const cls = insufficient ? "not_screened" : undefined
    if (cls) {
      // Do not hand out a real-looking score for a call that never became a
      // conversation. Score 2 / "not a fit" is a judgement, and there is no
      // evidence for it — recruiters rightly rejected those cards.
      vj._classification_outcome = cls
      vj._insufficient_evidence = true
      vj.score = null
      vj.recommendation = "further_review"
    }
    // NOTE: `fallback_summary_used` is deliberately stored INSIDE verdict_json.
    // phone_screening_participants has no such column, and writing it top-level
    // made PostgREST reject the whole update (PGRST204) — which silently left
    // finished calls stuck as "calling now" and summaries unwritten.
    vj._fallback_summary_used = true
    const result: Record<string, unknown> = {
      verdict_json: vj,
      ai_summary: insufficient
        ? "Not enough conversation to assess this candidate. No score was given."
        : fallback.comprehensive_summary,
      ai_recommendation: insufficient ? "further_review" : recommendation,
      ai_score: insufficient ? null : score,
    }
    // Only include `status` when it must change. Returning `status: undefined`
    // and merging it with Object.assign used to overwrite the terminal
    // "completed" status set by the caller, leaving finished calls stuck as
    // "in_progress"/"on the call now" even though every other field saved.
    if (insufficient) result.status = "failed"
    return result
  } catch (err: any) {
    logger.warn("Fallback summary generation failed", { participantId, error: err.message })
    return null
  }
}

/**
 * An unfinished call — dropped mid-answer, lost audio, synthesizer error — is
 * not a screening. The heuristic still produces a number from whatever words it
 * saw (a 158s call that died with `synthesizer_error` carried 6.0), which reads
 * on the board as a judgement nobody made. Keep the transcript and summary for
 * the human, drop the score, and ask for a re-call.
 */
/**
 * A call cut by the 6-minute cap after covering the topics is real evidence; a
 * call that died with a synthesizer error or inactivity timeout is not. Used by
 * both the completed and failed handlers so the two cannot disagree.
 */
function hasSubstantiveInterruptedEvidence(
  transcript: string,
  durationSec: number,
  hangupReason: string | null | undefined
): boolean {
  const candidateSegments = transcriptToSegments(transcript).filter(
    (s) => s.speaker === "candidate" && s.text && s.text.trim()
  )
  const substantiveAnswers = candidateSegments.filter(
    (s) => s.text.trim().split(/\s+/).filter(Boolean).length >= 10
  ).length
  const candidateWords = candidateSegments.reduce(
    (total, s) => total + s.text.trim().split(/\s+/).filter(Boolean).length,
    0
  )
  return isSubstantiveInterruptedCall({
    durationSec,
    substantiveAnswers,
    candidateWords,
    hangupReason,
  })
}

/**
 * True when the row already holds a verdict that came from an analysis rather
 * than the offline placeholder.
 *
 * Terminal handling is deliberately re-runnable (webhook retry, reconcile cron,
 * manual sync), but `buildFallbackVerdictPatch` writes 6/10 and would overwrite
 * the analysis each time. That is how 7 of 33 completed calls ended up back on
 * 6.0 while their card read good_fit or not_fit: the second run clobbered the
 * verdict, then its enrichment call failed and nothing repaired it.
 */
/** Two answers of 10+ words and 60+ words in all: the least a score can rest on. */
export function hasScorableEvidence(transcript: string): boolean {
  const answers = transcriptToSegments(transcript)
    .filter((s) => s.speaker === "candidate" && s.text)
    .map((s) => s.text.trim().split(/\s+/).filter(Boolean).length)
  return answers.filter((n) => n >= 10).length >= 2 && answers.reduce((a, b) => a + b, 0) >= 60
}

/**
 * The row still holds an earlier call's result: that call ended before the
 * latest one was placed. Its score must not show as this call's score.
 */
export function resultIsFromEarlierCall(row: { call_ended_at?: string | null; last_attempt_at?: string | null } | null): boolean {
  const ended = Date.parse(String(row?.call_ended_at || ""))
  const placed = Date.parse(String(row?.last_attempt_at || ""))
  return Number.isFinite(ended) && Number.isFinite(placed) && ended < placed
}

/** The after-call step runs once per call; a second pass must not erase what it recorded. */
function keepCallSignals(patch: Record<string, unknown>, stored: any, executionId: string | null | undefined): void {
  const signals = stored?.verdict_json?._call_signals
  const vj = patch.verdict_json
  if (!signals || !executionId || stored?.screening_context?.recoveredExecutionId !== executionId) return
  if (vj && typeof vj === "object" && !Array.isArray(vj)) patch.verdict_json = { ...vj, _call_signals: signals }
}

async function hasRealVerdictAlready(participantId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("enriched_summary, verdict_json")
    .eq("id", participantId)
    .maybeSingle()
  if (!data) return false
  if (data.enriched_summary) return true
  const verdict = data.verdict_json
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) return false
  return (
    !scoreIsHeuristic(verdict) &&
    typeof (verdict as Record<string, unknown>).overall_verdict === "string"
  )
}

/**
 * A call stopped by our own 6-minute cap is not a failed call. It ran the full
 * screening and the clock ended it; marking it partial puts a "Send Call Again"
 * button on the card and asks HR to pay for a second call to a candidate who
 * already answered. Only calls that broke, or that ended before the cap, keep
 * the failed/partial marking.
 */
function markCapTimeoutAsCompleted(patch: Record<string, unknown>, durationSec: number): boolean {
  if (!isCapTimeout(durationSec)) return false
  const verdict =
    patch.verdict_json && typeof patch.verdict_json === "object" && !Array.isArray(patch.verdict_json)
      ? (patch.verdict_json as Record<string, unknown>)
      : {}
  patch.status = "completed"
  patch.call_is_partial = false
  patch.needs_manual_followup = false
  // A completed screening must not be queued for another automatic attempt.
  delete patch.next_retry_at
  patch.verdict_json = { ...verdict, _ended_at_cap: true }
  return true
}

function applyIncompleteCallScoreRule(
  patch: Record<string, unknown>,
  opts: { partial?: boolean; notes: string }
): void {
  if (patch.ai_score == null) return
  const verdict =
    patch.verdict_json && typeof patch.verdict_json === "object" && !Array.isArray(patch.verdict_json)
      ? (patch.verdict_json as Record<string, unknown>)
      : {}
  patch.ai_score = null
  patch.ai_recommendation = "further_review"
  patch.verdict_json = {
    ...verdict,
    score: null,
    recommendation: "further_review",
    _insufficient_evidence: true,
    ...(opts.partial ? { _interrupted: true } : {}),
    notes: opts.notes,
  }
  patch.ai_summary = "Not enough conversation to assess this candidate. No score was given."
  patch.needs_manual_followup = true
  patch.status = "failed"
}

/**
 * A call that closed before the plan was covered is not a fit judgement.
 *
 * The Himanshu call asked 5 of 9 questions, closed at 2:04, and still stored
 * 2/10 "not_a_fit" while its own verdict said "No score given". The coverage
 * block makes that contradiction impossible: the score is cleared, the row is
 * marked incomplete, and the reason is written down for HR.
 */
function applyCoverageScoreBlock(
  patch: Record<string, unknown>,
  coverage: CallCoverage
): void {
  const verdict =
    patch.verdict_json && typeof patch.verdict_json === "object" && !Array.isArray(patch.verdict_json)
      ? (patch.verdict_json as Record<string, unknown>)
      : {}
  patch.ai_score = null
  patch.ai_recommendation = "further_review"
  patch.status = "failed"
  patch.call_is_partial = true
  patch.needs_manual_followup = true
  patch.verdict_json = {
    ...verdict,
    score: null,
    recommendation: "further_review",
    _insufficient_evidence: true,
    _call_coverage: coverage,
    notes: `Screening incomplete — ${coverage.topics_asked}/${coverage.topics_planned} topics covered, ${coverage.digs_asked} digs asked. ${
      coverage.reasons[0] ? coverage.reasons[0] + "." : ""
    } No score given. HR should review the transcript and send the call again.`,
  }
  patch.ai_summary = "Screening incomplete — the call closed before the plan was covered. No score was given."
}

export async function handleCompletedExecution(
  participantId: string,
  execution: BolnaExecution,
  options?: { suppressSideEffects?: boolean }
): Promise<void> {
  // Backfills/repairs re-apply terminal handling to calls that already went
  // through the webhook. They must not text the candidate again, re-schedule a
  // callback, or duplicate timelime/quality entries.
  const sideEffects = options?.suppressSideEffects !== true
  const transcript = execution.transcript || ""
  const verdict = extractVerdictFromTranscript(transcript)
  const extracted = (execution.extracted_data as Record<string, unknown> | null) || (execution as any).custom_extractions || null

  // Resolve job/candidate and the plan before classifying. Coverage needs the
  // plan, and the score gate needs coverage.
  const { data: participantMeta } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("candidate_id, job_id, call_attempts, call_payload_json, call_ended_at, last_attempt_at, verdict_json, screening_context")
    .eq("id", participantId)
    .single()

  // The row stays "in progress", so the final webhook or the 5-minute reconcile
  // finishes the job.
  if (
    cxEnabled("recovery", { jobId: participantMeta?.job_id, candidateId: participantMeta?.candidate_id }) &&
    !isFinalExecution(execution)
  ) {
    logger.info("Call data is not final yet, waiting", { participantId, executionId: execution.id, status: execution.status })
    return
  }
  const candidateSpoke = transcriptToSegments(transcript).some((s) => s.speaker === "candidate" && s.text?.trim())
  const replacesEarlierResult = candidateSpoke && resultIsFromEarlierCall(participantMeta as any)

  const rawDuration = execution.conversation_duration ?? execution.telephony_data?.duration
  const durationForCoverage = rawDuration ? Number(rawDuration) : 0
  const coverage = analyzeCallCoverage({
    transcript,
    plan: planFromUserData(participantMeta?.call_payload_json),
    durationSec: durationForCoverage,
    hangupReason: execution.telephony_data?.hangup_reason || null,
  })

  await writeTranscriptSegments(participantId, transcript)

  // Prefer extracted_data from Bolna; fallback to parsing transcript for backward compat
  let effectiveVerdict: ParsedVerdict | null = null
  if (extracted && looksLikeVerdict(extracted)) {
    effectiveVerdict = normalizeVerdict(extracted)
  } else if (verdict) {
    effectiveVerdict = normalizeVerdict(verdict)
  }

  const now = new Date().toISOString()
  const hangupReason = execution.telephony_data?.hangup_reason || null
  const hangupBy = execution.telephony_data?.hangup_by || null
  const isSynthesizerError = hangupReason === "synthesizer_error"
  const isVoicemail =
    execution.answered_by_voice_mail === true || hangupReason === "voicemail_detected" || hangupReason === "voicemail"

  // Classify outcomes per fix plan (B.2.3)
  const statusFromExec = (execution.status || "").toLowerCase()
  const isRetryStatus = ["busy", "no-answer", "failed", "canceled"].includes(statusFromExec)

  let classification: "screened" | "not_screened" | "incomplete" | "interrupted" | "retry" | "voicemail" = "screened"

  if (isRetryStatus) {
    classification = "retry"
  } else if (isVoicemail) {
    classification = "voicemail"
  } else {
    const durationSec = rawDuration ? Number(rawDuration) : 0
    // Count user turns roughly
    // Count candidate turns more robustly
    const segmentsForCount = transcriptToSegments(transcript)
    const userTurnCount = segmentsForCount.filter(s => s.speaker === "candidate").filter(s => s.text && s.text.trim().length > 0).length
    const hasClosingLine = /Dhanyavaad|Thank you.*goodbye|goodbye|Aapka bahut shukriya/i.test(transcript)
    const hasRecommendation = !!effectiveVerdict?.recommendation
    const hungUpByCandidate = hangupBy === "user" || hangupBy === "candidate"
    const unavailablePattern = /unavailable|not available|couldn't speak|immediately terminated|hung up|disconnected|cannot hear|can't hear|not able to listen|audio issue|voice not audible|inaudible|no audio/i.test(transcript)

    // If it's a very short call with minimal engagement, it's not a proper screening
    if (durationSec < 30 || userTurnCount < 2 || (hungUpByCandidate && durationSec < 60) || unavailablePattern && durationSec < 90) {
      classification = "not_screened"
    } else if (durationSec < 60 || userTurnCount < 3) {
      // Very short call - likely not a proper screening
      classification = "not_screened"
    } else if (hasClosingLine || hasRecommendation) {
      classification = "screened"
    } else {
      // Candidate was mid-answer when call died (or synthesizer error)
      classification = "interrupted"
    }
  }

  // The agent can end a call cleanly and still leave the screening half-done.
  // Himanshu's call had a closing line at 2:04 with 5 of 9 planned questions and
  // was classified "screened". Coverage, not the closing line, decides.
  if (classification === "screened" && coverage.closed_before_coverage) {
    classification = "incomplete"
  }

  const patch: Record<string, unknown> = {
    // `failed_partial` is NOT in the status CHECK constraint, so writing it made
    // Postgres reject the entire patch (partial calls never persisted at all).
    // `failed` + call_is_partial carries the same meaning and always saves.
    status:
      classification === "interrupted" ||
      classification === "incomplete" ||
      classification === "not_screened" ||
      classification === "retry" ||
      classification === "voicemail"
        ? "failed"
        : "completed",
    // A screened call writes false explicitly: re-processing a call that was
    // first filed as incomplete must clear the flag, or the card stays under
    // "partial" and enrichment refuses to score it.
    call_is_partial:
      classification === "interrupted" || classification === "incomplete"
        ? true
        : classification === "screened"
          ? false
          : undefined,
    bolna_status: execution.status || "completed",
    call_duration_seconds: rawDuration != null && rawDuration !== '' && !Number.isNaN(Number(rawDuration)) ? Math.round(Number(rawDuration)) : null,
    // Prefer the provider's own terminal timestamp: a repaired call must not
    // look like it ended at repair time (that made old calls look "recent").
    call_ended_at: execution.updated_at || now,
    updated_at: now,
  }
  // The earlier call keeps its own result in call_attempt_history.
  if (replacesEarlierResult) {
    Object.assign(patch, { ai_score: null, ai_recommendation: null, ai_summary: null, enriched_summary: null })
  }
  // Flag incomplete screenings for HR follow-up (send call again / WhatsApp).
  // Voicemail and provider-retry outcomes never screened the candidate either,
  // so they must surface in /jobs and /today just like other incomplete calls.
  if (
    classification === "not_screened" ||
    classification === "incomplete" ||
    classification === "interrupted" ||
    classification === "voicemail" ||
    classification === "retry"
  ) {
    patch.needs_manual_followup = true
  }

  const recordingUrl =
    execution.telephony_data?.recording_url ||
    (execution as any).recording_url ||
    (execution as any).conversation_recording_url ||
    (execution as any).recording?.url ||
    null
  if (recordingUrl) {
    patch.recording_url = recordingUrl
  }

  // Store cost, voicemail detection, hangup reason (data we were throwing away)
  if (typeof execution.total_cost === "number") {
    patch.call_cost_cents = Math.round(execution.total_cost * 100)
  }
  if (typeof execution.answered_by_voice_mail === "boolean") {
    patch.call_voicemail = execution.answered_by_voice_mail
  }
  if (hangupReason) {
    patch.call_hangup_reason = hangupReason
  }
  if (hangupBy) {
    patch.hangup_by = hangupBy
  }
  if (hangupBy) {
    patch.hangup_by = hangupBy
  }

  // Store raw transcript, cost breakdown, ring duration, carrier, hangup_by
  if (transcript) {
    patch.transcript_raw = transcript
  }
  if (execution.cost_breakdown) {
    patch.cost_breakdown = execution.cost_breakdown
  }
  if (execution.telephony_data?.ring_duration) {
    patch.ring_duration = execution.telephony_data.ring_duration
  }
  if (execution.telephony_data?.to_number_carrier) {
    patch.carrier = execution.telephony_data.to_number_carrier
  }
  if (execution.telephony_data?.hangup_by) {
    patch.hangup_by = execution.telephony_data.hangup_by
  }

  // Store candidate timezone from Bolna context
  if (execution.context_details?.timezone) {
    patch.candidate_timezone = execution.context_details.timezone
  }

  // participantMeta was resolved before classification so coverage could read the
  // stored plan. Keep using that row for activity logging.

  if (effectiveVerdict) {
    patch.verdict_json = effectiveVerdict
    patch.ai_summary =
      typeof effectiveVerdict.summary === "string" && effectiveVerdict.summary.trim()
        ? effectiveVerdict.summary
        : JSON.stringify(effectiveVerdict)
    // Don't trust scores from very short calls with minimal engagement
    const segmentsForCountCheck = transcriptToSegments(transcript)
    const userTurnCountCheck = segmentsForCountCheck.filter(s => s.speaker === "candidate").filter(s => s.text && s.text.trim().length > 0).length
    // A score needs evidence from at least two topics. One long answer cannot
    // cover two topics, so a call with a single substantive answer is not
    // screenable however long it ran (a live 87s call had exactly one).
    const substantiveAnswers = segmentsForCountCheck
      .filter(s => s.speaker === "candidate" && s.text)
      .filter(s => s.text.trim().split(/\s+/).filter(Boolean).length >= 10)
      .length
    const candidateWordCount = segmentsForCountCheck
      .filter(s => s.speaker === "candidate" && s.text)
      .reduce((total, s) => total + s.text.trim().split(/\s+/).filter(Boolean).length, 0)
    const evidenceTooThin = substantiveAnswers < 2 || candidateWordCount < 60
    const durationSecCheck = rawDuration ? Number(rawDuration) : 0
    const unavailablePatternCheck = /unavailable|not available|couldn't speak|immediately terminated|hung up|disconnected|cannot hear|can't hear|not able to listen|audio issue|voice not audible|inaudible|no audio/i.test(transcript)
    if (typeof effectiveVerdict.score === "number") {
      if (durationSecCheck < 60 || userTurnCountCheck < 2 || evidenceTooThin || (unavailablePatternCheck && durationSecCheck < 90)) {
        // A call too short to hold a conversation cannot support a verdict.
        // This used to write score 2 / "not a fit", which is a real-looking
        // judgement on no evidence — recruiters reasonably rejected it
        // ("too short to properly assess"). Say "not enough evidence" instead
        // and leave scoring to a human or a second call.
        classification = "not_screened"
        if (patch.status === "completed") patch.status = "failed"
        patch.needs_manual_followup = true
        patch.ai_score = null
        patch.ai_recommendation = "further_review"
        patch.verdict_json = {
          ...(effectiveVerdict as any),
          score: null,
          recommendation: "further_review",
          _insufficient_evidence: true,
          _evidence_seconds: durationSecCheck,
          _substantive_answers: substantiveAnswers,
          _candidate_words: candidateWordCount,
          notes:
            durationSecCheck < 60
              ? `Call was ${durationSecCheck}s — too short to assess. No score given. HR should review the transcript and send the call again.`
              : evidenceTooThin
                ? `Only ${substantiveAnswers} substantive answer(s) and ${candidateWordCount} candidate words — not enough evidence for two topics. No score given. HR should review the transcript and send the call again.`
                : "The candidate could not be heard clearly. No score given — HR should review the transcript and send the call again.",
        }
        patch.ai_summary = "Not enough conversation to assess this candidate. No score was given."
      } else {
        patch.ai_score = effectiveVerdict.score
        if (effectiveVerdict.recommendation) patch.ai_recommendation = effectiveVerdict.recommendation
      }
    } else if (effectiveVerdict.recommendation) {
      patch.ai_recommendation = effectiveVerdict.recommendation
    }

    await writeScreeningAnswers(participantId, effectiveVerdict)

    const { data: participantRow } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("candidate_id")
      .eq("id", participantId)
      .single()

    if (participantRow?.candidate_id) {
      const candidatePatch: Record<string, unknown> = {}
      if (effectiveVerdict.current_salary) candidatePatch.current_salary = String(effectiveVerdict.current_salary)
      if (effectiveVerdict.expected_salary) candidatePatch.expected_salary = String(effectiveVerdict.expected_salary)
      if (Object.keys(candidatePatch).length > 0) {
        await supabaseAdmin
          .from("candidates")
          .update({ ...candidatePatch, updated_at: now })
          .eq("id", participantRow.candidate_id)
      }
    }

  } else if (transcript && (replacesEarlierResult || !(await hasRealVerdictAlready(participantId)))) {
    const fallbackPatch = await buildFallbackVerdictPatch(participantId, transcript)
    // Never let an undefined value in the fallback blob erase a field the
    // terminal handler already set (notably `status: "completed"`).
    if (fallbackPatch) {
      for (const [key, value] of Object.entries(fallbackPatch)) {
        if (value !== undefined) patch[key] = value
      }
    }
  }

  // Coverage is the final gate. A clean goodbye does not make a half-finished
  // screening a screening, and a long call that skipped topics is still short.
  if (classification === "incomplete" || coverage.closed_before_coverage) {
    classification = "incomplete"
    applyCoverageScoreBlock(patch, coverage)
  }

  // Store the audit on every call, even a good one: duration, topics, digs,
  // language switch turn and early-close flag. Without it nobody can see the
  // next Himanshu call without reading every transcript by hand.
  if (coverage.assessable) {
    const vj =
      patch.verdict_json && typeof patch.verdict_json === "object" && !Array.isArray(patch.verdict_json)
        ? (patch.verdict_json as Record<string, unknown>)
        : {}
    patch.verdict_json = { ...vj, _call_coverage: coverage }
  }

  // An interrupted call is not automatically unscorable. A call cut by the
  // 6-minute cap after covering the topics is real evidence; a call that died
  // with a synthesizer error at 158s is not. Drop the score only for a technical
  // drop or thin evidence — otherwise let the analysis replace the heuristic.
  if (classification === "interrupted") {
    const interruptedDuration = rawDuration ? Number(rawDuration) : 0
    const substantive = hasSubstantiveInterruptedEvidence(
      transcript,
      interruptedDuration,
      hangupReason
    )

    if (substantive) {
      const verdict =
        patch.verdict_json && typeof patch.verdict_json === "object" && !Array.isArray(patch.verdict_json)
          ? (patch.verdict_json as Record<string, unknown>)
          : {}
      patch.verdict_json = { ...verdict, _interrupted: true, _scored_despite_interruption: true }
      // A cap timeout is a finished screening, not a broken one. Say so in the
      // classification too, because the card reads that marker directly.
      if (markCapTimeoutAsCompleted(patch, interruptedDuration)) classification = "screened"
    } else {
      applyIncompleteCallScoreRule(patch, {
        partial: true,
        notes:
          "Call dropped or lost audio before the screening finished. No score given — HR should review the transcript and send the call again.",
      })
    }
  }

  // A terminal execution can be processed by the webhook, then by reconcile,
  // an on-view heal and a manual sync. Each pass used to log another
  // "Call completed" event, so one short call appeared to have happened five
  // times. Also, a call that ended after a "hello" is not "completed" — call it
  // what it was so HR does not go looking for a result that does not exist.
  const executionId = execution.id ? String(execution.id) : null
  const outcomeEventType = classification === "screened" ? "call_completed" : "call_ended"
  const attemptNumber = Number(participantMeta?.call_attempts || 0)
  const outcomeBase =
    classification === "screened"
      ? effectiveVerdict?.score != null
        ? `Screening completed — score ${Math.round(effectiveVerdict.score)}/100 is ready to review.`
        : "Screening completed — transcript and summary recorded."
      : classification === "retry"
        ? "Call not answered — no screening took place."
        : classification === "voicemail"
          ? "Call reached voicemail — no screening took place."
          : classification === "incomplete"
            ? `Screening incomplete — ${coverage.topics_asked}/${coverage.topics_planned} topics covered, ${coverage.digs_asked} digs asked. No score given. Review the transcript and send the call again.`
            : "Ended before screening finished — no score was given. Review the transcript."
  // HR reads the WhatsApp thread as the call log. Prefix the attempt so one
  // line says "Call 3: ..." instead of five identical "Call completed" lines.
  const outcomeText = attemptNumber > 0 ? `Call ${attemptNumber}: ${outcomeBase}` : outcomeBase

  if (executionId) {
    const { data: existingOutcome } = await supabaseAdmin
      .from("candidate_activity")
      .select("id")
      .eq("participant_id", participantId)
      .eq("event_type", outcomeEventType)
      .contains("event_data", { execution_id: executionId })
      .limit(1)
    if (existingOutcome?.length) {
      logger.info("Skipping duplicate call outcome activity", { participantId, executionId, outcomeEventType })
    } else {
      await logCandidateActivity({
        jobId: participantMeta?.job_id || "",
        candidateId: participantMeta?.candidate_id || "",
        participantId,
        eventType: outcomeEventType,
        eventData: {
          execution_id: executionId,
          classification,
          duration_sec: rawDuration ? Number(rawDuration) : null,
          score: effectiveVerdict?.score,
          recommendation: effectiveVerdict?.recommendation,
          hangup_reason: hangupReason,
        },
      })
    }
  } else {
    await logCandidateActivity({
      jobId: participantMeta?.job_id || "",
      candidateId: participantMeta?.candidate_id || "",
      participantId,
      eventType: outcomeEventType,
      eventData: {
        classification,
        duration_sec: rawDuration ? Number(rawDuration) : null,
        score: effectiveVerdict?.score,
        recommendation: effectiveVerdict?.recommendation,
        hangup_reason: hangupReason,
      },
    })
  }

  // Write the terminal patch first (completed status, transcript, etc.)
  // If classified as not_screened due to minimal engagement, ensure status reflects it
  if (
    (classification === "not_screened" || classification === "incomplete") &&
    patch.status !== "failed" &&
    patch.status !== "failed_partial"
  ) {
    patch.status = "failed"
  }
  // A completed screening clears the queue's follow-up flag. It was set when
  // the attempt could not be placed and nothing removed it on success, so
  // finished, scored candidates kept showing as "Needs Follow-up" in /today.
  if (classification === "screened") {
    patch.needs_manual_followup = false
  }
  // Persist classification in verdict_json metadata (classification_outcome column may not exist)
  try {
    const vj = patch.verdict_json
    if (vj && typeof vj === "object" && !Array.isArray(vj)) {
      ;(vj as any)._classification_outcome = classification
      ;(vj as any)._hangup_by = hangupBy || null
      ;(vj as any)._call_hangup_reason = hangupReason || null
      patch.verdict_json = vj
    } else if (classification && classification !== "screened") {
      patch.verdict_json = { _classification_outcome: classification, _hangup_by: hangupBy || null, _call_hangup_reason: hangupReason || null }
    }
  } catch {}
  // No score, and not enough was said for one: write that down, so nothing
  // later reads the gap as "still to be scored".
  if (patch.ai_score == null && patch.verdict_json && !hasScorableEvidence(transcript) && !(await hasRealVerdictAlready(participantId).then((real) => real && !replacesEarlierResult))) {
    patch.verdict_json = { ...(patch.verdict_json as Record<string, unknown>), _insufficient_evidence: true }
  }
  keepCallSignals(patch, participantMeta, execution.id)
  // Never swallow this: a failed write here is exactly what leaves a finished
  // call stuck as "calling now" in the portal.
  await updateParticipantSafely(participantId, patch, {
    executionId: execution.id,
    source: "handleCompletedExecution",
  })

  // Screened once is screened. Any other row for this candidate+job must stop
  // dialling: on 3 Dec a completed call left sibling rows with live retries.
  if (classification === "screened" && participantMeta?.candidate_id && participantMeta?.job_id) {
    const { error: siblingError } = await supabaseAdmin
      .from("phone_screening_participants")
      .update({ next_retry_at: null, scheduled_call_at: null, needs_manual_followup: false, updated_at: now })
      .eq("candidate_id", participantMeta.candidate_id)
      .eq("job_id", participantMeta.job_id)
      .neq("id", participantId)
      .or("next_retry_at.not.is.null,scheduled_call_at.not.is.null")
    if (siblingError) {
      logger.warn("Could not cancel sibling retries after a screened call", { participantId, error: siblingError.message })
    }
  }

  // Close the loop in the thread: "Call Now" was tapped, the call happened, and
  // here is what came of it — without this the chat ends on a booking that never
  // resolves.
  if (sideEffects) {
    await appendWhatsappHistory(participantId, {
      at: now,
      kind: outcomeEventType,
      direction: "internal",
      // appendWhatsappHistory dedupes this against earlier passes on the same
      // execution, so a re-sync no longer stacks completion lines in the thread.
      executionId,
      text: outcomeText,
      status: classification === "screened" ? "completed" : "ended",
      classification,
    })
  }

  // New journey: decide, book, and tell the candidate what happens next.
  // Reconcile and the watchdog suppress side effects, but when our webhook was
  // lost they are the only ones who saw this call end. The step claims the
  // execution, so running it for a fresh call can never do it twice.
  const endedMs = Date.parse(String(execution.updated_at || ""))
  const justEnded = Number.isFinite(endedMs) && Date.now() - endedMs < 2 * 3600_000
  const recovered = sideEffects || justEnded
    ? await recoverAfterCall({ participantId, execution, classification }).catch((err: any) => {
        logger.error("After-call step failed", { participantId, error: err?.message })
        return false
      })
    : false

  // If the candidate requested a callback, override the status to call_scheduled
  // and schedule the re-dial via QStash.
  if (sideEffects && !recovered && (effectiveVerdict?.callback_requested || effectiveVerdict?.callback_preference_text)) {
    const timezone = (execution.context_details?.timezone as string) || undefined
    const callbackAt = parseCallbackTime(
      effectiveVerdict.callback_time,
      // "6 pm" means 6 pm in India. UTC put these calls 5½ hours late.
      timezone || "Asia/Kolkata"
    )
    const callbackText =
      effectiveVerdict.callback_preference_text ||
      (effectiveVerdict.callback_time ? `Call back at ${effectiveVerdict.callback_time}` : "Call back")
    const callbackPatch: Record<string, unknown> = {
      status: callbackAt ? "call_scheduled" : "failed",
      callback_preference: callbackText,
      booking_source: "candidate_requested",
      updated_at: now,
    }
    if (callbackAt) {
      callbackPatch.scheduled_call_at = callbackAt
      callbackPatch.next_retry_at = callbackAt
      const delaySec = Math.max(
        0,
        Math.round((new Date(callbackAt).getTime() - Date.now()) / 1000)
      )
      const scheduled = await scheduleBolnaCall(participantId, delaySec)
      if (!scheduled.scheduled) {
        logger.error("Failed to schedule callback call", { participantId, error: scheduled.error })
      }
    } else {
      callbackPatch.next_retry_at = new Date(Date.now() + 15 * 60 * 1000).toISOString()
      callbackPatch.call_attempts = 1
      callbackPatch.booking_source = "auto_retry"
      const scheduled = await scheduleBolnaCall(participantId, 15 * 60)
      if (!scheduled.scheduled) {
        logger.error("Failed to schedule callback retry", { participantId, error: scheduled.error })
      }
    }
    await supabaseAdmin
      .from("phone_screening_participants")
      .update(callbackPatch)
      .eq("id", participantId)

    // Log callback scheduled event
    logCandidateActivity({
      jobId: participantMeta?.job_id || "",
      candidateId: participantMeta?.candidate_id || "",
      participantId,
      eventType: "callback_scheduled",
      eventData: {
        scheduled_at: callbackAt,
        preference: callbackText,
      },
    })
  }

  // Keep our own copy of the recording: Bolna's links expire, and clients may
  // open a shared shortlist days later. Harmless on re-processing (no-op when
  // already archived), so it runs regardless of side-effect suppression.
  if (execution.telephony_data?.recording_url) {
    enqueueRecordingArchive(participantId).catch((err: any) => {
      logger.warn("Could not queue recording archive", { participantId, error: err?.message })
    })
  }

  if (sideEffects) {
    evaluateCallQuality(participantId).then(() => {}).catch((err: any) => {
      logger.error("Async call quality evaluation failed", { participantId, error: err?.message })
    })

    // Enrich transcript with Gemini: resume + JD + transcript → detailed summary
    enrichTranscriptAsync(participantId, transcript, effectiveVerdict).catch((err: any) => {
      logger.error("Async transcript enrichment failed", { participantId, error: err?.message })
    })

    // Send post-call WhatsApp confirmation to candidate. A 30-second call that
    // ended before screening is not a "thank you for speaking with our AI
    // recruiter" moment — it reads as if the process finished successfully.
    // Awaited: started and left running, it was lost whenever the server stopped
    // after replying. From 3 to 26 December, 27 of 43 finished candidates have
    // no thank-you on record.
    try {
      await sendPostCallWhatsApp(participantId, execution.id, classification)
      if (classification === "screened") await sendCallRatingRequest(participantId)
    } catch (err: any) {
      logger.error("Post-call WhatsApp failed", { participantId, error: err?.message })
    }
  }
}

async function sendPostCallWhatsApp(
  participantId: string,
  executionId?: string | null,
  classification?: string | null
): Promise<void> {
  if (classification && classification !== "screened") {
    logger.info("Skipping post-call WhatsApp for incomplete call", { participantId, executionId, classification })
    return
  }

  const { data: participant } = await supabaseAdmin
    .from("phone_screening_participants")
    .select(`
      candidate_id, job_id, whatsapp_history, call_started_at, call_attempts,
      candidates: candidate_id (id, name, phone),
      jobs: job_id (id, title, client_name)
    `)
    .eq("id", participantId)
    .single()

  if (!participant) return
  const candidate = participant.candidates as any
  const job = participant.jobs as any
  if (!candidate?.phone) return

  // Re-healing the same execution (webhook retried, reconcile, on-view heal)
  // must not text the candidate twice. Execution ids are recorded going
  // forward; for older entries fall back to a short recency window.
  const history = Array.isArray((participant as any).whatsapp_history)
    ? ((participant as any).whatsapp_history as any[])
    : []
  const callStartedMs = (participant as any).call_started_at
    ? new Date((participant as any).call_started_at).getTime()
    : 0
  const alreadySent = history.some((h) => {
    if (!h || h.kind !== "post_call_message") return false
    if (executionId && h.executionId === executionId) return true
    // Older entries have no execution id: if the message was sent after this
    // attempt started, it belongs to this call.
    if (!h.executionId && h.at) {
      const at = new Date(h.at).getTime()
      if (!Number.isFinite(at)) return false
      return callStartedMs ? at >= callStartedMs - 5 * 60 * 1000 : Date.now() - at < 15 * 60 * 1000
    }
    return false
  })
  if (alreadySent) {
    logger.info("Skipping duplicate post-call WhatsApp", { participantId, executionId })
    return
  }

  const whatsapp = getWhatsAppService()
  const result = await whatsapp.sendCallCompleted({
    phoneNumber: candidate.phone,
    candidateName: candidate.name || "",
    jobTitle: job?.title || "",
    companyName: job?.client_name || "",
  })

  // sendTemplateMessage reports API-level rejections as success:false rather than
  // throwing, and the result was being discarded. So when the post-call template
  // was missing or misconfigured, every candidate who finished a call simply got
  // nothing afterwards and no log said why — the flow looked healthy end to end.
  // Recorded in the thread so a failed post-call send is visible to a recruiter
  // instead of being indistinguishable from "we decided not to text them".
  // The body is the rendered registry text, not our own one-liner. The template
  // name comes from what was actually sent, because the send resolves it through
  // an env override that a hardcoded "call_completed" would contradict.
  const postCallTemplate =
    result.templateName || process.env.WHATSAPP_TEMPLATE_CALL_COMPLETED || "call_completed"
  await appendWhatsappHistory(participantId, {
    at: new Date().toISOString(),
    kind: "post_call_message",
    direction: "out",
    executionId: executionId ?? null,
    template: postCallTemplate,
    text: result.renderedBody
      ?? (result.success ? describeTemplate(postCallTemplate) : "Post-call message was not sent."),
    status: result.success ? "sent" : "failed",
    messageId: result.messageId ?? null,
    error: result.success ? null : result.error ?? null,
  })

  if (!result.success) {
    logger.error("Post-call WhatsApp failed", {
      participantId,
      candidateId: participant.candidate_id,
      error: result.error,
    })
  }
}

async function enrichTranscriptAsync(
  participantId: string,
  transcript: string,
  bolnaVerdict: Record<string, unknown> | null
): Promise<void> {
  // Fetch participant with candidate and job data
  const { data: participant } = await supabaseAdmin
    .from("phone_screening_participants")
    .select(`
      candidate_id, job_id, ai_score, ai_recommendation, status, call_is_partial, bolna_status, call_duration_seconds, call_hangup_reason, verdict_json, enriched_summary, call_payload_json,
      candidates: candidate_id (id, name, current_role, current_company, total_experience, total_experience_years, location, technical_skills, resume_text),
      jobs: job_id (id, title, client_name, city, location, experience_min_years, experience_max_years, salary_min, salary_max, salary_type, skills_must_have, skills_good_to_have, description)
    `)
    .eq("id", participantId)
    .single()

  if (!participant) return

  const candidate = participant.candidates as any
  const job = participant.jobs as any
  if (!candidate || !job) return

  // Never assign a default score to a call that didn't complete a proper
  // screening (wife picked up, auto-cut, too short, couldn't hear, etc.).
  // A 6/10 "further_review" default on an incomplete call misleads HR into
  // thinking a real screening happened — it shows "View Results" instead of
  // "Send Call Again".
  const status = String(participant.status || "")
  const existingVerdict =
    participant.verdict_json && typeof participant.verdict_json === "object" && !Array.isArray(participant.verdict_json)
      ? (participant.verdict_json as Record<string, unknown>)
      : {}
  // A cap-timeout with substantial evidence is still a screening. The verdict
  // path sets this marker after applying the evidence gate, so a 6-minute call
  // that reached the cap keeps its analysis instead of being written off.
  const scoredDespiteInterruption = existingVerdict._scored_despite_interruption === true
  const coverageIncomplete =
    existingVerdict._classification_outcome === "incomplete" ||
    (existingVerdict._call_coverage as any)?.closed_before_coverage === true
  const incompleteFlag =
    !scoredDespiteInterruption &&
    (coverageIncomplete ||
      !!(participant.call_is_partial || status === "failed_partial" || status === "failed"))
  // `call_is_partial` records that the call did not reach its end — the callee
  // hung up, or the cap cut it. It does not record whether the screening
  // produced evidence. Treating the flag alone as "unscorable" is why a 4:21
  // call with a real conversation (72ad0cde, 25 Nov) stored a good_fit analysis
  // and kept the 6.0 placeholder: this pass refused the score, and the recovery
  // sweep refused it for the same reason. Use the same evidence gate the
  // terminal handler uses, so a dead line and a callee who hung up after four
  // minutes are not treated as the same thing.
  const substantiveInterruption =
    incompleteFlag &&
    !coverageIncomplete &&
    hasSubstantiveInterruptedEvidence(
      transcript,
      Number(participant.call_duration_seconds || 0),
      participant.call_hangup_reason
    )
  const isIncompleteCall = incompleteFlag && !substantiveInterruption

  // Give the analysis the same two things the recruiter will compare: the plan
  // the call was supposed to follow and the pre-call CV matrix. Without them the
  // model can only summarise the transcript; it cannot say what was not asked or
  // whether a CV claim held up.
  const planAtCall = planFromUserData((participant as any).call_payload_json)
  const { data: fitRow } = await supabaseAdmin
    .from("candidate_job_fit")
    .select("fit_score, fit_json")
    .eq("job_id", job.id)
    .eq("candidate_id", candidate.id)
    .maybeSingle()
  const fitAtCall = fitRow
    ? {
        ...((fitRow.fit_json || {}) as Record<string, unknown>),
        fit_score: fitRow.fit_score ?? (fitRow.fit_json as any)?.fit_score,
      }
    : null
  const enrichmentContext = {
    plan: planAtCall,
    fit: fitAtCall as any,
    coverage: (existingVerdict._call_coverage as Record<string, unknown> | undefined) ?? null,
  }

  let enriched = await enrichTranscript(transcript, candidate, job, bolnaVerdict, enrichmentContext)
  if (!enriched) {
    // A silent null here is how call 2 kept a heuristic summary with no
    // analysis: nothing logged, nothing retried, nobody could tell.
    logger.warn("Transcript enrichment returned nothing — retrying once", { participantId })
    enriched = await enrichTranscript(transcript, candidate, job, bolnaVerdict, enrichmentContext)
  }
  if (!enriched) {
    logger.error("Transcript enrichment failed twice; keeping heuristic summary", { participantId })
    return
  }

  // Gemini estimates call length from the size of the transcript. On 27 Nov it
  // reported "~9 minutes" for a 308s call. Replace any invented duration line
  // with the provider's number before the summary reaches the card or the
  // verdict JSON.
  const truthOpts = {
    durationSec: participant.call_duration_seconds,
    transcript,
  }
  enriched.comprehensive_summary = truthfulSummary(enriched.comprehensive_summary, truthOpts)

  // Derive a score/recommendation only when the call has no REAL score and was
  // a real, completed screening. A fallback/heuristic score is not a real
  // score: `buildFallbackVerdictPatch` writes 6/10 "further review" before this
  // pass runs, so a bare `hasScore` check was true on every completed call and
  // Gemini's verdict never reached the card. On 19 Nov five calls carried 6.0
  // while the analysis said possible_fit (5) four times and not_fit (2) once.
  //
  // The summary is left alone for incomplete calls: the verdict path has already
  // written "Not enough conversation to assess this candidate", and overwriting
  // it with a narrative summary hides that from HR.
  const applied = applyEnrichedVerdict({
    verdictJson: participant.verdict_json,
    aiScore: participant.ai_score,
    aiRecommendation: participant.ai_recommendation,
    isIncomplete: isIncompleteCall,
    overallVerdict: enriched.overall_verdict,
    confidenceScore: enriched.confidence_score,
  })

  // The card takes its score from `ai_score` and its badge from
  // `enriched_summary.overall_verdict`. Writing the summary when the score could
  // not be applied leaves those from two different analyses: on 20 Nov a row
  // showed 5/10 with a good_fit badge because a second enrichment pass stored
  // its summary after the first pass had already set the score. Only store an
  // analysis together with the score it produced — unless the row has no stored
  // analysis at all, in which case this is the only detail HR will get.
  const hasStoredAnalysis =
    !!participant.enriched_summary &&
    typeof participant.enriched_summary === "object" &&
    !Array.isArray(participant.enriched_summary)
  if (!applied && hasStoredAnalysis && !scoreIsHeuristic(participant.verdict_json)) {
    logger.info("Transcript re-analysed but the row already has a real verdict — keeping it", {
      participantId,
      storedVerdict: existingVerdict.overall_verdict ?? null,
      newVerdict: enriched.overall_verdict,
    })
    return
  }

  // Store enriched summary
  await supabaseAdmin
    .from("phone_screening_participants")
    .update({
      enriched_summary: enriched,
      ...(isIncompleteCall ? {} : { ai_summary: enriched.comprehensive_summary }),
      ...(applied
        ? {
            ai_score: applied.score,
            ai_recommendation: applied.recommendation,
            // Mark it so a later webhook re-run does not re-apply the
            // incomplete-call rule and wipe the score it just earned.
            verdict_json: truthfulVerdictSummary(
              substantiveInterruption
                ? { ...applied.verdictJson, _scored_despite_interruption: true }
                : applied.verdictJson,
              truthOpts
            ),
          }
        : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("id", participantId)

  logger.info(`Transcript enriched for participant ${participantId}`, {
    verdict: enriched.overall_verdict,
    confidence: applied?.confidence ?? null,
    derivedScore: applied?.score ?? null,
    replacedHeuristicScore: applied?.verdictJson._score_replaced_heuristic === true,
  })

  // The grounded JD-CV vs interview matrix. This is deliberately a second,
  // separate pass: the summary above is narrative, this is evidence. It never
  // blocks or changes the call outcome, and it no-ops without a stored plan.
  if (!isIncompleteCall && planAtCall && transcript.length >= 400) {
    await analyzeAndStoreInterview({
      participantId,
      transcript,
      candidate,
      job,
      plan: planAtCall,
      fit: fitAtCall as any,
      coverage: (existingVerdict._call_coverage as Record<string, unknown> | undefined) ?? null,
      durationSeconds: Number(participant.call_duration_seconds || 0),
      jobTitle: (job as any)?.title || null,
    })
  }
}

/**
 * Heal completed calls whose score never left the placeholder.
 *
 * The webhook fires the enrichment pass without awaiting it (a transcript takes
 * seconds to analyse and Bolna needs a fast answer), so a frozen lambda or a
 * Gemini 429 leaves a finished call on the heuristic 6/10 forever. The
 * reconcile loop above will not revisit it either: the row is already
 * "synced", which is correct. Nothing was retrying.
 *
 * Bounded per run. A row that already has an analysis only needs the score
 * re-applied (no model call); a row with none is analysed again, newest first.
 */
export async function recoverStuckScores(limit = 2): Promise<{
  checked: number
  fixed: number
  reanalysed: number
  pending: number
}> {
  // Wide enough to cover a backlog from a bad deploy, not just the last day:
  // the 18-21 Nov rows were still wrong a week later and nothing looked at them.
  const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()
  // No transcript in the scan. It is the biggest column on the row and most
  // rows here only need their existing analysis re-applied — and capping the
  // scan at 80 rows silently hid every older placeholder (67 of them) because
  // a busy fortnight has more completed calls than that.
  //
  // `failed` is included because an interrupted call that still produced a
  // real screening keeps a score (see `_scored_despite_interruption`), and that
  // score can be the placeholder just like a completed one.
  //
  // The status is not part of the question. A call leaves the row wherever the
  // journey had got to — interested, info_requested, needs_review — and the
  // score travels with it. Enumerating statuses meant seven of the eighteen
  // placeholders on 25 Nov were `interested` rows no pass ever looked at, and
  // the next two were `info_requested` / `info_received`. "Has a call" is the
  // only condition that matters.
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("id, status, call_is_partial, ai_score, ai_recommendation, verdict_json, enriched_summary")
    .not("call_started_at", "is", null)
    .gte("call_started_at", since)
    .order("call_started_at", { ascending: false })
    .limit(500)

  const rows = data || []
  const stuck = rows.filter((row) => {
    const verdict = (row.verdict_json || {}) as Record<string, unknown>
    // Finished, but no pass ever wrote a score or said there was too little to score.
    const neverScored = row.status === "completed" && row.ai_score == null && verdict._classification_outcome === "screened"
    if (!neverScored && !scoreIsHeuristic(row.verdict_json)) return false
    // An earlier pass already decided there is no evidence. Re-running would
    // rewrite that same decision every five minutes and burn a model call.
    if (verdict._insufficient_evidence === true) return false
    // A placeholder number to replace or remove, a stored analysis that was
    // never applied, or a completed call that never got an analysis at all.
    return row.ai_score != null || !!row.enriched_summary || row.status === "completed"
  })
  let fixed = 0
  let reanalysed = 0
  /** Rows the sweep looked at and correctly decided there was nothing to do. */
  let settled = 0

  // Wall-clock guard: a re-analysis is a Gemini call, and the cron route has a
  // 60s ceiling. Stopping early with `pending` > 0 is honest; being killed
  // mid-write is not.
  const deadline = Date.now() + 40_000

  for (const row of stuck) {
    if (fixed + reanalysed >= limit) break
    if (Date.now() > deadline) break
    const verdict =
      row.verdict_json && typeof row.verdict_json === "object" && !Array.isArray(row.verdict_json)
        ? (row.verdict_json as Record<string, unknown>)
        : null
    // Same rule as `enrichTranscriptAsync`: a failed/partial call is only
    // scorable when the interruption still produced a real screening.
    const isIncomplete =
      verdict?._scored_despite_interruption !== true &&
      (!!row.call_is_partial || row.status === "failed")
    const enrichment = row.enriched_summary

    if (row.ai_score == null && row.status === "completed" && !scoreIsHeuristic(row.verdict_json)) {
      const { data: said } = await supabaseAdmin
        .from("phone_screening_participants")
        .select("transcript_raw")
        .eq("id", row.id)
        .maybeSingle()
      if (!hasScorableEvidence(String(said?.transcript_raw || ""))) {
        await supabaseAdmin
          .from("phone_screening_participants")
          .update({ verdict_json: { ...(verdict ?? {}), _insufficient_evidence: true }, updated_at: new Date().toISOString() })
          .eq("id", row.id)
        settled++
        continue
      }
    }

    if (enrichment && typeof enrichment === "object" && !Array.isArray(enrichment)) {
      const e = enrichment as Record<string, unknown>
      // The flag says the call did not reach its end; it does not say there is
      // no evidence. Re-run the evidence gate on the transcript for the handful
      // of rows this sweep actually touches, otherwise a callee who hung up
      // after four minutes of real answers can never be healed and keeps the
      // placeholder forever.
      let incomplete = isIncomplete
      let substantive = false
      if (incomplete) {
        const { data: evidenceRow } = await supabaseAdmin
          .from("phone_screening_participants")
          .select("transcript_raw, call_duration_seconds, call_hangup_reason")
          .eq("id", row.id)
          .maybeSingle()
        substantive =
          !!evidenceRow &&
          hasSubstantiveInterruptedEvidence(
            String(evidenceRow.transcript_raw || ""),
            Number(evidenceRow.call_duration_seconds || 0),
            evidenceRow.call_hangup_reason
          )
        if (substantive) incomplete = false
      }
      const applied = applyEnrichedVerdict({
        verdictJson: row.verdict_json,
        aiScore: row.ai_score,
        aiRecommendation: row.ai_recommendation,
        isIncomplete: incomplete,
        overallVerdict: typeof e.overall_verdict === "string" ? e.overall_verdict : null,
        confidenceScore: e.confidence_score,
      })
      if (!applied) {
        // No usable verdict and no evidence: the 6/10 on the row is a placeholder
        // the analysis never earned. Leaving it makes HR read "further review" on
        // a call nobody actually screened — the exact misleading default the
        // terminal handler already removes for a thin call. Remove the number
        // instead of guessing one.
        // Nothing to remove when the number is already gone; rewriting the same
        // decision every sweep would be pure churn.
        if (scoreIsHeuristic(row.verdict_json) && row.ai_score != null) {
          const { error } = await supabaseAdmin
            .from("phone_screening_participants")
            .update({
              ai_score: null,
              ai_recommendation: "further_review",
              verdict_json: {
                ...(verdict ?? {}),
                score: null,
                recommendation: "further_review",
                _insufficient_evidence: true,
                notes:
                  "No score given — the call did not produce enough evidence to assess this candidate.",
              },
              ai_summary: "Not enough conversation to assess this candidate. No score was given.",
              updated_at: new Date().toISOString(),
            })
            .eq("id", row.id)
          if (error) {
            logger.warn("Placeholder score could not be cleared", {
              participantId: row.id,
              error: error.message,
            })
          } else {
            fixed++
            logger.info("Cleared placeholder score — call had no usable evidence", {
              participantId: row.id,
              status: row.status,
            })
          }
        } else {
          settled++
        }
        continue
      }
      const { error } = await supabaseAdmin
        .from("phone_screening_participants")
        .update({
          ai_score: applied.score,
          ai_recommendation: applied.recommendation,
          verdict_json: substantive
            ? { ...applied.verdictJson, _scored_despite_interruption: true }
            : applied.verdictJson,
          updated_at: new Date().toISOString(),
        })
        .eq("id", row.id)
      if (error) {
        logger.warn("Score recovery failed", { participantId: row.id, error: error.message })
      } else {
        fixed++
        logger.info("Recovered placeholder score from existing analysis", {
          participantId: row.id,
          score: applied.score,
          verdict: e.overall_verdict,
        })
      }
      continue
    }

    // No analysis yet: fetch the transcript for this row only.
    const { data: full } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("transcript_raw")
      .eq("id", row.id)
      .maybeSingle()
    const transcript = full?.transcript_raw || ""
    if (transcript.length >= 400) {
      await enrichTranscriptAsync(row.id, transcript, null)
      reanalysed++
    } else {
      settled++
    }
  }

  return {
    checked: rows.length,
    fixed,
    reanalysed,
    pending: Math.max(0, stuck.length - fixed - reanalysed - settled),
  }
}

export interface ParticipantRecord {
  id: string
  call_attempts: number
  retry_count: number
  whatsapp_missed_nudge_sent: boolean
  whatsapp_history: Array<{ messageId: string | null; template: string; sentAt: string; status: string }> | null
  booking_source?: string | null
  screening_context?: any
  candidates?: { id: string; name?: string | null; phone?: string | null } | null
  jobs?: { id: string; title?: string | null; client_name?: string | null } | null
}

const PARTICIPANT_SELECT = `
  id, status, call_attempts, retry_count, whatsapp_missed_nudge_sent, whatsapp_history,
  booking_source, screening_context,
  candidates: candidate_id (id, name, phone),
  jobs: job_id (id, title, client_name)
`

export async function findParticipant(
  execution: BolnaExecution,
  requestedExecutionId?: string
): Promise<ParticipantRecord | null> {
  // Bolna's GET /executions/{id} response `id` field can differ from the
  // execution_id used in the path / recording URL / what we stored — so match
  // the requested id first, then the response id, then context.
  const idsToTry = [requestedExecutionId, execution.id].filter((x) => !!x) as string[]
  for (const executionId of idsToTry) {
    const { data } = await supabaseAdmin
      .from("phone_screening_participants")
      .select(PARTICIPANT_SELECT)
      .eq("bolna_execution_id", executionId)
      .maybeSingle()
    if (data) return data as unknown as ParticipantRecord
  }

  const contextPid =
    execution.context_details?.participant_id ||
    (execution.context_details?.recipient_data as Record<string, unknown> | undefined)?.participant_id
  const participantId = typeof contextPid === "string" ? contextPid : undefined
  if (participantId) {
    const { data } = await supabaseAdmin
      .from("phone_screening_participants")
      .select(PARTICIPANT_SELECT)
      .eq("id", participantId)
      .maybeSingle()
    if (data) return data as unknown as ParticipantRecord
  }

  return null
}

// Find a participant by the candidate attached to it (email and/or phone).
// Storage formats vary (spaces, hyphens, prefixes, missing phone_e164 until the
// migration/backfill runs), so phone matching is done on the stable last-10
// digits via ILIKE and a participant-side scan as a final fallback.
export async function findParticipantByCandidate(input: {
  phone?: string
  email?: string
}): Promise<ParticipantRecord | null> {
  const candidateIds = new Set<string>()

  const last10 = input.phone ? (input.phone.replace(/\D/g, "").slice(-10)) : ""
  const validLast10 = last10.length === 10

  const addCandidates = (rows: { id: string }[] | null) => {
    for (const row of rows || []) candidateIds.add(row.id)
  }

  if (input.email) {
    const email = input.email.trim().toLowerCase()
    const { data } = await supabaseAdmin
      .from("candidates")
      .select("id")
      .ilike("email", email)
      .limit(5)
    addCandidates(data)
    if (candidateIds.size === 0) {
      // Fields may carry surrounding whitespace or extra casing.
      const { data: loose } = await supabaseAdmin
        .from("candidates")
        .select("id")
        .ilike("email", `%${email}%`)
        .limit(5)
      addCandidates(loose)
    }
  }

  if (input.phone) {
    const e164 = toE164(input.phone)
    if (e164) {
      const { data } = await supabaseAdmin
        .from("candidates")
        .select("id")
        .eq("phone_e164", e164)
        .limit(5)
      addCandidates(data)
    }
    if (validLast10) {
      // Match any stored formatting — last 10 digits are stable.
      const { data } = await supabaseAdmin
        .from("candidates")
        .select("id")
        .ilike("phone", `%${last10}%`)
        .limit(5)
      addCandidates(data)
    }
    for (const variant of phoneMatchVariants(input.phone)) {
      const { data } = await supabaseAdmin
        .from("candidates")
        .select("id")
        .eq("phone", variant)
        .limit(5)
      addCandidates(data)
    }
  }

  const candidateIdsArray = [...candidateIds]

  if (candidateIdsArray.length > 0) {
    const { data: participants } = await supabaseAdmin
      .from("phone_screening_participants")
      .select(PARTICIPANT_SELECT)
      .in("candidate_id", candidateIdsArray)
      .order("last_attempt_at", { ascending: false })
      .limit(10)
    if (participants && participants.length > 0) {
      return pickStuckParticipant(participants)
    }
  }

  // Participant-side fallback: scan recent drill participants and compare the
  // candidate's stored phone by last-10 digits (covers null/candidate_id drift).
  if (validLast10) {
    const { data: candidates } = await supabaseAdmin
      .from("candidates")
      .select("id, phone")
      .ilike("phone", `%${last10}%`)
      .limit(20)
    const ids = candidates?.map((c) => c.id) || []
    if (ids.length > 0) {
      const { data: participants } = await supabaseAdmin
        .from("phone_screening_participants")
        .select(PARTICIPANT_SELECT)
        .in("candidate_id", ids)
        .order("last_attempt_at", { ascending: false })
        .limit(10)
      if (participants && participants.length > 0) {
        return pickStuckParticipant(participants)
      }
    }
  }

  return null
}

function pickStuckParticipant(
  participants: any[]
): ParticipantRecord | null {
  // Prefer a still-stuck drill (calling/in_progress) so recovery targets live calls.
  const stuck = participants.find(
    (p) => p?.status === "calling" || p?.status === "in_progress"
  )
  return ((stuck || participants[0]) as unknown) as ParticipantRecord
}

function phoneMatchVariants(phone: string): string[] {
  const clean = phone.replace(/[^0-9]/g, "")
  const variants = new Set<string>([clean])
  if (clean.startsWith("91") && clean.length === 12) {
    variants.add(clean.slice(2)) // national format
    variants.add(`+${clean}`)
  } else if (clean.length === 10) {
    variants.add(`91${clean}`)
    variants.add(`+91${clean}`)
  } else if (clean.length === 11 && clean.startsWith("0")) {
    variants.add(clean.slice(1))
    variants.add(`91${clean.slice(1)}`)
  }
  return [...variants]
}

// Resolve the participant (and fetch its Bolna execution) from whatever lookup
// is available. Shared by sync-execution and reconcile single-target recovery.
export async function resolveSyncTarget(params: {
  executionId?: string
  phone?: string
  email?: string
}): Promise<{ execution: BolnaExecution | null; participant: ParticipantRecord | null }> {
  let execution: BolnaExecution | null = null
  let participant: ParticipantRecord | null = null

  // 1. By execution id (recording URL id == execution id per Bolna).
  if (params.executionId) {
    execution = await getBolnaExecution(params.executionId)
    if (execution) {
      participant = await findParticipant(execution, params.executionId)
      // 1a. Executions API usually doesn't echo user_data context for single
      //     calls — fall back to matching the dialed number if we can't match.
      if (!participant) {
        const dialed = execution.telephony_data?.to_number || (execution as any).user_number || null
        if (dialed) participant = await findParticipantByCandidate({ phone: dialed })
      }
    }
  }

  // 2. By phone / email against our candidates.
  if (!participant && (params.phone || params.email)) {
    participant = await findParticipantByCandidate({
      phone: params.phone,
      email: params.email,
    })
  }

  // 3. We found the participant but still lack the execution: use the stored id
  //    or locate the execution on Bolna by the dialed number.
  if (participant && !execution) {
    const { data: stored } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("bolna_execution_id")
      .eq("id", participant.id)
      .maybeSingle()
    if (stored?.bolna_execution_id) {
      execution = await getBolnaExecution(stored.bolna_execution_id)
    }
    if (!execution) {
      const candidatePhone = participant.candidates?.phone
      if (candidatePhone) {
        execution = await findLatestExecutionByPhone(candidatePhone)
      }
    }
  }

  return { execution, participant }
}

// Adopt a Bolna execution id that was missing/mismatched so future webhooks match.
export async function persistBolnaExecutionId(
  participantId: string,
  executionId: string
): Promise<void> {
  if (!executionId) return
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("bolna_execution_id")
    .eq("id", participantId)
    .maybeSingle()
  if (!data?.bolna_execution_id) {
    await supabaseAdmin
      .from("phone_screening_participants")
      .update({ bolna_execution_id: executionId, updated_at: new Date().toISOString() })
      .eq("id", participantId)
  }
}

export async function handleFailedExecution(
  participant: ParticipantRecord,
  execution: BolnaExecution
): Promise<void> {
  if (cxEnabled("recovery", { jobId: participant.jobs?.id, candidateId: participant.candidates?.id }) && !isFinalExecution(execution)) {
    logger.info("Call data is not final yet, waiting", { participantId: participant.id, executionId: execution.id, status: execution.status })
    return
  }
  // Normally saved when the call was placed; this covers rows placed before that.
  await snapshotPreviousCallAttempt(participant.id, (execution as any)?.id || (execution as any)?.execution_id || null)
  const now = new Date().toISOString()

  // Detect a partial / mid-conversation drop: candidate (or agent) hung up while a
  // conversation had started — we have a partial transcript but never reached a verdict.
  const isPartialCall =
    execution.transcript &&
    execution.status !== "no-answer" &&
    execution.status !== "busy" &&
    ["stopped", "canceled", "failed", "error"].includes(execution.status || "")

  const currentRetryCount = (participant.retry_count || 0) + 1
  const maxRetriesReached = currentRetryCount >= MAX_CALL_ATTEMPTS

  // "busy" after a few seconds is usually the candidate pressing reject: they
  // are not free now, so ringing again soon is pestering. Both wait at least
  // the phone gate's automatic cooldown (2 h, lib/call-gate-policy.ts); the
  // gate also holds anything that lands between 9 pm and 8 am IST.
  const retryMinutes = 120

  // Two rejects in a row is an answer, not bad timing (19 Dec report). Stop
  // the automatic ladder and leave it to the recruiter and the WhatsApp nudge.
  let repeatedBusy = false
  if (execution.status === "busy") {
    const { data: fresh } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("screening_context")
      .eq("id", participant.id)
      .maybeSingle()
    const history = (fresh?.screening_context as any)?.call_attempt_history
    const previous = Array.isArray(history) && history.length ? history[0] : null // newest first
    repeatedBusy = String(previous?.bolna_status || "").toLowerCase() === "busy"
  }

  // A long conversation that broke off is not a missed call: the candidate
  // has talked to us. Ringing them again on a timer is what the report saw as
  // "called again after a full conversation". HR reviews and decides.
  const callSeconds = Number(execution.conversation_duration ?? execution.telephony_data?.duration ?? 0)
  const longInterrupted = !!isPartialCall && callSeconds >= 180
  const stopAutoRetry = repeatedBusy || longInterrupted

  const hangupBy = (execution as any)?.hangup_by ?? execution.telephony_data?.hangup_by ?? null
  const hangupReason = execution.telephony_data?.hangup_reason ?? (execution as any)?.hangup_reason ?? null
  let classification: "screened" | "not_screened" | "incomplete" | "interrupted" | "retry" = isPartialCall ? "interrupted" : "retry"

  const patch: Record<string, unknown> = {
    // Same constraint note as above: never write `failed_partial`, which is not
    // an allowed status. call_is_partial identifies a mid-conversation drop.
    status: maxRetriesReached ? "unreachable" : "failed",
    bolna_status: execution.status || "failed",
    call_ended_at: execution.updated_at || now,
    retry_count: currentRetryCount,
    call_is_partial: isPartialCall ? true : null,
    updated_at: now,
  }
  // Incomplete/partial screenings and failed attempts need HR attention in /jobs and /today.
  if (isPartialCall || maxRetriesReached || execution.status === "no-answer" || execution.status === "busy") {
    patch.needs_manual_followup = true
  }

  // Only set next_retry_at if we haven't reached max retries
  if (stopAutoRetry && !maxRetriesReached) {
    patch.next_retry_at = null
    patch.needs_manual_followup = true
    logger.info("Automatic retries stopped", {
      participantId: participant.id,
      reason: repeatedBusy ? "busy_twice" : "long_interrupted_call",
      callSeconds,
    })
  } else if (!maxRetriesReached) {
    patch.next_retry_at = new Date(Date.now() + retryMinutes * 60 * 1000).toISOString()
    // Retries we schedule ourselves are auto-retries, not candidate callbacks.
    // Without this, "Call booked" meant both things at once.
    patch.booking_source = "auto_retry"
  }

  if (execution.error_message) {
    // Provider errors belong to us, not to the candidate. Writing them into
    // callback_preference made a carrier failure look like something the
    // candidate had asked for, and put an internal error string on their card.
    patch.provider_error = String(execution.error_message).slice(0, 1000)
  }

  // Store cost and hangup reason even on failed calls
  if (typeof execution.total_cost === "number") {
    patch.call_cost_cents = Math.round(execution.total_cost * 100)
  }
  if (hangupBy) patch.hangup_by = hangupBy
  if (hangupReason) {
    patch.call_hangup_reason = hangupReason
    patch.call_disconnect_reason = hangupReason
  }
  if (execution.context_details?.timezone) {
    patch.candidate_timezone = execution.context_details.timezone
  }

  // Store partial transcript if call disconnected mid-conversation
  if (execution.transcript && execution.status !== "no-answer" && execution.status !== "busy") {
    patch.transcript_raw = execution.transcript
    // Also store partial segments
    const segments = transcriptToSegments(execution.transcript)
    if (segments.length > 0) {
      const rows = segments.map((s) => ({
        participant_id: participant.id,
        speaker: s.speaker,
        text: s.text,
        is_partial: true,
      }))
      await supabaseAdmin.from("call_transcripts").insert(rows)
    }

    // Best-effort partial verdict + answers from whatever the transcript captured.
    const partialVerdict = extractVerdictFromTranscript(execution.transcript)
    if (partialVerdict) {
      const normalized = normalizeVerdict(partialVerdict)
      patch.verdict_json = normalized
      patch.ai_summary =
        typeof normalized.summary === "string" && normalized.summary.trim()
          ? normalized.summary
          : JSON.stringify(normalized)
      if (typeof normalized.score === "number") patch.ai_score = normalized.score
      if (normalized.recommendation) patch.ai_recommendation = normalized.recommendation
      await writeScreeningAnswers(participant.id, normalized)
    } else if (!(await hasRealVerdictAlready(participant.id))) {
      // The model ended without emitting its JSON — a dropped line, a busy tone,
      // a candidate who hung up first. The conversation still happened, so it
      // still gets a summary; without this the candidate showed up in review
      // with a transcript and no score, indistinguishable from a no-op call.
      // A row that already carries a real verdict is never rewritten with the
      // placeholder (re-run safety, same rule as the completed path).
      const fallbackPatch = await buildFallbackVerdictPatch(participant.id, execution.transcript)
      if (fallbackPatch) {
        for (const [key, value] of Object.entries(fallbackPatch)) {
          if (value !== undefined) patch[key] = value
        }
      }
    }
  }

  // A failed or partial attempt is not scored — unless it is a cap-timeout with
  // real evidence, which is handled exactly like the completed path.
  const partialTranscript = execution.transcript || ""
  const partialDuration = Number(execution.conversation_duration ?? execution.telephony_data?.duration ?? 0)
  const coverage = analyzeCallCoverage({
    transcript: partialTranscript,
    plan: planFromUserData((participant as any).call_payload_json),
    durationSec: partialDuration,
    hangupReason,
  })
  if (coverage.closed_before_coverage) {
    classification = "incomplete"
    patch.call_is_partial = true
    patch.needs_manual_followup = true
  }
  if (isPartialCall && hasSubstantiveInterruptedEvidence(partialTranscript, partialDuration, hangupReason) && !coverage.closed_before_coverage) {
    const verdict =
      patch.verdict_json && typeof patch.verdict_json === "object" && !Array.isArray(patch.verdict_json)
        ? (patch.verdict_json as Record<string, unknown>)
        : {}
    patch.verdict_json = { ...verdict, _interrupted: true, _scored_despite_interruption: true }
    if (markCapTimeoutAsCompleted(patch, partialDuration)) classification = "screened"
  } else {
    applyIncompleteCallScoreRule(patch, {
      partial: !!isPartialCall,
      notes: isPartialCall
        ? "Call ended mid-conversation. No score given — HR should review the transcript and send the call again."
        : "Call did not connect or complete. No score given.",
    })
  }

  // Persist classification/hangup metadata for UI (who ended call, incomplete screening)
  try {
    const vj = patch.verdict_json
    if (vj && typeof vj === "object" && !Array.isArray(vj)) {
      ;(vj as any)._classification_outcome = classification
      ;(vj as any)._hangup_by = hangupBy || null
      ;(vj as any)._call_hangup_reason = hangupReason || null
      if (coverage.assessable) (vj as any)._call_coverage = coverage
      patch.verdict_json = vj
    } else if (isPartialCall) {
      patch.verdict_json = {
        _classification_outcome: classification,
        _hangup_by: hangupBy || null,
        _call_hangup_reason: hangupReason || null,
        ...(coverage.assessable ? { _call_coverage: coverage } : {}),
        summary: "1st screening incomplete (call ended mid-conversation). Review transcript and send call again.",
      }
      if (!patch.ai_summary) patch.ai_summary = "1st screening incomplete (call ended mid-conversation). Review transcript and send call again."
    }
  } catch {}
  if (patch.verdict_json) {
    const { data: stored } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("verdict_json, screening_context")
      .eq("id", participant.id)
      .maybeSingle()
    keepCallSignals(patch, stored, execution.id)
  }
  await updateParticipantSafely(participant.id, patch, {
    executionId: execution.id,
    source: "handleFailedExecution",
  })

  // Log call failed event
  logCandidateActivity({
    jobId: participant.jobs?.id || "",
    candidateId: participant.candidates?.id || "",
    participantId: participant.id,
    eventType: execution.status === "no-answer" || execution.status === "busy" ? "call_missed" : "call_failed",
    eventData: {
      reason: execution.status || execution.error_message,
      attempts: currentRetryCount,
      maxRetriesReached,
    },
  })

  // Explain the failure inside the thread itself, in plain language. Without
  // this, a recruiter reads only the WhatsApp exchange and has to dig into
  // provider metadata to learn the call never connected.
  const unanswered = execution.status === "no-answer" || execution.status === "busy"
  const hrCtx =
    participant.screening_context && typeof participant.screening_context === "object"
      ? (participant.screening_context as any)
      : null
  const hrBooked =
    participant.booking_source === HR_EXACT_TIME_SOURCE ||
    hrCtx?.hrScheduledSlot?.source === HR_EXACT_TIME_SOURCE ||
    !!hrCtx?.hrScheduledSlot?.scheduledAt
  const baseFailureText = isPartialCall
    ? "Call got cut off mid-conversation — whatever was captured is flagged for human review."
    : maxRetriesReached
      ? "Couldn't reach the candidate after several attempts — the profile is marked unreachable."
      : repeatedBusy
        ? "The candidate rejected the call twice — no more automatic calls. A recruiter should follow up."
      : unanswered
        ? "The candidate didn't pick up — we'll try again in a couple of hours."
        : execution.status === "error" || execution.status === "failed"
          ? "The call failed to connect — we'll try again later."
          : `The call ended early (${execution.status}).`
  await appendWhatsappHistory(participant.id, {
    at: now,
    kind: unanswered ? "call_missed" : "call_failed",
    direction: "internal",
    text: hrBooked
      ? `HR-booked exact slot ${isPartialCall ? "ended early" : "did not connect"} — ${baseFailureText}`
      : baseFailureText,
    status: "failed",
    error: execution.error_message || execution.status || undefined,
  })

  // New journey: one place decides the retry and the message (lib/call-recovery.ts).
  const recovered = await recoverAfterCall({
    participantId: participant.id,
    execution,
    classification,
  }).catch((err: any) => {
    logger.error("After-call step failed", { participantId: participant.id, error: err?.message })
    return false
  })
  if (recovered) return

  // If max retries reached, don't send any more WhatsApp messages
  if (maxRetriesReached) {
    logger.info("Max call retries reached, marking as unreachable", {
      participantId: participant.id,
      retryCount: currentRetryCount,
    })
    return
  }

  // Missed-call reschedule: send WhatsApp with [Call Now] [In 10 min] [In 1 hour] [Tomorrow morning]
  if (!participant.whatsapp_missed_nudge_sent && participant.candidates?.phone) {
    const candidate = participant.candidates
    const job = participant.jobs
    const whatsapp = getWhatsAppService()
    const nudge = await whatsapp.sendMissedCallReschedule({
      phoneNumber: candidate.phone || "",
      candidateName: candidate.name || "",
      jobTitle: job?.title || "",
      companyName: job?.client_name || "",
    })
    if (nudge.success) {
      // Append to WhatsApp history instead of overwriting. This used to push
      // onto `participant.whatsapp_history`, a copy taken before the attempt —
      // which silently erased any thread entry recorded after that snapshot
      // (e.g. the call-outcome note above).
      await appendWhatsappHistory(participant.id, {
        at: now,
        kind: "outbound_template",
        direction: "out",
        template: "missed_call_reschedule",
        text: nudge.renderedBody || null,
        sentAt: now,
        status: "sent",
        messageId: nudge.messageId || null,
      })
      await supabaseAdmin
        .from("phone_screening_participants")
        .update({
          whatsapp_missed_nudge_sent: true,
          whatsapp_message_id: nudge.messageId || null,
          whatsapp_sent_at: now,
          whatsapp_delivery_status: "sent",
          whatsapp_outbound_template: "missed_call_reschedule",
          updated_at: now,
        })
        .eq("id", participant.id)
    }
  }

  // Retries stopped (rejected twice, or a long call that broke off): the
  // WhatsApp above still lets the candidate book a time; nothing else dials.
  if (stopAutoRetry) return

  // Schedule the retry via a QStash delayed publish (no DB polling).
  const scheduled = await scheduleBolnaCall(participant.id, retryMinutes * 60)
  if (!scheduled.scheduled) {
    logger.error("Failed to schedule retry call", {
      participantId: participant.id,
      error: scheduled.error,
    })
  }
}

export { BOLNA_TERMINAL_STATUSES }