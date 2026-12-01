/**
 * Auto WhatsApp nudge for a newly opened job.
 *
 * When a job enters `open`, every candidate whose persisted match score is at
 * or above the threshold (default 80%) is sent the same first-touch message the
 * "WhatsApp Nudge First" button sends — for inbound applicants and sourced
 * database profiles alike.
 *
 * Design notes:
 *  - `job_matches.relevance_score` is the source of truth because that is the
 *    percentage staff already see in the Matches tab. `applications.match_score`
 *    is unioned in for portal applicants.
 *  - If a job has no matches at all, a lean local scoring pass fills
 *    `job_matches` first. It is deliberately the same formula the Matches tab
 *    uses, but avoids the `getAllCandidates` statement timeout.
 *  - Work is split into small batches and continued through QStash, because a
 *    job can have hundreds of 80%+ matches and one serverless invocation cannot
 *    message them all.
 */

import { after } from "next/server"
import { Client } from "@upstash/qstash"
import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import { orchestrateScreening, type ScreeningCandidate } from "@/lib/call-orchestrator"
import { outreachNudgeHours, outreachEscalateHours } from "@/lib/scheduled-call"
import { calculateCandidateScoreWithBreakdown } from "@/lib/scoring"
import type { CandidateOrigin } from "@/lib/origin"
import { MAX_TOTAL_CALL_ATTEMPTS } from "@/lib/call-truth"
import {
  autoNudgeConfig,
  normalizeMatchPercent,
  resolveAutoNudgeMinScore,
  selectAutoNudgeRecipients,
  type AutoNudgeApplicationRow,
  type AutoNudgeConfig,
  type AutoNudgeMatchRow,
  type AutoNudgeRecipient,
} from "@/lib/job-auto-nudge-core"

export { normalizeMatchPercent, resolveAutoNudgeMinScore } from "@/lib/job-auto-nudge-core"

const CLAIM_TTL_MS = 3 * 60 * 1000
const CANDIDATE_PAGE_SIZE = 1000

type JobRow = {
  id: string
  title: string
  status: string | null
  client_id?: string | null
  client_name?: string | null
  auto_matchmaking_enabled?: boolean | null
  created_by?: string | null
  auto_nudge_summary?: Record<string, any> | null
  auto_nudge_sent_at?: string | null
  [key: string]: any
}

type AutoNudgeSummary = {
  lastRunAt?: string
  lastTrigger?: string
  minScore?: number
  runs?: number
  totalSent?: number
  lastSent?: number
  lastEligible?: number
  lastRemaining?: number
  lastSkippedNoPhone?: number
  /** Highest score on the job at the last run, regardless of the threshold. */
  lastBestPercent?: number
  lastErrors?: string[]
  lastCampaignId?: string | null
  runClaimAt?: string | null
}

export type RunJobAutoNudgeOptions = {
  jobId: string
  /** Percent threshold override (0–100). Defaults to env / 80. */
  minScore?: number | null
  reason?: string
  createdBy?: string | null
  /** 0-based continuation batch number from the QStash worker. */
  attempt?: number
  /** Ignore the enabled flag and the in-progress claim (manual runs). */
  force?: boolean
}

export type RunJobAutoNudgeResult = {
  jobId: string
  status: "sent" | "skipped" | "nothing_to_send" | "error"
  reason?: string
  minScore: number
  attempt: number
  eligible: number
  sent: number
  skippedNoPhone: number
  /** Highest score on the job at this run, regardless of the threshold. */
  bestPercent: number
  remaining: number
  errors: string[]
  campaignId?: string | null
}

function isOpenStatus(status: unknown): boolean {
  return String(status || "").trim().toLowerCase() === "open"
}

function summaryOf(job: JobRow): AutoNudgeSummary {
  return (job.auto_nudge_summary || {}) as AutoNudgeSummary
}

async function loadJob(jobId: string): Promise<JobRow | null> {
  const { data, error } = await supabaseAdmin
    .from("jobs")
    .select("*")
    .eq("id", jobId)
    .maybeSingle()
  if (error) {
    logger.error("Auto-nudge: failed to load job", { jobId, error: error.message })
    return null
  }
  return (data as JobRow) || null
}

async function resolveActor(job: JobRow, requested?: string | null): Promise<string> {
  const candidates = [requested, job.created_by].filter(Boolean) as string[]
  for (const candidate of candidates) {
    const { data } = await supabaseAdmin
      .from("internal_users")
      .select("auth_user_id")
      .eq("auth_user_id", candidate)
      .maybeSingle()
    if (data?.auth_user_id) return String(data.auth_user_id)
  }

  const { data: fallback } = await supabaseAdmin
    .from("internal_users")
    .select("auth_user_id")
    .eq("disabled", false)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle()

  if (fallback?.auth_user_id) return String(fallback.auth_user_id)

  throw new Error("No internal user is available to own the auto-nudge campaign")
}

async function claimRun(job: JobRow, reason: string, minScore: number): Promise<boolean> {
  const summary = summaryOf(job)
  const claimedAt = summary.runClaimAt ? Date.parse(summary.runClaimAt) : NaN
  if (Number.isFinite(claimedAt) && Date.now() - claimedAt < CLAIM_TTL_MS) {
    logger.info("Auto-nudge: another run is in progress, skipping", { jobId: job.id })
    return false
  }

  const { error } = await supabaseAdmin
    .from("jobs")
    .update({
      auto_nudge_summary: {
        ...summary,
        lastTrigger: reason,
        minScore,
        runClaimAt: new Date().toISOString(),
      },
    })
    .eq("id", job.id)

  if (error) {
    logger.warn("Auto-nudge: could not claim run", { jobId: job.id, error: error.message })
    return false
  }
  return true
}

async function releaseRun(
  job: JobRow,
  result: RunJobAutoNudgeResult,
  reason: string
): Promise<void> {
  const summary = summaryOf(job)
  const runs = Number(summary.runs || 0) + 1
  const totalSent = Number(summary.totalSent || 0) + result.sent

  const { error } = await supabaseAdmin
    .from("jobs")
    .update({
      ...(result.sent > 0 ? { auto_nudge_sent_at: new Date().toISOString() } : {}),
      auto_nudge_summary: {
        ...summary,
        lastRunAt: new Date().toISOString(),
        lastTrigger: reason,
        minScore: result.minScore,
        runs,
        totalSent,
        lastSent: result.sent,
        lastEligible: result.eligible,
        lastRemaining: result.remaining,
        lastSkippedNoPhone: result.skippedNoPhone,
        lastBestPercent: result.bestPercent,
        lastErrors: result.errors.slice(0, 10),
        lastCampaignId: result.campaignId ?? null,
        runClaimAt: null,
      } satisfies AutoNudgeSummary,
    })
    .eq("id", job.id)

  if (error) {
    logger.warn("Auto-nudge: could not write summary", { jobId: job.id, error: error.message })
  }
}

/**
 * Load every candidate once, in pages, with only the fields scoring reads.
 * `getAllCandidates()` used by the old inline path times out on production, so
 * this walks the table explicitly instead.
 */
async function loadCandidatesLean(): Promise<any[]> {
  const rows: any[] = []
  for (let from = 0; from < 100_000; from += CANDIDATE_PAGE_SIZE) {
    const { data, error } = await supabaseAdmin
      .from("candidates")
      .select(
        "id, name, phone, current_role, desired_role, current_company, total_experience, location, technical_skills, soft_skills, job_titles, source, current_ctc, expected_ctc, notice_period"
      )
      .order("id", { ascending: true })
      .range(from, from + CANDIDATE_PAGE_SIZE - 1)

    if (error) {
      logger.warn("Auto-nudge: candidate page failed", { from, error: error.message })
      break
    }
    if (!data || data.length === 0) break
    rows.push(...data)
    if (data.length < CANDIDATE_PAGE_SIZE) break
  }
  return rows
}

/**
 * Fill `job_matches` for a job that has none yet, using the same local scoring
 * formula as the Matches tab. Existing rows are never overwritten.
 */
async function ensureJobMatches(job: JobRow): Promise<void> {
  const { count, error } = await supabaseAdmin
    .from("job_matches")
    .select("candidate_id", { count: "exact", head: true })
    .eq("job_id", job.id)

  if (error) {
    logger.warn("Auto-nudge: could not count job matches", { jobId: job.id, error: error.message })
    return
  }
  if ((count || 0) > 0) return

  const candidates = await loadCandidatesLean()
  if (candidates.length === 0) return

  const criteria = {
    role: job.title,
    location: job.city || job.location || null,
    must_have_skills: Array.isArray(job.skills_must_have) ? job.skills_must_have : [],
    good_to_have_skills: Array.isArray(job.skills_good_to_have) ? job.skills_good_to_have : [],
    min_experience_years: job.experience_min_years ?? null,
    max_experience_years: job.experience_max_years ?? null,
  }

  const limit = Math.max(1, Number(process.env.INITIAL_MATCH_LIMIT || 300))
  const minInitial = Number(process.env.INITIAL_MATCH_MIN_SCORE || 0.25)

  const scored = candidates
    .map((candidate) => {
      const result = calculateCandidateScoreWithBreakdown(criteria, candidate)
      return {
        candidate,
        score: Math.max(0, Math.min(100, result.score)),
        breakdown: result.breakdown,
      }
    })
    .filter((row) => row.score / 100 >= minInitial)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)

  if (scored.length === 0) return

  const now = new Date().toISOString()
  const rows = scored.map((row) => ({
    job_id: job.id,
    candidate_id: row.candidate.id,
    relevance_score: row.score / 100,
    match_summary: null,
    score_breakdown: row.breakdown,
    source: "database",
    created_at: now,
    updated_at: now,
  }))

  const { error: upsertError } = await supabaseAdmin
    .from("job_matches")
    .upsert(rows, { onConflict: "job_id,candidate_id" })

  if (upsertError) {
    logger.warn("Auto-nudge: could not store lean matches", {
      jobId: job.id,
      error: upsertError.message,
    })
    return
  }

  logger.info("Auto-nudge: generated lean matches", {
    jobId: job.id,
    stored: rows.length,
    scoredCandidates: candidates.length,
  })
}

async function loadRecipientCandidates(
  jobId: string,
  minScore: number
): Promise<{
  recipients: AutoNudgeRecipient[]
  skippedNoPhone: number
  bestPercent: number
  matchCount: number
}> {
  const [{ data: matchRows, error: matchError }, { data: appRows, error: appError }] =
    await Promise.all([
      supabaseAdmin
        .from("job_matches")
        .select("candidate_id, relevance_score")
        .eq("job_id", jobId)
        .order("relevance_score", { ascending: false })
        .limit(5000),
      supabaseAdmin
        .from("applications")
        .select("candidate_id, match_score, status, origin")
        .eq("job_id", jobId)
        .limit(5000),
    ])

  if (matchError) throw new Error(`Could not load job matches: ${matchError.message}`)
  if (appError) throw new Error(`Could not load applications: ${appError.message}`)

  const [{ data: participants }, { data: sentOutreach }] = await Promise.all([
    supabaseAdmin
      .from("phone_screening_participants")
      .select("candidate_id")
      .eq("job_id", jobId)
      .limit(5000),
    supabaseAdmin
      .from("outreach_messages")
      .select("candidate_id")
      .eq("job_id", jobId)
      .eq("message_type", "whatsapp")
      .in("status", ["sent", "delivered", "opened"])
      .limit(5000),
  ])

  const excluded = new Set<string>()
  for (const row of participants || []) {
    if (row?.candidate_id) excluded.add(String(row.candidate_id))
  }
  for (const row of sentOutreach || []) {
    if (row?.candidate_id) excluded.add(String(row.candidate_id))
  }

  const selected = selectAutoNudgeRecipients({
    matches: (matchRows || []) as AutoNudgeMatchRow[],
    applications: (appRows || []) as AutoNudgeApplicationRow[],
    excludedCandidateIds: excluded,
    minScore,
  })

  // Highest score on the job, whatever the threshold — lets the UI explain a
  // silent run ("nobody reaches 80%; best is 72%").
  const bestPercent = [
    ...(matchRows || []).map((row: any) => normalizeMatchPercent(row.relevance_score)),
    ...(appRows || []).map((row: any) => normalizeMatchPercent(row.match_score)),
  ].reduce<number>((best, value) => (value !== null && value > best ? value : best), 0)

  const matchCount = (matchRows || []).length

  if (selected.length === 0) return { recipients: [], skippedNoPhone: 0, bestPercent, matchCount }

  // Drop candidates without a phone before batching, otherwise the same
  // unreachable rows would occupy every continuation batch.
  const ids = selected.map((row) => row.candidateId)
  const phoneById = new Map<string, string | null>()
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200)
    const { data } = await supabaseAdmin
      .from("candidates")
      .select("id, phone")
      .in("id", chunk)
    for (const row of data || []) phoneById.set(String(row.id), row.phone ?? null)
  }

  const recipients = selected.filter((row) => Boolean(phoneById.get(row.candidateId)))
  return { recipients, skippedNoPhone: selected.length - recipients.length, bestPercent, matchCount }
}

async function loadFullCandidates(ids: string[]): Promise<Map<string, ScreeningCandidate>> {
  const byId = new Map<string, ScreeningCandidate>()
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100)
    const { data, error } = await supabaseAdmin
      .from("candidates")
      .select(
        "id, name, phone, current_role, current_company, total_experience, location, technical_skills, resume_text, source, current_ctc, expected_ctc, notice_period, willing_to_relocate, reason_for_switching"
      )
      .in("id", chunk)
    if (error) throw new Error(`Could not load candidates: ${error.message}`)
    for (const row of data || []) byId.set(String(row.id), row as ScreeningCandidate)
  }
  return byId
}

async function ensureApplications(opts: {
  jobId: string
  candidateIds: string[]
  createdBy: string
}): Promise<void> {
  if (opts.candidateIds.length === 0) return
  const now = new Date().toISOString()
  const rows = opts.candidateIds.map((candidateId) => ({
    job_id: opts.jobId,
    candidate_id: candidateId,
    // Same convention as the WhatsApp Nudge First path: a sourced candidate who
    // is being messaged counts as being screened, not as having applied.
    status: "ai_screen",
    source: "database",
    origin: "outbound",
    applied_at: now,
    updated_at: now,
    created_by: opts.createdBy,
  }))

  const { error } = await supabaseAdmin
    .from("applications")
    .upsert(rows, { onConflict: "job_id,candidate_id", ignoreDuplicates: true })

  if (error) {
    logger.warn("Auto-nudge: could not create sourced applications", {
      jobId: opts.jobId,
      error: error.message,
    })
  }
}

async function loadClient(job: JobRow): Promise<any | null> {
  if (!job.client_id) return null
  const { data } = await supabaseAdmin
    .from("clients")
    .select("*")
    .eq("id", job.client_id)
    .maybeSingle()
  return data || null
}

/**
 * Run one batch of the auto-nudge. The caller (QStash worker) re-enqueues while
 * `remaining > 0`.
 */
export async function runJobAutoNudge(
  opts: RunJobAutoNudgeOptions
): Promise<RunJobAutoNudgeResult> {
  const reason = opts.reason || "job_open"
  const attempt = Math.max(0, opts.attempt || 0)
  const config = autoNudgeConfig()
  const minScore = resolveAutoNudgeMinScore(opts.minScore)

  const base: RunJobAutoNudgeResult = {
    jobId: opts.jobId,
    status: "skipped",
    minScore,
    attempt,
    eligible: 0,
    sent: 0,
    skippedNoPhone: 0,
    bestPercent: 0,
    remaining: 0,
    errors: [],
    campaignId: null,
  }

  const job = await loadJob(opts.jobId)
  if (!job) return { ...base, status: "error", reason: "job_not_found" }
  if (!isOpenStatus(job.status)) return { ...base, reason: "job_not_open" }

  if (!opts.force && !(await claimRun(job, reason, minScore))) {
    return { ...base, reason: "run_in_progress" }
  }

  try {
    // A brand-new job may have no persisted matches yet. Fill them first so the
    // 80% filter has something real to read. This runs even when the nudge is
    // switched off, so the Matches tab still has data.
    await ensureJobMatches(job)

    if (!config.enabled && !opts.force) {
      const result: RunJobAutoNudgeResult = { ...base, reason: "auto_nudge_disabled" }
      await releaseRun(job, result, reason)
      return result
    }

    if (job.auto_matchmaking_enabled === false) {
      const result: RunJobAutoNudgeResult = { ...base, reason: "auto_matchmaking_disabled" }
      await releaseRun(job, result, reason)
      return result
    }

    const summary = summaryOf(job)
    const alreadySent = Number(summary.totalSent || 0)
    if (!opts.force && alreadySent >= config.maxRecipients) {
      const result: RunJobAutoNudgeResult = { ...base, reason: "recipient_cap_reached" }
      await releaseRun(job, result, reason)
      return result
    }

    const { recipients, skippedNoPhone, bestPercent } = await loadRecipientCandidates(job.id, minScore)
    base.eligible = recipients.length
    base.skippedNoPhone = skippedNoPhone
    base.bestPercent = Math.round(bestPercent)

    if (recipients.length === 0) {
      const result: RunJobAutoNudgeResult = { ...base, status: "nothing_to_send", reason: "no_candidates_at_threshold" }
      await releaseRun(job, result, reason)
      return result
    }

    const remainingBudget = opts.force
      ? Math.max(0, config.batchSize)
      : Math.max(0, config.maxRecipients - alreadySent)
    if (remainingBudget === 0) {
      const result: RunJobAutoNudgeResult = { ...base, reason: "recipient_cap_reached" }
      await releaseRun(job, result, reason)
      return result
    }

    const batch = recipients.slice(0, Math.min(config.batchSize, remainingBudget))
    const candidateById = await loadFullCandidates(batch.map((row) => row.candidateId))
    const ordered = batch
      .map((row) => ({ row, candidate: candidateById.get(row.candidateId) }))
      .filter((entry): entry is { row: AutoNudgeRecipient; candidate: ScreeningCandidate } =>
        Boolean(entry.candidate)
      )

    if (ordered.length === 0) {
      const result: RunJobAutoNudgeResult = { ...base, status: "nothing_to_send", reason: "candidate_rows_missing" }
      await releaseRun(job, result, reason)
      return result
    }

    const createdBy = await resolveActor(job, opts.createdBy)
    const client = await loadClient(job)

    // Sourced profiles get a pipeline row before the first message so pipeline
    // counts and the candidate card agree with what was actually sent.
    await ensureApplications({
      jobId: job.id,
      candidateIds: ordered.filter((entry) => !entry.row.inbound).map((entry) => entry.row.candidateId),
      createdBy,
    })

    const originByCandidate = new Map<string, CandidateOrigin>()
    const sourceByCandidate = new Map<string, string>()
    for (const entry of ordered) {
      originByCandidate.set(entry.row.candidateId, entry.row.inbound ? "inbound" : "outbound")
      sourceByCandidate.set(entry.row.candidateId, entry.row.inbound ? "applied" : "database")
    }

    const result = await orchestrateScreening({
      job,
      client,
      candidates: ordered.map((entry) => entry.candidate),
      originByCandidate,
      fallbackOrigin: "outbound",
      sourceByCandidate,
      createdBy,
      callMode: "collect_info_first",
      campaignConfig: {
        nudgeHours: outreachNudgeHours(),
        escalateHours: outreachEscalateHours(),
        maxCallAttempts: MAX_TOTAL_CALL_ATTEMPTS,
      },
      // The approved template already carries role, location and salary. The
      // trailing free-form job link is optional and costs a 12s delivery wait
      // per candidate, which does not fit in a batch job.
      outreachOptions: { skipJobLink: true },
    })

    const finished: RunJobAutoNudgeResult = {
      ...base,
      status: result.nudgeSent > 0 ? "sent" : "nothing_to_send",
      reason: result.nudgeSent > 0 ? undefined : "all_sends_failed",
      sent: result.nudgeSent,
      remaining: Math.max(0, recipients.length - batch.length),
      errors: result.errors || [],
      campaignId: result.campaignId,
    }

    await releaseRun(job, finished, reason)

    logger.info("Auto-nudge batch complete", {
      jobId: job.id,
      reason,
      attempt,
      minScore,
      eligible: finished.eligible,
      sent: finished.sent,
      remaining: finished.remaining,
      campaignId: finished.campaignId,
    })

    return finished
  } catch (err: any) {
    const result: RunJobAutoNudgeResult = {
      ...base,
      status: "error",
      reason: "auto_nudge_failed",
      errors: [String(err?.message || err)],
    }
    await releaseRun(job, result, reason)
    logger.error("Auto-nudge failed", { jobId: job.id, error: err?.message || String(err) })
    return result
  }
}

/** Read-only view used by the manual endpoint's dry run. */
export async function previewJobAutoNudge(opts: {
  jobId: string
  minScore?: number | null
}): Promise<{
  jobId: string
  status: string | null
  minScore: number
  eligible: number
  skippedNoPhone: number
  alreadyContacted: number
  /** Highest score on the job regardless of the threshold. */
  bestPercent: number
  /** How many persisted match rows the job has. 0 means matching never ran. */
  matchCount: number
  top: Array<{ candidateId: string; name: string | null; matchPercent: number; inbound: boolean }>
}> {
  const minScore = resolveAutoNudgeMinScore(opts.minScore)
  const job = await loadJob(opts.jobId)
  if (!job) throw new Error("Job not found")

  const { recipients, skippedNoPhone, bestPercent, matchCount } = await loadRecipientCandidates(job.id, minScore)
  const top = recipients.slice(0, 20)
  const candidateById = await loadFullCandidates(top.map((row) => row.candidateId))

  const { count } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("candidate_id", { count: "exact", head: true })
    .eq("job_id", job.id)

  return {
    jobId: job.id,
    status: job.status,
    minScore,
    eligible: recipients.length,
    skippedNoPhone,
    alreadyContacted: count || 0,
    bestPercent: Math.round(bestPercent),
    matchCount,
    top: top.map((row) => ({
      candidateId: row.candidateId,
      name: candidateById.get(row.candidateId)?.name ?? null,
      matchPercent: Math.round(row.matchPercent),
      inbound: row.inbound,
    })),
  }
}

function workerUrl(): string {
  const base = process.env.PHONE_SCREENING_WEBHOOK_BASE || ""
  return `${base.replace(/\/$/, "")}/api/jobs/auto-nudge/worker`
}

async function publishWorker(body: Record<string, unknown>, delaySeconds = 0): Promise<
  { ok: true; messageId?: string } | { ok: false; error: string }
> {
  const token = process.env.QSTASH_TOKEN || ""
  const url = workerUrl()
  if (!token || !url.startsWith("http")) {
    return { ok: false, error: "QStash is not configured" }
  }

  try {
    const client = new Client({ token })
    const published = await client.publishJSON({
      url,
      body,
      ...(delaySeconds > 0 ? { delay: delaySeconds } : {}),
      retries: 2,
    })
    return { ok: true, messageId: published.messageId }
  } catch (err: any) {
    return { ok: false, error: err?.message || "QStash publish failed" }
  }
}

/**
 * Kick off the auto-nudge for a job-open event.
 *
 * Prefers QStash so a large job is split across invocations. When QStash is not
 * configured, runs one batch after the response has been sent (`after`).
 */
export async function scheduleJobAutoNudge(opts: {
  jobId: string
  minScore?: number | null
  reason?: string
  createdBy?: string | null
  force?: boolean
}): Promise<{ queued: boolean; mode: "qstash" | "inline" | "skipped"; error?: string }> {
  const config = autoNudgeConfig()
  const minScore = resolveAutoNudgeMinScore(opts.minScore)
  const reason = opts.reason || "job_open"

  // Match generation always runs so the Matches tab is populated even when the
  // messaging feature is switched off.
  const body = {
    jobId: opts.jobId,
    minScore,
    reason,
    createdBy: opts.createdBy ?? null,
    attempt: 0,
    force: opts.force === true,
  }

  const published = await publishWorker(body)
  if (published.ok) return { queued: true, mode: "qstash" }

  logger.warn("Auto-nudge: QStash unavailable, running after response", {
    jobId: opts.jobId,
    error: published.error,
  })

  if (!config.enabled && !opts.force) return { queued: false, mode: "skipped", error: published.error }

  try {
    after(async () => {
      try {
        await runJobAutoNudge({
          jobId: opts.jobId,
          minScore,
          reason,
          createdBy: opts.createdBy,
          attempt: 0,
          force: opts.force,
        })
      } catch (err: any) {
        logger.error("Auto-nudge inline fallback failed", {
          jobId: opts.jobId,
          error: err?.message || String(err),
        })
      }
    })
    return { queued: true, mode: "inline" }
  } catch (err: any) {
    return { queued: false, mode: "skipped", error: err?.message || "after() unavailable" }
  }
}

/** Continue a run that hit the per-invocation batch size. */
export async function continueJobAutoNudge(
  opts: RunJobAutoNudgeOptions,
  result: RunJobAutoNudgeResult
): Promise<{ queued: boolean; error?: string }> {
  const config = autoNudgeConfig()
  const attempt = result.attempt + 1
  if (result.remaining <= 0) return { queued: false }
  if (attempt >= config.maxRuns) return { queued: false, error: "max_runs_reached" }

  const job = await loadJob(opts.jobId)
  if (!job) return { queued: false, error: "job_not_found" }
  const summary = summaryOf(job)
  // `releaseRun` already added this batch to totalSent, so don't add it again.
  if (!opts.force && Number(summary.totalSent || 0) >= config.maxRecipients) {
    return { queued: false, error: "recipient_cap_reached" }
  }

  const published = await publishWorker(
    {
      jobId: opts.jobId,
      minScore: result.minScore,
      reason: opts.reason || "job_open",
      createdBy: opts.createdBy ?? null,
      attempt,
      force: opts.force === true,
    },
    3
  )
  if (!published.ok) return { queued: false, error: published.error }
  return { queued: true }
}

export type { AutoNudgeConfig }
