import { GoogleGenerativeAI } from "@google/generative-ai"
import { logger } from "@/lib/logger"
import { resumeForPrompt } from "@/lib/resume-text"
import type { InterviewPlan } from "@/lib/interview-plan"
import type { FitMustHave } from "@/lib/candidate-fit"

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "")
const MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite-preview"
export const ENRICHMENT_PROMPT_VERSION = "transcript-enrichment-v2"

export interface EnrichmentContext {
  /** The plan snapshot used at call time, so the analysis can judge coverage. */
  plan?: InterviewPlan | null
  /** The pre-call CV matrix, so the analysis can compare claims with evidence. */
  fit?: {
    fit_score?: number
    must_haves?: FitMustHave[]
    pros?: string[]
    misses?: string[]
  } | null
  coverage?: Record<string, unknown> | null
}

export interface EnrichedSummary {
  comprehensive_summary: string
  fit_assessment: string
  strengths: string[]
  concerns: string[]
  salary_analysis: {
    current: string
    expected: string
    risk: string
    notes: string
  }
  relocation_assessment: string
  /**
   * What this call did NOT establish. Evidence, not homework: it replaces the
   * old `recommended_next_steps` / `interview_focus_areas` pair, which told HR to
   * verify in the *next* round what this call should have asked. The card shows
   * it as "Not confirmed on this call".
   */
  not_confirmed: string[]
  overall_verdict: "strong_fit" | "good_fit" | "possible_fit" | "not_fit"
  confidence_score: number
  prompt_version?: string
}

function buildCandidateBlock(candidate: any): string {
  return [
    `- Name: ${candidate.name || "Not specified"}`,
    `- Role: ${candidate.current_role || "Not specified"}`,
    `- Company: ${candidate.current_company || "Not specified"}`,
    `- Experience: ${candidate.total_experience || "Not specified"} years`,
    `- Location: ${candidate.location || "Not specified"}`,
    `- Skills: ${(Array.isArray(candidate.technical_skills) ? candidate.technical_skills : []).join(", ") || "Not specified"}`,
    `- Resume:\n${resumeForPrompt(candidate.resume_text, { maxChars: 3000 }) || "Not provided"}`,
  ].join("\n")
}

function buildJobBlock(job: any): string {
  return [
    `- Title: ${job.title || "Not specified"}`,
    `- Company: ${job.client_name || "Not specified"}`,
    `- Location: ${job.location || job.city || "Not specified"}`,
    `- Experience: ${job.experience_min_years ?? "?"}–${job.experience_max_years ?? "?"} years`,
    `- Salary: ${job.salary_min || "?"}–${job.salary_max || "?"} ${job.salary_type || "monthly"}`,
    `- Must-have skills: ${(Array.isArray(job.skills_must_have) ? job.skills_must_have : []).join(", ") || "Not specified"}`,
    `- Good-to-have: ${(Array.isArray(job.skills_good_to_have) ? job.skills_good_to_have : []).join(", ") || "Not specified"}`,
    `- Description: ${String(job.description || "").slice(0, 1500) || "Not provided"}`,
  ].join("\n")
}

function buildPlanBlock(context?: EnrichmentContext): string {
  const plan = context?.plan
  if (!plan?.topics?.length) return "No interview plan was stored for this call."

  return [
    `Planned topics (${plan.topics.length}):`,
    ...plan.topics.map(
      (topic, index) =>
        `${index + 1}. [${topic.id}] ${topic.label}${topic.must_have ? " (must-have)" : ""}
   Ask: ${topic.ask}
   Strong answer: ${topic.strong}
   Weak answer: ${topic.weak}`
    ),
    context?.coverage ? `Coverage: ${JSON.stringify(context.coverage)}` : "",
  ]
    .filter(Boolean)
    .join("\n")
}

function buildFitBlock(context?: EnrichmentContext): string {
  const fit = context?.fit
  if (!fit) return "No pre-call CV fit was stored for this candidate."
  const lines = [`CV fit score: ${fit.fit_score ?? "unknown"}`]
  if (fit.must_haves?.length) {
    lines.push("CV must-have evidence:")
    for (const item of fit.must_haves) {
      lines.push(
        `- ${item.label}: ${item.status}${item.evidence_quote ? ` — "${item.evidence_quote}"` : ""}`
      )
    }
  }
  if (fit.pros?.length) lines.push(`CV pros: ${fit.pros.join("; ")}`)
  if (fit.misses?.length) lines.push(`CV misses: ${fit.misses.join("; ")}`)
  return lines.join("\n")
}

function parseTranscriptForQA(transcript: string): string {
  const lines = transcript.split("\n").filter((l) => l.trim())
  const qa: string[] = []
  for (const line of lines) {
    const assistantMatch = line.match(/^assistant:\s*(.*)$/i)
    const userMatch = line.match(/^user:\s*(.*)$/i)
    if (assistantMatch) {
      qa.push(`AI: ${assistantMatch[1].trim()}`)
    } else if (userMatch) {
      qa.push(`Candidate: ${userMatch[1].trim()}`)
    }
  }
  return qa.join("\n")
}

export async function enrichTranscript(
  transcript: string,
  candidate: any,
  job: any,
  bolnaVerdict: Record<string, unknown> | null,
  context?: EnrichmentContext
): Promise<EnrichedSummary | null> {
  if (!process.env.GEMINI_API_KEY) {
    logger.warn("GEMINI_API_KEY not set, skipping transcript enrichment")
    return null
  }
  if (!transcript || transcript.length < 50) {
    logger.warn("Transcript too short for enrichment")
    return null
  }

  try {
    const model = genAI.getGenerativeModel({
      model: MODEL,
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.2,
      },
    })
    const qaTranscript = parseTranscriptForQA(transcript)
    const candidateBlock = buildCandidateBlock(candidate)
    const jobBlock = buildJobBlock(job)
    const planBlock = buildPlanBlock(context)
    const fitBlock = buildFitBlock(context)

    const verdictBlock = bolnaVerdict
      ? `\nBolna's initial verdict:\n${JSON.stringify(bolnaVerdict, null, 2)}`
      : ""

    const prompt = `You are a senior HR analyst reviewing an AI screening call transcript. Analyze the conversation and candidate profile against the job requirements.

Provide a detailed, actionable assessment.

Return ONLY a JSON object (no markdown, no commentary) with exactly this structure:
{
  "comprehensive_summary": "3-5 sentence summary of the call covering what was discussed, candidate's key responses, and overall impression",
  "fit_assessment": "Detailed paragraph on how well the candidate fits this specific role, referencing specific skills and experience from the transcript",
  "strengths": ["strength 1 backed by transcript evidence", "strength 2", "..."],
  "concerns": ["concern 1 with specific transcript reference", "concern 2", "..."],
  "salary_analysis": {
    "current": "what candidate stated as current salary",
    "expected": "what candidate stated as expected salary",
    "risk": "none/low/medium/high with explanation",
    "notes": "any red flags or observations about salary discussion"
  },
  "relocation_assessment": "Candidate's willingness to relocate/commute, as stated in the call",
  "not_confirmed": ["a qualification, skill or claim the call did not establish", "..."],
  "overall_verdict": "strong_fit/good_fit/possible_fit/not_fit",
  "confidence_score": 0.85
}

RULES:
- Base EVERY claim on what was actually said in the transcript. Do not infer or fabricate.
- Never state a call duration, an exchange count, or a turn count. Those come from the telephony provider, not from the transcript; the app writes them separately. Omit them from comprehensive_summary entirely.
- If the candidate declined to answer something, note it as "declined to share" not a guess. "Declined" requires an explicit refusal in the transcript.
- If a planned topic was never asked, say so as "not asked" in not_confirmed. Do not score it as a candidate weakness.
- If the call was very short (under 90s) or covered fewer than two planned topics, set confidence_score below 0.5 and note that the assessment is provisional.
- Salary and relocation: only report them when the agent asked and the candidate answered. Otherwise leave the field empty; never invent "not disclosed".
- "not_confirmed" is evidence of what the call left open — "no example of rate
  negotiation with a shipping line", "never said how many shipments a month".
  It is NOT a to-do list for another interviewer: never write "next round should
  verify", "ask about", "probe deeper", or a recommendation to advance/reject.
  Empty array if the call covered everything material.
- overall_verdict is a band, not a score: strong_fit / good_fit / possible_fit /
  not_fit. Choose the LOWEST band the evidence supports. Never use fail, pass or
  review.

Interview plan this call was supposed to follow:
${planBlock}

Pre-call CV fit (what the CV claimed — compare, do not repeat):
${fitBlock}

Job:
${jobBlock}

Candidate:
${candidateBlock}

Call Transcript:
${qaTranscript}
${verdictBlock}

JSON:`

    const result = await model.generateContent(prompt)
    const text = result.response.text()

    // Extract JSON from response
    const jsonMatch = text.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      logger.warn("Gemini did not return valid JSON for transcript enrichment")
      return null
    }

    const parsed = JSON.parse(jsonMatch[0]) as EnrichedSummary
    parsed.prompt_version = ENRICHMENT_PROMPT_VERSION
    return parsed
  } catch (err: any) {
    logger.error("Transcript enrichment failed", { error: err.message })
    return null
  }
}
