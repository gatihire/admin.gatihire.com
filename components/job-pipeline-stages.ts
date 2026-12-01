"use client"

/**
 * The pipeline stage model — ONE definition, shared by the kanban, the
 * list view and the stage menus.
 *
 * Before this there were four different stage lists in the codebase:
 *
 *   STATUS_COLUMNS (job-candidates-tab)  7 stages, no hr_review, no client_review
 *   STAGE_ORDER     (dispatch/engine)    7 stages, no hr_review, no rejected
 *   STAGE_LABELS    (dispatch/engine)    9 stages including hr_review + rejected
 *   the card <Select>                     7 stages
 *   the bulk <Select>                     4 stages
 *
 * A candidate in `hr_review` or `client_review` had NO column to sit in —
 * they were invisible on the pipeline even though the data existed and the
 * Today board counted them. That is the bug this file fixes.
 */

export type PipelineStageId =
  | "applied"
  | "ai_screen"
  | "hr_review"
  | "shortlist"
  | "client_review"
  | "interview"
  | "offer"
  | "hired"

export interface PipelineColumn {
  id: PipelineStageId
  label: string
  /** Short label for the column header when space is tight. */
  short: string
  /** Tailwind bg class for the column accent. */
  accent: string
  /** Tailwind classes for the accent dot / count pill. */
  dot: string
  /** Solid chip class used by the List stage bar and stage menus. */
  chip: string
  /** Soft tint used by List chips, counts and secondary badges. */
  soft: string
  /** What the recruiter is doing in this column, in plain words. */
  hint: string
  /** Terminal columns are collapsed by default — they are history, not work. */
  terminal?: boolean
}

/**
 * The columns, in pipeline order.
 *
 * `hired` is the only terminal column shown as a column; `rejected` is
 * deliberately NOT a column — it is a destination you can drag TO (with a
 * reason), not a place to work. Putting Rejected next to Hired as a peer
 * column made the board look like a filing cabinet.
 */
export const PIPELINE_COLUMNS: PipelineColumn[] = [
  {
    id: "applied",
    label: "Applied",
    short: "Applied",
    accent: "bg-blue-500",
    dot: "bg-blue-500",
    chip: "bg-blue-600",
    soft: "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-900",
    hint: "New applications. Start the AI screen or move them on.",
  },
  {
    id: "ai_screen",
    label: "AI Screen",
    short: "AI Screen",
    accent: "bg-indigo-500",
    dot: "bg-indigo-500",
    chip: "bg-indigo-600",
    soft: "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-900",
    hint: "Screening calls. Watch for calls that need another attempt.",
  },
  {
    id: "hr_review",
    label: "HR Review",
    short: "HR Review",
    accent: "bg-violet-500",
    dot: "bg-violet-500",
    chip: "bg-violet-600",
    soft: "bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-900",
    hint: "A human has taken over. Decide: shortlist or not.",
  },
  {
    id: "shortlist",
    label: "Shortlist",
    short: "Shortlist",
    accent: "bg-purple-500",
    dot: "bg-purple-500",
    chip: "bg-purple-600",
    soft: "bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950/40 dark:text-purple-300 dark:border-purple-900",
    hint: "Ready to send to the client.",
  },
  {
    id: "client_review",
    label: "Client Review",
    short: "Client",
    accent: "bg-cyan-500",
    dot: "bg-cyan-500",
    chip: "bg-cyan-600",
    soft: "bg-cyan-50 text-cyan-700 border-cyan-200 dark:bg-cyan-950/40 dark:text-cyan-300 dark:border-cyan-900",
    hint: "Sent to the client. Waiting on their decision.",
  },
  {
    id: "interview",
    label: "Interview",
    short: "Interview",
    accent: "bg-teal-500",
    dot: "bg-teal-500",
    chip: "bg-teal-600",
    soft: "bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950/40 dark:text-teal-300 dark:border-teal-900",
    hint: "Interviewing. Track rounds and outcomes.",
  },
  {
    id: "offer",
    label: "Offer",
    short: "Offer",
    accent: "bg-green-500",
    dot: "bg-green-500",
    chip: "bg-green-600",
    soft: "bg-green-50 text-green-700 border-green-200 dark:bg-green-950/40 dark:text-green-300 dark:border-green-900",
    hint: "Offer out. Confirm or close.",
  },
  {
    id: "hired",
    label: "Hired",
    short: "Hired",
    accent: "bg-emerald-600",
    dot: "bg-emerald-600",
    chip: "bg-emerald-600",
    soft: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900",
    hint: "Won.",
    terminal: true,
  },
]

export const COLUMN_BY_ID: Record<string, PipelineColumn> = Object.fromEntries(
  PIPELINE_COLUMNS.map((c) => [c.id, c]),
)

/** Stages that are shown as columns when the recruiter expands "history". */
export const TERMINAL_STAGE_IDS = ["rejected"]

/**
 * Legacy stage names, mapped onto the current model.
 *
 * The pipeline used to have different names for the same step. A migration
 * renamed them (`phone_call` -> `ai_screen`, `screening`/`human_review` ->
 * `hr_review`) but the old values are still sitting in the applications
 * table — 13 rows are still on `screening` today. Left unmapped they fell
 * through to the default column, which put a candidate who had already
 * been screened back in with the new applications.
 */
export const LEGACY_STAGE_ALIASES: Record<string, PipelineStageId> = {
  phone_call: "ai_screen",
  screening: "hr_review",
  human_review: "hr_review",
  hold: "hr_review",
  in_pipeline: "applied",
  pipeline: "applied",
  new: "applied",
}

/**
 * The stage a raw application status maps onto.
 *
 * Returns null for `rejected` — a rejected candidate is not "somewhere in
 * the pipeline", they are out of it. The board keeps them in a collapsed
 * history section instead of dumping 1,111 of them into Applied.
 */
export function resolveStage(rawStatus: string): PipelineStageId | null {
  const s = String(rawStatus || "").trim()
  if (!s) return "applied"
  if (s === "rejected") return null
  if (PIPELINE_COLUMNS.some((c) => c.id === s)) return s as PipelineStageId
  const alias = LEGACY_STAGE_ALIASES[s]
  if (alias) return alias
  return "applied"
}

export function stageLabelSafe(status: string): string {
  const col = COLUMN_BY_ID[status]
  if (col) return col.label
  if (status === "rejected") return "Rejected"
  return (status || "").replace(/_/g, " ") || "Unknown"
}

/**
 * Every stage a candidate can be moved to, including Rejected.
 *
 * The List view used to keep its own 7-stage list while the board used the
 * 8-column model above. The two drifted: HR Review and Client Review existed
 * in the data and on the board but could not be selected from a List card,
 * and a row already in HR Review rendered a BLANK status control because its
 * value matched no option. One list, derived from the same model, cannot
 * drift again.
 */
export type StageSelection = PipelineStageId | "rejected"

export interface StageOption {
  id: StageSelection
  label: string
  chip: string
  soft: string
}

export const STAGE_SELECT_OPTIONS: ReadonlyArray<StageOption> = [
  ...PIPELINE_COLUMNS.map((c) => ({
    id: c.id,
    label: c.label,
    chip: c.chip,
    soft: c.soft,
  })),
  {
    id: "rejected",
    label: "Rejected",
    chip: "bg-rose-600",
    soft: "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900",
  },
]

/** The stage value a status control should display. Legacy names resolve. */
export function resolveStageValue(rawStatus: string): StageSelection {
  return resolveStage(rawStatus) ?? "rejected"
}

/** Solid chip class for any stage, including rejected. */
export function stageChip(status: string): string {
  return STAGE_SELECT_OPTIONS.find((s) => s.id === status)?.chip ?? "bg-zinc-500"
}

/** Soft tint class for any stage, including rejected. */
export function stageSoft(status: string): string {
  return (
    STAGE_SELECT_OPTIONS.find((s) => s.id === status)?.soft ??
    "bg-zinc-50 text-zinc-700 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700"
  )
}

/**
 * Where a candidate goes when moved forward one step.
 *
 * `hr_review` sits between AI Screen and Shortlist, so moving forward from
 * it lands on Shortlist — a human who has taken over a screening row is
 * deciding "shortlist or not".
 */
export function nextStage(stage: string): PipelineStageId | null {
  const idx = PIPELINE_COLUMNS.findIndex((c) => c.id === stage)
  if (idx === -1) return null
  if (idx === PIPELINE_COLUMNS.length - 1) return null
  return PIPELINE_COLUMNS[idx + 1].id
}

/**
 * Stages that need a confirmation before the move is applied.
 *
 * Moving to `rejected` needs a reason. Moving to `shortlist` warns that
 * the candidate goes in front of the client. Everything else (applied ->
 * ai_screen) is reversible and silent.
 */
export function stageNeedsConfirmation(to: string): boolean {
  return ["interview", "offer", "hired", "rejected", "shortlist", "client_review"].includes(to)
}
