/**
 * One switch for the 26 Dec candidate-experience build, OFF by default.
 *
 *   CX_V2=off | on | 25        off, everyone, or 25% of candidates
 *   CX_V2_JOBS=<id>,<id>       jobs that are always on (the first canary)
 *   CX_V2_DISABLE=reminders    switch single parts off without a rollback
 *
 * A candidate always lands on the same side of a percentage rollout, so nobody
 * gets half of the old journey and half of the new one.
 */
export type CxPart = "guards" | "recovery" | "reminders" | "conversation" | "rating"

export interface CxSubject {
  jobId?: string | null
  candidateId?: string | null
}

const list = (v: string | undefined) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean)

/** Stable 0–99 bucket for an id (FNV-1a). */
export function cxBucket(id: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h % 100
}

export function cxEnabled(part: CxPart, who: CxSubject): boolean {
  if (list(process.env.CX_V2_DISABLE).includes(part)) return false
  if (who.jobId && list(process.env.CX_V2_JOBS).includes(who.jobId)) return true
  const mode = String(process.env.CX_V2 || "off").trim().toLowerCase()
  if (mode === "on" || mode === "all") return true
  const pct = Number(mode)
  if (!Number.isFinite(pct) || pct <= 0) return false
  return !!who.candidateId && cxBucket(who.candidateId) < pct
}

/** True when the build is switched on for anyone at all. */
export function cxAnyEnabled(): boolean {
  const mode = String(process.env.CX_V2 || "off").trim().toLowerCase()
  return mode === "on" || mode === "all" || Number(mode) > 0 || list(process.env.CX_V2_JOBS).length > 0
}
