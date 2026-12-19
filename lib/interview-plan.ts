import { GoogleGenerativeAI } from "@google/generative-ai"
import { logger } from "@/lib/logger"
import { SCREENING_HARD_CAP_SECONDS } from "@/lib/call-scoring"
import { resumeForPrompt } from "@/lib/resume-text"
import type { JobContext, CandidateContext } from "@/lib/jd-questions"

/**
 * The interview plan is what the voice agent actually screens with.
 *
 * It exists because the old payload was a flat list of five strings: the agent
 * had one follow-up per call and no idea what a *good* answer sounds like, so
 * every call ended at ~2.5 minutes with ~11 one-line answers. A topic carries
 * the ask, the digs, and the judgement criteria together, which is the only
 * shape that lets the agent dig and lets the scorer cite evidence.
 *
 * Stored as JSON in call_payload_json._interview_plan, rendered to prose for
 * Bolna. See docs/ai-call-quality-plan.md §4.
 */

/**
 * v3 — the plan is generated from the full job description, not just the skills
 * list, and carries its prompt/model provenance. v2 added evidence asks,
 * bilingual wording, fresher mode and an `if_no_experience` bridge. v1 plans
 * asked process questions ("rate kaise negotiate kiya?") and assumed ownership
 * the candidate may not have had; queued plans older than this version are
 * regenerated before dialling.
 */
export const PLAN_VERSION = 3
export const TARGET_SECONDS = 300
export const HARD_CAP_SECONDS = SCREENING_HARD_CAP_SECONDS
/**
 * Two digs, not three. Three topics x (1 ask + 3 digs) is twelve questions, which
 * at ~33s an exchange is 6.6 minutes — the plan promised five and could not
 * deliver it. 3 x (1 + 2) = 9 questions is about five minutes.
 */
export const MAX_DIGS_PER_TOPIC = 3
export const MAX_ASK_WORDS = 15
export const MAX_DIG_WORDS = 14
export const MAX_DEALBREAKER_WORDS = 12
export const MAX_BRIDGE_WORDS = 12
const DEFAULT_BRIDGE = "Theek hai — sabse milta-julta kaun sa kaam kiya hai?"
const DEFAULT_BRIDGE_EN = "That's fine — which closest piece of work have you done?"

const MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite-preview"
export const PLAN_PROMPT_VERSION = "interview-plan-v4"

export interface InterviewPlanDig {
  key: string
  /** Hinglish wording, Latin script. */
  prompt: string
  /** Natural English wording of the same dig. */
  prompt_en?: string
}

export interface InterviewPlanTopic {
  id: string
  label: string
  source: "jd_must_have" | "resume_claim" | "manual"
  must_have: boolean
  order: number
  /** Hinglish wording, Latin script. */
  ask: string
  /** Natural English wording of the same ask. */
  ask_en?: string
  digs: InterviewPlanDig[]
  strong: string
  weak: string
  resume_hook: string | null
  /**
   * What to ask when the candidate says they have not done this work. Without
   * it the agent jumped to the next topic and the call became a checklist —
   * exactly what happened when an air-cargo intern was asked about FCL/LCL.
   */
  if_no_experience?: string
  if_no_experience_en?: string
}

export interface InterviewPlanDealbreaker {
  id: string
  label: string
  type: "confirm"
  confirm: string
  if_missing: "close_politely" | "flag"
  mandatory: boolean
}

export interface InterviewPlan {
  version: number
  job_id: string
  generated_at: string
  language: "hinglish" | "english" | "bilingual"
  /** v3 provenance. Optional so old stored plans still parse. */
  prompt_version?: string
  model?: string
  source?: "gemini" | "gemini_retry" | "admin" | "template" | "failed"
  job_context_hash?: string
  call_shape: {
    target_seconds: number
    hard_cap_seconds: number
    topics: number
    max_digs_per_topic: number
  }
  topics: InterviewPlanTopic[]
  /** Asked only when the candidate is strong, to extend the call to 7–8 min.
   *  Kept out of `topics` so coverage and scoring never count it as missed. */
  stretch?: InterviewPlanTopic | null
  dealbreakers: InterviewPlanDealbreaker[]
}

export interface PlanValidationContext {
  /** Client / company names that must never appear inside a question. */
  clientNames?: (string | null | undefined)[]
  /** Resume + JD text. Acronyms are only allowed when they appear here. */
  allowedText?: string
  jobTitle?: string
}

function words(text: string): string[] {
  return String(text || "").trim().split(/\s+/).filter(Boolean)
}

function wordCount(text: string): number {
  return words(text).length
}

function slug(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "topic"
}

/** Acronyms the client asked us to keep out unless the candidate's own paperwork uses them. */
const ACRONYMS = [
  "GRIR", "P2P", "FEFO", "WMS", "TMS", "SAP", "3PL", "CLRA", "ECR", "ESIC",
  "ESI", "PF", "HRIS", "ATS", "MIS", "SQL", "ERP", "SKU", "OTIF", "TAT",
  "FIFO", "GRN", "B2B", "B2C", "KRA", "KPI",
]

/**
 * Closed / leading / already-answered shapes. The generator prompt asks for open
 * questions; this is the guarantee. A phone screener that opens with
 * "kya aapne kabhi" gets a one-word answer and the call is over.
 */
const BANNED_ASK: { re: RegExp; label: string; process?: boolean }[] = [
  { re: /kya aapne kabhi/i, label: "closed past-experience question" },
  { re: /\bkya aap\b/i, label: "closed yes/no question" },
  { re: /comfortable (hain|ho|hai)/i, label: "comfort question" },
  { re: /idea hai/i, label: "idea/opinion question" },
  { re: /(kab tak join|kab join|joining (date|time)|join kar sakte|notice period)/i, label: "joining / notice question" },
  { re: /(\bctc\b|salary|package|compensation)/i, label: "salary question" },
  { re: /(kitne saal|years of experience|total experience)/i, label: "experience question" },
  { re: /(\bcity\b|relocat|kahan reh)/i, label: "location / relocation question" },
  { re: /(switching ka reason|kyun (badal|leave|chhod)|job (change|badal))/i, label: "reason-for-switching question" },
  { re: /kar sakte hain\s*\??$/i, label: "capability question" },
  { re: /\b(hamare|humare)\b/i, label: "company claim inside the question" },
  // A process question produces a narrated walkthrough, not evidence of work.
  // "Rate kaise negotiate kiya?" was answered with a generic comparison story
  // that named no shipment, carrier, volume or result. Ask for the instance.
  { re: /\bkaise\b/i, label: "process question (kaise) — ask for a real instance instead", process: true },
  { re: /\bhow (did|do|would|will) (you|your)\b/i, label: "process question (how did you) — ask for a real instance instead", process: true },
]

/**
 * Every ask must point at one real thing the candidate can name: a shipment,
 * client, order, task, ticket, project, or a specific past instance. Without an
 * anchor the model writes a topic essay ("FCL aur LCL ka antar bataiye") and the
 * candidate answers with theory or "aisa hi hota hai".
 */
const EVIDENCE_ANCHOR =
  /(\bkis\b|\bkisi\b|\bkaun|\bkitn|\bexample\b|\bmisal\b|\bek baar\b|\bpichl|\blast\b|\brecent\b|\binternship\b|\btraining\b|\bus\s+(shipment|client|case|order|vendor|project|role|task|ticket|invoice|deal)\b|\bkaun sa\b|\bwhich\b|\bwhat\b|\bspecific\b|\binstance\b|\bone\b|\ba real\b|\btell me about (a|one|the|your)\b|\bhow (many|much|long|big)\b|\bdescribe (a|one|the)\b)/i

const ENGLISH_CLOSED_ASK =
  /^\s*(do|does|did|have|has|are|is|can|could|would|will|were|was)\s+(you|your)\b/i

function hasAcronymOutsideContext(text: string, allowedText: string): string | null {
  const upper = text.toUpperCase()
  const allowed = allowedText.toUpperCase()
  for (const acronym of ACRONYMS) {
    const re = new RegExp(`(^|[^A-Z0-9])${acronym}($|[^A-Z0-9])`, "i")
    if (!re.test(upper)) continue
    if (!allowed.includes(acronym)) return acronym
  }
  return null
}

function mentionsName(text: string, names: (string | null | undefined)[]): string | null {
  const haystack = text.toLowerCase()
  for (const raw of names) {
    const name = String(raw || "").trim()
    if (name.length < 4) continue
    if (haystack.includes(name.toLowerCase())) return name
  }
  return null
}

/**
 * Everything wrong with a single spoken question. Shared by the plan validator
 * and by the bridge that reuses old queued questions, so both apply exactly the
 * same rules — a row queued before the plan existed cannot smuggle a banned
 * question past the new prompt.
 */
function checkAsk(
  ask: string,
  clientNames: (string | null | undefined)[],
  allowedText: string,
  maxWords = MAX_ASK_WORDS,
  lang: "hinglish" | "english" = "hinglish",
  opts: { requireAnchor?: boolean; allowProcess?: boolean } = {}
): string[] {
  const errors: string[] = []
  if (wordCount(ask) > maxWords) {
    errors.push(`ask too long (${wordCount(ask)} words): ${ask}`)
  }
  if ((ask.match(/\?/g) || []).length > 1) {
    errors.push(`stacked question (more than one "?"): ${ask}`)
  }
  // Only a topic's opening ask needs its own anchor. A dig or bridge follows the
  // candidate's answer and points back at it ("that repair", "us issue"); on
  // 1–2 Dec requiring an anchor there rejected every Gemini plan and every call
  // ran on the template.
  if (opts.requireAnchor !== false && !EVIDENCE_ANCHOR.test(ask)) {
    errors.push(`ask names no real instance (which/last/one shipment, client, task): ${ask}`)
  }
  if (lang === "english") {
    if (ENGLISH_CLOSED_ASK.test(ask)) {
      errors.push(`closed yes/no question in English: ${ask}`)
    }
  } else {
  // "Aapne dispatch kaise plan kiya aur kitni gaadiyan thi?" has one "?" but two
  // asks, so the model would answer whichever half it heard. Counting marks is
  // not enough: require two DIFFERENT interrogatives joined by "aur". Distinct,
  // because "kya kya tasks kiye" is one ask (the reduplication is idiomatic), and
  // "dispatch aur tracking kaise manage ki?" is one ask with two objects.
  const interrogatives = new Set(
    (ask.match(/(kaise|kaun|kaunsa|kaunsi|kaunse|kab|kahan|kahaan|kyun|kyu|kitna|kitni|kitne|kya)\b/gi) || [])
      .map((w) => w.toLowerCase())
  )
  if (/\baur\b/i.test(ask) && interrogatives.size >= 2) {
    errors.push(`stacked question (two asks joined by "aur"): ${ask}`)
  }
  // "Kya kiya aapne Tally ERP.9 ka use karke financial reports generate karne ke
  // liye?" is answerable with "haan" and was answered "हां जी हां जी हां जी" on a
  // live call. A question that opens with "Kya" and carries no other
  // interrogative is a closed shape, even when it looks long.
  const hasOtherInterrogative = /(kaise|kaun|kaunsa|kaunsi|kaunse|kab|kahan|kahaan|kyun|kyu|kitna|kitni|kitne)\b/i.test(ask)
  if (/^\s*kya\b/i.test(ask) && !hasOtherInterrogative) {
    errors.push(`yes/no question (opens with "Kya", no other interrogative): ${ask}`)
  }
  }
  // The voice is Hinglish in Latin script. A stray Devanagari word (Gemini does
  // this) changes pronunciation for the TTS voice and reads as broken on screen.
  if (/[\u0900-\u097F]/.test(ask)) {
    errors.push(`non-Latin script (Devanagari) in question: ${ask}`)
  }
  for (const rule of BANNED_ASK) {
    // A follow-up comes after the candidate has named a real instance, so
    // "How did you handle that delay?" asks about THEIR case, not a theory
    // walkthrough. 19 Dec report: with only "which / how many" follow-ups,
    // 27% of questions were recall checks and 35% of answers were 3 words.
    if (opts.allowProcess && rule.process) continue
    if (rule.re.test(ask)) errors.push(`banned ${rule.label}: ${ask}`)
  }
  // A procedure question ("export quotation se final shipment tak ka process
  // step-by-step bataiye") invites a narrated walkthrough. It fills the call and
  // produces no evidence of skill — the candidate reads out a process, not their
  // own work. Ask for an instance instead.
  if (/\b(step[-\s]?by[-\s]?step|end[-\s]to[-\s]end|pura\s+process|poora\s+process|process\s+bataiye)\b/i.test(ask)) {
    errors.push(`procedure ask, not an evidence ask: ${ask}`)
  }
  const leakedName = mentionsName(ask, clientNames)
  if (leakedName) errors.push(`client name "${leakedName}" inside question: ${ask}`)
  const leakedAcronym = hasAcronymOutsideContext(ask, allowedText)
  if (leakedAcronym) errors.push(`acronym ${leakedAcronym} not in resume/JD: ${ask}`)
  return errors
}

/**
 * Reject-and-retry rather than silently repairing: a question that broke a rule
 * should be rewritten, not patched, otherwise the retry prompt has nothing to
 * learn from.
 */
export function validateInterviewPlan(
  plan: InterviewPlan,
  ctx: PlanValidationContext = {}
): { ok: boolean; errors: string[]; warnings: string[]; plan: InterviewPlan } {
  const errors: string[] = []
  const clientNames = [...(ctx.clientNames || []), "Truckinzy", "GatiHire"]
  const allowedText = ctx.allowedText || ""

  const rawTopics = Array.isArray(plan.topics) ? plan.topics.slice(0, 3) : []
  if (rawTopics.length < 2) {
    errors.push(`plan needs at least 2 topics, got ${rawTopics.length}`)
  }

  const seenIds = new Set<string>()
  const topics: InterviewPlanTopic[] = []

  // Salvage, do not discard. One over-long dig used to reject the whole plan,
  // and two rejections in a row dropped the call onto the generic template
  // ("Which shipment or client did you use HR Operations for?"). Now:
  //  - a bad dig or bridge is dropped / replaced and recorded as a warning;
  //  - a topic whose own ask breaks a rule is dropped;
  //  - the plan only fails when fewer than 2 good topics survive.
  const warnings: string[] = []
  const DIG_OPTS = { requireAnchor: false, allowProcess: true }
  let stretch: InterviewPlanTopic | null = null
  const toCheck: { raw: any; isStretch: boolean }[] = [
    ...rawTopics.map((raw) => ({ raw, isStretch: false })),
    ...(plan.stretch ? [{ raw: plan.stretch as any, isStretch: true }] : []),
  ]
  for (const { raw, isStretch } of toCheck) {
    const ask = String(raw?.ask || "").trim()
    const askEn = String(raw?.ask_en || "").trim()
    const label = String(raw?.label || "").trim()
    if (!ask) {
      warnings.push("topic dropped: no ask")
      continue
    }
    const askErrors = [
      ...checkAsk(ask, clientNames, allowedText),
      // The call starts in English. A plan with only Hinglish wording is why an
      // English-speaking candidate heard "Achha, shukriya" after saying "yes".
      ...(askEn
        ? checkAsk(askEn, clientNames, allowedText, MAX_ASK_WORDS, "english")
        : [`topic has no English ask: ${label || ask}`]),
    ]
    if (askErrors.length) {
      warnings.push(`${isStretch ? "stretch" : "topic"} dropped (${label || ask}): ${askErrors.join("; ")}`)
      if (!isStretch) errors.push(...askErrors)
      continue
    }

    const digs: InterviewPlanDig[] = []
    for (const d of Array.isArray(raw.digs) ? raw.digs : []) {
      const dig = {
        key: slug(String(d?.key || "dig")),
        prompt: String(d?.prompt || "").trim(),
        prompt_en: String(d?.prompt_en || "").trim() || undefined,
      }
      if (!dig.prompt) continue
      // A dig is spoken on its own turn, so it passes the same shape rules as
      // an ask (one question, open, no client name, no procedure ask) — except
      // the instance anchor, because it refers back to the answer just given.
      const digErrors = [
        ...checkAsk(dig.prompt, clientNames, allowedText, MAX_DIG_WORDS, "hinglish", DIG_OPTS),
        ...(dig.prompt_en
          ? checkAsk(dig.prompt_en, clientNames, allowedText, MAX_DIG_WORDS, "english", DIG_OPTS)
          : [`dig has no English wording: ${dig.prompt}`]),
      ]
      if (digErrors.length) {
        warnings.push(`dig dropped: ${digErrors.join("; ")}`)
        continue
      }
      digs.push(dig)
      if (digs.length >= MAX_DIGS_PER_TOPIC) break
    }
    // Every topic keeps at least the universal follow-ups, so the agent always
    // has something to probe a thin answer with.
    for (const fallback of COMMON_DIGS) {
      if (digs.length >= 2) break
      if (!digs.some((d) => d.key === fallback.key)) digs.push(fallback)
    }

    // Every topic needs a bridge for "I have not done this". Without it the
    // agent abandoned the topic and the call became a three-question checklist.
    let bridge = String(raw?.if_no_experience || "").trim()
    let bridgeEn = String(raw?.if_no_experience_en || "").trim()
    const bridgeErrors = [
      ...(bridge ? checkAsk(bridge, clientNames, allowedText, MAX_BRIDGE_WORDS, "hinglish", DIG_OPTS) : ["missing"]),
      ...(bridgeEn
        ? checkAsk(bridgeEn, clientNames, allowedText, MAX_BRIDGE_WORDS, "english", DIG_OPTS)
        : ["missing"]),
    ]
    if (bridgeErrors.length) {
      warnings.push(`bridge replaced (${label || ask}): ${bridgeErrors.join("; ")}`)
      bridge = DEFAULT_BRIDGE
      bridgeEn = DEFAULT_BRIDGE_EN
    }

    const strong = String(raw?.strong || "").trim() || "Names a real instance, a number, and their own action"
    const weak = String(raw?.weak || "").trim() || "Only theory or 'the team did it', no instance"

    let id = slug(String(raw?.id || label || ask))
    if (seenIds.has(id)) id = `${id}_${topics.length + 1}`
    seenIds.add(id)

    const built: InterviewPlanTopic = {
      id,
      label: label || ask,
      source:
        raw?.source === "resume_claim" || raw?.source === "manual" ? raw.source : "jd_must_have",
      must_have: isStretch ? false : raw?.must_have !== false,
      order: Number(raw?.order) || topics.length + 1,
      ask,
      ask_en: askEn || undefined,
      digs,
      strong,
      weak,
      resume_hook: raw?.resume_hook ? String(raw.resume_hook) : null,
      if_no_experience: bridge || undefined,
      if_no_experience_en: bridgeEn || undefined,
    }
    if (isStretch) stretch = built
    else topics.push(built)
  }

  // Easy to hard: the resume-claim test always goes last, never first.
  topics.sort((a, b) => {
    if (a.source === "resume_claim" && b.source !== "resume_claim") return 1
    if (b.source === "resume_claim" && a.source !== "resume_claim") return -1
    return a.order - b.order
  })
  topics.forEach((t, i) => (t.order = i + 1))

  const dealbreakers: InterviewPlanDealbreaker[] = []
  for (const raw of Array.isArray(plan.dealbreakers) ? plan.dealbreakers.slice(0, 3) : []) {
    const confirm = String(raw?.confirm || "").trim()
    if (!confirm) continue
    // Gemini copied the prompt's "HMV licence" example into an HR Manager plan
    // (2 Dec). A dealbreaker must come from the job: at least one of its
    // content words has to appear in the JD/skills text.
    const dbWords = `${raw?.label || ""} ${confirm}`
      .toLowerCase()
      .replace(/licen[cs]e/g, "licen")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !/^(aapke|paas|hai|have|you|your|the|valid|kya|with|na)$/.test(w))
    const jobText = allowedText.toLowerCase().replace(/licen[cs]e/g, "licen")
    if (jobText && !dbWords.some((w) => jobText.includes(w))) {
      warnings.push(`dealbreaker dropped (not in JD): ${confirm}`)
      continue
    }
    if (wordCount(confirm) > MAX_DEALBREAKER_WORDS) {
      errors.push(`dealbreaker confirm too long: ${confirm}`)
    }
    if (/(kyun|why)\b/i.test(confirm)) {
      errors.push(`dealbreaker must not ask why: ${confirm}`)
    }
    dealbreakers.push({
      id: slug(String(raw?.id || raw?.label || confirm)),
      label: String(raw?.label || confirm).trim(),
      type: "confirm",
      confirm,
      if_missing: raw?.if_missing === "flag" ? "flag" : "close_politely",
      mandatory: raw?.mandatory !== false,
    })
  }

  if (topics.length < 2) errors.push(`only ${topics.length} usable topic(s) after validation`)
  // Plan-level rule breaks (dealbreakers, too few topics) still fail; topic-level
  // ones were already handled above by dropping the offending item.
  const blocking = topics.length < 2 ? errors : errors.filter((e) => /^dealbreaker|^plan needs|usable topic/.test(e))
  return {
    ok: blocking.length === 0 && topics.length >= 2,
    errors: blocking,
    warnings,
    plan: {
      ...plan,
      topics,
      stretch,
      dealbreakers,
      call_shape: {
        target_seconds: TARGET_SECONDS,
        hard_cap_seconds: HARD_CAP_SECONDS,
        topics: topics.length,
        max_digs_per_topic: MAX_DIGS_PER_TOPIC,
      },
    },
  }
}

// ── Template plan (deterministic, no network) ────────────────────────────────

function short(text: string, maxWords = 5): string {
  return String(text || "")
    .replace(/\s*\(.*?\)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, maxWords)
    .join(" ")
}

/** A JD bullet starts with an action verb ("Handle …", "Obtain …"); a spoken
 *  topic needs the object of that verb, not the verb. */
const LEADING_ACTION =
  /^(handle|handling|manage|managing|prepare|preparing|maintain|maintaining|coordinate|coordinating|obtain|obtaining|negotiate|negotiating|ensure|ensuring|support|supporting|oversee|overseeing|process|processing|monitor|monitoring|create|creating|develop|developing|execute|executing|plan|planning|track|tracking|check|checking|submit|submitting|verify|verifying|update|updating|arrange|arranging|follow|following|assist|assisting|responsible for)\b\s*/i

function responsibilityPhrase(text: string, maxWords: number): string {
  const cleaned = String(text || "")
    .replace(/\.$/, "")
    .replace(LEADING_ACTION, "")
    .trim()
  return short(cleaned, maxWords)
}

function isManagerRole(job: JobContext): boolean {
  const hay = `${job.title || ""} ${job.role_category || ""}`.toLowerCase()
  return /(manager|head|lead|supervisor|incharge|in-charge|director|avp|vp|chief)/.test(hay)
}

/** A number from the resume is the one claim worth testing in a first call. */
export function findResumeClaims(resumeText?: string | null): string[] {
  if (!resumeText) return []
  const text = String(resumeText).replace(/\s+/g, " ")
  const units =
    "drivers|vehicles|trucks|people|employees|team members|staff|skus|orders|shipments|branches|stores|clients|vendors|members"
  const re = new RegExp(`(\\d[\\d,]{0,5})\\s*\\+?\\s*(${units})`, "gi")
  const found: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const claim = `${match[1]} ${match[2].toLowerCase()}`
    if (!found.includes(claim)) found.push(claim)
  }
  return found
}

export function findResumeClaim(resumeText?: string | null): string | null {
  return findResumeClaims(resumeText)[0] ?? null
}

/** A `jobs` row the way PostgREST returns it — `description` holds the JD text. */
export type JobRowLike = Partial<JobContext> & {
  id?: string
  description?: string | null
}

const JD_HEADINGS =
  /^(key responsibilities|responsibilities|roles? (and|&) responsibilities|requirements|qualifications|desired|skills|about|job description|position|department|industry|budget|location|salary|benefits|why join|company|candidate profile)\b/i

/**
 * Pull the responsibility sentences out of a free-form JD.
 *
 * Why this exists: `jobs.key_responsibilities` and `jobs.daily_work_summary` were
 * dropped in `supabase/migrations/trim_job_fields.sql` (Feb), but the call
 * placement query still asked for them. PostgREST answers 42703, and the caller
 * reads any error as "participant not found" — so every retry and every inbound
 * callback silently stopped placing. The JD text is still in `jobs.description`,
 * so the plan generator reads it from there instead of from a column that no
 * longer exists.
 */
export function responsibilitiesFromDescription(description: string): string[] {
  return String(description || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s•·‣▪◦*\-–—]+/, "").trim())
    .filter((line) => {
      if (line.length < 20 || line.length > 160) return false
      if (JD_HEADINGS.test(line)) return false
      if (line.endsWith(":")) return false
      // "Position: Sea Export Pricing Executive" — a field, not a responsibility.
      if (line.slice(0, 30).includes(":")) return false
      if (/^[A-Z\s&/]+$/.test(line)) return false
      return /^[A-Za-z]/.test(line)
    })
    .filter((line, i, all) => all.indexOf(line) === i)
    .slice(0, 6)
}

/**
 * Normalise a `jobs` row into the shape the plan generator expects, filling the
 * dropped columns from the JD text when the row still carries them.
 */
export function jobContextFromRow(row: JobRowLike | null | undefined): JobContext {
  if (!row) return { id: "" }
  const context = { ...row } as JobContext & { description?: string | null }
  if (!context.key_responsibilities?.length) {
    const parsed = responsibilitiesFromDescription(String(row.description || ""))
    if (parsed.length) context.key_responsibilities = parsed
  }
  return context
}

/**
 * The domains we can tell apart cheaply, used only to decide whether a candidate
 * is crossing into a different kind of work.
 *
 * The first place this mattered: a procurement executive screened for a sea
 * export *pricing* desk. The call asked three pricing questions, the enrichment
 * then told HR "the next interviewer should verify he can move from procurement
 * to pricing" — a question the call should have asked. See docs §7.2.
 */
const ROLE_DOMAINS: Array<{ key: string; label: string; re: RegExp }> = [
  { key: "procurement", label: "procurement / purchasing", re: /procurement|purchasing|sourcing|vendor development|buyer|supplier management/i },
  { key: "pricing", label: "freight pricing / quotations", re: /pricing|quotation|quote|rate sheet|freight rate|ocean freight|rate negotiation/i },
  { key: "import", label: "import / customs clearance", re: /\bimport\b|customs|icegate|bill of entry/i },
  { key: "export", label: "export documentation", re: /\bexport\b|shipping bill|bill of lading/i },
  { key: "sales", label: "sales / business development", re: /\bsales\b|business development|client acquisition|key account/i },
  { key: "warehouse", label: "warehouse / inventory", re: /warehouse|inventory|\bstores?\b|\bstock\b|3pl|fulfil/i },
  { key: "transport", label: "transport / fleet", re: /\bfleet\b|transport|\bdrivers?\b|\bvehicles?\b|\btrucks?\b|dispatch/i },
  { key: "accounting", label: "accounts / finance", re: /accounts\b|payable|receivable|\bgst\b|\btds\b|tally|ledger/i },
  { key: "hr", label: "HR / recruitment", re: /recruit|\bhr\b|payroll|talent/i },
  { key: "tracking", label: "tracking / MIS", re: /tracking|\bmis\b|\bgps\b|telematics|dashboard/i },
]

function domainsIn(text: string): string[] {
  const hay = String(text || "")
  return ROLE_DOMAINS.filter((d) => d.re.test(hay)).map((d) => d.key)
}

function domainLabel(key: string): string {
  return ROLE_DOMAINS.find((d) => d.key === key)?.label ?? key
}

/**
 * Non-null when the candidate's own work and the role's work share no domain —
 * i.e. the candidate is switching lanes, which is exactly what a screening call
 * must test rather than defer to the next interviewer.
 */
export function detectRoleShift(
  job: JobContext,
  candidate?: CandidateContext | null
): { from: string; to: string } | null {
  // Title and must-haves only. Responsibilities are full of counterparties —
  // "share quotations with sales and operations teams" would read as a sales
  // domain and put the wrong words in topic 3.
  const jobText = [job.title, job.role_category, (job.skills_must_have || []).join(" ")]
    .filter(Boolean)
    .join(" ")
  const candText = [
    candidate?.current_role,
    String(candidate?.resume_text || "").slice(0, 1200),
  ]
    .filter(Boolean)
    .join(" ")
  const jobDomains = domainsIn(jobText)
  const candDomains = domainsIn(candText)
  if (jobDomains.length === 0 || candDomains.length === 0) return null
  const overlap = jobDomains.filter((d) => candDomains.includes(d))
  if (overlap.length > 0) return null
  // Two labels at most: the prompt is a sentence, not an inventory.
  return {
    from: candDomains.slice(0, 2).map(domainLabel).join(", "),
    to: jobDomains.slice(0, 2).map(domainLabel).join(", "),
  }
}

/**
 * Fresher / intern mode.
 *
 * A 0.25-year logistics intern was asked "FCL aur LCL shipments ke beech ka
 * antar kaise handle kiya?" and answered that large shipments never came — the
 * plan assumed experience he did not have. Early-career candidates need asks
 * about the task they were given, not ownership they never had.
 */
export function isEarlyCareer(
  candidate?: CandidateContext | null,
  job?: JobContext | null
): boolean {
  const raw = candidate?.total_experience
  const numericYears = candidate?.total_experience_years
  // "0" is the parser's default when it found no number. Do not turn every
  // unknown-experience candidate into a fresher; that changed the question shape
  // for 1,411 people. Only an explicit numeric value below 1 counts.
  const rawIsDefaultZero = /^0(?:\.0+)?\s*(?:years?|yrs?)?$/i.test(String(raw ?? "").trim())
  const exp =
    numericYears != null && Number.isFinite(Number(numericYears))
      ? Number(numericYears)
      : raw != null && String(raw).trim() !== "" && !rawIsDefaultZero && Number.isFinite(Number(raw))
        ? Number(raw)
        : null
  const role = `${candidate?.current_role || ""} ${candidate?.resume_text || ""}`.slice(0, 800)
  const roleLooksEarly = /(intern|internship|trainee|fresher|graduate trainee|apprentice)/i.test(role)
  const entryLevelJob = Number(job?.experience_min_years ?? 0) < 1
  return (
    roleLooksEarly ||
    (exp != null && exp < 1) ||
    // Unknown experience + an entry-level job is the only case where "fresher
    // mode" is safe without evidence. Unknown + a 2-year role is not.
    (exp == null && entryLevelJob)
  )
}

function formatCandidateExperience(candidate: CandidateContext): string {
  const years = candidate.total_experience_years
  if (years != null && Number.isFinite(Number(years))) return `Experience: ${Number(years)} years`
  const raw = candidate.total_experience
  if (raw == null || String(raw).trim() === "") return ""
  if (/^0(?:\.0+)?\s*(?:years?|yrs?)?$/i.test(String(raw).trim())) return ""
  return `Experience: ${raw} years`
}

const COMMON_DIGS: InterviewPlanDig[] = [
  {
    key: "instance",
    prompt: "Us kaam ka ek real example bataiye?",
    prompt_en: "Give me one real example of that work?",
  },
  {
    key: "handling",
    prompt: "Usme koi problem aayi, to aapne kaise handle kiya?",
    prompt_en: "What went wrong there, and how did you handle it?",
  },
  {
    key: "ownership",
    prompt: "Usme aapne khud kya kiya?",
    prompt_en: "What did you personally do in it?",
  },
  {
    key: "result",
    prompt: "Uska result kya raha?",
    prompt_en: "What was the result?",
  },
]

/**
 * Always safe, never clever. This is what runs when Gemini is down, and it is
 * also what rebuilds a payload-less retry before dialling. It can never ask the
 * joining question, name the client, or use an acronym the resume does not.
 */
export function buildTemplatePlan(
  job: JobContext,
  candidate?: CandidateContext | null
): InterviewPlan {
  const topics: InterviewPlanTopic[] = []
  const mustHave = Array.isArray(job.skills_must_have) ? job.skills_must_have.filter(Boolean) : []
  const responsibilities = Array.isArray(job.key_responsibilities)
    ? job.key_responsibilities.filter(Boolean)
    : []
  const early = isEarlyCareer(candidate, job)

  const firstSkill = mustHave[0] ? short(String(mustHave[0]), 5) : ""
  // Domain-neutral wording. "Which shipment or client…" was spoken to HR
  // managers and photographers on 2 Dec; "In your internship…" to a 17-year
  // service manager. One shape works for every role and seniority.
  if (firstSkill) {
    topics.push({
      id: slug(`skill ${firstSkill}`),
      label: `Core skill: ${firstSkill}`,
      source: "jd_must_have",
      must_have: true,
      order: topics.length + 1,
      ask: early
        ? `${firstSkill} mein aapne kaun sa ek real task kiya hai?`
        : `${firstSkill} ka ek recent kaam bataiye — usme aapka role kaun sa tha?`,
      ask_en: early
        ? `Tell me about one real task you did in ${firstSkill}.`
        : `Tell me about one recent piece of work in ${firstSkill}.`,
      digs: [
        {
          key: "instance",
          prompt: "Us task ka ek real example bataiye?",
          prompt_en: "Give me one real example of that task?",
        },
        {
          key: "ownership",
          prompt: "Usme aapne khud kya kiya?",
          prompt_en: "What did you personally do in it?",
        },
      ],
      strong: "Names a real task or shipment, gives a number, describes their own action",
      weak: "Only theory, says the team did it, cannot give one example",
      resume_hook: null,
      if_no_experience: "Yeh kaam nahi kiya to kaun sa milta-julta task kiya?",
      if_no_experience_en: "If you have not done that, which similar task did you actually do?",
    })
  }

  // A manager screened without a people-management question is not a screening.
  // Employee management is merged into the same topic because 3 topics cannot
  // cover five competencies, and "team size + one real case" is the one that
  // separates a manager from a coordinator.
  if (isManagerRole(job) && !early) {
    topics.push({
      id: "team_and_employee_management",
      label: "Team & employee management",
      source: "jd_must_have",
      must_have: true,
      order: topics.length + 1,
      ask: "Pichle role mein aapki team mein kitne log the?",
      ask_en: "How big was the team you managed in your last role?",
      digs: [
        {
          key: "scale",
          prompt: "Unme se kaun kaun se roles the?",
          prompt_en: "Which roles did those people have?",
        },
        {
          key: "employee_issue",
          prompt: "Team mein ek mushkil case ka real example bataiye?",
          prompt_en: "Tell me about one difficult case with a team member.",
        },
        {
          key: "result",
          prompt: "Us case ka result kya raha?",
          prompt_en: "What was the result of that case?",
        },
      ],
      strong: "Names team size and roles, one employee case they owned",
      weak: "Says 'team handle karti thi', no size, no example",
      resume_hook: null,
      if_no_experience: "Team nahi thi to kaun sa kaam khud handle kiya?",
      if_no_experience_en: "If you did not manage a team, which work did you handle yourself?",
    })
  } else if (responsibilities[0]) {
    const resp = responsibilityPhrase(String(responsibilities[0]), 6)
    topics.push({
      id: slug(resp),
      label: `Daily work: ${responsibilityPhrase(String(responsibilities[0]), 5)}`,
      source: "jd_must_have",
      must_have: true,
      order: topics.length + 1,
      ask: early
        ? `Internship mein ${resp} ka kaun sa real example yaad hai?`
        : `${resp} ka kaun sa real example yaad hai?`,
      ask_en: early
        ? `In your internship, which real example of ${resp} do you remember?`
        : `Which real example of ${resp} do you remember?`,
      digs: [
        {
          key: "scale",
          prompt: "Us kaam mein kitna volume ya kitne log the?",
          prompt_en: "What volume or how many people were involved in that work?",
        },
        {
          key: "result",
          prompt: "Uska result kya raha?",
          prompt_en: "What was the result?",
        },
      ],
      strong: "Describes a real instance, the system used, and the outcome",
      weak: "Generic yes, cannot describe one instance",
      resume_hook: null,
      if_no_experience: "Yeh kaam nahi kiya to kaun sa related task kiya?",
      if_no_experience_en: "If you have not done that, which related task did you do?",
    })
  } else if (job.daily_work_summary) {
    topics.push({
      id: "daily_work",
      label: "Daily work",
      source: "jd_must_have",
      must_have: true,
      order: topics.length + 1,
      ask: "Pichle role mein ek din ka real example bataiye?",
      ask_en: "Walk me through one real day in your last role?",
      digs: COMMON_DIGS.slice(0, 3),
      strong: "Walks through a real day, in order, with names or numbers",
      weak: "Generic description, no sequence, no example",
      resume_hook: null,
      if_no_experience: "Pichle role nahi tha to kaun sa real task kiya?",
      if_no_experience_en: "If you have not had a role yet, which real task have you done?",
    })
  } else if (mustHave[1]) {
    const second = short(String(mustHave[1]), 5)
    topics.push({
      id: slug(`skill ${second}`),
      label: `Core skill: ${second}`,
      source: "jd_must_have",
      must_have: true,
      order: topics.length + 1,
      ask: `Pichle role mein ${second} ka ek real example?`,
      ask_en: `In your last role, what is one real example of ${second}?`,
      digs: COMMON_DIGS.slice(0, 3),
      strong: "A concrete instance with numbers or a system name",
      weak: "No example, only a claim",
      resume_hook: null,
      if_no_experience: "Yeh kaam nahi kiya to kaun sa milta-julta task kiya?",
      if_no_experience_en: "If you have not done that, which similar task did you do?",
    })
  }

  if (topics.length === 0) {
    topics.push({
      id: "last_role",
      label: "Last role",
      source: "jd_must_have",
      must_have: true,
      order: 1,
      ask: "Pichle role mein aapka main kaam kya tha — ek example?",
      ask_en: "In your last role, what was your main work, with one example?",
      digs: COMMON_DIGS.slice(0, 3),
      strong: "Describes a real day and their own decisions",
      weak: "Only a designation, no work described",
      resume_hook: null,
      if_no_experience: "Pichle role nahi tha to kaun sa real task kiya?",
      if_no_experience_en: "If you have not had a role yet, which real task have you done?",
    })
  }

  const allClaims = findResumeClaims(candidate?.resume_text)
  // Never repeat the team topic as the resume test. If every numeric claim on the
  // CV is a headcount, test a skill the resume actually names — for an HR
  // Manager that is the difference between testing "statutory compliance" and
  // asking about team size twice.
  const peopleClaim = /(employees|people|team members|members|staff|drivers|workers)/i
  const claim =
    allClaims.find((c) => !(isManagerRole(job) && peopleClaim.test(c))) || null
  const resumeText = String(candidate?.resume_text || "").toLowerCase()
  const resumeSkill = !claim
    ? mustHave
        .slice(1)
        .map(String)
        .map((s) => short(s, 4))
        .find((s) => s && resumeText.includes(s.toLowerCase())) || null
    : null
  const hook = claim || resumeSkill
  topics.push({
    id: hook ? slug(`resume ${hook}`) : "resume_claim",
    label: hook ? `Resume claim: ${hook}` : "Last role detail",
    source: "resume_claim",
    must_have: false,
    order: topics.length + 1,
    ask: claim
      ? `Resume mein "${claim}" likha hai — us task mein aapne kya kiya?`
      : resumeSkill
        ? `Resume mein ${resumeSkill} likha hai — kis task mein use kiya?`
        : "Pichle role mein sabse mushkil kaam kya tha — kya kiya aapne?",
    ask_en: claim
      ? `Your resume says "${claim}" — what did you do in that task?`
      : resumeSkill
        ? `Your resume mentions ${resumeSkill} — which task did you use it in?`
        : "What was the hardest work in your last role, and what did you do?",
    digs: [
      {
        key: "situation",
        prompt: "Us waqt exactly kya ho raha tha?",
        prompt_en: "What exactly was happening at that time?",
      },
      {
        key: "ownership",
        prompt: "Aapne khud kya kiya usme?",
        prompt_en: "What did you personally do in it?",
      },
    ],
    strong: "Speaks from memory, gives specifics, owns the action and the outcome",
    weak: "Repeats the resume line, cannot describe the situation",
    resume_hook: hook,
    if_no_experience: "Yeh claim nahi hai to kaun sa real task kiya?",
    if_no_experience_en: "If that is not accurate, which real task did you do?",
  })

  // Three follow-ups per topic, so a thin answer can be probed long enough to
  // reach the 4.5-minute floor.
  for (const t of topics) {
    for (const f of COMMON_DIGS) {
      if (t.digs.length >= MAX_DIGS_PER_TOPIC) break
      if (!t.digs.some((d) => d.key === f.key)) t.digs.push(f)
    }
  }

  const license = String(job.license_type || "").trim()
  const dealbreakers: InterviewPlanDealbreaker[] = license
    ? [
        {
          id: "licence",
          label: /licen[cs]e/i.test(license) ? license : `${license} licence`,
          type: "confirm",
          confirm: `Aapke paas ${license.replace(/\s*licen[cs]e\s*/i, "").trim()} licence hai na?`,
          if_missing: "close_politely",
          mandatory: true,
        },
      ]
    : []

  const stretch: InterviewPlanTopic = {
    id: "stretch_hardest_problem",
    label: "Stretch: hardest real problem",
    source: "jd_must_have",
    must_have: false,
    order: 4,
    ask: "Pichle role mein sabse mushkil problem kaun si thi jo aapne khud solve ki?",
    ask_en: "What was the hardest problem you solved yourself in your last role?",
    digs: [
      { key: "situation", prompt: "Us waqt exactly kya ho raha tha?", prompt_en: "What exactly was happening at that time?" },
      { key: "ownership", prompt: "Usme aapka apna decision kaun sa tha?", prompt_en: "What was your own decision in it?" },
      { key: "result", prompt: "Uska result numbers mein kitna raha?", prompt_en: "What was the result, in numbers?" },
    ],
    strong: "A real problem, their own decision, a measurable result",
    weak: "Generic challenge, no decision of their own, no result",
    resume_hook: null,
    if_no_experience: DEFAULT_BRIDGE,
    if_no_experience_en: DEFAULT_BRIDGE_EN,
  }

  return {
    version: PLAN_VERSION,
    job_id: String(job.id || ""),
    generated_at: new Date().toISOString(),
    language: "bilingual",
    stretch,
    prompt_version: PLAN_PROMPT_VERSION,
    model: MODEL,
    source: "template",
    call_shape: {
      target_seconds: TARGET_SECONDS,
      hard_cap_seconds: HARD_CAP_SECONDS,
      topics: Math.min(topics.length, 3),
      max_digs_per_topic: MAX_DIGS_PER_TOPIC,
    },
    topics: topics.slice(0, 3),
    dealbreakers,
  }
}

/**
 * Everything wrong with one spoken question, under exactly the rules the
 * generator and the bridge apply. Exported so the manual editor can tell HR
 * which of their edits were refused — and why — instead of silently replacing
 * their wording with something else.
 */
export function questionRuleErrors(
  ask: string,
  job: JobContext,
  candidate?: CandidateContext | null
): string[] {
  const allowedText = `${candidate?.resume_text || ""}\n${(job.skills_must_have || []).join(" ")}\n${
    (job.key_responsibilities || []).join(" ")
  }`
  return checkAsk(ask, [job.client_name, "Truckinzy", "GatiHire"], allowedText)
}

/**
 * Bridge for rows queued before plans existed, and for recruiters who edited the
 * old numbered list by hand. Their wording is kept — but only the questions that
 * would pass today's rules, because the whole point of the plan is that the
 * agent can no longer speak a banned question. If fewer than two survive, the
 * safe template is used instead.
 *
 * Being strict here is what makes the prompt swap safe with 30+ old rows still
 * in the queue (see docs/ai-call-quality-plan.md §4.7a).
 */
export function buildPlanFromQuestions(
  questionsText: string,
  job: JobContext,
  candidate?: CandidateContext | null
): InterviewPlan {
  const asks = String(questionsText || "")
    .split("\n")
    .map((q) => q.replace(/^\d+\.\s*/, "").trim())
    .filter(Boolean)
    .filter((q) => questionRuleErrors(q, job, candidate).length === 0)
    .slice(0, 3)

  if (asks.length < 2) return buildTemplatePlan(job, candidate)

  const topics: InterviewPlanTopic[] = asks.map((ask, i) => ({
    id: slug(`question ${i + 1}`),
    label: `Screening topic ${i + 1}`,
    source: "jd_must_have",
    must_have: true,
    order: i + 1,
    ask,
    ask_en: ask,
    digs: COMMON_DIGS.slice(0, 3),
    strong: "Gives a concrete example with a number, a system, and their own action",
    weak: "Only theory, says the team did it, cannot give one example",
    resume_hook: null,
    if_no_experience: "Yeh kaam nahi kiya to kaun sa milta-julta task kiya?",
    if_no_experience_en: "If you have not done that, which similar task did you actually do?",
  }))

  return {
    version: PLAN_VERSION,
    job_id: String(job.id || ""),
    generated_at: new Date().toISOString(),
    language: "bilingual",
    prompt_version: PLAN_PROMPT_VERSION,
    model: "admin",
    source: "admin",
    call_shape: {
      target_seconds: TARGET_SECONDS,
      hard_cap_seconds: HARD_CAP_SECONDS,
      topics: topics.length,
      max_digs_per_topic: MAX_DIGS_PER_TOPIC,
    },
    topics,
    dealbreakers: [],
  }
}

// ── Generation ───────────────────────────────────────────────────────────────

function buildPlanPrompt(
  job: JobContext,
  candidate: CandidateContext,
  infoData?: Record<string, unknown> | null
): string {
  const jd = [
    job.title ? `Role: ${job.title}` : "",
    (job.location || job.city) ? `Location: ${job.location || job.city}` : "",
    job.experience_min_years != null || job.experience_max_years != null
      ? `Experience: ${job.experience_min_years ?? 0}-${job.experience_max_years ?? "any"} years`
      : "",
    job.skills_must_have?.length ? `Must-have skills: ${job.skills_must_have.join(", ")}` : "",
    job.skills_good_to_have?.length ? `Good-to-have: ${job.skills_good_to_have.join(", ")}` : "",
    job.description ? `Job description:\n${String(job.description).slice(0, 6000)}` : "",
    job.key_responsibilities?.length
      ? `Key responsibilities:\n- ${job.key_responsibilities.join("\n- ")}`
      : "",
    job.daily_work_summary ? `Daily work: ${job.daily_work_summary}` : "",
    job.license_type ? `Licence required: ${job.license_type}` : "",
    job.role_category ? `Category: ${job.role_category}` : "",
  ]
    .filter(Boolean)
    .join("\n")

  const profile = [
    candidate.current_role ? `Current role: ${candidate.current_role}` : "",
    candidate.current_company ? `Current company: ${candidate.current_company}` : "",
    formatCandidateExperience(candidate),
    candidate.resume_text
      ? `Resume:\n${resumeForPrompt(candidate.resume_text, {
          maxChars: 6000,
          keywords: [
            ...(job.skills_must_have || []),
            ...(job.skills_good_to_have || []),
          ],
        })}`
      : "",
  ]
    .filter(Boolean)
    .join("\n")

  const collected = Object.keys(infoData || {}).length
    ? `Already collected on WhatsApp (never ask): ${Object.keys(infoData || {}).join(", ")}`
    : "Nothing collected yet."

  // When the candidate is crossing lanes, the third topic has to test that move.
  // Otherwise the call scores the old job and the enrichment has to tell HR to
  // "verify in the next round" what this round should have asked.
  const shift = detectRoleShift(job, candidate)
  const shiftHint = shift
    ? `ROLE SHIFT: the candidate's background is ${shift.from}; this role is ${shift.to}.`
    : ""
  const topic3Rule = shift
    ? `Topic 3 MUST test that shift: ask for one real instance where they did ${shift.to} work,
  or one instance of moving from ${shift.from} into it. An opinion about being a
  fast learner is a weak answer; a real instance is the point.`
    : `Topic 3 MUST verify one concrete claim from the resume; copy the phrase into resume_hook.`

  const early = isEarlyCareer(candidate, job)
  const earlyRule = early
    ? `CANDIDATE IS EARLY-CAREER / FRESHER:
- Every ask must reference their internship, training, college project, or the task
  they were given. Do not assume ownership ("aapne handle kiya").
- Do not ask abstract theory (for example FCL vs LCL difference) unless the resume
  shows that mode. Ask which mode or task they actually handled.
- Every topic MUST include an "if_no_experience" bridge for when they have not done
  that work, so the agent stays on the topic instead of jumping to the next one.`
    : `Every topic MUST include an "if_no_experience" bridge for when the candidate has
not done that work. The agent uses it to stay on the topic and ask about the
nearest work they actually did.`

  return `You are designing a 3-topic interview plan for a 5-minute phone screening.
The call starts in English and switches to Hinglish only if the candidate does.
Return ONLY a JSON object, no markdown, matching exactly this shape:

{
  "topics": [
    {
      "id": "short_snake_case_id",
      "label": "Human label",
      "source": "jd_must_have" | "resume_claim",
      "must_have": true,
      "order": 1,
      "ask": "Hinglish question, Latin script only",
      "ask_en": "the same question in natural English",
      "digs": [
        {"key":"scale","prompt":"Hinglish dig","prompt_en":"English dig"},
        {"key":"ownership","prompt":"Hinglish dig","prompt_en":"English dig"},
        {"key":"result","prompt":"Hinglish dig","prompt_en":"English dig"}
      ],
      "strong": "what a strong answer contains",
      "weak": "what a weak answer looks like",
      "resume_hook": null,
      "if_no_experience": "Hinglish bridge when they have not done it",
      "if_no_experience_en": "English bridge when they have not done it"
    }
  ],
  "stretch": { same shape as a topic: one harder, deeper topic for a strong candidate },
  "dealbreakers": [
    {"id":"<only if the JD states it>","label":"<requirement from the JD>","type":"confirm","confirm":"<yes/no confirm>","if_missing":"close_politely","mandatory":true}
  ]
}

JOB:
${jd || "(no job description available)"}

CANDIDATE:
${profile || "(no candidate profile available)"}

${collected}

${shiftHint}

HARD RULES — a plan that breaks any of these is rejected and regenerated:
- Exactly 3 topics. Topic 1 and 2 come from the JD's must-have skills/responsibilities
  and must test DIFFERENT skills — never two questions about the same thing.
- ${topic3Rule}
- ${earlyRule}
- EVERY topic "ask" must name ONE real thing the candidate can point to: a shipment, client,
  order, task, ticket, project, or a specific past instance. Use "kis", "kaun sa",
  "kitna", "ek baar", "pichle", "example". A topic with no instance anchor is rejected.
- A topic "ask" is NEVER a process question. No "kaise", no "how did you", no "step-by-step",
  "pura process", "end to end", "process bataiye". Ask what they actually did on one
  real occasion, not how the work is generally done.
  Bad: "Rate kaise negotiate kiya?"
  Good: "Internship mein kis shipment ka rate compare kiya — kaunsi line, kitna difference?"
  Bad: "FCL aur LCL ka antar kaise handle kiya?"
  Good: "Aapne kaun sa mode handle kiya — us shipment mein kya kiya?"
- "ask" and "ask_en" are 15 words or fewer, ONE ask, at most one "?". The call
  starts in English, so "ask_en" is the wording used first and "ask" is the
  Hinglish equivalent used only after the candidate switches. They are the SAME
  question — the agent asks one, never both. "ask" is Hinglish in Latin script;
  "ask_en" is natural English, never a transliteration. Both must ask the same thing.
- Exactly 3 digs per topic (3 asks + 9 digs = up to 12 spoken questions, about
  5 minutes). Digs follow the candidate's answer, so they may refer back to it
  ("that shipment", "us case"). Each dig is 14 words or fewer, asks for ONE thing (instance, volume, own role,
  result, how they handled it), and is spoken on its own turn. Every dig needs both "prompt" and
  "prompt_en". No dig may start with "Kya".
- Mix the digs: at most ONE dig per topic is a recall check ("which one",
  "how many", "kitne"). At least one dig asks how THEY handled the case they just
  named — "How did you handle that delay?" / "Us delay ko aapne kaise handle kiya?".
  A follow-up about their own case is allowed to use "how did you"/"kaise"; it is
  never a theory question about how the work is generally done.
- "if_no_experience" and "if_no_experience_en" are 12 words or fewer, and ask about
  the nearest real work they did. Never a sympathy line; always a bridge to evidence.
- Never ask about salary/CTC, notice period, joining date, total experience, city,
  relocation, or reason for switching. They are already collected.
- Never put a client or company name in an "ask". Never say "hamare"/"humare".
- No acronyms (PF, ESIC, GRIR, P2P, FEFO, WMS, TMS, CLRA, SKU...) unless the resume
  or JD above uses them.
- "strong" and "weak" are one line each, in English, describing EVIDENCE not
  personality. They are never spoken aloud.
- Dealbreakers are confirm-only, yes/no, 12 words or fewer, no "why". Only include
  one if the JD states a hard requirement (licence, certification). If none, return [].
- Order easy to hard: warm-up first, resume-verification last.
- "stretch" is a 4th topic used ONLY if the candidate is strong, to go deeper:
  the hardest real situation this role faces (from the JD), or a good-to-have
  skill. Same rules as a topic, 3 digs. Never a hypothetical "what would you do".`
}

function normalizePlan(
  raw: any,
  job: JobContext,
  candidate: CandidateContext
): InterviewPlan {
  const topics = (Array.isArray(raw?.topics) ? raw.topics : []).map((t: any, i: number) => ({
    id: String(t?.id || `topic_${i + 1}`),
    label: String(t?.label || `Topic ${i + 1}`),
    source:
      t?.source === "resume_claim" || t?.source === "manual"
        ? t.source
        : ("jd_must_have" as const),
    must_have: t?.must_have !== false,
    order: Number(t?.order) || i + 1,
    ask: String(t?.ask || "").trim(),
    ask_en: t?.ask_en ? String(t.ask_en).trim() : undefined,
    digs: (Array.isArray(t?.digs) ? t.digs : []).map((d: any, j: number) => ({
      key: String(d?.key || `dig_${j + 1}`),
      prompt: String(d?.prompt || "").trim(),
      prompt_en: d?.prompt_en ? String(d.prompt_en).trim() : undefined,
    })),
    strong: String(t?.strong || "").trim(),
    weak: String(t?.weak || "").trim(),
    resume_hook: t?.resume_hook ? String(t.resume_hook) : null,
    if_no_experience: t?.if_no_experience ? String(t.if_no_experience).trim() : undefined,
    if_no_experience_en: t?.if_no_experience_en ? String(t.if_no_experience_en).trim() : undefined,
  }))

  const dealbreakers = (Array.isArray(raw?.dealbreakers) ? raw.dealbreakers : []).map((d: any, i: number) => ({
    id: String(d?.id || `dealbreaker_${i + 1}`),
    label: String(d?.label || d?.confirm || "Dealbreaker"),
    type: "confirm" as const,
    confirm: String(d?.confirm || "").trim(),
    if_missing: d?.if_missing === "flag" ? ("flag" as const) : ("close_politely" as const),
    mandatory: d?.mandatory !== false,
  }))

  const claim = topics.find((t: any) => t.source === "resume_claim")?.resume_hook
  if (!claim) {
    const found = findResumeClaim(candidate.resume_text)
    if (found) {
      const last = topics[topics.length - 1]
      if (last && last.source !== "resume_claim") last.resume_hook = found
    }
  }

  return {
    version: PLAN_VERSION,
    job_id: String(job.id || ""),
    generated_at: new Date().toISOString(),
    language: "bilingual",
    call_shape: {
      target_seconds: TARGET_SECONDS,
      hard_cap_seconds: HARD_CAP_SECONDS,
      topics: Math.min(topics.length, 3),
      max_digs_per_topic: MAX_DIGS_PER_TOPIC,
    },
    topics: topics.slice(0, 3),
    stretch: raw?.stretch && typeof raw.stretch === "object"
      ? {
          id: String(raw.stretch.id || "stretch"),
          label: String(raw.stretch.label || "Stretch"),
          source: "jd_must_have" as const,
          must_have: false,
          order: 4,
          ask: String(raw.stretch.ask || "").trim(),
          ask_en: raw.stretch.ask_en ? String(raw.stretch.ask_en).trim() : undefined,
          digs: (Array.isArray(raw.stretch.digs) ? raw.stretch.digs : []).map((d: any, j: number) => ({
            key: String(d?.key || `dig_${j + 1}`),
            prompt: String(d?.prompt || "").trim(),
            prompt_en: d?.prompt_en ? String(d.prompt_en).trim() : undefined,
          })),
          strong: String(raw.stretch.strong || "").trim(),
          weak: String(raw.stretch.weak || "").trim(),
          resume_hook: null,
          if_no_experience: raw.stretch.if_no_experience ? String(raw.stretch.if_no_experience).trim() : undefined,
          if_no_experience_en: raw.stretch.if_no_experience_en ? String(raw.stretch.if_no_experience_en).trim() : undefined,
        }
      : null,
    dealbreakers: dealbreakers.slice(0, 3),
  }
}

function parseJson(text: string): any | null {
  const cleaned = String(text || "")
    .trim()
    .replace(/^```(json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim()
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

export type GeneratePlanResult = {
  plan: InterviewPlan
  promptUsed: string
  source: "gemini" | "gemini_retry" | "template"
  errors: string[]
}

/**
 * Never throws and never blocks a call. A bad model answer degrades to the
 * template, which is safe by construction (no joining question, no client name,
 * no acronyms).
 */
export async function generateInterviewPlan(
  job: JobContext,
  candidate: CandidateContext,
  infoData?: Record<string, unknown> | null
): Promise<GeneratePlanResult> {
  const prompt = buildPlanPrompt(job, candidate, infoData)
  const validationCtx: PlanValidationContext = {
    clientNames: [job.client_name],
    allowedText: `${resumeForPrompt(candidate.resume_text, { maxChars: 6000 })}\n${(job.skills_must_have || []).join(" ")}\n${
      job.description || ""
    }`,
    jobTitle: job.title || undefined,
  }
  const key = process.env.GEMINI_API_KEY
  if (!key) {
    return { plan: withProvenance(buildTemplatePlan(job, candidate), "template", job), promptUsed: "template", source: "template", errors: [] }
  }

  const model = new GoogleGenerativeAI(key).getGenerativeModel({
    model: MODEL,
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.6,
    },
  })
  let firstErrors: string[] = []

  for (const attempt of [1, 2]) {
    try {
      const attemptPrompt =
        attempt === 1
          ? prompt
          : `${prompt}\n\nYour previous answer broke these rules. Fix every one:\n- ${firstErrors.join(
              "\n- "
            )}`
      const result = await model.generateContent(attemptPrompt)
      const parsed = parseJson(result.response.text())
      if (!parsed) {
        firstErrors = ["response was not valid JSON"]
        continue
      }
      const normalized = normalizePlan(parsed, job, candidate)
      const checked = validateInterviewPlan(normalized, validationCtx)
      if (checked.ok) {
        return {
          plan: withProvenance(checked.plan, attempt === 1 ? "gemini" : "gemini_retry", job),
          promptUsed: attemptPrompt,
          source: attempt === 1 ? "gemini" : "gemini_retry",
          errors: [],
        }
      }
      firstErrors = checked.errors
      logger.warn("Interview plan failed validation", { attempt, errors: checked.errors.slice(0, 5) })
    } catch (err: any) {
      firstErrors = [err?.message || "generation failed"]
      logger.warn("Interview plan generation failed", { attempt, error: err?.message })
    }
  }

  const template = withProvenance(buildTemplatePlan(job, candidate), "failed", job)
  return { plan: template, promptUsed: prompt, source: "template", errors: firstErrors }
}

function withProvenance(plan: InterviewPlan, source: InterviewPlan["source"], job?: JobContext): InterviewPlan {
  return {
    ...plan,
    prompt_version: PLAN_PROMPT_VERSION,
    model: MODEL,
    source,
    job_context_hash: jobContextHash(plan.job_id, job),
  }
}

/** Cheap, deterministic stamp so a plan generated from a different job context is visible. */
function jobContextHash(jobId: string, job?: JobContext): string {
  const input = jobId
    ? `${jobId}|${job?.title || ""}|${job?.location || job?.city || ""}|${job?.description || ""}|${(job?.skills_must_have || []).join(",")}`
    : jobId
  let hash = 0
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

/**
 * True when a stored plan should be regenerated before it is spoken: an older
 * schema, a template/fallback plan, a missing English wording, or a question
 * shape the current validator would reject. Used by `scheduled-call.ts` so a
 * stale plan is regenerated with Gemini instead of being replaced by a template.
 */
export function planNeedsRefresh(plan: InterviewPlan | null | undefined): boolean {
  if (!plan) return true
  if (Number(plan.version || 0) < PLAN_VERSION) return true
  // A recruiter-authored plan is authoritative; do not overwrite it with Gemini.
  if (plan.source === "admin") return false
  if (plan.source === "template" || plan.source === "failed") return true
  if (!Array.isArray(plan.topics) || plan.topics.length < 2) return true
  if (!plan.topics[0]?.ask_en) return true
  if (plan.topics.some((t) => /\bkaise\b/i.test(t.ask))) return true
  return false
}

// ── Rendering ────────────────────────────────────────────────────────────────

/**
 * This is the only thing that reaches the agent. Plain prose, ~200 words.
 * Structured in the DB, spoken as notes — never JSON, because the prompt is
 * explicitly told never to speak brackets and `buildCallUserData` flags braces as
 * unfilled placeholders.
 */
export function renderInterviewPlan(plan: InterviewPlan): string {
  const lines: string[] = []
  const topics = plan.topics || []
  const targetMin = Math.round((plan.call_shape?.target_seconds || TARGET_SECONDS) / 60)
  // Clamp, do not trust: plans generated before this round stored 420 s and
  // 3 digs per topic, and there are 600+ of them queued in the database. The
  // renderer is the one place every plan passes through, so the current budget
  // wins over whatever the stored shape says.
  const capMin = Math.round(Math.min(plan.call_shape?.hard_cap_seconds || HARD_CAP_SECONDS, HARD_CAP_SECONDS) / 60)
  const maxDigs = Math.min(plan.call_shape?.max_digs_per_topic || MAX_DIGS_PER_TOPIC, MAX_DIGS_PER_TOPIC)

  lines.push(
    `INTERVIEW PLAN — ${topics.length} topic${topics.length === 1 ? "" : "s"}, about ${targetMin} minutes (hard stop ${capMin})`
  )
  lines.push("")

  topics.forEach((t, i) => {
    const tag = t.must_have ? "  [must-have]" : ""
    lines.push(`TOPIC ${i + 1} — ${t.label}${tag}`)
    if (t.ask_en) {
      lines.push(`Ask (English): ${t.ask_en}`)
      lines.push(`Ask (Hinglish): ${t.ask}`)
    } else {
      // Legacy/manual plan. The prompt still tells the agent to translate, so an
      // English-speaking candidate is never read Hinglish notes verbatim.
      lines.push(`Ask: ${t.ask}`)
    }
    if (t.digs?.length) {
      // Numbered, one per line. Joined with "·" they read as one long turn
      // ("Total kitne vendors… aur iska financial impact…") and the agent spoke
      // both at once. The dig is a turn boundary, not a list to read out.
      lines.push("Follow-ups — ONE per turn, at least two, shaped by their answer:")
      t.digs.slice(0, maxDigs).forEach((d, i) => {
        lines.push(
          d.prompt_en
            ? `  ${i + 1}) EN: ${d.prompt_en} | HI: ${d.prompt}`
            : `  ${i + 1}) ${d.prompt}`
        )
      })
    }
    if (t.if_no_experience) {
      lines.push(
        t.if_no_experience_en
          ? `If they have not done it — EN: ${t.if_no_experience_en} | HI: ${t.if_no_experience}`
          : `If they have not done it: ${t.if_no_experience}`
      )
    }
    if (t.strong) lines.push(`A strong answer: ${t.strong}.`)
    if (t.weak) lines.push(`A weak answer: ${t.weak}.`)
    lines.push("")
  })

  const st = plan.stretch
  if (st?.ask_en) {
    lines.push("STRETCH TOPIC — ONLY for a strong candidate (see ADAPT in your instructions). Never for an average or weak one.")
    lines.push(`Ask (English): ${st.ask_en}`)
    lines.push(`Ask (Hinglish): ${st.ask}`)
    st.digs.slice(0, maxDigs).forEach((d, i) => {
      lines.push(d.prompt_en ? `  ${i + 1}) EN: ${d.prompt_en} | HI: ${d.prompt}` : `  ${i + 1}) ${d.prompt}`)
    })
    lines.push("")
  }

  if (plan.dealbreakers?.length) {
    lines.push("BEFORE CLOSING — confirm only, do not interview on these")
    for (const d of plan.dealbreakers) {
      lines.push(
        `- ${d.label}: "${d.confirm}"${
          d.if_missing === "close_politely" ? " If no, close politely. Do not argue." : " If no, note it and continue."
        }`
      )
    }
    lines.push("")
  }

  lines.push("HOW TO RUN THIS")
  lines.push("- One topic at a time, in this order. Easy first, hardest last.")
  lines.push("- Use the English wording while the candidate is speaking English; use the Hinglish wording only after they switch. Never translate word-for-word — say the same question naturally.")
  lines.push("- Ask each topic ONCE, in whichever language the candidate is currently using. Never ask the English wording and then the Hinglish wording, and never repeat or reword a question they have already answered.")
  lines.push(`- Ask the topic question once, then at least 2 follow-ups (up to ${maxDigs}). Build each follow-up from what they just said — their client, number or task — using the listed digs as the kind of question to ask, not as fixed words.`)
  lines.push("- One question per turn. Never join two digs with \"aur\" and never ask the next one while the candidate is still answering.")
  lines.push("- A strong answer still gets a second follow-up that goes one level deeper (a number, their own decision, the result). Never ask about something they have just told you.")
  lines.push("- If they have not done the work, use the \"If they have not done it\" line and stay on the topic. Do not jump to the next topic.")
  lines.push("- Never read this plan out loud. It is your notes, not your script.")

  return lines.join("\n").trim()
}

/** Backwards compatibility for the current `{questions}` placeholder. */
export function renderLegacyQuestions(plan: InterviewPlan): string {
  return (plan.topics || [])
    .map((t, i) => `${i + 1}. ${t.ask}`)
    .join("\n")
}

/** Read the plan back out of a stored payload (used by the scoring gate). */
export function planFromUserData(payload: unknown): InterviewPlan | null {
  if (!payload || typeof payload !== "object") return null
  const candidate = (payload as Record<string, unknown>)._interview_plan
  if (!candidate || typeof candidate !== "object") return null
  const topics = (candidate as any).topics
  if (!Array.isArray(topics) || topics.length === 0) return null
  return candidate as InterviewPlan
}

/**
 * The payload is persisted with the plan inside it, but Bolna must never receive
 * a nested JSON object — the agent would either speak it or choke on it.
 */
export function toBolnaUserData(payload: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {}
  const rest = { ...(payload as Record<string, unknown>) }
  delete rest._interview_plan
  // Every call passes through here. Older payloads have no first name, and the
  // greeting came out as "Hi , this is…" on 2 Dec. Derive it, or greet neutrally.
  const first = String(rest.candidate_first_name || "").trim()
  if (!first) {
    const fromFull = String(rest.candidate_name || "").trim().split(/\s+/)[0] || ""
    rest.candidate_first_name = fromFull
      ? fromFull.charAt(0).toUpperCase() + fromFull.slice(1).toLowerCase()
      : "there"
  }
  return rest
}
