/**
 * The client card: the ONLY shape of candidate data a client ever receives.
 *
 * Everything shown in the client portal is built here from the screening data
 * HR already has (call summary, interview analysis, résumé fit, pre-call
 * details). Internal material — `_` keys in verdict_json, cost, retries, AI
 * prompts and context, WhatsApp history, CV-vs-call deltas, interview probes —
 * is never copied in, so a portal bug cannot leak it.
 *
 * Pure: no database access. Callers fetch the rows and pass them in.
 */

export const CLIENT_CARD_VERSION = 1

export type ClientVerdict = "strong_fit" | "good_fit" | "possible_fit" | "not_fit"
export type EvidenceStatus = "verified" | "partial" | "contradicted" | "not_answered" | "declined" | "not_asked"

export interface ClientCardFact {
  label: string
  value: string
  source: "application" | "whatsapp" | "call" | "resume" | null
}

export interface ClientCardEvidence {
  label: string
  status: EvidenceStatus
  /** The candidate's own words. Only quotes found in the transcript are kept. */
  quote: string | null
  /** Seconds into the call, when the provider gives timings (often null today). */
  at: number | null
  cv_claim: string | null
  note: string | null
}

export interface ClientCardTranscriptLine {
  speaker: "recruiter" | "candidate"
  text: string
}

export interface ClientCard {
  version: number
  built_at: string
  headline: {
    name: string
    current_role: string | null
    current_company: string | null
    experience_years: number | null
    location: string | null
  }
  contact: { phone: string | null; email: string | null }
  facts: ClientCardFact[]
  hr_note: string | null
  call: {
    /** false when the candidate was never screened by call (résumé-only share). */
    available: boolean
    duration_sec: number | null
    summary: string | null
    fit_assessment: string | null
    strengths: string[]
    concerns: string[]
    not_confirmed: string[]
    verdict: ClientVerdict | null
    confidence: number | null
    evidence: ClientCardEvidence[]
    recording_available: boolean
    transcript: ClientCardTranscriptLine[]
    /** Hidden when the speech-to-text was too unreliable to show. */
    transcript_hidden_reason: string | null
  }
  resume_fit: {
    score: number | null
    summary: string | null
    pros: string[]
    gaps: string[]
    must_haves: Array<{ label: string; status: "met" | "partial" | "not_met" | "unknown"; quote: string | null }>
  }
  skills: string[]
  /** Short summary written by GatiHire's AI from this card (admin lib/profile-brief.ts). */
  brief?: { text: string; highlights: string[]; watch: string[]; basis: "call" | "cv"; generated_at: string }
}

export interface ClientCardInputs {
  candidate: Record<string, any>
  participant?: Record<string, any> | null
  fit?: Record<string, any> | null
  hrNote?: string | null
  recordingArchived?: boolean
  now?: Date
}

// ── helpers ─────────────────────────────────────────────────────────────────

function str(v: unknown): string | null {
  if (v == null) return null
  const s = String(v).trim()
  return s ? s : null
}

function list(v: unknown, max = 8): string[] {
  let arr: unknown[] = []
  if (Array.isArray(v)) arr = v
  else if (typeof v === "string" && v.trim()) {
    try {
      const parsed = JSON.parse(v)
      arr = Array.isArray(parsed) ? parsed : v.split(/[,;\n]/)
    } catch {
      arr = v.split(/[,;\n]/)
    }
  }
  return arr
    .map((x) => (typeof x === "string" ? x : (x as any)?.label || (x as any)?.text || ""))
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, max)
}

/** "2.5 years" / "3 yrs 6 months" → 2.5 / 3.5; "0 years" or text without a number → null (unknown, not a fresher). */
function yearsOf(v: unknown): number | null {
  const t = String(v ?? "").toLowerCase()
  const y = Number((t.match(/(\d+(?:\.\d+)?)\s*(?:years?|yrs?|y\b)/) || [])[1])
  const m = Number((t.match(/(\d+)\s*(?:months?|mos?)/) || [])[1])
  const total = (Number.isFinite(y) ? y : 0) + (Number.isFinite(m) ? m / 12 : 0)
  if (total > 0) return Math.round(total * 10) / 10
  const bare = Number(t.trim())
  return Number.isFinite(bare) && bare > 0 && bare < 60 ? bare : null
}

function num(v: unknown): number | null {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}

function obj(v: unknown): Record<string, any> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, any>
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v)
      return p && typeof p === "object" && !Array.isArray(p) ? p : {}
    } catch {
      return {}
    }
  }
  return {}
}

const VERDICTS: ClientVerdict[] = ["strong_fit", "good_fit", "possible_fit", "not_fit"]
const EVIDENCE_STATUSES: EvidenceStatus[] = ["verified", "partial", "contradicted", "not_answered", "declined", "not_asked"]

// ── transcript cleaning ─────────────────────────────────────────────────────

/**
 * A turn is garbage when the speech-to-text looped (3 Dec: "26ए, 26बी, 26सी…"
 * hundreds of times) or produced a long run of one repeated token.
 */
export function isGarbledTurn(text: string): boolean {
  const t = text.trim()
  if (!t) return true
  const tokens = t.split(/[\s,]+/).filter(Boolean)
  if (tokens.length >= 12) {
    const counts = new Map<string, number>()
    for (const tok of tokens) counts.set(tok, (counts.get(tok) || 0) + 1)
    const distinctRatio = counts.size / tokens.length
    const maxRepeat = Math.max(...counts.values())
    // The 3 Dec loop: tokens shared a prefix ("26ए", "26बी"…) and cycled.
    const prefixed = tokens.filter((x) => /^\d{2}\S{1,3}$/.test(x)).length / tokens.length
    if (prefixed > 0.5 || distinctRatio < 0.2 || maxRepeat / tokens.length > 0.4) return true
  }
  return false
}

/** Strip the looped part of a turn while keeping real words around it. */
function cleanTurnText(text: string): string {
  return text
    .replace(/(?:\b\d{2}\S{1,3}[,\s]+){6,}/g, " … ")
    .replace(/\s{2,}/g, " ")
    .trim()
}

export function cleanTranscript(raw: string | null | undefined): {
  lines: ClientCardTranscriptLine[]
  hiddenReason: string | null
} {
  const lines: ClientCardTranscriptLine[] = []
  let garbled = 0
  let total = 0
  for (const rawLine of String(raw || "").split("\n")) {
    const m = rawLine.match(/^\s*(assistant|agent|ai|user|candidate)\s*:\s*(.*)$/i)
    if (!m) {
      // Continuation of the previous turn.
      const extra = rawLine.trim()
      if (extra && lines.length) lines[lines.length - 1].text += ` ${extra}`
      continue
    }
    const speaker = /^(user|candidate)$/i.test(m[1]) ? "candidate" : "recruiter"
    const text = m[2].trim()
    if (!text) continue
    total++
    if (speaker === "candidate" && isGarbledTurn(text)) {
      garbled++
      const kept = cleanTurnText(text)
      if (kept && kept !== "…" && !isGarbledTurn(kept)) lines.push({ speaker, text: kept })
      continue
    }
    // Merge a candidate's split fragments into one turn so it reads naturally.
    const prev = lines[lines.length - 1]
    if (prev && prev.speaker === speaker && speaker === "candidate") prev.text += ` ${text}`
    else lines.push({ speaker, text })
  }
  const hiddenReason =
    total > 0 && garbled / total > 0.3
      ? "The automatic transcript of this call is unreliable. Listen to the recording instead."
      : null
  return { lines: hiddenReason ? [] : lines, hiddenReason }
}

// ── builder ─────────────────────────────────────────────────────────────────

function factsFrom(candidate: Record<string, any>, participant: Record<string, any> | null): ClientCardFact[] {
  const info = obj(participant?.info_data)
  const sources = obj(participant?.info_sources)
  const src = (key: string): ClientCardFact["source"] => {
    const s = String(sources[key] || "")
    return s === "application" || s === "whatsapp" || s === "resume" || s === "call" ? s : null
  }
  const out: ClientCardFact[] = []
  const push = (label: string, key: string, fallback: unknown, fmt?: (v: string) => string) => {
    const v = str(info[key]) ?? str(fallback)
    if (!v) return
    out.push({ label, value: fmt ? fmt(v) : v, source: info[key] != null ? src(key) : "resume" })
  }
  push("Current CTC", "current_ctc", candidate.current_ctc)
  push("Expected CTC", "expected_ctc", candidate.expected_ctc)
  push("Notice period", "notice_period", candidate.notice_period)
  push("Willing to relocate", "willing_to_relocate", candidate.willing_to_relocate, (v) =>
    /^(true|yes|y)$/i.test(v) ? "Yes" : /^(false|no|n)$/i.test(v) ? "No" : v
  )
  push("Reason for change", "reason_for_switching", candidate.reason_for_switching)
  return out
}

function evidenceFrom(participant: Record<string, any> | null, transcriptText: string): ClientCardEvidence[] {
  const analysis = obj(obj(participant?.verdict_json)._interview_analysis)
  const items = Array.isArray(analysis.evidence) ? analysis.evidence : []
  const lowerTranscript = transcriptText.toLowerCase()
  return items
    .map((e: any): ClientCardEvidence | null => {
      const label = str(e?.label)
      if (!label) return null
      const status: EvidenceStatus = EVIDENCE_STATUSES.includes(e?.status) ? e.status : "not_answered"
      let quote = str(e?.answer_quote)
      // Keep only quotes that really appear in the transcript, and never a
      // garbled loop.
      if (quote && (!lowerTranscript.includes(quote.toLowerCase().slice(0, 40)) || isGarbledTurn(quote))) quote = null
      return {
        label,
        status,
        quote,
        at: Number.isFinite(Number(e?.answer_timestamp)) && e?.answer_timestamp != null ? Number(e.answer_timestamp) : null,
        cv_claim: str(e?.cv_claim),
        note: str(e?.rationale),
      }
    })
    .filter((x: ClientCardEvidence | null): x is ClientCardEvidence => !!x)
    .slice(0, 8)
}

export function buildClientCard(input: ClientCardInputs): ClientCard {
  const c = input.candidate || {}
  const p = input.participant || null
  const fitRow = input.fit || null
  const fitJson = obj(fitRow?.fit_json)
  const enriched = obj(p?.enriched_summary)
  const verdictJson = obj(p?.verdict_json)

  const transcriptRaw = str(p?.transcript_raw) || ""
  const { lines, hiddenReason } = cleanTranscript(transcriptRaw)
  const callAvailable = !!p && (!!transcriptRaw || !!str(enriched.comprehensive_summary)) && p.call_is_partial !== true

  const verdictRaw = str(enriched.overall_verdict) || str(verdictJson.overall_verdict)
  const verdict = verdictRaw && VERDICTS.includes(verdictRaw as ClientVerdict) ? (verdictRaw as ClientVerdict) : null

  return {
    version: CLIENT_CARD_VERSION,
    built_at: (input.now || new Date()).toISOString(),
    headline: {
      name: str(c.name) || "Candidate",
      current_role: str(c.current_role),
      current_company: str(c.current_company),
      experience_years: num(c.total_experience_years) ?? yearsOf(c.total_experience),
      location: str(c.location) || str(c.current_city),
    },
    contact: { phone: str(c.phone), email: str(c.email) },
    facts: factsFrom(c, p),
    hr_note: str(input.hrNote),
    call: {
      available: callAvailable,
      duration_sec: callAvailable ? num(p?.call_duration_seconds) : null,
      summary: callAvailable ? str(enriched.comprehensive_summary) || str(verdictJson.verdict_explanation) : null,
      fit_assessment: callAvailable ? str(enriched.fit_assessment) : null,
      strengths: callAvailable ? list(enriched.strengths ?? verdictJson.pluses, 6) : [],
      concerns: callAvailable ? list(enriched.concerns ?? verdictJson.minuses, 6) : [],
      not_confirmed: callAvailable ? list(enriched.not_confirmed, 6) : [],
      verdict: callAvailable ? verdict : null,
      confidence: callAvailable && Number.isFinite(Number(enriched.confidence_score)) ? Number(enriched.confidence_score) : null,
      evidence: callAvailable ? evidenceFrom(p, transcriptRaw) : [],
      recording_available: callAvailable && (input.recordingArchived === true || !!str(p?.recording_url)),
      transcript: callAvailable ? lines : [],
      transcript_hidden_reason: callAvailable ? hiddenReason : null,
    },
    resume_fit: {
      score: num(fitRow?.fit_score) ?? num(fitJson.fit_score),
      summary: str(fitRow?.summary) || str(fitJson.summary),
      pros: list(fitJson.pros, 5),
      gaps: list(fitJson.misses, 5),
      must_haves: (Array.isArray(fitJson.must_haves) ? fitJson.must_haves : [])
        .map((m: any) => ({
          label: str(m?.label) || "",
          status: (["met", "partial", "not_met", "unknown"].includes(m?.status) ? m.status : "unknown") as
            "met" | "partial" | "not_met" | "unknown",
          quote: str(m?.evidence_quote),
        }))
        .filter((m: { label: string }) => m.label)
        .slice(0, 8),
    },
    skills: list(c.technical_skills, 12),
  }
}
