/**
 * Words that change per call: the opener, the starting language and the answer
 * to "which company?". Sent as Bolna variables, so one agent serves every role.
 * Pure. Agents on the older prompt simply ignore the extra variables.
 */
export type StartLanguage = "Hinglish" | "English"

const SENIOR = /\b(senior|sr\.?|head|gm|agm|avp|vp|director|chief|regional|zonal|national|general manager)\b/i
const OPERATIONS =
  /\b(driver|fleet|dispatch(er)?|warehouse|store|godown|traffic|transport|truck|vehicle|tracking|loading|field|counter|workshop|body ?shop|maintenance|mechanic|technician|supervisor|incharge|in-charge|pod|di?ese?i?l|desiel|trip|hub|delivery|rider|operations?|coordinator|ets)\b/i
const OFFICE =
  /\b(sales|marketing|hr|human resource|talent|recruit|account|finance|purchase|procurement|crm|relationship|kam|customer|agronom|edp|mis|data ent)/i

/** Hinglish for operations roles, English for the rest (founder, 26 Dec). */
export function startLanguageFor(jobTitle: string | null | undefined, phoneE164?: string | null): StartLanguage {
  if (phoneE164 && !phoneE164.startsWith("+91")) return "English"
  const t = String(jobTitle || "")
  if (SENIOR.test(t)) return "English"
  if (OPERATIONS.test(t) && !OFFICE.test(t)) return "Hinglish"
  return "English"
}

/** Roles for people without a job history: ask about training, not past cases. */
export function isFresherRole(jobTitle: string | null | undefined, experienceMax?: unknown): boolean {
  if (/\b(fresher|intern(ship)?|trainee|apprentice|graduate|entry[- ]level)\b/i.test(String(jobTitle || ""))) return true
  const max = Number(experienceMax)
  return experienceMax != null && String(experienceMax).trim() !== "" && Number.isFinite(max) && max <= 1
}

const tidyRole = (title: unknown) => String(title || "").replace(/\s*[-–]\s*(fresher|delhi|mumbai)\s*$/i, "").replace(/\s+/g, " ").trim()

export function openingLine(input: { firstName: string; jobTitle: string; outbound: boolean; language: StartLanguage }): string {
  const name = input.firstName.replace(/[^\p{L}\p{M}' -]/gu, "").trim()
  const hi = name && name.toLowerCase() !== "there" ? `Hi ${name}` : "Hello"
  const role = tidyRole(input.jobTitle)
  if (input.language === "Hinglish") {
    if (!role) return `${hi}, main Truckinzy se Ayush. Aapki job application ke baare mein baat karni thi. Abhi baat kar sakte hain?`
    return input.outbound
      ? `${hi}, main Truckinzy se Ayush. ${role} job ke liye call kiya. Abhi baat ho sakti hai?`
      : `${hi}, main Truckinzy se Ayush. Aapki ${role} application ke liye call kiya. Abhi baat karein?`
  }
  if (!role) return `${hi}, Ayush from Truckinzy here, about your job application. Good time to talk?`
  return input.outbound
    ? `${hi}, Ayush from Truckinzy here, about a ${role} role. Good time to talk?`
    : `${hi}, Ayush from Truckinzy here, about your ${role} application. Good time to talk?`
}

export function clientAnswer(clientName: string | null | undefined): string {
  const c = String(clientName || "").trim()
  if (!c || /confidential|undisclosed|^n\/?a$|^client$|^-$/i.test(c)) return "The recruiter will share the client's name at the next step."
  return `The job is with ${c}.`
}

export function withCallVariables(userData: Record<string, unknown>, phoneE164: string): Record<string, unknown> {
  const s = (k: string) => String(userData[k] ?? "").trim()
  const language = startLanguageFor(s("job_title"), phoneE164)
  const firstName = s("candidate_first_name") || s("candidate_name").split(/\s+/)[0] || ""
  return {
    ...userData,
    start_language: language,
    opening_line: openingLine({ firstName, jobTitle: s("job_title"), outbound: s("origin") === "outbound", language }),
    client_answer: clientAnswer(s("hiring_company_name") || s("client_name")),
    candidate_level: isFresherRole(s("job_title"), userData.experience_max) ? "FRESHER" : "EXPERIENCED",
  }
}
