/**
 * A short, plain-English summary of a shortlisted candidate for the client
 * (employer portal → profile → Overview, at the top). Generated once when HR
 * shares or updates the candidate and stored on the card, so the portal never
 * waits on an AI call.
 *
 * Grounded: built only from what's already on the client card (role, facts,
 * CV fit, screening call). No contact details, no personal attributes.
 */
import { GoogleGenerativeAI } from "@google/generative-ai"
import type { ClientCard } from "@/lib/client-card"

export type ProfileBrief = {
  /** 2–3 sentences: who they are and how they fit this role. */
  text: string
  /** Up to 3 reasons to consider them. */
  highlights: string[]
  /** Up to 2 neutral topics to ask about in the interview (never phrased as weaknesses). */
  watch: string[]
  /** "cv" when there was no screening call (the summary says so). */
  basis: "call" | "cv"
  generated_at: string
}

const MODEL = process.env.GEMINI_BRIEF_MODEL || process.env.GEMINI_MODEL || "gemini-3.1-flash-lite-preview"
const CONTACT = /(\+?\d[\d\s-]{8,}\d)|([^\s@]+@[^\s@]+\.[^\s@]+)|(https?:\/\/\S+)/
const SENSITIVE = /\b(religio|caste|married|marital|pregnan|age \d|years old|gender|disab|health|diabet)/i
/** Client-facing tone: a summary that reads like a rejection is thrown away (and retried later). */
const NEGATIVE = /\b(retention risk|overqualified|not a (good )?fit|weak|poor|lacks?|lacking|unsuitable|red flag)\b/i

const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").replace(/^[-•*\s]+/, "").trim().slice(0, max)

/** Accept only a well-formed, safe brief (pure, tested). */
export function validateBrief(raw: any, basis: "call" | "cv", now = new Date()): ProfileBrief | null {
  if (!raw || typeof raw !== "object") return null
  const text = clean(raw.text ?? raw.summary, 480)
  if (text.length < 40) return null
  const list = (v: unknown, n: number) => (Array.isArray(v) ? v : []).map((x) => clean(x, 140)).filter((x) => x.length >= 6).slice(0, n)
  const highlights = list(raw.highlights, 3)
  const watch = list(raw.watch ?? raw.watch_outs, 2)
  const all = [text, ...highlights, ...watch].join(" ")
  if (CONTACT.test(all) || SENSITIVE.test(all) || NEGATIVE.test(all)) return null
  return { text, highlights, watch, basis, generated_at: now.toISOString() }
}

/** The facts the model may use, as compact plain text (no contact details). */
export function briefInput(card: ClientCard, jobTitle: string) {
  const h = card.headline
  const lines = [
    `Role being hired for: ${jobTitle}`,
    `Candidate: ${[h.current_role, h.current_company && `at ${h.current_company}`].filter(Boolean).join(" ") || "role not stated"}${h.experience_years != null ? `, ${h.experience_years} years experience` : ""}${h.location ? `, based in ${h.location}` : ""}`,
    card.facts.length ? `Facts: ${card.facts.map((f) => `${f.label}: ${f.value}`).join("; ")}` : "",
    card.resume_fit.score != null ? `CV match score: ${card.resume_fit.score}/100` : "",
    card.resume_fit.summary ? `CV review: ${card.resume_fit.summary}` : "",
    card.resume_fit.pros.length ? `CV strengths: ${card.resume_fit.pros.join("; ")}` : "",
    card.resume_fit.gaps.length ? `CV gaps: ${card.resume_fit.gaps.join("; ")}` : "",
    card.call.available ? `Screening call verdict: ${card.call.verdict || "n/a"}` : "No screening call was done.",
    card.call.summary ? `Call summary: ${card.call.summary}` : "",
    card.call.strengths.length ? `Call strengths: ${card.call.strengths.join("; ")}` : "",
    card.call.concerns.length ? `Call concerns: ${card.call.concerns.join("; ")}` : "",
    card.call.not_confirmed.length ? `Not confirmed on call: ${card.call.not_confirmed.join("; ")}` : "",
    card.skills.length ? `Skills: ${card.skills.slice(0, 15).join(", ")}` : "",
    card.hr_note ? `Recruiter note: ${card.hr_note}` : "",
  ]
  return lines.filter(Boolean).join("\n")
}

const PROMPT = (facts: string, basis: "call" | "cv") => `You write a short candidate summary for a busy hiring manager at a logistics company.
Use ONLY the facts below. Do not invent employers, numbers or skills. If something isn't in the facts, leave it out.

FACTS
${facts}

Write JSON: {"text": string, "highlights": string[], "watch": string[]}
- text: 2 or 3 plain sentences, max 60 words. Sentence 1: who they are (current role, experience). Sentence 2: how they fit this role. ${basis === "cv" ? 'Make clear this is based on their CV, e.g. "Based on the CV, …".' : ""}
- highlights: up to 3 short reasons to consider them (max 12 words each).
- watch: up to 2 neutral topics the hiring manager could ask about in the interview (max 10 words each), phrased as topics, e.g. "Experience with packers and movers clients". Never phrase them as weaknesses, risks or gaps (no "lacks", "risk", "weak", "overqualified", "no experience"). Empty if none.
- The text must never sound like a rejection: GatiHire recommends this candidate. Describe fit positively and factually; if something is unconfirmed, say it can be discussed in the interview.
- Plain, neutral, professional English. No hype words (excellent, perfect, rockstar). No em dashes.
- Never mention phone numbers, emails, links, age, gender, religion, caste, marital status or health.
- Refer to the candidate by role ("They"), not by name.`

/** Generate a brief for one card. Returns null on any failure (the portal then simply doesn't show one). */
export async function generateBrief(card: ClientCard, jobTitle: string, timeoutMs = 15_000): Promise<ProfileBrief | null> {
  const key = process.env.GEMINI_API_KEY
  if (!key) return null
  const basis: "call" | "cv" = card.call.available ? "call" : "cv"
  const model = new GoogleGenerativeAI(key).getGenerativeModel({ model: MODEL, generationConfig: { responseMimeType: "application/json", temperature: 0.2 } })
  const run = async () => {
    const r = await model.generateContent(PROMPT(briefInput(card, jobTitle), basis))
    const t = r.response.text()
    const m = t.match(/\{[\s\S]*\}/)
    return m ? JSON.parse(m[0]) : null
  }
  try {
    const raw = await Promise.race([run(), new Promise<null>((res) => setTimeout(() => res(null), timeoutMs))])
    return validateBrief(raw, basis)
  } catch {
    return null
  }
}
