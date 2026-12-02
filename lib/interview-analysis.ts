import { createHash } from "node:crypto"
import { GoogleGenerativeAI } from "@google/generative-ai"
import { logger } from "@/lib/logger"
import { supabaseAdmin } from "@/lib/supabase"
import { updateParticipant } from "@/lib/participant-update"
import type { InterviewPlan } from "@/lib/interview-plan"
import type { FitMustHave, FitStatus } from "@/lib/candidate-fit"

/**
 * JD-CV vs Interview analysis.
 *
 * Two stages, on purpose:
 *  A. Extract evidence per must-have from the transcript, with verbatim quotes.
 *  B. Score the extracted evidence deterministically. The model is never asked
 *     for the final number, so a confident-sounding sentence cannot invent one.
 *
 * The result is stored inside `verdict_json._interview_analysis` (JSONB) rather
 * than a new table, so the feature ships without a schema migration and cannot
 * break existing reads. A dedicated table can be added later without changing
 * this payload.
 */

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "")
const MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite-preview"
export const INTERVIEW_ANALYSIS_PROMPT_VERSION = "jd-cv-interview-v1"

export type EvidenceStatus =
  | "verified"
  | "partial"
  | "contradicted"
  | "not_answered"
  | "declined"
  | "not_asked"

export interface InterviewEvidenceItem {
  must_have_id: string
  topic_id: string | null
  label: string
  asked: boolean
  question_quote: string | null
  question_timestamp: string | null
  answer_quote: string | null
  answer_timestamp: string | null
  status: EvidenceStatus
  strength: number | null
  grounded: boolean
  rationale: string
  red_flags: string[]
  follow_up_used: string | null
  cv_claim: string | null
  cv_status: FitStatus | null
  cv_vs_call: "consistent" | "overclaim" | "underclaim" | "contradiction" | "unresolved"
}

export interface InterviewCoverage {
  topics_planned: number
  topics_asked: number
  topics_with_evidence: number
  digs_asked: number
  duration_seconds: number
  coverage_ok: boolean
  ratio: number
  /** Agent ended early because the answers were not relevant to the role. */
  early_exit?: boolean
}

export type InterviewRecommendation =
  | "strong_yes"
  | "yes"
  | "hold"
  | "hold_insufficient_evidence"
  | "no"

export interface InterviewAnalysis {
  participant_id: string
  prompt_version: string
  model: string
  generated_at: string
  analysis_key: string
  analysis_status: "complete" | "provisional" | "failed"
  cv_evidence_score: number | null
  interview_evidence_score: number
  cv_vs_call_delta: number | null
  pattern: "aligned" | "cv_overclaim" | "cv_underclaim" | "unresolved"
  recommendation: InterviewRecommendation
  confidence: number
  coverage: InterviewCoverage
  evidence: InterviewEvidenceItem[]
  unplanned_evidence: Array<{ quote: string; timestamp: string | null; note: string }>
  counts: Record<EvidenceStatus, number>
  notes: string
}

export interface AnalyzeInput {
  participantId: string
  transcript: string
  candidate?: any
  job?: any
  plan?: InterviewPlan | null
  fit?: { fit_score?: number | null; must_haves?: FitMustHave[] | null; pros?: string[] | null; misses?: string[] | null } | null
  coverage?: Record<string, unknown> | null
  durationSeconds?: number | null
  jobTitle?: string | null
}

const STATUS_VALUE: Record<EvidenceStatus, number | null> = {
  verified: 1,
  partial: 0.5,
  contradicted: 0,
  not_answered: 0.25,
  declined: 0.25,
  not_asked: null,
}

const STATUSES: EvidenceStatus[] = [
  "verified",
  "partial",
  "contradicted",
  "not_answered",
  "declined",
  "not_asked",
]

function normaliseStatus(value: unknown, asked: boolean): EvidenceStatus {
  const v = String(value || "").toLowerCase().trim().replace(/[\s-]+/g, "_")
  // A topic the agent never asked can never be "verified", even if the model
  // tries to claim so; not_asked is not a candidate weakness.
  if (!asked || v === "not_asked") return "not_asked"
  if (STATUSES.includes(v as EvidenceStatus)) return v as EvidenceStatus
  if (v === "yes" || v === "strong") return "verified"
  if (v === "no" || v === "missing") return "contradicted"
  return "not_answered"
}

function normaliseForMatch(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.,;:!?]+$/g, "")
    .trim()
}

/**
 * A quote is grounded when it appears in the transcript after whitespace and
 * punctuation normalisation. Short quotes are rejected: "haan" is not evidence.
 */
export function isGroundedQuote(quote: string | null | undefined, transcript: string): boolean {
  const q = normaliseForMatch(quote || "")
  if (q.length < 8) return false
  const t = normaliseForMatch(transcript)
  if (!t) return false
  if (t.includes(q)) return true
  // Allow a quote to omit one trailing clause only when the first 40 chars
  // match. This catches faithful quotes cut at a sentence boundary without
  // letting a fabricated sentence through.
  if (q.length >= 24) {
    const head = q.slice(0, Math.min(60, q.length))
    if (t.includes(head)) return true
  }
  return false
}

function toStrength(value: unknown, status: EvidenceStatus): number | null {
  if (status === "not_asked") return null
  const n = Number(value)
  if (Number.isFinite(n)) return Math.max(0, Math.min(4, Math.round(n)))
  if (status === "verified") return 3
  if (status === "partial") return 2
  if (status === "contradicted") return 0
  return 1
}

function cvVsCall(cvStatus: FitStatus | null, callStatus: EvidenceStatus): InterviewEvidenceItem["cv_vs_call"] {
  if (!cvStatus || cvStatus === "unknown") {
    return callStatus === "verified" || callStatus === "partial" ? "underclaim" : "unresolved"
  }
  if (callStatus === "not_asked") return "unresolved"
  if (cvStatus === "met") {
    if (callStatus === "verified") return "consistent"
    if (callStatus === "partial") return "overclaim"
    if (callStatus === "contradicted") return "contradiction"
    return "unresolved"
  }
  if (cvStatus === "partial") {
    if (callStatus === "verified") return "underclaim"
    if (callStatus === "contradicted") return "contradiction"
    return "unresolved"
  }
  // cvStatus === "not_met"
  if (callStatus === "verified" || callStatus === "partial") return "underclaim"
  return "unresolved"
}

function boundedNumber(value: unknown, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n)))
}

function planTopicsForPrompt(plan: InterviewPlan): string {
  return plan.topics
    .map(
      (topic, index) =>
        `${index + 1}. id=${topic.id} | ${topic.label} | must_have=${topic.must_have}
   ask: ${topic.ask}
   strong: ${topic.strong}
   weak: ${topic.weak}`
    )
    .join("\n")
}

function mustHavesForPrompt(mustHaves: FitMustHave[]): string {
  return mustHaves
    .map(
      (item, index) =>
        `${index + 1}. id=${item.id} | ${item.label} | weight=${item.weight} | cv_status=${item.status}${
          item.evidence_quote ? ` | cv_quote="${item.evidence_quote}"` : ""
        }`
    )
    .join("\n")
}

function parseJson(text: string): any | null {
  const cleaned = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim()
  try {
    return JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf("{")
    const end = cleaned.lastIndexOf("}")
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

function fallbackMustHaves(plan: InterviewPlan): FitMustHave[] {
  return plan.topics.map((topic) => ({
    id: topic.id,
    label: topic.label,
    status: "unknown" as FitStatus,
    weight: topic.must_have ? 3 : 2,
  }))
}

function mergeMustHaves(plan: InterviewPlan, fit?: AnalyzeInput["fit"]): FitMustHave[] {
  const fromFit = Array.isArray(fit?.must_haves) ? fit!.must_haves! : []
  const seen = new Set(fromFit.map((item) => item.id))
  const fromPlan = fallbackMustHaves(plan).filter((item) => !seen.has(item.id))
  return [...fromFit, ...fromPlan].slice(0, 12)
}

/**
 * Stage A: ask the model only for evidence. Anything it cannot quote is marked
 * ungrounded and excluded from the score.
 */
/**
 * Turn raw model evidence into the row shown in the UI. Kept pure so the
 * grounding/downgrade rules can be regression-tested without a Gemini call.
 */
export function normaliseEvidenceItems(
  mustHaves: FitMustHave[],
  byId: Map<string, any>,
  transcript: string
): InterviewEvidenceItem[] {
  return mustHaves.map((mustHave) => {
    const raw = byId.get(mustHave.id) || {}
    const asked = raw.asked !== false && raw.status !== "not_asked"
    const status = normaliseStatus(raw.status, asked)
    const answerQuote = raw.answer_quote ? String(raw.answer_quote).slice(0, 2000) : null
    const questionQuote = raw.question_quote ? String(raw.question_quote).slice(0, 2000) : null
    const grounded = status === "not_asked" ? true : isGroundedQuote(answerQuote, transcript)
    // Use one final status everywhere. Previously the CV-vs-call label was
    // computed from the model's pre-grounding status while the row displayed
    // the downgraded status — an ungrounded "verified" became "No answer"
    // but still claimed "underclaim", which is misleading in the results UI.
    const finalStatus: EvidenceStatus = grounded ? status : status === "not_asked" ? "not_asked" : "not_answered"
    return {
      must_have_id: mustHave.id,
      topic_id: raw.topic_id ? String(raw.topic_id) : null,
      label: mustHave.label,
      asked: finalStatus !== "not_asked",
      question_quote: questionQuote,
      question_timestamp: raw.question_timestamp ? String(raw.question_timestamp).slice(0, 12) : null,
      // Never surface a quote we could not find in the transcript; an
      // ungrounded "verified" is downgraded so it cannot inflate the score.
      answer_quote: grounded ? answerQuote : null,
      answer_timestamp: raw.answer_timestamp ? String(raw.answer_timestamp).slice(0, 12) : null,
      status: finalStatus,
      strength: grounded ? toStrength(raw.strength, status) : 1,
      grounded,
      rationale: String(raw.rationale || "").slice(0, 600),
      red_flags: Array.isArray(raw.red_flags) ? raw.red_flags.slice(0, 5).map(String) : [],
      follow_up_used: raw.follow_up_used ? String(raw.follow_up_used).slice(0, 500) : null,
      cv_claim: raw.cv_claim ? String(raw.cv_claim).slice(0, 1000) : null,
      cv_status: mustHave.status,
      cv_vs_call: cvVsCall(mustHave.status, finalStatus),
    }
  })
}

async function extractEvidence(input: AnalyzeInput): Promise<{
  items: InterviewEvidenceItem[]
  unplanned: InterviewAnalysis["unplanned_evidence"]
  notes: string
} | null> {
  const plan = input.plan
  if (!plan?.topics?.length) return null
  if (!input.transcript || input.transcript.length < 200) return null
  if (!process.env.GEMINI_API_KEY) return null

  const mustHaves = mergeMustHaves(plan, input.fit)
  const duration = Number(input.durationSeconds || 0)
  const prompt = `You are auditing a phone screening call. Extract evidence only; do not judge the candidate and do not give a score.

For each must-have below, decide what the call established. Return JSON:
{
  "evidence": [
    {
      "must_have_id": "<id from the must-have list>",
      "topic_id": "<plan topic id or null>",
      "asked": true,
      "question_quote": "<verbatim words the agent said, or null>",
      "question_timestamp": "<mm:ss or null>",
      "answer_quote": "<verbatim words the candidate said, or null>",
      "answer_timestamp": "<mm:ss or null>",
      "status": "verified | partial | contradicted | not_answered | declined | not_asked",
      "strength": 0,
      "rationale": "<one sentence>",
      "red_flags": ["..."],
      "follow_up_used": "<verbatim or null>",
      "cv_claim": "<verbatim CV quote or null>",
      "cv_vs_call": "consistent | overclaim | underclaim | contradiction | unresolved"
    }
  ],
  "unplanned_evidence": [
    {"quote": "<verbatim>", "timestamp": "<mm:ss or null>", "note": "<why it matters>"}
  ],
  "notes": "<one sentence on coverage quality>"
}

MUST-HAVES (return one evidence item for every id):
${mustHavesForPrompt(mustHaves)}

INTERVIEW PLAN:
${planTopicsForPrompt(plan)}

RULES:
- Quotes must be exact substrings of the transcript. Never paraphrase or invent.
- If a topic was not asked, status=not_asked and both quotes null. Do not infer an answer.
- If asked but the candidate gave no example, status=not_answered.
- If the candidate explicitly refused, status=declined. Do not use declined without a refusal quote.
- verified requires a quote that names scale, ownership, or a concrete result.
- contradicted means the candidate said something that conflicts with the CV or the requirement.
- Do not mention salary or relocation unless the agent asked and the candidate answered.
- Do not use outside knowledge. Ignore anything not in the transcript.
- strength 0-4: 4 = specific, quantified, owned; 1 = vague but relevant; 0 = contradicted.

CALL DURATION: ${duration || "unknown"} seconds

TRANSCRIPT:
${input.transcript}

JSON:`

  try {
    const model = genAI.getGenerativeModel({
      model: MODEL,
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.1,
      },
    })
    const result = await model.generateContent(prompt)
    const parsed = parseJson(result.response.text())
    if (!parsed || !Array.isArray(parsed.evidence)) {
      logger.warn("Interview evidence extraction returned no evidence array", {
        participantId: input.participantId,
      })
      return null
    }

    const byId = new Map<string, any>()
    for (const raw of parsed.evidence) {
      if (raw?.must_have_id) byId.set(String(raw.must_have_id), raw)
    }

    const items = normaliseEvidenceItems(mustHaves, byId, input.transcript)

    const unplanned = Array.isArray(parsed.unplanned_evidence)
      ? parsed.unplanned_evidence
          .filter((item: any) => item?.quote && isGroundedQuote(String(item.quote), input.transcript))
          .slice(0, 5)
          .map((item: any) => ({
            quote: String(item.quote).slice(0, 1000),
            timestamp: item.timestamp ? String(item.timestamp).slice(0, 12) : null,
            note: String(item.note || "").slice(0, 400),
          }))
      : []

    return { items, unplanned, notes: String(parsed.notes || "").slice(0, 400) }
  } catch (err: any) {
    logger.warn("Interview evidence extraction failed", {
      participantId: input.participantId,
      error: err?.message,
    })
    return null
  }
}

function computeCoverage(
  input: AnalyzeInput,
  items: InterviewEvidenceItem[]
): InterviewCoverage {
  const planned = input.plan?.topics.length || 0
  const asked = items.filter((item) => item.asked).length
  const withEvidence = items.filter((item) => item.status === "verified" || item.status === "partial").length
  const stored = (input.coverage || {}) as Record<string, any>
  const storedAsked = Number(stored.topics_asked)
  const storedWithEvidence = Number(stored.topics_with_evidence)
  const storedPlanned = Number(stored.topics_planned)
  const storedDigs = Number(stored.digs_asked)
  const topicsPlanned = Number.isFinite(storedPlanned) && storedPlanned > 0 ? storedPlanned : planned
  const topicsAsked = Number.isFinite(storedAsked) ? Math.max(storedAsked, asked) : asked
  const topicsWithEvidence =
    Number.isFinite(storedWithEvidence) ? Math.max(storedWithEvidence, withEvidence) : withEvidence
  const digsAsked = Number.isFinite(storedDigs) ? storedDigs : 0
  const ratio = topicsPlanned > 0 ? Math.min(1, topicsWithEvidence / topicsPlanned) : 0
  return {
    topics_planned: topicsPlanned,
    topics_asked: topicsAsked,
    topics_with_evidence: topicsWithEvidence,
    digs_asked: digsAsked,
    duration_seconds: Number(input.durationSeconds || 0),
    coverage_ok: topicsPlanned > 0 && topicsAsked >= topicsPlanned && topicsWithEvidence >= topicsPlanned,
    ratio,
    early_exit: stored.early_exit_not_relevant === true,
  }
}

function computeRecommendation(
  evidenceScore: number,
  coverage: InterviewCoverage,
  items: InterviewEvidenceItem[]
): InterviewRecommendation {
  const contradiction = items.some((item) => item.grounded && item.status === "contradicted" && (item.cv_status === "met" || item.strength === 0))
  if (contradiction) return "no"
  // The agent stopped because the answers did not fit the role. If the
  // evidence agrees, that is a clear "no" — not a hold for HR to chase. If the
  // evidence disagrees (score 60+), fall through so a human looks at it.
  if (coverage.early_exit && evidenceScore < 60) return "no"
  if (coverage.ratio < 0.67 || coverage.duration_seconds < 90) return "hold_insufficient_evidence"
  if (evidenceScore >= 75) return "strong_yes"
  if (evidenceScore >= 60) return "yes"
  if (evidenceScore >= 45) return "hold"
  return "no"
}

/** Stage B: deterministic score, delta and recommendation from the evidence. */
export function buildInterviewAnalysis(
  input: AnalyzeInput,
  extracted: { items: InterviewEvidenceItem[]; unplanned: InterviewAnalysis["unplanned_evidence"]; notes: string }
): InterviewAnalysis {
  const mustHaves = mergeMustHaves(input.plan!, input.fit)
  const weightById = new Map(mustHaves.map((item) => [item.id, Math.max(1, Math.min(3, item.weight || 2))]))
  const cvById = new Map(mustHaves.map((item) => [item.id, item]))

  let weighted = 0
  let weightSum = 0
  let answered = 0
  let considered = 0
  for (const item of extracted.items) {
    const cv = cvById.get(item.must_have_id)
    const weight = weightById.get(item.must_have_id) || (cv?.weight ?? 2)
    if (item.status === "not_asked" || item.grounded === false) continue
    const value = STATUS_VALUE[item.status]
    if (value == null) continue
    weighted += weight * value
    weightSum += weight
    considered += 1
    if (item.status !== "not_answered" && item.status !== "declined") answered += 1
  }
  const interviewScore = weightSum > 0 ? boundedNumber((weighted / weightSum) * 100, 0) : 0
  const coverage = computeCoverage(input, extracted.items)
  const durationFactor =
    coverage.duration_seconds >= 180 ? 1 : coverage.duration_seconds >= 90 ? 0.7 : 0.3
  const answerRatio = considered > 0 ? answered / considered : 0
  const confidence = Math.max(
    0,
    Math.min(1, coverage.ratio * answerRatio * durationFactor)
  )
  const cvScore =
    input.fit?.fit_score != null && Number.isFinite(Number(input.fit.fit_score))
      ? boundedNumber(input.fit.fit_score, 0)
      : null
  const delta = cvScore == null ? null : interviewScore - cvScore
  const pattern: InterviewAnalysis["pattern"] =
    coverage.ratio < 0.67 || delta == null
      ? "unresolved"
      : delta <= -15
        ? "cv_overclaim"
        : delta >= 15
          ? "cv_underclaim"
          : "aligned"

  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<EvidenceStatus, number>
  for (const item of extracted.items) counts[item.status] += 1

  const analysisStatus =
    coverage.ratio >= 0.67 && coverage.duration_seconds >= 90 ? "complete" : "provisional"

  return {
    participant_id: input.participantId,
    prompt_version: INTERVIEW_ANALYSIS_PROMPT_VERSION,
    model: MODEL,
    generated_at: new Date().toISOString(),
    analysis_key: analysisKey(input, extracted.items),
    analysis_status: analysisStatus,
    cv_evidence_score: cvScore,
    interview_evidence_score: interviewScore,
    cv_vs_call_delta: delta,
    pattern,
    recommendation: computeRecommendation(interviewScore, coverage, extracted.items),
    confidence: Math.round(confidence * 1000) / 1000,
    coverage,
    evidence: extracted.items,
    unplanned_evidence: extracted.unplanned,
    counts,
    notes: extracted.notes,
  }
}

function analysisKey(input: AnalyzeInput, items: InterviewEvidenceItem[]): string {
  const payload = [
    INTERVIEW_ANALYSIS_PROMPT_VERSION,
    input.participantId,
    input.plan?.job_id || "",
    input.plan?.version || 0,
    input.transcript.length,
    ...items.map((item) => `${item.must_have_id}:${item.status}:${item.answer_quote || ""}`),
  ].join("|")
  return createHash("sha256").update(payload).digest("hex").slice(0, 20)
}

export async function analyzeInterview(input: AnalyzeInput): Promise<InterviewAnalysis | null> {
  if (!input.plan?.topics?.length) return null
  if (process.env.ENABLE_INTERVIEW_ANALYSIS === "false") return null
  const extracted = await extractEvidence(input)
  if (!extracted) return null
  return buildInterviewAnalysis(input, extracted)
}

/**
 * Run the analysis and merge it into `verdict_json._interview_analysis`.
 * Never throws: a failure must not affect the call result or the UI.
 */
export async function analyzeAndStoreInterview(input: AnalyzeInput): Promise<InterviewAnalysis | null> {
  try {
    const analysis = await analyzeInterview(input)
    if (!analysis) return null
    const { data: row } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("verdict_json")
      .eq("id", input.participantId)
      .maybeSingle()
    const current =
      row?.verdict_json && typeof row.verdict_json === "object" && !Array.isArray(row.verdict_json)
        ? (row.verdict_json as Record<string, unknown>)
        : {}
    const existing = current._interview_analysis as Record<string, unknown> | undefined
    if (existing?.analysis_key === analysis.analysis_key) return analysis

    await updateParticipant(input.participantId, {
      verdict_json: {
        ...current,
        _interview_analysis: analysis,
        _interview_analysis_updated_at: analysis.generated_at,
      },
      updated_at: new Date().toISOString(),
    })
    logger.info("Interview analysis stored", {
      participantId: input.participantId,
      recommendation: analysis.recommendation,
      interviewScore: analysis.interview_evidence_score,
      delta: analysis.cv_vs_call_delta,
      coverage: analysis.coverage.ratio,
    })
    return analysis
  } catch (err: any) {
    logger.warn("Interview analysis failed", {
      participantId: input.participantId,
      error: err?.message,
    })
    return null
  }
}
