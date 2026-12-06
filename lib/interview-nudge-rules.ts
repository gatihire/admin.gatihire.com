/** Pure timing rules for nudging candidates (unit-tested). */
const H = 3600_000

/** 8 am – 9 pm IST: we only email candidates then. */
export function isAwakeIST(now: number) {
  const h = new Date(now + 330 * 60_000).getUTCHours()
  return h >= 8 && h < 21
}

export type NudgeInput = { notifiedAt: number; reminders: number; escalated: boolean; slots: number[]; now: number }
export type Nudge = "expire" | "remind" | "escalate" | null

/**
 * What to do for an interview waiting on the candidate:
 *  - every offered time is < 1 h away (or past) → expire (client asked for new times)
 *  - reminder 1 at +6 h, reminder 2 at +20 h (awake hours only)
 *  - escalate to HR at +24 h (once)
 */
export function nextNudge(i: NudgeInput): Nudge {
  if (i.slots.length && i.slots.every((t) => t < i.now + H)) return "expire"
  const age = i.now - i.notifiedAt
  if (age >= 24 * H && !i.escalated) return "escalate"
  if (!isAwakeIST(i.now)) return null
  if (i.reminders === 0 && age >= 6 * H) return "remind"
  if (i.reminders === 1 && age >= 20 * H) return "remind"
  return null
}
