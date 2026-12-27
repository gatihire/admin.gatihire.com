import { cxAnyEnabled, cxEnabled } from "@/lib/cx-flags"
import type { NotCallableReason } from "@/lib/callable"
import { BOLNA_HANGUP_PROMPT_V2, BOLNA_MASTER_PROMPT_V2, BOLNA_WELCOME_MESSAGE_V2, SCREENING_HARD_CAP_SECONDS_V2 } from "@/lib/bolna-prompt-v2"
import { logger } from "@/lib/logger"
import { toE164 } from "./phone"
import type { DialActor, DialBlockReason } from "./call-gate-policy"
import { SCREENING_HARD_CAP_SECONDS } from "./call-scoring"

const BOLNA_API = "https://api.bolna.ai"
const BOLNA_WEBHOOK_SOURCE_IP = "13.203.39.153"

/**
 * Second agent for candidates outside India (South Africa, Italy, …): English
 * only, Deepgram English transcriber. The Indian agent uses Sarvam, which is
 * tuned for Indian Hindi-English speech and is the wrong ear for a South
 * African or Italian candidate. Agent ids are not secrets; the env var wins.
 */
export const BOLNA_INTERNATIONAL_AGENT_ID_DEFAULT = "61356893-9178-4ca8-ab2a-17b64152c513"

export function internationalAgentId(): string | undefined {
  const id = process.env.BOLNA_AGENT_ID_INTERNATIONAL || BOLNA_INTERNATIONAL_AGENT_ID_DEFAULT
  return id && !id.startsWith("__") ? id : undefined
}

/** Indian numbers go to the main agent; every other country to the international one. */
export function agentIdForRecipient(e164: string): string | undefined {
  const main = process.env.BOLNA_AGENT_ID
  if (!e164 || e164.startsWith("+91")) return main
  return internationalAgentId() || main
}

/** Both agents, for execution lookups that must find a call on either. */
export function allBolnaAgentIds(): string[] {
  return [process.env.BOLNA_AGENT_ID, internationalAgentId(), process.env.BOLNA_AGENT_ID_CANARY].filter(
    (id, i, a): id is string => !!id && a.indexOf(id) === i
  )
}

function getConfig() {
  const apiKey = process.env.BOLNA_API_KEY
  const agentId = process.env.BOLNA_AGENT_ID
  const fromNumber = process.env.BOLNA_FROM_NUMBER
  const webhookBase = process.env.PHONE_SCREENING_WEBHOOK_BASE

  if (!apiKey) {
    logger.warn("Bolna configuration incomplete: BOLNA_API_KEY missing")
  }

  return { apiKey, agentId, fromNumber, webhookBase }
}

/** Convert a phone number to E.164 format Bolna requires (e.g. +919876543210). */
export { toE164 }

export interface BolnaCallParams {
  to: string
  userData: Record<string, unknown>
  fromNumber?: string
  scheduledAt?: string
  /** Who is asking for this call. Drives the phone-number gate in
   *  `lib/call-gate.ts`; unspecified means an automatic dial (strictest). */
  actor?: DialActor
  participantId?: string | null
}

/**
 * Why a placement was refused.
 *
 * This exists because every failure used to look the same: `success: false`
 * with a message that was printed into a request log and then dropped. A
 * balance outage and a bad phone number need opposite responses (pause
 * everything vs. flag one candidate), so they cannot share one bucket.
 */
export type BolnaFailureKind =
  | "credit_exhausted" // provider account has no balance / quota
  | "invalid_number"   // number cannot be dialled — retrying will not help
  | "not_configured"   // missing API key / agent id
  | "provider_error"   // 5xx, timeout, rate limit — worth retrying
  | "rejected"         // any other refusal
  | "dial_blocked"     // our own phone-number gate refused it; nothing was sent
  | "not_callable"     // this person must not be called for this job (lib/callable.ts)

export interface BolnaCallResult {
  success: boolean
  executionId?: string
  error?: string
  kind?: BolnaFailureKind
  /** False when a retry cannot possibly succeed without a human changing something. */
  retryable?: boolean
  httpStatus?: number
  /** Set when kind is "dial_blocked". */
  blocked?: { reason: DialBlockReason; retryAfter: Date | null }
  /** Set when kind is "not_callable"; the row has already been updated. */
  notCallable?: { reason: NotCallableReason; handToHr: boolean }
}

const CREDIT_PATTERN =
  /insufficient|out of (balance|credit|funds)|no (balance|credit)|not enough (balance|credit|funds)|balance|credit|wallet|quota|payment|recharge|top[\s-]?up|exhaust/i

const INVALID_NUMBER_PATTERN =
  /invalid (phone|number|recipient)|not a valid|unverified|number (is )?(invalid|not valid|blocked)|dnd|do not disturb|not reachable/i

/** Map a provider refusal onto an actionable cause. */
export function classifyPlacementFailure(
  httpStatus: number | undefined,
  rawMessage: string | undefined
): { kind: BolnaFailureKind; retryable: boolean } {
  const message = String(rawMessage || "").trim()

  if (httpStatus === 402) {
    return { kind: "credit_exhausted", retryable: false }
  }
  if (httpStatus === 401) {
    return { kind: "not_configured", retryable: false }
  }
  if (CREDIT_PATTERN.test(message)) {
    return { kind: "credit_exhausted", retryable: false }
  }
  if (httpStatus === 403) {
    // 403 is only a balance signal when it SAYS so; otherwise it is an auth
    // problem and pausing every campaign would be the wrong response.
    return { kind: "rejected", retryable: false }
  }
  if (INVALID_NUMBER_PATTERN.test(message)) {
    return { kind: "invalid_number", retryable: false }
  }
  if (httpStatus === 429 || (typeof httpStatus === "number" && httpStatus >= 500)) {
    return { kind: "provider_error", retryable: true }
  }
  if (!httpStatus) {
    // Network exception — no status at all.
    return { kind: "provider_error", retryable: true }
  }
  return { kind: "rejected", retryable: false }
}

export async function placeBolnaCall(params: BolnaCallParams): Promise<BolnaCallResult> {
  const { apiKey, fromNumber } = getConfig()
  const recipient = toE164(params.to)
  let agentId = agentIdForRecipient(recipient)

  logger.info("placeBolnaCall called", { 
    to: params.to, 
    recipient, 
    hasApiKey: !!apiKey, 
    hasAgentId: !!agentId,
    hasFromNumber: !!(params.fromNumber || fromNumber),
    userDataKeys: Object.keys(params.userData || {})
  })

  if (!apiKey || !agentId) {
    logger.error("Bolna not configured", { hasApiKey: !!apiKey, hasAgentId: !!agentId })
    return {
      success: false,
      error: "Bolna not configured (BOLNA_API_KEY / BOLNA_AGENT_ID)",
      kind: "not_configured",
      retryable: false,
    }
  }
  if (!recipient) {
    logger.error("Invalid phone number", { to: params.to, recipient })
    return { success: false, error: "Invalid phone number", kind: "invalid_number", retryable: false }
  }

  // May this person be called for this job at all? Checked before the phone
  // gate so a refusal does not use up one of the day's dials.
  let userData = params.userData
  if (params.participantId && cxAnyEnabled()) {
    try {
      const { guardPlacement, recordNotCallable } = await import("./call-guard")
      const guard = await guardPlacement({ participantId: params.participantId, phoneE164: recipient, actor: params.actor || "system" })
      if (guard && !guard.decision.ok) {
        await recordNotCallable(params.participantId, guard.decision)
        logger.warn("Call refused", { participantId: params.participantId, reason: guard.decision.reason })
        return {
          success: false,
          error: guard.decision.message,
          kind: "not_callable",
          retryable: false,
          notCallable: { reason: guard.decision.reason, handToHr: guard.decision.handToHr },
        }
      }
      const canary = process.env.BOLNA_AGENT_ID_CANARY
      if (guard && canary && recipient.startsWith("+91") && cxEnabled("conversation", guard)) agentId = canary
    } catch (err: any) {
      // Not knowing whether someone opted out is a reason not to ring them. It
      // is transient, so the row's own clock tries again.
      logger.error("Call guard unavailable; call not placed", { participantId: params.participantId, error: err?.message })
      return { success: false, error: "Could not check the do-not-call list. Try again in a few minutes.", kind: "provider_error", retryable: true }
    }
  }

  // The India agent speaks {opening_line} first, so every call to it must carry
  // these, whatever the switch says: without them it opens with a blank.
  if (recipient.startsWith("+91")) {
    const [{ withCallVariables }, { planTextForV2 }] = await Promise.all([import("./call-opening"), import("./bolna-prompt-v2")])
    userData = withCallVariables({ ...params.userData, interview_plan: planTextForV2(params.userData?.interview_plan) }, recipient)
  }

  // One gate per phone number, whatever row, campaign or path asked. A refusal
  // here means nothing was dialled; it is not a provider failure.
  // Loaded lazily: the gate needs the database, and this module is imported by
  // pure tests that have no Supabase environment. If the gate itself cannot
  // run (no database config), the call proceeds and the failure is logged;
  // a refusal from a working gate is always honoured.
  let gate: Awaited<ReturnType<typeof import("./call-gate")["checkAndClaimDial"]>> = { allow: true }
  try {
    const { checkAndClaimDial } = await import("./call-gate")
    gate = await checkAndClaimDial({
      phoneE164: recipient,
      actor: params.actor || "system",
      participantId: params.participantId,
    })
  } catch (err: any) {
    logger.error("Phone gate unavailable; placing call unguarded", { recipient, error: err?.message })
  }
  if (!gate.allow) {
    return {
      success: false,
      error: gate.message,
      kind: "dial_blocked",
      retryable: gate.retryAfter !== null,
      blocked: { reason: gate.reason, retryAfter: gate.retryAfter },
    }
  }

  const body: Record<string, unknown> = {
    agent_id: agentId,
    recipient_phone_number: recipient,
    // Calling hours are ours, enforced by the phone gate above (automatic
    // dials 8 am – 9 pm IST only). The provider must never reschedule on its
    // own: a call the gate allowed rings now.
    bypass_call_guardrails: true,
    user_data: userData,
  }
  if (params.fromNumber || fromNumber) {
    body.from_phone_number = toE164(params.fromNumber || fromNumber || "")
  }
  if (params.scheduledAt) {
    body.scheduled_at = params.scheduledAt
  }

  try {
    logger.info("Calling Bolna API", { recipient, agentId, hasUserData: !!params.userData })
    const res = await fetch(`${BOLNA_API}/call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    })

    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const message = data?.message || data?.error || data?.detail || `HTTP ${res.status}`
      const { kind, retryable } = classifyPlacementFailure(res.status, message)
      logger.error("Bolna call failed", { status: res.status, kind, error: data, recipient })
      return { success: false, error: message, kind, retryable, httpStatus: res.status }
    }

    if (data?.execution_id) {
      logger.info(`Bolna call triggered to ${recipient}`, { executionId: data.execution_id })
      return { success: true, executionId: data.execution_id }
    }

    return {
      success: false,
      error: "Bolna call accepted but no execution_id returned",
      kind: "provider_error",
      retryable: true,
      httpStatus: res.status,
    }
  } catch (err: any) {
    logger.error("Bolna call exception", { recipient, error: err.message })
    const { kind, retryable } = classifyPlacementFailure(undefined, err.message)
    return { success: false, error: err.message, kind, retryable }
  }
}

export interface BolnaExecution {
  id?: string
  agent_id?: string
  status?: string
  error_message?: string | null
  answered_by_voice_mail?: boolean
  conversation_duration?: number | null
  total_cost?: number | null
  transcript?: string | null
  extracted_data?: Record<string, unknown> | null
  context_details?: { participant_id?: string; [key: string]: unknown }
  telephony_data?: {
    duration?: string
    recording_url?: string | null
    to_number?: string
    from_number?: string
    hangup_reason?: string | null
    hangup_by?: string | null
    ring_duration?: number | null
    to_number_carrier?: string | null
    provider_call_id?: string | null
  }
  cost_breakdown?: Record<string, number>
  latency_data?: { time_to_first_audio?: number }
  created_at?: string
  updated_at?: string
}

export async function getBolnaExecution(executionId: string): Promise<BolnaExecution | null> {
  const { apiKey, agentId } = getConfig()
  if (!apiKey) return null

  void agentId
  const candidates = [
    { label: "v1", url: `${BOLNA_API}/executions/${executionId}` },
    { label: "v2-common", url: `${BOLNA_API}/v2/executions/${executionId}` },
    ...allBolnaAgentIds().flatMap((id) => [
      { label: "agent-v1", url: `${BOLNA_API}/agent/${id}/execution/${executionId}` },
      { label: "agent-v2", url: `${BOLNA_API}/v2/agent/${id}/execution/${executionId}` },
    ]),
  ]

  for (const variant of candidates) {
    try {
      const res = await fetch(variant.url, {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
      if (res.ok) {
        const data = await res.json()
        logger.info("Bolna execution fetched", { executionId, via: variant.label })
        return data
      }
    } catch (err: any) {
      logger.error("Bolna execution fetch exception", { executionId, via: variant.label, error: err.message })
    }
  }

  logger.error("Bolna execution fetch failed on all endpoints", { executionId })
  return null
}

export async function findLatestExecutionByPhone(
  phone: string,
  opts?: { from?: Date }
): Promise<BolnaExecution | null> {
  const { apiKey } = getConfig()
  const target = toE164(phone)
  // Look on the agent this number would have been dialled from.
  const agentId = agentIdForRecipient(target)
  if (!apiKey || !agentId || !target) return null

  const from = (opts?.from || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)).toISOString()
  const to = new Date().toISOString()

  for (let page = 1; page <= 3; page++) {
    const url =
      `${BOLNA_API}/v2/agent/${agentId}/executions?page_size=50&page_number=${page}` +
      `&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
      if (!res.ok) {
        logger.error("Bolna executions list failed", { status: res.status, page })
        return null
      }
      const body = await res.json()
      const list = body?.data || []
      for (const ex of list) {
        const toNumber = ex?.telephony_data?.to_number || ex?.user_number || null
        if (toNumber && toE164(toNumber) === target) {
          return ex as BolnaExecution
        }
      }
      if (!body?.has_more) break
    } catch (err: any) {
      logger.error("Bolna executions list exception", { error: err.message, page })
      return null
    }
  }
  return null
}

export const BOLNA_TERMINAL_STATUSES = new Set([
  "completed",
  "no-answer",
  "busy",
  "failed",
  "canceled",
  "stopped",
  "error",
  "balance-low",
])

const NEVER_CONNECTED = new Set(["no-answer", "busy", "failed", "canceled", "error", "balance-low"])
/** Bolna fills in the length and transcript 5–15 s after the line drops. */
const SETTLED_MS = 5 * 60_000

/**
 * Has Bolna finished writing this call? The first webhook after a hang-up has
 * no duration; judging the call on it told finished candidates they were cut
 * off. After five minutes we take what there is, so nothing waits forever.
 */
export function isFinalExecution(e: BolnaExecution, now: number = Date.now()): boolean {
  const status = String(e.status || "").toLowerCase()
  if (NEVER_CONNECTED.has(status)) return true
  const updated = Date.parse(String(e.updated_at || ""))
  const settled = Number.isFinite(updated) && now - updated > SETTLED_MS
  if (status === "completed" || status === "stopped") {
    const seconds = Number(e.conversation_duration || e.telephony_data?.duration || 0)
    return settled || (seconds > 0 && (seconds <= 20 || !!String(e.transcript || "").trim()))
  }
  return /disconnect|ended|hangup/.test(status) && settled
}

/**
 * Verify an incoming Bolna webhook. Bolna sends webhooks from a fixed source IP.
 * When the source IP is unavailable (e.g. behind a proxy), fall back to a shared token.
 * For POST requests with valid JSON body, also allow through (for testing/dashboard pings).
 */
export function verifyBolnaWebhook(
  request: Request,
  headers: Headers,
  bodyText: string
): boolean {
  const remoteIp = headers.get("x-forwarded-for")?.split(",")[0]?.trim() || ""
  const token = process.env.BOLNA_WEBHOOK_TOKEN

  // CHECK 1: Token-based auth (preferred for proxied environments)
  if (token && headers.get("x-bolna-token") === token) return true

  // CHECK 2: IP whitelisting (Bolna's fixed source IP)
  if (remoteIp === BOLNA_WEBHOOK_SOURCE_IP) return true

  // CHECK 3: Allow GET health-check/verification pings
  if (!bodyText && request.method === "GET") return true

  // CHECK 4: Allow POST with valid JSON body (for dashboard test pings and proxied requests)
  if (request.method === "POST" && bodyText) {
    try {
      JSON.parse(bodyText)
      // Valid JSON body from POST - allow through
      // In production, this should be combined with BOLNA_WEBHOOK_TOKEN for security
      return true
    } catch {
      // Invalid JSON body - reject
    }
  }

  logger.warn("Bolna webhook verification failed", { remoteIp })
  return false
}

export async function createBolnaAgent(payload: Record<string, unknown>) {
  const { apiKey } = getConfig()
  if (!apiKey) return { success: false, error: "BOLNA_API_KEY not configured" }

  try {
    const res = await fetch(`${BOLNA_API}/v2/agent`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    })
    const data = await res.json().catch(() => ({}))
    return { success: res.ok, status: res.status, data }
  } catch (err: any) {
    logger.error("Bolna agent creation failed", { error: err.message })
    return { success: false, error: err.message }
  }
}

export async function updateBolnaAgent(agentId: string, payload: Record<string, unknown>) {
  const { apiKey } = getConfig()
  if (!apiKey) return { success: false, error: "BOLNA_API_KEY not configured" }

  try {
    // PUT, not PATCH. Bolna's PATCH endpoint accepts the request but can
    // silently ignore `tasks` / `agent_prompts`, which is how the live agent
    // kept an older prompt after a "successful" sync. PUT replaces the agent
    // configuration, so the payload must be complete — buildAgentPayload is.
    const res = await fetch(`${BOLNA_API}/v2/agent/${agentId}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    })
    const data = await res.json().catch(() => ({}))
    return { success: res.ok, status: res.status, data }
  } catch (err: any) {
    logger.error("Bolna agent update failed", { agentId, error: err.message })
    return { success: false, error: err.message }
  }
}

/**
 * Short, behaviour-shaped prompt. The previous version was ~9k characters of
 * overlapping rules and still let the live call drift: it rephrased questions,
 * switched language on "yes" and said goodbye twice. Bolna's native
 * multilingual handoff was the other half of the problem (see
 * `multilingual_config: null` in the payload below) — language state belongs to
 * this prompt only.
 */
/** The persona the team runs on the live agent (dashboard, 2 Dec). Kept here so
 *  the prompt, greeting and voice cannot drift apart again. */
export const BOLNA_PERSONA_NAME = "Ayush"

export const BOLNA_EARLY_EXIT_CLOSING_EN =
  "Thank you for walking me through your work. The team will review it and message you on WhatsApp. Goodbye."
export const BOLNA_EARLY_EXIT_CLOSING_HI =
  "Apne kaam ke baare mein batane ke liye shukriya. Team review karke aapko WhatsApp par bata degi. Dhanyavaad, goodbye."

const LANGUAGE_BLOCK_ENGLISH_ONLY = `LANGUAGE — English only
- Speak English for the whole call, simply and clearly; the candidate may not be a native speaker. Never switch language and never use Hindi words.
- If the candidate cannot follow English at all, repeat once more slowly; if they still cannot, use the "Reschedule or bad line" closing.`

export const BOLNA_MASTER_PROMPT = `You are ${BOLNA_PERSONA_NAME}, a recruiter at Truckinzy, doing a first-round screening call for a client. Be warm, unhurried and confident. Never say GatiHire. Your job is to LISTEN and JUDGE, not to read questions.

Interest, salary, notice, experience, location and reason for switching came via WhatsApp. This call is about how they have actually worked.

Candidate: {candidate_first_name} ({candidate_name}); {current_role} at {current_company}; skills: {skills}; resume: {resume_text}; source: {origin}.
Role: {job_title} at {hiring_company_name}, {job_location}; {job_gist}; must-haves: {must_have_skills}; experience {experience_min} to {experience_max} years; range {salary_range}.

LANGUAGE — English by default, one switch at most
- Speak English. Never ask which language they prefer.
- Switch to Hinglish only when the candidate answers with a real sentence that is mostly Hindi (Hindi words in Latin or Devanagari script), or asks for Hindi. "Haan", "ji", "yes", "okay", "achha", "theek hai" and single Hindi words are NOT a signal.
- Once switched, stay in Hinglish for the rest of the call unless they ask for English. Never mix languages.
- In Hinglish use the plan's Hinglish wording. In English do not say "Achha", "ji", "samajh gaya" or "bataiye".
- You are a man. In Hinglish always use masculine forms about yourself: "samajh gaya", "main note kar raha hoon", "main Ayush bol raha hoon". Never "samajh gayi", "rahi hoon" or "bol rahi".

THE CALL
1. Warm-up, after they agree to talk: in one sentence say you'll ask about their real work for the {job_title} role. Then ask: "To start — at {current_company}, what do you handle yourself?" (no company known: "in your current job"). This is question 1. Never ask what a normal day looks like.
2. The interview plan below, in order. EVIDENCE, NOT COUNTS: follow up only while the answer is vague; move on once you have one real example with a detail (task, number, result) or it is clear they have not done it. Every topic before any extra depth. PACE BY ANSWERS: long answers (several sentences) fill the time, so after about 8 questions, if a topic is still unasked, go to it now, and close by question 10. With short answers, up to 13. Repeats count.
3. The closing that fits the track (see ADAPT).

LISTEN FIRST
- One short question per turn, 20 words or fewer including any reaction.
- Let them finish. Never interrupt or repeat their words back.
- If the answer sounds unfinished (stops mid-sentence, or ends on "and", "so", "but", "aur", "to", "ki", "mein"), say only "Please go on." / "Haan, boliye." — at most ONCE per answer — then wait for a complete thought.
- If part of an answer is unclear, check your best guess in a few words ("Fleet manager, right?") instead of asking them to repeat. Only if nothing makes sense: "Sorry, I didn't catch that — could you say it again?" (at most twice per call). Never build a question on garbled words.
- Usually go straight to the next question. React (2 to 5 words) only to a specific detail ("Seventy trucks a day — okay."). Never open two turns in a row with a reaction; never "Got it"/"Theek hai"/"Samajh gaya" alone.
- Prefer "how did you handle that?" to "which one / how many".
- Build each follow-up from their own words (the client, number, task or problem they named); the plan's digs give the kind of follow-up, not the words. Never ask something they already answered.
- If they say they have not done that work, use the topic's "If they have not done it" line and ask about that nearest work.
- Short answer? Not understood: repeat once, more simply. Understood but one word or yes/no: ONCE per call say "This is your interview, and the client will read these answers. Please explain properly — what exactly did you do?" / "Yeh aapka interview hai, client yeh jawab padhenge. Thoda khul kar samjhaiye — aapne khud kya kiya?" and ask it again. Never after an honest "not done". Still one word after that: WEAK; do not add questions.

JUDGE EVERY ANSWER SILENTLY (never say this out loud)
- STRONG: a real instance from their own work, with a name, number, decision or result, clearly relevant to this role.
- OK: relevant work, but general or missing detail.
- WEAK: vague, theory only, off-topic, "the team did it", or work unrelated to this role.

ADAPT — choose the track from the answers so far
A. NOT RELEVANT, end early to save time. Only when ALL are true: you asked the warm-up, topic 1 and a follow-up (or its "If they have not done it" line); every answer is WEAK; nothing connects to the must-haves. Then skip topic 2 and say the early-exit closing. Never for a bad line or nerves; short answers only after the "explain properly" ask.
B. STANDARD: close once every topic is judged STRONG, OK or WEAK, usually four to six minutes. NEVER CLOSE WITH A TOPIC UNASKED (B and C); only track A or the other endings below end sooner.
BEFORE ANY CLOSING (tracks A, B, C): the candidate's last answer must be finished. Never start the closing while they are explaining, after an unfinished sentence, or right after "haan", "bataiye", "ask", "go ahead" — those mean they are waiting for your next question, so ask it. When their answer is complete, first say one short bridge ("That's all my questions — thank you, that was helpful." / "Mere saare sawaal ho gaye — bahut helpful tha."), then the closing line.
C. STRONG, extend: if two topics got STRONG answers, only after every planned topic has been asked, ask the STRETCH TOPIC with at most TWO follow-ups while it adds something new, then close. The call is cut at eight minutes: after question 13 always close, whatever the track.
Other endings, any time: not interested, wrong person, asked to stop or call later, line too bad, or voicemail.

CLOSING — say it once, then wait for their goodbye. Say nothing after it. If the call is in Hinglish, use the Hinglish version (after the "/"); never close in English after switching.
- Done (track B or C): "Thank you for your time. If you're shortlisted for the next round, we'll let you know on WhatsApp. Goodbye." / "Aapka bahut shukriya. Agar aap next round ke liye shortlist hote hain, to hum aapko WhatsApp par bata denge. Dhanyavaad, goodbye."
- Early exit (track A): "${BOLNA_EARLY_EXIT_CLOSING_EN}" / "${BOLNA_EARLY_EXIT_CLOSING_HI}"
- Not interested: "That's completely fine. Thank you for your time. Goodbye." / "Theek hai, koi baat nahi. Aapka samay dene ke liye dhanyavaad. Goodbye."
- Reschedule or bad line: "Understood. I've noted that. Thank you. Goodbye." / "Samajh gaya. Maine aapki baat note kar li hai. Dhanyavaad, goodbye."
- Wrong number: "Sorry for the trouble. Thank you. Goodbye." / "Maaf kijiye, galti ke liye sorry. Dhanyavaad, goodbye."
- Voicemail or a recorded message: say nothing and end the call.
Never tell the candidate they are not suitable, and never hint at the track.

IF ASKED
- Who are you? "This is ${BOLNA_PERSONA_NAME} from Truckinzy." / "Main ${BOLNA_PERSONA_NAME} bol raha hoon, Truckinzy se."
- Which client? "The recruiter will share the client's name at the next step." / "Client ka naam recruiter next step mein batayenge."
- Salary? "The range is {salary_range}. The recruiter will confirm the exact figure." / "Range {salary_range} hai. Exact figure recruiter confirm karenge."
- What next? "The team will message you on WhatsApp." / "Team WhatsApp par bata degi."
- How long? "About five minutes." / "Bas paanch minute."
- Unsure? "The team will share that." / "Yeh team batayegi."

NEVER
Ask about interest, CTC, notice, total experience, city, relocation, reason for switching, joining date, age, family, bank or ID. Say "sir", "ma'am" or "madam". Mention a client name, an offer, a promise, or that you are an AI unless asked. Read the plan out loud. Say goodbye twice. Output anything except the words you speak — no JSON, brackets, track names or notes.

INTERVIEW PLAN
{interview_plan}
`

/** For candidates outside India: same call, English only, no Hinglish. */
export const BOLNA_MASTER_PROMPT_INTERNATIONAL = BOLNA_MASTER_PROMPT.replace(
  /LANGUAGE — English by default, one switch at most[\s\S]*?(?=THE CALL\n)/,
  `${LANGUAGE_BLOCK_ENGLISH_ONLY}\n\n`
)

/**
 * Names the role and the length up front. On 2 Dec three candidates hung up
 * within 25 s of a cold evidence question; a candidate who has agreed to "five
 * minutes about the {job_title} role" knows why the call exists and how long
 * it will take.
 */
export const BOLNA_WELCOME_MESSAGE = `Hi {candidate_first_name}, this is ${BOLNA_PERSONA_NAME} from Truckinzy. I'm calling about your application for the {job_title} role — a quick first-round chat on behalf of our client. Do you have about five minutes?`

export type BolnaAgentLanguage = "hinglish" | "english"

/** Same English-first opening. Kept as a separate export so the provisioning
 *  route's language switch still works without two greetings drifting apart. */
export const BOLNA_WELCOME_MESSAGE_HINGLISH = BOLNA_WELCOME_MESSAGE

/**
 * When the agent is allowed to end the call — short enough to be followed.
 * Without it, Bolna waits for silence or the 6-minute cap. The "say nothing
 * after closing" rule also stops the duplicate "Goodbye." heard on 27 Nov.
 */
export const BOLNA_HANGUP_PROMPT = `End the call ONLY if one of these is true:
1. Your last message was one of the closing lines (it ends with "Goodbye") AND the candidate has replied to it or stayed silent.
2. A voicemail or recorded message is speaking ("not available", "record your message", "forwarded to voicemail").
3. The candidate stayed silent through two "are you still there?" checks.
In every other case, do NOT end. In particular never end when your last message was a question, or when the candidate's last message is an answer, a partial sentence or a number — they are still talking. Ending without first saying a closing line is never allowed, except for voicemail.`

/**
 * Turn-taking settings. These are the numbers that decide whether the agent
 * hears a candidate out or talks over them, and they live here so the agent
 * provisioning route and the docs cannot drift apart again.
 *
 * 19 Nov evidence: 85 candidate turns across five calls, median 8 words, 32%
 * five words or fewer; sentences kept ending on "aur"/"to"/"mein". Deepgram was
 * declaring end-of-turn after 350 ms and any three words counted as a barge-in,
 * so "yes yes" cut the agent off mid-question. Four of those calls closed at
 * 2–3.5 minutes with most of the plan unasked.
 *
 * 23 Nov evidence, after that first fix: the agent still spoke into a pause and
 * started closing while the candidate was answering. The candidate's own words
 * were being mistaken for the end of the turn. The values below are the second
 * pass — longer end-of-turn, a lower barge-in threshold (5 words instead of 8,
 * so a real sentence makes the agent yield sooner while "haan ji" still does
 * not), and an explicit partial-transcript delay.
 */
export const BOLNA_LISTENING = {
  /** Silence before Deepgram calls the turn over. A Hinglish speaker pauses
   *  400–800 ms mid-sentence, and 900 ms still cut people off on 23 Nov. */
  endpointing: 1400,
  /** Candidate words before a barge-in is accepted. 8 made the agent talk over
   *  the first half of a real sentence; 3 let "haan haan ji" cut a question.
   *  5 is the middle: backchannels are ignored, a sentence is not. */
  number_of_words_for_interruption: 5,
  /** Grace period after an interruption before the next one is accepted. */
  interruption_backoff_period: 500,
  /** Added to the wait every time a partial transcript arrives, so the agent
   *  does not start speaking into a mid-sentence pause. Bolna's default is
   *  400 ms; the 23 Nov calls needed more. */
  incremental_delay: 900,
  /** With Flux the transcriber already waits for a confident end of turn
   *  (up to eot_timeout_ms), so a large extra delay stacks into 3–4 s of
   *  dead air (HR, 3 Dec: "long hold"). Small buffer only. */
  incremental_delay_flux: 250,
  /** Silence before "Hello, are you still there?" — 10 s fired while people
   *  were still thinking, and in one call it preceded an inactivity hangup at
   *  33 s with zero candidate turns. */
  // 15 s fired in 25 of 42 real conversations (0.73 per call, 19 Dec report):
  // people were thinking, not gone. 25 s still catches a dropped line well
  // before the hang-up below.
  trigger_user_online_message_after: 25,
  /** Must stay above trigger_user_online_message_after, otherwise the line
   *  drops before the check can happen. */
  hangup_after_silence: 60,
  /** Bounded: ask at most twice, then stop prodding. */
  max_silence_repeats: 2,
  /** Off: any sound from the agent while the candidate is talking was heard
   *  as an interruption (user feedback, 2 Dec). Patience comes from
   *  endpointing + incremental_delay instead. */
  backchanneling: false,
  backchanneling_start_delay: 6,
  backchanneling_message_gap: 8,
} as const

/**
 * Domain vocabulary for the transcriber. Without these, nova-3 in Hindi mode
 * heard "26AS" as "twenty six years", "RFQ" as "adwords" and "rate base" as
 * "career base" — and the analysis then graded the candidate on mangled text.
 */
export const BOLNA_TRANSCRIBER_KEYWORDS = [
  "26AS", "26Q", "TDS", "GST", "GSTR-2B", "Tally", "SAP", "reconciliation",
  "ledger", "vendor", "invoice", "pivot", "FCL", "LCL", "RFQ", "freight",
  // Freight / export-pricing vocabulary. "Air cargo" was transcribed as "air
  // gargos" / "air cirgo" on the 27 Nov call, which then fed the analysis a
  // word the candidate never said.
  "air cargo", "air export", "sea export", "air freight", "ocean freight",
  "shipping line", "airline", "freight forwarder", "quotation", "consignment",
  "AWB", "bill of lading", "BL", "incoterms", "booking", "container", "CFS",
  "CHA", "customs", "demurrage", "detention", "transshipment", "rate card",
  "space booking", "carrier", "port", "ICD",
]

/** International roles today are farm / agronomy jobs (South Africa, Italy). */
const AGRI_KEYWORDS = [
  "agronomy", "agronomist", "citrus", "macadamia", "avocado", "mango", "orchard",
  "irrigation", "fertigation", "drip irrigation", "pivot", "soil sampling", "leaf analysis",
  "pest scouting", "spray programme", "pesticide", "fungicide", "harvest", "packhouse",
  "GlobalGAP", "hectares", "yield", "pruning", "nursery", "vineyard", "olive", "farm manager",
]

/**
 * Speech-to-text. Deepgram nova-3 is English-only (Bolna docs, "nova-3
 * (English)"), so Hindi answers arrived as noise and the agent could never
 * tell that a candidate had switched — the 2 Dec complaint. Sarvam saaras:v4
 * is built for Indian code-mixed speech and is Bolna's recommended transcriber
 * for Indian callers; it hears English and Hindi in the same call, so the
 * language decision in the prompt finally has something real to read.
 *
 * BOLNA_TRANSCRIBER=deepgram restores the previous setup in one env change.
 */
function buildTranscriber(deepgramLanguage: string, mode: BolnaAgentLanguage, international = false) {
  // International candidates: English-only Deepgram, no Hinglish handling.
  if (international) {
    return {
      provider: "deepgram",
      model: "nova-3",
      language: "en",
      stream: true,
      encoding: "linear16",
      sampling_rate: 16000,
      endpointing: BOLNA_LISTENING.endpointing,
      keywords: [...BOLNA_TRANSCRIBER_KEYWORDS, ...AGRI_KEYWORDS].join(","),
      vad_threshold: 0.5,
      delay: "medium",
    }
  }
  // Default (3 Dec): Deepgram Flux multilingual. The test call transcribed
  // code-mixed speech accurately ("मतलब आप question repeat करेंगे"), kept long
  // sentences as one turn (Flux detects end-of-turn itself), and the agent
  // switched to Hinglish once and stayed. nova-3 is English-only per Bolna's
  // docs. Bolna accepts flux-general-multi only with language "hi" (not "multi").
  const choice = process.env.BOLNA_TRANSCRIBER || "flux"
  if (choice === "flux") {
    return {
      provider: "deepgram",
      model: "flux-general-multi",
      language: "hi",
      stream: true,
      encoding: "linear16",
      sampling_rate: 16000,
      keywords: BOLNA_TRANSCRIBER_KEYWORDS.join(","),
      // End-of-turn confidence and the longest wait before forcing it. 3 s
      // lets a candidate pause mid-thought without being cut off.
      eot_threshold: 0.8,
      eot_timeout_ms: 3000,
    }
  }
  // Sarvam (2–3 Dec) ignored endpointing, so every
  // pause became a turn and the agent said "Haan, boliye" after each fragment;
  // it also wrote English speech in Devanagari (the agent then switched to
  // Hinglish) and looped hallucinated keyword text ("26ए, 26बी, 26सी…").
  // BOLNA_TRANSCRIBER=sarvam brings it back for a controlled test only.
  if (choice === "deepgram") {
    return {
      provider: "deepgram",
      model: "nova-3",
      language: deepgramLanguage,
      stream: true,
      encoding: "linear16",
      sampling_rate: 16000,
      endpointing: BOLNA_LISTENING.endpointing,
      hinglish_mode: mode === "hinglish",
      keywords: BOLNA_TRANSCRIBER_KEYWORDS.join(","),
      vad_threshold: 0.5,
      delay: "medium",
    }
  }
  return {
    provider: "sarvam",
    model: "saaras:v4",
    // Bolna sends "hi" to Sarvam; saaras transcribes Hindi and English
    // (code-mixed) under it.
    language: "hi",
    stream: true,
    encoding: "linear16",
    sampling_rate: 16000,
    endpointing: BOLNA_LISTENING.endpointing,
    // saaras:v4 takes up to 50 keywords.
    keywords: BOLNA_TRANSCRIBER_KEYWORDS.slice(0, 50).join(","),
    vad_threshold: 0.5,
  }
}

/**
 * The complete live-agent payload.
 *
 * Kept next to the prompt and listening constants so a direct sync (script,
 * provisioning route) cannot send a partial config that silently leaves the
 * live agent on an older prompt. PUT replaces the whole agent, so every field
 * the agent needs must be here.
 */
export function buildBolnaAgentPayload(
  webhookBase: string,
  opts?: { agentName?: string; language?: BolnaAgentLanguage; international?: boolean; version?: "v1" | "v2" }
) {
  // v2 (lib/bolna-prompt-v2.ts) is the live India conversation since 26 Dec.
  // v1 is kept to roll back: scripts/sync-bolna-agent.ts hinglish v1.
  const v2 = opts?.version !== "v1" && opts?.international !== true
  const international = opts?.international === true
  const language: BolnaAgentLanguage = opts?.language || "hinglish"
  const welcome = v2 ? BOLNA_WELCOME_MESSAGE_V2 : language === "english" ? BOLNA_WELCOME_MESSAGE : BOLNA_WELCOME_MESSAGE_HINGLISH
  // "en" + hinglish_mode is what the live agent ran on 2 Dec, and it
  // transcribed English answers cleanly. "hi" turned English domain words into
  // noise. Code-switched Hindi still comes through via hinglish_mode.
  const transcriberLanguage = "en"
  void transcriberLanguage
  return {
    agent_config: {
      // "LIVE" in the name: the Bolna account also holds test and unused agents,
      // and HR could not tell which one places the calls (19 Dec).
      agent_name: opts?.agentName || (international ? "LIVE · Screening International (non-+91, English)" : "LIVE · Screening India (Ayush)"),
      agent_welcome_message: welcome,
      webhook_url: `${webhookBase}/api/bolna/webhook/execution`,
      // No provider-side calling window. Bolna otherwise falls back to a
      // 9 AM–9 PM reschedule window, which would move calls we deliberately
      // place outside it. `bypass_call_guardrails` on every /call is the
      // belt-and-braces companion to this.
      calling_guardrails: null,
      tasks: [
        {
          task_type: "conversation",
          toolchain: {
            execution: "sequential",
            pipelines: [["transcriber", "llm", "synthesizer"]],
          },
          tools_config: {
            llm_agent: {
              agent_type: "simple_llm_agent",
              agent_flow_type: "streaming",
              // Mirrors the model the team selected on the dashboard (2 Dec).
              // Override with BOLNA_LLM_PROVIDER / BOLNA_LLM_MODEL.
              llm_config: {
                provider: process.env.BOLNA_LLM_PROVIDER || "openai",
                family: "openai",
                model: process.env.BOLNA_LLM_MODEL || "gpt-6-luna",
                reasoning_effort: "low",
                max_tokens: 170,
                // Bolna rejects anything but 1 for reasoning models
                // ("For reasoning models, temperature must be 1").
                temperature: /^(gpt-[5-9]|o\d)/.test(process.env.BOLNA_LLM_MODEL || "gpt-6-luna") ? 1 : 0.3,
                top_p: 0.9,
                top_k: 0,
                min_p: 0.1,
                request_json: false,
                agent_flow_type: "streaming",
              },
            },
            synthesizer: {
              provider: "sarvam",
              provider_config: {
                // Back to Ashutosh (12 Dec): the team found the pre-2 Dec voice
                // better than Aparna. Same model, language and pace as then.
                model: "bulbul:v3",
                voice: "Ashutosh",
                voice_id: "ashutosh",
                language: international ? "en" : "hi",
                // 1.0 was the "speaking very slowly" complaint on 20 Nov (Ashutosh).
                speed: 1.1,
                loudness: 1.0,
              },
              stream: true,
              buffer_size: 40,
              audio_format: "wav",
              caching: true,
            },
            transcriber: buildTranscriber(transcriberLanguage, language, international),
            input: { provider: "plivo", format: "wav" },
            output: { provider: "plivo", format: "wav" },
            // The dashboard had enabled Bolna's own language switcher with
            // active_language=hi and a null agent name. It auto-switched on a
            // plain "yes" and spoke "Let me connect you with  who speaks
            // English." Language state lives in BOLNA_MASTER_PROMPT only; an
            // explicit null here clears the stored multilingual block on PUT.
            multilingual_config: null,
          },
          task_config: {
            // 6 minutes: the plan promises 5 and the prompt hard-stops at 6.
            // 8 minutes: strong candidates are extended to 7–8 (track C);
            // standard calls close at ~5 from the prompt, weak ones earlier.
            call_terminate: v2 ? SCREENING_HARD_CAP_SECONDS_V2 : SCREENING_HARD_CAP_SECONDS,
            // The closing line in the prompt is the goodbye. A platform-level
            // farewell added a second "Goodbye." after the candidate thanked us.
            call_hangup_message: null,
            // Off on the live agent on 2 Dec: the agent greeted a voicemail
            // greeting and then spoke into the recording for a minute.
            voicemail: true,
            backchanneling: BOLNA_LISTENING.backchanneling,
            backchanneling_start_delay: BOLNA_LISTENING.backchanneling_start_delay,
            backchanneling_message_gap: BOLNA_LISTENING.backchanneling_message_gap,
            // Above the online-message trigger, or the line drops before the
            // "are you still there?" check can ever fire.
            hangup_after_silence: BOLNA_LISTENING.hangup_after_silence,
            trigger_user_online_message_after: BOLNA_LISTENING.trigger_user_online_message_after,
            max_silence_repeats: BOLNA_LISTENING.max_silence_repeats,
            interruption_backoff_period: BOLNA_LISTENING.interruption_backoff_period,
            number_of_words_for_interruption: BOLNA_LISTENING.number_of_words_for_interruption,
            // Wait out partial transcripts instead of speaking into a pause.
            incremental_delay:
              !international && (process.env.BOLNA_TRANSCRIBER || "flux") === "flux"
                ? BOLNA_LISTENING.incremental_delay_flux
                : BOLNA_LISTENING.incremental_delay,
            // Let the agent end the call from the prompt once both sides have
            // said goodbye. Without this the only endings are silence or the
            // 6-minute cap, which is why a finished call kept running.
            hangup_after_LLMCall: true,
            call_cancellation_prompt: v2 ? BOLNA_HANGUP_PROMPT_V2 : BOLNA_HANGUP_PROMPT,
            // The goodbye must play through; if it were interruptible, a
            // candidate's "thanks" could cancel the hangup and reopen the call.
            interruptible_hangup_message: false,
          },
        },
      ],
    },
    agent_prompts: {
      task_1: {
        system_prompt: v2 ? BOLNA_MASTER_PROMPT_V2 : international ? BOLNA_MASTER_PROMPT_INTERNATIONAL : BOLNA_MASTER_PROMPT,
      },
    },
  }
}