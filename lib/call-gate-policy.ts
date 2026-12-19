/**
 * Pure policy for the phone-number call gate (see lib/call-gate.ts for the
 * why). No database imports, so tests and lib/bolna.ts can load it freely.
 */

export type DialActor =
  /** Retries, watchdog, auto-nudge: nobody asked for this call just now. */
  | "system"
  /** A recruiter pressed a button. */
  | "hr"
  /** The candidate asked (WhatsApp "call me now", called our number). */
  | "candidate"

export const DIAL_POLICY = {
  /** Any actor: never dial twice inside this window. Covers double clicks,
   *  at-least-once queue deliveries and two rows firing together. */
  collisionMinutes: 3,
  /** Automatic dials: minimum gap after ANY dial to the number. 60 min put
   *  most repeat calls 1–3 h apart and still read as pestering (19 Dec report). */
  systemCooldownMinutes: 120,
  /** Automatic dials only between these IST hours (8 am – 9 pm). Before this,
   *  31% of automatic calls went out at night and about 1 in 4 connected,
   *  against 50–60% in the afternoon (19 Dec report). HR and candidate-requested
   *  calls are not held: a person chose that moment. */
  systemCallingStartHourIST: 8,
  systemCallingEndHourIST: 21,
  /** Automatic dials: at most this many dials to the number per 24 h. */
  systemDailyCap: 3,
  /** Hard ceiling per 24 h for automatic + HR dials (a candidate's own request is exempt). */
  totalDailyCap: 6,
  /** A provider status that never resolved stops counting as live after this. */
  liveStaleMinutes: 30,
} as const

export interface DialRecord {
  at: Date
  actor?: DialActor | "unknown"
  participantId?: string | null
  /** Provider still reports the call as open. */
  live?: boolean
}

export type DialBlockReason = "already_on_call" | "collision" | "cooldown" | "daily_cap" | "quiet_hours"

export type DialDecision =
  | { allow: true }
  | {
      allow: false
      reason: DialBlockReason
      /** Earliest moment the same actor could be allowed. Null = not today; hand to HR. */
      retryAfter: Date | null
      message: string
    }

const MIN = 60 * 1000
const DAY = 24 * 60 * MIN

function fmtAgo(ms: number): string {
  const m = Math.max(0, Math.round(ms / MIN))
  return m < 1 ? "just now" : m === 1 ? "1 min ago" : `${m} min ago`
}

const IST_OFFSET_MS = (5 * 60 + 30) * MIN

/** Hour of day in India (0–23). IST has no daylight saving, so a fixed offset is exact. */
export function istHour(at: Date): number {
  return new Date(at.getTime() + IST_OFFSET_MS).getUTCHours()
}

export function isWithinSystemCallingHours(at: Date): boolean {
  const h = istHour(at)
  return h >= DIAL_POLICY.systemCallingStartHourIST && h < DIAL_POLICY.systemCallingEndHourIST
}

/** The next moment automatic calling opens (start hour IST), strictly after `at`. */
export function nextSystemCallingStart(at: Date): Date {
  const ist = new Date(at.getTime() + IST_OFFSET_MS)
  const open = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), DIAL_POLICY.systemCallingStartHourIST, 0, 0))
  if (open.getTime() <= ist.getTime()) open.setUTCDate(open.getUTCDate() + 1)
  return new Date(open.getTime() - IST_OFFSET_MS)
}

/** Pure policy. Everything that decides "may we ring this number" lives here. */
export function decideDial(actor: DialActor, history: DialRecord[], now: Date = new Date()): DialDecision {
  const t = now.getTime()
  const recent = history
    .filter((h) => t - h.at.getTime() < DAY && h.at.getTime() <= t + MIN)
    .sort((a, b) => b.at.getTime() - a.at.getTime())

  const live = recent.find((h) => h.live && t - h.at.getTime() < DIAL_POLICY.liveStaleMinutes * MIN)
  if (live) {
    return {
      allow: false,
      reason: "already_on_call",
      retryAfter: new Date(t + 5 * MIN),
      message: "This number is on one of our calls right now.",
    }
  }

  const last = recent[0]
  const sinceLast = last ? t - last.at.getTime() : Infinity

  if (sinceLast < DIAL_POLICY.collisionMinutes * MIN) {
    return {
      allow: false,
      reason: "collision",
      retryAfter: new Date(last!.at.getTime() + DIAL_POLICY.collisionMinutes * MIN),
      message: `This number was dialled ${fmtAgo(sinceLast)}. Wait a few minutes before calling again.`,
    }
  }

  // The candidate asking to be called is consent; only collisions stop it.
  if (actor !== "candidate" && recent.length >= DIAL_POLICY.totalDailyCap) {
    return {
      allow: false,
      reason: "daily_cap",
      retryAfter: null,
      message: `This number was dialled ${recent.length} times in the last 24 hours. Try WhatsApp or call tomorrow.`,
    }
  }

  if (actor === "system") {
    if (!isWithinSystemCallingHours(now)) {
      return {
        allow: false,
        reason: "quiet_hours",
        retryAfter: nextSystemCallingStart(now),
        message: "Automatic call held until 8 am IST: no automatic calls between 9 pm and 8 am.",
      }
    }
    if (sinceLast < DIAL_POLICY.systemCooldownMinutes * MIN) {
      return {
        allow: false,
        reason: "cooldown",
        retryAfter: new Date(last!.at.getTime() + DIAL_POLICY.systemCooldownMinutes * MIN),
        message: `Automatic call held: this number was dialled ${fmtAgo(sinceLast)}.`,
      }
    }
    if (recent.length >= DIAL_POLICY.systemDailyCap) {
      return {
        allow: false,
        reason: "daily_cap",
        retryAfter: null,
        message: `Automatic calls stopped: this number was dialled ${recent.length} times in 24 hours. Needs a recruiter.`,
      }
    }
  }

  return { allow: true }
}

/** The same dial seen by several sources collapses to one record. */
export function dedupeDials(records: DialRecord[]): DialRecord[] {
  const sorted = [...records].sort((a, b) => a.at.getTime() - b.at.getTime())
  const out: DialRecord[] = []
  for (const r of sorted) {
    const twin = out.find(
      (o) =>
        Math.abs(o.at.getTime() - r.at.getTime()) < 90 * 1000 &&
        (!o.participantId || !r.participantId || o.participantId === r.participantId)
    )
    if (twin) {
      twin.live = twin.live || r.live
      if ((!twin.actor || twin.actor === "unknown") && r.actor) twin.actor = r.actor
      twin.participantId = twin.participantId || r.participantId
    } else {
      out.push({ ...r })
    }
  }
  return out
}
