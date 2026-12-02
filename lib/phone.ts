import { GoogleGenerativeAI } from "@google/generative-ai"
import { logger } from "@/lib/logger"

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "")
const MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite-preview"

/**
 * Canonical E.164 phone format (e.g. "+919932338847"). Single source of truth
 * for BOTH sending (WhatsApp, Bolna, Plivo) and receiving (Meta webhook lookup)
 * so a candidate stored as "+91-99323 38847" always matches a sender "919932338847".
 *
 * Rules:
 *  - strip all non-digits
 *  - drop leading national "0"
 *  - 10 digits       -> +91XXXXXXXXXX (India)
 *  - 12 digits, 91.. -> +91XXXXXXXXXX
 *  - >12 digits, 91..-> truncate to last 12, keep 91
 *  - other leading country codes (as explicit "+<CC>...") are preserved; a bare
 *    non-10/12 digit blob is left unpadded (handled by LLM fallback, not invented here)
 * Returns "" only when the input is null/empty.
 */
/**
 * Country dial code from free-text location ("Cape Town, South Africa",
 * "Hoedspruit, Limpopo", "Abu Dhabi, UAE"). Null when the text names no
 * country we recognise — callers must then not guess.
 */
const COUNTRY_HINTS: Array<[RegExp, string]> = [
  [/south africa|limpopo|gauteng|western cape|eastern cape|northern cape|free state|mpumalanga|kwazulu|\bnatal\b|johannesburg|pretoria|durban|cape town/i, "27"],
  [/\bital(y|ia)\b|milan|rome|roma|sicily|sicilia|puglia|apulia|tuscany|toscana|veneto|lombard/i, "39"],
  [/new zealand|auckland|waikato|wellington,? nz/i, "64"],
  [/\buae\b|united arab|dubai|abu dhabi|sharjah|ajman/i, "971"],
  [/saudi|riyadh|jeddah|dammam/i, "966"],
  [/qatar|doha/i, "974"],
  [/oman|muscat/i, "968"],
  [/kuwait/i, "965"],
  [/nigeria|lagos|abuja/i, "234"],
  [/zambia|lusaka/i, "260"],
  [/kenya|nairobi/i, "254"],
  [/nepal|kathmandu/i, "977"],
  [/\bindia\b|maharashtra|haryana|delhi|karnataka|tamil nadu|gujarat|kolkata|mumbai|bengaluru|bangalore|hyderabad|chennai|pune/i, "91"],
]

export function dialCodeForLocation(text: string | null | undefined): string | null {
  const t = String(text || "")
  if (!t.trim()) return null
  for (const [re, cc] of COUNTRY_HINTS) if (re.test(t)) return cc
  return null
}

/**
 * Rules:
 *  - strip all non-digits; an explicit "+<CC>" is trusted
 *  - "+91 0…" is never a real Indian number: it is a foreign local number
 *    ("082 …") that something prefixed with +91. 19 South African, NZ and UAE
 *    candidates were stored like this on 2 Dec, so every call would have rung
 *    a wrong number in India. With a country hint it is repaired; without one
 *    it is rejected ("").
 *  - a national "0" is dropped, then:
 *      10 digits starting 6–9 -> +91 (Indian mobile)
 *      12 digits starting 91  -> +91…
 *      anything else          -> +<hint><digits> when a hint is given, else ""
 *    The old fallback invented "+91" for any shape it did not recognise.
 */
export function toE164(phone: string | null | undefined, defaultDialCode?: string | null): string {
  if (!phone) return ""

  const raw = String(phone).trim()
  let cleaned = raw.replace(/\D/g, "")
  if (!cleaned) return ""
  const hint = defaultDialCode ? String(defaultDialCode).replace(/\D/g, "") : ""

  const hasExplicitCc = /^\+\s*\d/.test(raw) || /^00[1-9]/.test(cleaned)
  if (/^00[1-9]/.test(cleaned)) cleaned = cleaned.slice(2)

  // "+91 0xx…" / "910xx…": a foreign national number wearing an Indian prefix.
  if (/^910\d{8,10}$/.test(cleaned)) {
    const national = cleaned.slice(3)
    if (hint && hint !== "91") return `+${hint}${national}`
    return ""
  }

  if (hasExplicitCc) {
    while (cleaned.startsWith("0")) cleaned = cleaned.substring(1)
    return `+${cleaned}`
  }

  while (cleaned.startsWith("0")) cleaned = cleaned.substring(1)

  if (hint && hint !== "91") {
    // A local number for a non-Indian candidate.
    if (cleaned.startsWith(hint) && cleaned.length > hint.length + 6) return `+${cleaned}`
    return `+${hint}${cleaned}`
  }

  if (cleaned.length === 10 && /^[6-9]/.test(cleaned)) return `+91${cleaned}`
  if (cleaned.length === 12 && cleaned.startsWith("91") && /^[6-9]/.test(cleaned.slice(2))) return `+${cleaned}`
  if (cleaned.length > 12 && cleaned.startsWith("91")) {
    const tail = cleaned.substring(cleaned.length - 10)
    if (/^[6-9]/.test(tail)) return `+91${tail}`
  }
  if (hint === "91" && cleaned.length === 10) return `+91${cleaned}`

  // Unknown shape and no country to go on: do not invent one.
  return ""
}

/** Normalize to the 12-digit dial format Meta/Bolna expect without the "+" (e.g. "919932338847"). */
export function toDial(phone: string | null | undefined): string {
  const e164 = toE164(phone)
  return e164.replace(/\D/g, "")
}

/**
 * LLM-assisted normalization for truly ambiguous numbers (wrong digit count,
 * possible non-India country code, obvious transcription typos). Returns the
 * canonical E.164 string or null when it can't be trusted.
 */
export async function normalizePhoneWithLlm(raw: string | null | undefined): Promise<string | null> {
  const candidate = toE164(raw)
  if (!candidate) return null
  const digits = candidate.replace(/\D/g, "")
  // Deterministic path is good enough for standard 10/12-digit Indian numbers.
  if (digits.length === 12) return candidate

  if (!process.env.GEMINI_API_KEY) return null
  try {
    const model = genAI.getGenerativeModel({ model: MODEL })
    const result = await model.generateContent(
      `You are normalizing an Indian job candidate's phone number that appeared in a resume/upload and is hard to parse.
RAW INPUT: "${raw ?? ""}"
DETERMINISTIC PARSED: "${candidate}"
Return the single most likely correct phone number as a JSON object: {"phone": "string in E.164 form like +919932338847"}.
Rules: most candidates are Indian (10-digit mobiles starting 6-9 get +91), but some are abroad. If the number is clearly a foreign local number (for example starts with 0 and is not 10 digits) and you cannot tell the country, set phone to "" (empty). If digits appear missing/duplicated, correct the most likely typo (common drops of a repeated digit). If you cannot make a confident correction, set phone to "" (empty).
Return ONLY valid JSON, no extra text.`
    )
    const text = result.response.text().trim()
    const cleaned = text.replace(/^```json\s*/i, "").replace(/```$/, "").trim()
    const parsed = JSON.parse(cleaned)
    const phone = String(parsed?.phone || "").trim()
    if (!phone) return null
    const normalized = toE164(phone)
    return normalized && normalized.replace(/\D/g, "").length >= 12 ? normalized : null
  } catch (err: any) {
    logger.warn("LLM phone normalization failed", { raw, error: err?.message })
    return null
  }
}

/** Best effort resolution used on write paths: deterministic first, LLM only if needed. */
export async function resolvePhone(raw: string | null | undefined): Promise<{ e164: string; llm: boolean }> {
  if (!raw) return { e164: "", llm: false }
  const deterministic = toE164(raw)
  const digits = deterministic.replace(/\D/g, "")
  if (digits.length === 12) return { e164: deterministic, llm: false }
  const llm = await normalizePhoneWithLlm(raw)
  return { e164: llm || deterministic, llm: !!llm && digits.length < 12 }
}