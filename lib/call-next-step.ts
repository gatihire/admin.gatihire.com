import type { CallSignals } from "@/lib/call-signals"
import { parseCallbackPhrase, clampToCallingDay } from "@/lib/callback-time"
import { istHour, isWithinSystemCallingHours } from "@/lib/call-gate-policy"

/**
 * After every call something happens and the candidate is told what. This is the
 * whole table, pure, so each row can be tested.
 */
export type CallEnding =
  | "screened"
  | "opted_out"
  | "wrong_person"
  | "not_interested"
  | "already_spoke"
  | "callback"
  | "not_now"
  | "missed" // rang out, voicemail, or picked up and said nothing
  | "cut_off" // they were talking, the call broke early
  | "long_cut" // 3+ minutes in: never re-dial on a timer
  | "finished_short" // the agent said goodbye before covering the plan

export type CandidateMessage = "missed" | "cut_off" | "callback_saved" | "pick_time" | "opt_out_ack" | "not_interested_ack" | "sorry_repeat" | null

export interface NextStep {
  ending: CallEnding
  /** When we ring again. Null = we do not. */
  callAt: Date | null
  message: CandidateMessage
  suppress: "opted_out" | "wrong_person" | null
  handToHr: boolean
  /** No call booked: they pick a time, and HR takes over after 48 hours. */
  waitForReply?: boolean
  note: string
}

/**
 * Pressing reject arrives as "busy" or as "no-answer" with the reason
 * "Call recipient rejected" (118 calls in 90 days). Both mean "not now".
 */
export function wasRejected(c: { status?: string | null; hangupReason?: string | null }): boolean {
  return /^busy$/i.test(String(c.status || "")) || /rejected|was busy|declined/i.test(String(c.hangupReason || ""))
}

export const MAX_AUTO_CALLS = 3
const HOUR = 3600_000
const IST = 5.5 * HOUR

export function classifyEnding(input: {
  classification: string
  durationSec: number
  signals: CallSignals
}): CallEnding {
  const { classification, durationSec, signals: s } = input
  // An opt-out counts even at the end of a finished interview.
  if (s.optedOut) return "opted_out"
  if (classification === "screened") return "screened"
  if (classification === "voicemail" || classification === "retry" || s.callScreener) return "missed"
  if (s.wrongPerson) return "wrong_person"
  if (s.notInterested) return "not_interested"
  if (s.alreadySpoke) return "already_spoke"
  if (s.callbackRequested) return "callback"
  if (s.notNow) return "not_now"
  if (s.candidateWords === 0) return "missed"
  // The agent said goodbye: whatever else went wrong, the call was not cut off.
  if (s.agentClosed) return classification !== "incomplete" && durationSec >= 45 ? "screened" : "finished_short"
  return durationSec >= 180 ? "long_cut" : "cut_off"
}

/**
 * Try 2: at least 2 hours later. Try 3: the next day at a different time of
 * day. Then stop. Always inside 8 am – 9 pm IST.
 */
export function nextAutoCall(callsPlaced: number, now: Date): Date | null {
  if (callsPlaced >= MAX_AUTO_CALLS) return null
  if (callsPlaced <= 1) {
    const at = new Date(now.getTime() + 2 * HOUR)
    return isWithinSystemCallingHours(at) ? at : clampToCallingDay(at)
  }
  const local = new Date(now.getTime() + IST)
  const hour = istHour(now) < 14 ? 17 : 11
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1, hour, 0) - IST)
}

export function decideNextStep(input: {
  ending: CallEnding
  signals: CallSignals
  /** Calls placed so far, this one included. */
  callsPlaced: number
  now: Date
}): NextStep {
  const { ending, signals, callsPlaced, now } = input
  const step = (p: Partial<NextStep> & { note: string }): NextStep => ({
    ending, callAt: null, message: null, suppress: null, handToHr: false, ...p,
  })
  const again = nextAutoCall(callsPlaced, now)

  switch (ending) {
    case "screened":
      return step({ note: "Interview finished." })
    case "opted_out":
      return step({ suppress: "opted_out", message: "opt_out_ack", note: "Asked us not to call again. All calls and messages stopped." })
    case "wrong_person":
      return step({ suppress: "wrong_person", handToHr: true, note: "Someone else answered this number. We will not use it again. Find the candidate's correct number." })
    case "not_interested":
      return step({ message: "not_interested_ack", note: "Said they are not interested in this role." })
    case "already_spoke":
      return step({ message: "sorry_repeat", handToHr: true, note: "Said we have already spoken or called too often. No more automatic calls. Check earlier calls first." })
    case "callback": {
      const at = parseCallbackPhrase(signals.agentPromise || "", now) || parseCallbackPhrase(signals.callbackText || "", now)
      return at
        ? step({ callAt: at, message: "callback_saved", note: `Asked for a call back: "${signals.callbackText}"` })
        : step({ message: "pick_time", waitForReply: true, note: `Asked to be called later without a clear time: "${signals.callbackText}". Waiting for them to choose one.` })
    }
    case "not_now":
      return step({ callAt: again, message: "pick_time", handToHr: !again, note: "Said it was not a good time." })
    case "missed":
      return step({ callAt: again, message: "missed", handToHr: !again, note: again ? "Could not reach them. We will try again." : `Not reached after ${callsPlaced} calls.` })
    case "cut_off":
      return step({ callAt: again, message: "cut_off", handToHr: !again, note: "The call ended early." })
    case "long_cut":
      return step({ message: "cut_off", handToHr: true, note: "The call broke off after a long conversation. Read the transcript before calling again." })
    case "finished_short":
      return step({ handToHr: true, note: "The agent closed before every topic was covered. Read the transcript and decide." })
  }
}
