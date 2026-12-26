/**
 * "Call me after half an hour" / "kal shaam ko" / "6 baje" -> a real time.
 *
 * Pure, IST only. Returns null when the words do not contain a time ("later",
 * "baad mein"): the caller then offers slots instead of guessing.
 */
const MIN = 60_000
const IST = 330 * MIN
const OPEN_HOUR = 8
const CLOSE_HOUR = 21

/** Devanagari and Hinglish words -> the tokens the rules below read. */
const NORMALISE: Array<[RegExp, string]> = [
  [/[०-९]/g, ""], // replaced digit by digit below
  [/आधे?\s*घंटे?|aadhe?\s*ghant[ae]|adha\s*ghanta|half an hour|half hour/g, " 30 minutes "],
  [/डेढ़\s*घंटे?|dedh\s*ghant[ae]/g, " 90 minutes "],
  [/an hour|ek ghant[ae]|एक\s*घंटे?/g, " 1 hour "],
  [/परसों|parso(n)?|day after tomorrow/g, " dayafter "],
  [/कल|\bkal\b|tomorrow|tmrw/g, " tomorrow "],
  [/आज|\baaj\b/g, " today "],
  [/सुबह|\bsubah\b|\bsubeh\b/g, " morning "],
  [/दोपहर|dopahar|dopeher/g, " afternoon "],
  [/शाम|\bshaam\b|\bsham\b/g, " evening "],
  [/रात|\braat\b/g, " night "],
  [/घंटे|घंटा|ghant[ae]|\bhrs?\b/g, " hour "],
  [/मिनट|\bminute\b|\bmins?\b|minat/g, " minutes "],
  [/बजे|\bbaje\b|o'?\s?clock/g, " oclock "],
]

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, twenty: 20, thirty: 30, forty: 40,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, che: 6, saat: 7, aath: 8, nau: 9, das: 10, gyarah: 11, barah: 12,
  "एक": 1, "दो": 2, "तीन": 3, "चार": 4, "पांच": 5, "पाँच": 5, "छह": 6, "छे": 6, "सात": 7, "आठ": 8, "नौ": 9, "दस": 10, "ग्यारह": 11, "बारह": 12,
}
const WEEKDAYS: Array<[RegExp, number]> = [
  [/\bsunday\b|raviwar|रविवार/, 0], [/\bmonday\b|somwar|सोमवार/, 1], [/\btuesday\b|mangalwar|मंगलवार/, 2],
  [/\bwednesday\b|budhwar|बुधवार/, 3], [/\bthursday\b|guruwar|गुरुवार/, 4], [/\bfriday\b|shukrawar|शुक्रवार/, 5],
  [/\bsaturday\b|shaniwar|शनिवार/, 6],
]

function normalise(raw: string): string {
  let t = ` ${String(raw || "").toLowerCase()} `
  t = t.replace(/[०-९]/g, (d) => String("०१२३४५६७८९".indexOf(d)))
  for (const [re, to] of NORMALISE.slice(1)) t = t.replace(re, to)
  t = t.replace(/a\.m\.?/g, "am").replace(/p\.m\.?/g, "pm")
  // Number words count only right before a unit, so "ek baar" or "do call" is not a number.
  t = t.replace(/([a-z\u0900-\u097f]+)(?=\s+(?:minutes|hour|hours|oclock|am\b|pm\b))/g, (w) => (w in NUMBERS ? String(NUMBERS[w]) : w))
  // "after six", "around five": people rarely say "o'clock".
  t = t.replace(/\b(at|after|around|by)\s+([a-z]+)\b(?!\s*(?:days?|weeks?|months?|years?))/g, (m, p, w) => (w in NUMBERS && NUMBERS[w] <= 12 ? `${p} ${NUMBERS[w]}` : m))
  return t.replace(/\s+/g, " ")
}

/** Wall-clock IST parts -> instant. */
function ist(y: number, m: number, d: number, hh: number, mm: number): Date {
  return new Date(Date.UTC(y, m, d, hh, mm) - IST)
}

/** Keep a promised time inside 8 am – 9 pm IST. */
export function clampToCallingDay(at: Date): Date {
  const l = new Date(at.getTime() + IST)
  const h = l.getUTCHours()
  if (h >= OPEN_HOUR && h < CLOSE_HOUR) return at
  const day = l.getUTCDate() + (h >= CLOSE_HOUR ? 1 : 0)
  return ist(l.getUTCFullYear(), l.getUTCMonth(), day, 10, 0)
}

export function parseCallbackPhrase(raw: string, now: Date = new Date()): Date | null {
  const t = normalise(raw)
  if (!t.trim()) return null

  const rel = t.match(/(\d{1,3})\s*(?:-|to)?\s*(?:\d{1,3}\s*)?(minutes|hours?)\b/)
  if (rel) {
    const n = Number(rel[1])
    const ms = rel[2].startsWith("min") ? n * MIN : n * 60 * MIN
    if (n > 0 && ms <= 48 * 60 * MIN) return clampToCallingDay(new Date(now.getTime() + ms))
  }

  const l = new Date(now.getTime() + IST)
  const [y, mo, d] = [l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate()]
  let dayOffset: number | null = null
  if (t.includes(" dayafter ")) dayOffset = 2
  else if (t.includes(" tomorrow ")) dayOffset = 1
  else if (t.includes(" today ")) dayOffset = 0
  else {
    const wd = WEEKDAYS.find(([re]) => re.test(t))
    if (wd) dayOffset = (wd[1] - l.getUTCDay() + 7) % 7 || 7
  }
  const part = /(morning|afternoon|evening|night)/.exec(t)?.[1] || null

  let hour: number | null = null
  let minute = 0
  const clock =
    t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|oclock)\b/) ||
    t.match(/\b(\d{1,2})[:.](\d{2})\b()/) ||
    t.match(/\b(?:at|after|around|by)\s+(\d{1,2})()\b(?!\s*(?:minutes|hour|days?|years?))()/)
  if (clock) {
    hour = Number(clock[1])
    minute = Number(clock[2] || 0)
    if (hour > 23 || minute > 59) return null
    if (hour <= 12) {
      if (clock[3] === "pm") hour = (hour % 12) + 12
      else if (clock[3] === "am") hour = hour % 12
      else if (part === "evening" || part === "night" || part === "afternoon") hour = (hour % 12) + 12
      // No am/pm: nobody means 6 in the morning for a phone call.
      else if (hour < 8) hour += 12
      else if (hour < 12 && part !== "morning" && !dayOffset && ist(y, mo, d, hour, minute) <= now && hour + 12 < CLOSE_HOUR) hour += 12
    }
  } else if (part) {
    hour = { morning: 10, afternoon: 14, evening: 18, night: 20 }[part] as number
  } else if (dayOffset) {
    hour = 11
  } else {
    return null
  }

  let at = ist(y, mo, d + (dayOffset ?? 0), hour, minute)
  if (at.getTime() < now.getTime() + 2 * MIN) at = ist(y, mo, d + (dayOffset ?? 0) + 1, hour, minute)
  return clampToCallingDay(at)
}

/** "today, 6:30 pm" / "tomorrow, 11:00 am" / "Mon 28 Dec, 11:00 am" in IST. */
export function describeIst(at: Date, now: Date = new Date()): string {
  const day = (x: Date) => Math.floor((x.getTime() + IST) / 86_400_000)
  const time = at.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase()
  const diff = day(at) - day(now)
  if (diff === 0) return `today, ${time}`
  if (diff === 1) return `tomorrow, ${time}`
  return `${at.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" })}, ${time}`
}
