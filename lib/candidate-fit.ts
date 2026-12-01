// Step 3 — AI CV-vs-JD fit analysis (Gemini).
// Produces a 0-100 fit score plus recruiter-facing pros / misses / interview
// probes. Results are cached in candidate_job_fit per (job, candidate).
// Scores are permanent once generated — never re-generated automatically.
// Only the "force" parameter on getOrAnalyzeFit bypasses the cache.
//
// v2 input contract (this file): the prompt now receives the job description,
// the location fallback, a cleaned/8k resume, and null-safe experience. It also
// returns a per-must-have matrix and a confidence number so the score is
// explainable. Legacy cached rows are left untouched; only rows written by this
// version are refreshed when the prompt changes.

import { GoogleGenerativeAI } from "@google/generative-ai"
import { supabaseAdmin } from "@/lib/supabase"
import { resumeForPrompt } from "@/lib/resume-text"

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "")
const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite-preview"
export const FIT_PROMPT_VERSION = "jd-cv-fit-v2"

export type FitStatus = "met" | "partial" | "not_met" | "unknown"

export interface FitMustHave {
  id: string
  label: string
  status: FitStatus
  weight: number
  evidence_quote?: string | null
  rationale?: string
}

export interface FitResult {
  fit_score: number
  pros: string[]
  misses: string[]
  interview_probes: string[]
  summary: string
  /** v2: per-requirement evidence, used by the CV-vs-interview matrix. */
  must_haves?: FitMustHave[]
  /** v2: how much of the rubric the CV actually addressed (0-100). */
  cv_confidence?: number
  /** v2: provenance for cache invalidation and debugging. */
  prompt_version?: string
  analysis_status?: "complete" | "partial" | "failed"
}

// Jobs can carry a long keyword dump as must-haves (30+ entries); judging a
// human against all of them makes every verdict "risky". Score against the top
// 10 real requirements instead.
const topMustHave = (job: any): string[] =>
  Array.isArray(job?.skills_must_have) ? job.skills_must_have.map(String).filter(Boolean).slice(0, 10) : []

const topGoodToHave = (job: any): string[] =>
  Array.isArray(job?.skills_good_to_have) ? job.skills_good_to_have.map(String).filter(Boolean).slice(0, 10) : []

function formatExperience(candidate: any): string {
  const years = candidate?.total_experience_years
  if (years != null && Number.isFinite(Number(years))) return `${Number(years)} years`
  const raw = candidate?.total_experience
  if (raw == null || String(raw).trim() === "") return "Not specified"
  // "0" / "0 years" is the parser's default when it could not find a number.
  // Treating that as a real zero made 1,411 candidates look like freshers.
  if (/^0(?:\.0+)?\s*(?:years?|yrs?)?$/i.test(String(raw).trim())) return "Not specified"
  return String(raw)
}

export function fallbackFit(candidate: any, job: any): FitResult {
  const skills: string[] = Array.isArray(candidate.technical_skills)
    ? (candidate.technical_skills as string[]).map(String)
    : []

  const mustHave: string[] = topMustHave(job)

  const matched = mustHave.filter((s) => skills.some((k) => k.toLowerCase().includes(s.toLowerCase())))
  const score = mustHave.length === 0 ? 60 : Math.min(95, Math.round((matched.length / mustHave.length) * 90) + 5)

  return {
    fit_score: score,
    pros: matched.length
      ? [`Matches ${matched.length} of ${mustHave.length} must-have skills (${matched.slice(0, 5).join(", ")})`]
      : ["Requires manual review — limited skill overlap detected"],
    misses: mustHave.length > matched.length ? [`Missing ${mustHave.length - matched.length} must-have skill(s)`] : [],
    interview_probes: [
      `Verify hands-on experience with ${mustHave.slice(0, 3).join(", ") || "the core role responsibilities"}`,
      "Confirm availability, notice period and expected salary",
    ],
    summary: `Roughly ${score}/100 fit — ${matched.length}/${mustHave.length} must-have skills matched.`,
    prompt_version: FIT_PROMPT_VERSION,
    analysis_status: "failed",
  }
}

const STATUS_VALUE: Record<FitStatus, number> = {
  met: 1,
  partial: 0.5,
  unknown: 0.5,
  not_met: 0,
}

function normaliseStatus(value: unknown): FitStatus {
  const v = String(value || "").toLowerCase().trim()
  if (v === "met" || v === "partial" || v === "not_met" || v === "unknown") return v
  if (v === "not met" || v === "missing" || v === "no") return "not_met"
  if (v === "yes" || v === "strong") return "met"
  return "unknown"
}

function normaliseMustHaves(raw: unknown): FitMustHave[] {
  if (!Array.isArray(raw)) return []
  return raw
    .slice(0, 10)
    .map((item: any, index: number) => ({
      id: String(item?.id || item?.label || `mh_${index + 1}`)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 48) || `mh_${index + 1}`,
      label: String(item?.label || item?.requirement || "").trim().slice(0, 180),
      status: normaliseStatus(item?.status),
      weight: Math.max(1, Math.min(3, Number(item?.weight) || 2)),
      evidence_quote: item?.evidence_quote ? String(item.evidence_quote).slice(0, 500) : null,
      rationale: item?.rationale ? String(item.rationale).slice(0, 400) : undefined,
    }))
    .filter((item) => item.label)
}

function scoreMustHaves(mustHaves: FitMustHave[]): { score: number; confidence: number } | null {
  if (mustHaves.length === 0) return null
  let weight = 0
  let earned = 0
  let knownWeight = 0
  for (const item of mustHaves) {
    weight += item.weight
    earned += item.weight * STATUS_VALUE[item.status]
    if (item.status !== "unknown") knownWeight += item.weight
  }
  if (weight === 0) return null
  return {
    score: Math.max(0, Math.min(100, Math.round((earned / weight) * 100))),
    confidence: Math.max(0, Math.min(100, Math.round((knownWeight / weight) * 100))),
  }
}

function extractJson(text: string): FitResult | null {
  const block = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidate = block ? block[1] : text
  try {
    const parsed = JSON.parse(candidate)
    if (typeof parsed?.fit_score !== "number") return null
    const mustHaves = normaliseMustHaves(parsed.must_haves)
    const derived = scoreMustHaves(mustHaves)
    return {
      fit_score: derived
        ? derived.score
        : Math.max(0, Math.min(100, Math.round(parsed.fit_score))),
      pros: Array.isArray(parsed.pros) ? parsed.pros.slice(0, 6).map(String) : [],
      misses: Array.isArray(parsed.misses) ? parsed.misses.slice(0, 6).map(String) : [],
      interview_probes: Array.isArray(parsed.interview_probes) ? parsed.interview_probes.slice(0, 6).map(String) : [],
      summary: String(parsed.summary || "").slice(0, 240),
      must_haves: mustHaves.length ? mustHaves : undefined,
      cv_confidence: derived ? derived.confidence : undefined,
      prompt_version: FIT_PROMPT_VERSION,
      analysis_status: mustHaves.length ? "complete" : "partial",
    }
  } catch {
    return null
  }
}

export async function analyzeFit(candidate: any, job: any): Promise<FitResult> {
  if (!process.env.GEMINI_API_KEY) return fallbackFit(candidate, job)

  const mustHave = topMustHave(job)
  const goodToHave = topGoodToHave(job)

  const candidateText = [
    `- Role: ${candidate.current_role || "Not specified"}`,
    `- Company: ${candidate.current_company || "Not specified"}`,
    `- Experience: ${formatExperience(candidate)}`,
    `- Location: ${candidate.location || "Not specified"}`,
    `- Skills: ${(Array.isArray(candidate.technical_skills) ? candidate.technical_skills : []).slice(0, 25).join(", ") || "Not specified"}`,
    `- Resume:\n${resumeForPrompt(candidate.resume_text, {
      maxChars: 8000,
      keywords: [...mustHave, ...goodToHave],
    }) || "Not provided"}`,
  ].join("\n")

  const jobText = [
    `- Title: ${job.title || "Not specified"}`,
    `- Industry: ${job.industry || job.client_name || "Not specified"}`,
    `- Location: ${job.location || job.city || "Not specified"}`,
    `- Experience: ${job.experience_min_years ?? ""}–${job.experience_max_years ?? ""} years`,
    `- Salary: ${job.salary_min || "?"}–${job.salary_max || "?"} ${job.salary_type || "monthly"}`,
    `- Must-have (score against these only): ${mustHave.join(", ") || "Not specified"}`,
    `- Good-to-have: ${goodToHave.join(", ") || "Not specified"}`,
    job.license_type ? `- Licence required: ${job.license_type}` : "",
    job.role_category ? `- Category: ${job.role_category}` : "",
    `- Job description:\n${String(job.description || "").slice(0, 6000) || "Not provided"}`,
  ]
    .filter(Boolean)
    .join("\n")

  const prompt = `You are a senior recruiter scoring a candidate against a job description.

Return ONLY a JSON object (no markdown, no commentary) with exactly:
{
  "fit_score": <integer 0-100>,
  "pros": ["<3-5 strongest matches, concrete>"],
  "misses": ["<0-4 gaps or concerns, concrete>"],
  "interview_probes": ["<2-4 questions the AI interviewer must verify on the call>"],
  "summary": "<one line verdict, max 40 words>",
  "must_haves": [
    {
      "id": "<snake_case>",
      "label": "<the requirement>",
      "status": "met" | "partial" | "not_met" | "unknown",
      "weight": 1 | 2 | 3,
      "evidence_quote": "<verbatim CV text, or null>",
      "rationale": "<one sentence>"
    }
  ]
}

Job:
${jobText}

Candidate:
${candidateText}

Guidance:
- Judge fit against the "Must-have" list above (it is the prioritized top 10), not an exhaustive checklist.
- Also use the job description for responsibilities the skills list does not capture.
- For EACH must-have, return one entry. "met" needs a verbatim CV quote naming scale, ownership, or a concrete result. "unknown" means the CV is silent — never treat silence as "not_met".
- If the CV says "0 years" or omits experience, treat it as unknown, not fresher.
- Pros/misses must be specific to this candidate and job (no placeholders).
- Interview probes must be answerable on a voice call in plain language.`

  const model = genAI.getGenerativeModel({
    model: DEFAULT_GEMINI_MODEL,
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.2,
    },
  })

  try {
    const result = await model.generateContent(prompt)
    const parsed = extractJson(result.response.text())
    if (parsed) return parsed

    // One retry, explicitly asking for schema-valid JSON. The old code fell
    // straight to the heuristic on the first malformed answer.
    const retry = await model.generateContent(
      `${prompt}\n\nYour previous answer was not valid JSON or was missing fit_score. Return the complete JSON object now, with no markdown.`
    )
    const retried = extractJson(retry.response.text())
    if (retried) return retried
    return fallbackFit(candidate, job)
  } catch {
    return fallbackFit(candidate, job)
  }
}

function parseCachedFit(row: { fit_score: number | null; fit_json: unknown; summary: string | null }): FitResult {
  const parsed = (row.fit_json || {}) as FitResult
  return {
    ...parsed,
    fit_score: row.fit_score ?? parsed.fit_score,
    pros: parsed.pros || [],
    misses: parsed.misses || [],
    interview_probes: parsed.interview_probes || [],
    summary: row.summary || parsed.summary || "",
  }
}

export async function getOrAnalyzeFit(
  jobId: string,
  candidateId: string,
  candidate: any,
  job: any,
  force = false
): Promise<FitResult> {
  if (!force) {
    const { data: cached, error: cacheError } = await supabaseAdmin
      .from("candidate_job_fit")
      .select("fit_score, fit_json, summary")
      .eq("job_id", jobId)
      .eq("candidate_id", candidateId)
      .maybeSingle()

    if (cacheError) {
      console.error(`[getOrAnalyzeFit] Cache query error for job=${jobId} candidate=${candidateId}:`, cacheError.message)
    }

    if (cached?.fit_json) {
      const cachedFit = cached.fit_json as FitResult
      // Legacy rows have no prompt_version. Keep serving them to avoid a mass
      // re-generation of 4,000 rows; only refresh rows this version wrote.
      const isVersioned = typeof cachedFit.prompt_version === "string"
      const isStale = isVersioned && cachedFit.prompt_version !== FIT_PROMPT_VERSION
      if (!isStale) {
        console.log(`[getOrAnalyzeFit] Cache hit for job=${jobId} candidate=${candidateId}`)
        return parseCachedFit(cached)
      }
      console.log(`[getOrAnalyzeFit] Cache stale (${cachedFit.prompt_version}) — refreshing job=${jobId} candidate=${candidateId}`)
    }
  }

  console.log(`[getOrAnalyzeFit] Analyzing fit for job=${jobId} candidate=${candidateId} force=${force}`)
  const fit = await analyzeFit(candidate, job)

  // Upsert with retry logic for race conditions
  let attempt = 0
  const maxAttempts = 3
  while (attempt < maxAttempts) {
    attempt++
    try {
      const { error: upsertError } = await supabaseAdmin
        .from("candidate_job_fit")
        .upsert(
          {
            job_id: jobId,
            candidate_id: candidateId,
            fit_score: fit.fit_score,
            fit_json: fit,
            summary: fit.summary,
            analyzed_at: new Date().toISOString(),
          },
          { onConflict: "job_id,candidate_id", ignoreDuplicates: false }
        )

      if (upsertError) {
        // If it's a unique constraint violation (race condition), retry
        if (upsertError.code === "23505" && attempt < maxAttempts) {
          console.warn(`[getOrAnalyzeFit] Race condition detected, retrying (attempt ${attempt + 1}/${maxAttempts})...`)
          await new Promise(r => setTimeout(r, 50 * attempt)) // exponential backoff
          continue
        }
        console.error(`[getOrAnalyzeFit] Upsert FAILED for job=${jobId} candidate=${candidateId}:`, upsertError)
        throw new Error(`Failed to persist fit score: ${upsertError.message}`)
      }

      console.log(`[getOrAnalyzeFit] Upsert SUCCESS for job=${jobId} candidate=${candidateId} score=${fit.fit_score}`)
      return fit
    } catch (err) {
      if (attempt >= maxAttempts) throw err
      // For non-unique-constraint errors, don't retry
      if (err instanceof Error && !err.message.includes("23505")) throw err
      await new Promise(r => setTimeout(r, 50 * attempt))
    }
  }

  throw new Error("Max retries exceeded")
}
