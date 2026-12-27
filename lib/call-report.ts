import { isWithinSystemCallingHours } from "@/lib/call-gate-policy"

/**
 * The daily call analysis. Main question (founder, 26 Dec): do weak candidates
 * leave the call early, and do strong ones get the time? Pure; the loader and
 * email are in lib/call-report-data.ts.
 */
export type Band = "weak" | "standard" | "strong" | "unscored"

export interface ReportCall {
  participantId: string
  name: string
  role: string
  durationSec: number
  /** 0–10. */
  score: number | null
  recommendation: string | null
  classification: string | null
  earlyExit: boolean
  costUnits: number
  hangupReason: string | null
  hangupBy: string | null
  endedAt: string
  agentId: string | null
  signals: { ending?: string; helloTurns?: number; agentEndedEarly?: boolean } | null
  rating: number | null
  /** What they wrote on WhatsApp after rating the call. */
  review?: string | null
}

/** Weak calls should be over by here; strong ones should not end before here. */
export const WEAK_MAX_SEC = 240
export const STRONG_MIN_SEC = 240
/** Shorter than this nobody was interviewed. */
export const TALKED_SEC = 45

export function bandOf(c: Pick<ReportCall, "score" | "recommendation" | "earlyExit">): Band {
  if (c.earlyExit || c.recommendation === "not_a_fit") return "weak"
  if (c.score == null) return "unscored"
  if (c.score <= 3) return "weak"
  if (c.score >= 7) return "strong"
  return "standard"
}

export interface BandRow {
  band: Band
  calls: number
  avgSec: number
  longestSec: number
  minutes: number
  cost: number
  atCap: number
}

export interface CallReport {
  dials: number
  answered: number
  talked: number
  finished: number
  bands: BandRow[]
  weakTooLong: ReportCall[]
  strongCutShort: ReportCall[]
  capHits: ReportCall[]
  endings: Record<string, number>
  agentHungUp: number
  helloLoops: number
  ratingAvg: number | null
  ratings: number
  ratingCounts: { good: number; okay: number; notGood: number }
  /** Calls with a written review, worst rating first. */
  reviews: ReportCall[]
  /** Calls placed outside 8 am – 9 pm IST. */
  outsideHours: number
}

export function capFor(agentId: string | null, canaryId: string | null | undefined): number {
  return canaryId && agentId === canaryId ? 600 : 480
}

export function buildCallReport(calls: ReportCall[], canaryId?: string | null): CallReport {
  const talked = calls.filter((c) => c.durationSec >= TALKED_SEC)
  const atCap = (c: ReportCall) => c.durationSec >= capFor(c.agentId, canaryId) - 15
  const bands = (["weak", "standard", "strong", "unscored"] as Band[]).map((band): BandRow => {
    const rows = talked.filter((c) => bandOf(c) === band)
    const sec = rows.reduce((n, c) => n + c.durationSec, 0)
    return {
      band,
      calls: rows.length,
      avgSec: rows.length ? Math.round(sec / rows.length) : 0,
      longestSec: Math.max(0, ...rows.map((c) => c.durationSec)),
      minutes: Math.round(sec / 6) / 10,
      cost: Math.round(rows.reduce((n, c) => n + c.costUnits, 0)),
      atCap: rows.filter(atCap).length,
    }
  })
  const endings: Record<string, number> = {}
  for (const c of calls) if (c.signals?.ending) endings[c.signals.ending] = (endings[c.signals.ending] || 0) + 1
  const rated = calls.filter((c) => c.rating != null)
  const longestFirst = (a: ReportCall, b: ReportCall) => b.durationSec - a.durationSec
  return {
    dials: calls.length,
    answered: calls.filter((c) => c.durationSec > 0).length,
    talked: talked.length,
    finished: calls.filter((c) => c.classification === "screened").length,
    bands,
    weakTooLong: talked.filter((c) => bandOf(c) === "weak" && c.durationSec > WEAK_MAX_SEC).sort(longestFirst),
    strongCutShort: talked.filter((c) => bandOf(c) === "strong" && (c.durationSec < STRONG_MIN_SEC || atCap(c))),
    capHits: talked.filter(atCap).sort(longestFirst),
    endings,
    agentHungUp: calls.filter((c) => c.signals?.agentEndedEarly).length,
    helloLoops: calls.filter((c) => (c.signals?.helloTurns || 0) >= 2).length,
    ratingAvg: rated.length ? Math.round((rated.reduce((n, c) => n + (c.rating || 0), 0) / rated.length) * 10) / 10 : null,
    ratings: rated.length,
    ratingCounts: {
      good: rated.filter((c) => c.rating === 5).length,
      okay: rated.filter((c) => c.rating === 3).length,
      notGood: rated.filter((c) => c.rating === 1).length,
    },
    reviews: calls.filter((c) => c.review).sort((a, b) => (a.rating ?? 3) - (b.rating ?? 3)),
    // By when the call began: one placed at 8:58 pm may end after nine.
    outsideHours: calls.filter((c) => !isWithinSystemCallingHours(new Date(Date.parse(c.endedAt) - c.durationSec * 1000))).length,
  }
}

export const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`
export const BAND_LABEL: Record<Band, string> = { weak: "Weak", standard: "Standard", strong: "Strong", unscored: "Not scored" }
export const ENDING_LABEL: Record<string, string> = {
  screened: "Interview finished",
  opted_out: "Asked us not to call",
  wrong_person: "Wrong number",
  not_interested: "Not interested",
  already_spoke: "Said we already spoke",
  callback: "Asked for a call back",
  not_now: "Not a good time",
  missed: "Not reached",
  cut_off: "Cut off early",
  long_cut: "Cut off after a long talk",
  finished_short: "Agent closed too soon",
}

export const RATING_LABEL: Record<number, string> = { 5: "Good", 3: "Okay", 1: "Not good" }
export const ratingLine = (r: Pick<CallReport, "ratingCounts">) =>
  `Good ${r.ratingCounts.good}, Okay ${r.ratingCounts.okay}, Not good ${r.ratingCounts.notGood}.`

/** One sentence a founder can act on. */
export function headline(r: CallReport): string {
  if (!r.talked) return r.dials ? `${r.dials} calls placed, nobody talked long enough to be interviewed.` : "No calls."
  const weak = r.bands.find((b) => b.band === "weak")!
  const parts = [`${r.dials} calls, ${r.talked} conversations, ${r.finished} interviews finished.`]
  parts.push(
    !weak.calls ? "No weak candidates." : r.weakTooLong.length
      ? `${r.weakTooLong.length} of ${weak.calls} weak candidates stayed over 4 minutes.`
      : `All ${weak.calls} weak calls ended within 4 minutes.`
  )
  if (r.strongCutShort.length) parts.push(`${r.strongCutShort.length} strong candidate${r.strongCutShort.length > 1 ? "s" : ""} did not get enough time.`)
  return parts.join(" ")
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

export function reportEmailHtml(r: CallReport, day: string, link: string): string {
  const td = 'style="padding:6px 10px;border-bottom:1px solid #e4e4e7;text-align:left"'
  const list = (title: string, calls: ReportCall[]) =>
    calls.length ? `<h3 style="margin:20px 0 6px">${title}</h3><ul>${calls.slice(0, 10).map((c) => `<li>${esc(c.name)}, ${esc(c.role)}: ${mmss(c.durationSec)}${c.score != null ? `, score ${c.score}/10` : ""}</li>`).join("")}</ul>` : ""
  return `<div style="font-family:Arial,sans-serif;color:#18181b;max-width:640px">
<h2 style="margin:0 0 6px">Calls on ${day}</h2><p>${esc(headline(r))}</p>
<table style="border-collapse:collapse;width:100%"><tr>${["Candidate", "Calls", "Average", "Longest", "Minutes", "Hit the limit"].map((h) => `<th ${td}>${h}</th>`).join("")}</tr>
${r.bands.map((b) => `<tr><td ${td}>${BAND_LABEL[b.band]}</td><td ${td}>${b.calls}</td><td ${td}>${b.calls ? mmss(b.avgSec) : "-"}</td><td ${td}>${b.calls ? mmss(b.longestSec) : "-"}</td><td ${td}>${b.minutes}</td><td ${td}>${b.atCap}</td></tr>`).join("")}</table>
${list("Weak candidates kept over 4 minutes", r.weakTooLong)}${list("Strong candidates without enough time", r.strongCutShort)}
<h3 style="margin:20px 0 6px">How calls ended</h3><ul>${Object.entries(r.endings).sort((a, b) => b[1] - a[1]).map(([k, n]) => `<li>${ENDING_LABEL[k] || k}: ${n}</li>`).join("") || "<li>Recorded once the new call flow is switched on.</li>"}</ul>
<p>Agent hung up too early: ${r.agentHungUp}. Could not hear us: ${r.helloLoops}.</p>
${r.ratings ? `<h3 style="margin:20px 0 6px">What candidates said</h3><p>${ratingLine(r)}</p><ul>${r.reviews.slice(0, 10).map((c) => `<li>${esc(c.name)} (${RATING_LABEL[c.rating ?? 0] || "not rated"}): ${esc(c.review || "")}</li>`).join("")}</ul>` : ""}
<p><a href="${link}">Open the full report</a></p></div>`
}

const IST = 5.5 * 3600_000

/** "2026-12-26" in IST -> the UTC instants that bound it. */
export function istDay(day: string): { from: Date; to: Date } {
  const from = new Date(Date.parse(`${day}T00:00:00Z`) - IST)
  return { from, to: new Date(from.getTime() + 86_400_000) }
}
export const istToday = (now = new Date()) => new Date(now.getTime() + IST).toISOString().slice(0, 10)
export const shiftDay = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
