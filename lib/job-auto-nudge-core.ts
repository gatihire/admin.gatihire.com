/**
 * Pure helpers for the "new job → auto WhatsApp nudge" flow.
 *
 * Kept free of Supabase/Next imports so the selection rules can be unit tested
 * without a database or a request context.
 */

export const DEFAULT_AUTO_NUDGE_MIN_SCORE = 80

/** Application statuses where nudging again would be wrong. */
const CLOSED_APPLICATION_STATUSES = new Set([
  "rejected",
  "hired",
  "withdrawn",
  "offer",
  "closed",
  "not_interested",
])

/**
 * `job_matches.relevance_score` is stored on two different scales in
 * production: legacy/enhanced rows are 0–1, while some rows were written as
 * 0–100. The staff UI already treats anything above 1 as 0–100, and this helper
 * mirrors that so the same row reads the same percentage everywhere.
 */
export function normalizeMatchPercent(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null
  const value = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(value)) return null
  const percent = value > 1 ? value : value * 100
  return Math.max(0, Math.min(100, percent))
}

/** Threshold in percent (0–100). Defaults to 80, env-overridable. */
export function resolveAutoNudgeMinScore(
  override?: number | null,
  env: Record<string, string | undefined> = process.env
): number {
  const candidate = override ?? Number(env.JOB_AUTO_NUDGE_MIN_SCORE)
  if (!Number.isFinite(candidate)) return DEFAULT_AUTO_NUDGE_MIN_SCORE
  return Math.max(0, Math.min(100, candidate))
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const value = Number(raw)
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

export type AutoNudgeConfig = {
  enabled: boolean
  /** Candidates messaged per worker invocation (keeps each run inside maxDuration). */
  batchSize: number
  /** Safety ceiling per job-open event, across continuation batches. */
  maxRecipients: number
  /** How many continuation batches one event may fan out into. */
  maxRuns: number
}

export function autoNudgeConfig(env: Record<string, string | undefined> = process.env): AutoNudgeConfig {
  return {
    enabled: String(env.JOB_AUTO_NUDGE_ENABLED ?? "true").toLowerCase() !== "false",
    // Each outbound candidate costs one interview-plan generation plus one
    // WhatsApp send, so the batch has to stay small enough for a 60s function.
    // The first batch of a brand-new job also scores the whole candidate table
    // (~14s), which is why the batch is 5 rather than the theoretical maximum.
    batchSize: clampInt(env.JOB_AUTO_NUDGE_BATCH_SIZE, 5, 1, 50),
    maxRecipients: clampInt(env.JOB_AUTO_NUDGE_MAX_RECIPIENTS, 50, 1, 500),
    maxRuns: clampInt(env.JOB_AUTO_NUDGE_MAX_RUNS, 10, 1, 50),
  }
}

export type AutoNudgeMatchRow = {
  candidate_id: string
  relevance_score?: number | null
}

export type AutoNudgeApplicationRow = {
  candidate_id: string
  match_score?: number | null
  status?: string | null
  /** `outbound` applications are pipeline rows created for sourced profiles. */
  origin?: string | null
}

export type AutoNudgeRecipient = {
  candidateId: string
  matchPercent: number
  /** True when the candidate applied through the portal for this job. */
  inbound: boolean
}

/**
 * Union the persisted job matches with the job's inbound applications, apply the
 * match threshold, and drop anyone already contacted for this job.
 *
 * `excludedCandidateIds` is the de-dupe set built from existing participants and
 * already-sent WhatsApp outreach, so re-opening a job never messages the same
 * person twice.
 */
export function selectAutoNudgeRecipients(params: {
  matches: AutoNudgeMatchRow[]
  applications?: AutoNudgeApplicationRow[]
  excludedCandidateIds?: Iterable<string>
  minScore: number
}): AutoNudgeRecipient[] {
  const { matches, applications = [], excludedCandidateIds = [], minScore } = params
  const excluded = new Set<string>(excludedCandidateIds)
  const byCandidate = new Map<string, AutoNudgeRecipient>()

  for (const row of matches) {
    if (!row?.candidate_id || excluded.has(row.candidate_id)) continue
    const percent = normalizeMatchPercent(row.relevance_score)
    if (percent === null || percent < minScore) continue
    byCandidate.set(row.candidate_id, {
      candidateId: row.candidate_id,
      matchPercent: percent,
      inbound: false,
    })
  }

  for (const app of applications) {
    if (!app?.candidate_id || excluded.has(app.candidate_id)) continue
    const status = String(app.status || "").trim().toLowerCase()
    if (CLOSED_APPLICATION_STATUSES.has(status)) continue

    const percent = normalizeMatchPercent(app.match_score)
    if (percent === null) continue

    const existing = byCandidate.get(app.candidate_id)
    const best = Math.max(percent, existing?.matchPercent ?? 0)
    // An applicant only enters the auto-nudge list when the application itself
    // clears the bar. A low application score does not downgrade a strong match,
    // but it must not promote the candidate on its own either.
    if (!existing && percent < minScore) continue

    const inbound = String(app.origin || "").trim().toLowerCase() !== "outbound"
    byCandidate.set(app.candidate_id, {
      candidateId: app.candidate_id,
      matchPercent: best,
      inbound,
    })
  }

  return Array.from(byCandidate.values())
    .filter((row) => row.matchPercent >= minScore)
    .sort((a, b) => {
      if (b.matchPercent !== a.matchPercent) return b.matchPercent - a.matchPercent
      return a.candidateId.localeCompare(b.candidateId)
    })
}
