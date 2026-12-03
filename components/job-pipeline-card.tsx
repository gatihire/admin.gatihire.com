"use client"

import { memo, useRef, useState } from "react"
import { useDraggable } from "@dnd-kit/core"
import { PhoneScreeningResultsSheet } from "./phone-screening-results-sheet"

// ── Card-open suppression ───────────────────────────────────────────────
//
// BUG: changing a candidate's stage in kanban opened the detail modal.
//
// Two things happen on a status change:
//   1. React events bubble through the REACT tree, not the DOM tree. A click
//      on a "Move to…" menu item (rendered in a portal inside this card)
//      bubbles up to the card's onClick — opening the modal. Our
//      stopPropagation on the trigger does not cover the item itself.
//   2. The move re-renders and the card JUMPS to another column. A click
//      dispatched after the jump can land on a DIFFERENT card under the
//      pointer, opening that card's modal instead.
//
// A short, module-level cooldown shared across every card instance suppresses
// any open immediately following a status change or drag, regardless of which
// card the click lands on.
let openSuppressUntil = 0

/** Ignore "open" clicks for a moment. Called when a move starts / completes. */
export function suppressCardOpen(ms = 500) {
  openSuppressUntil = Date.now() + ms
}

// Clicks originating inside a menu/portal or any nested control must never
// count as "open the card".
const NO_OPEN_SELECTOR = [
  "button",
  "a",
  "input",
  "select",
  "textarea",
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[data-radix-popper-content-wrapper]',
].join(",")

import {
  AlertCircle,
  ArrowRightLeft,
  Check,
  Clock,
  GripVertical,
  Loader2,
  PhoneCall,
  PhoneOff,
  Sparkles,
  UserCheck,
} from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { MessageCircle, Phone, Send, CalendarClock, BarChart3 } from "lucide-react"
import { HrExactScheduleControl } from "@/components/hr-exact-schedule-control"
import { STAGE_SELECT_OPTIONS, type StageSelection } from "./job-pipeline-stages"
import { getCallTruth, hasViewableCallResult, type CallTruth } from "@/lib/call-truth"
import type { ClientShareInfo } from "@/lib/client-share-status"
import { ClientShareRow } from "./client-share-row"

/**
 * The compact pipeline card.
 *
 * THE DATAPOINT RULE
 *
 * A recruiter scanning a column needs to answer three questions fast:
 *
 *   1. Who is this?          → name + current role
 *   2. How good a match?     → fit score (0-100, JD match)
 *   3. What needs my attention? → ONE status pill saying the most
 *      urgent thing about this candidate right now
 *
 * Everything else — transcript, WhatsApp thread, collected info, salary,
 * notes, timeline, the 9-button action strip — lives in the detail modal.
 * The old card rendered 12-20 lines including the fit score TWICE and the
 * call state THREE times, which meant nothing stood out.
 *
 * The card is memoised because a kanban renders every card of every column
 * on each drag frame.
 */

export interface PipelineCardData {
  applicationId: string
  candidateId: string
  name: string
  role: string
  company: string
  location: string
  experience: string
  fitScore: number | null
  /** The single most important thing about this candidate right now. */
  status: PipelineCardStatus
  /** "3d" — how long they have been waiting in this stage. */
  ageLabel: string
  selected: boolean
  isNew: boolean
  /** Client's verdict on a shared shortlist. */
  clientDecision: string | null
  /** Latest share to the employer portal (null = never shared). */
  clientShare?: ClientShareInfo | null
  jobId?: string
  /** Which pipeline column this card belongs in. */
  stage: string
  /** Contact phone for one-tap WhatsApp / calls. */
  phone: string
  /** Raw screening participant (for WhatsApp conversation + scheduling). */
  participant?: any
}

export type PipelineCardStatus = {
  id: string
  label: string
  tone: "neutral" | "info" | "good" | "warn" | "bad"
  /** Optional icon key so the card does not import 8 lucide icons. */
  icon?: "call" | "nocall" | "spark" | "check" | "clock" | "alert" | "loader"
}

const TONE: Record<PipelineCardStatus["tone"], string> = {
  neutral: "bg-zinc-100 text-zinc-600 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
  info: "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-900",
  good: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900",
  warn: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900",
  bad: "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900",
}

function StatusIcon({ icon }: { icon?: PipelineCardStatus["icon"] }) {
  const cls = "h-3 w-3"
  switch (icon) {
    case "call": return <PhoneCall className={cls} />
    case "nocall": return <PhoneOff className={cls} />
    case "spark": return <Sparkles className={cls} />
    case "check": return <UserCheck className={cls} />
    case "clock": return <Clock className={cls} />
    case "alert": return <AlertCircle className={cls} />
    case "loader": return <Loader2 className={cls} />
    default: return null
  }
}

function fitTone(score: number): string {
  if (score >= 70) return "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
  if (score >= 40) return "bg-amber-500/10 text-amber-700 dark:text-amber-300"
  return "bg-zinc-500/10 text-zinc-600 dark:text-zinc-300"
}

/**
 * A comparator that compares the FIELDS, not the object identity.
 *
 * The board builds a fresh `data` object on every render (it merges the
 * selection flag in), so the default shallow compare always missed and
 * `memo` never actually saved anything. On the biggest job there are 300+
 * cards, and each one was re-rendering on every participant poll and every
 * frame of a drag.
 */
function cardPropsEqual(
  prev: {
    data: PipelineCardData
    onOpen: (id: string) => void
    onToggleSelect?: (id: string) => void
    onMoveStage?: (id: string, to: StageSelection) => void
    onCallNow?: (candidateId: string) => void
    onNudge?: (candidateId: string) => void
    onScheduleCall?: (candidateId: string) => void
    onViewCallResults?: (candidateId: string) => void
    onOpenWhatsApp?: (candidateId: string) => void
    callBusy?: boolean
    nudgeBusy?: boolean
    draggable?: boolean
    pending?: boolean
  },
  next: {
    data: PipelineCardData
    onOpen: (id: string) => void
    onToggleSelect?: (id: string) => void
    onMoveStage?: (id: string, to: StageSelection) => void
    onCallNow?: (candidateId: string) => void
    onNudge?: (candidateId: string) => void
    onScheduleCall?: (candidateId: string) => void
    onViewCallResults?: (candidateId: string) => void
    onOpenWhatsApp?: (candidateId: string) => void
    callBusy?: boolean
    nudgeBusy?: boolean
    draggable?: boolean
    pending?: boolean
  },
) {
  if (prev.onOpen !== next.onOpen) return false
  if (prev.onToggleSelect !== next.onToggleSelect) return false
  if (prev.onMoveStage !== next.onMoveStage) return false
  if (prev.onCallNow !== next.onCallNow) return false
  if (prev.onNudge !== next.onNudge) return false
  if (prev.onScheduleCall !== next.onScheduleCall) return false
  if (prev.onViewCallResults !== next.onViewCallResults) return false
  if (prev.onOpenWhatsApp !== next.onOpenWhatsApp) return false
  if (prev.callBusy !== next.callBusy) return false
  if (prev.nudgeBusy !== next.nudgeBusy) return false
  if (prev.draggable !== next.draggable) return false
  if (prev.pending !== next.pending) return false
  const a = prev.data
  const b = next.data
  return (
    a.applicationId === b.applicationId &&
    a.name === b.name &&
    a.role === b.role &&
    a.company === b.company &&
    a.location === b.location &&
    a.experience === b.experience &&
    a.phone === b.phone &&
    a.fitScore === b.fitScore &&
    a.ageLabel === b.ageLabel &&
    a.selected === b.selected &&
    a.isNew === b.isNew &&
    a.clientDecision === b.clientDecision &&
    a.clientShare === b.clientShare &&
    a.stage === b.stage &&
    a.status.id === b.status.id &&
    a.status.label === b.status.label &&
    a.status.tone === b.status.tone &&
    a.participant === b.participant
  )
}

export const PipelineCard = memo(function PipelineCard({
  data,
  onOpen,
  onToggleSelect,
  onMoveStage,
  onCallNow,
  onNudge,
  onScheduleCall,
  onViewCallResults,
  onOpenWhatsApp,
  callBusy = false,
  nudgeBusy = false,
  draggable = true,
  pending = false,
}: {
  data: PipelineCardData
  onOpen: (applicationId: string) => void
  onToggleSelect?: (applicationId: string) => void
  /** Fast stage change from the card. Rejected still asks for a reason. */
  onMoveStage?: (applicationId: string, toStage: StageSelection) => void
  /** Place a call now. */
  onCallNow?: (candidateId: string) => void
  /** Send the WhatsApp nudge. */
  onNudge?: (candidateId: string) => void
  /** Schedule a call for this candidate using the list's HrExactScheduleControl. */
  onScheduleCall?: (candidateId: string) => void
  /** View call results (transcript, AI score, verdict) for this candidate. */
  onViewCallResults?: (candidateId: string) => void
  /** Open the WhatsApp conversation modal for this candidate. */
  onOpenWhatsApp?: (candidateId: string) => void
  callBusy?: boolean
  nudgeBusy?: boolean
  /** Some cards (rejected history) must not be draggable. */
  draggable?: boolean
  /** A stage move is in flight; dim the card and block another drag. */
  pending?: boolean
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: data.applicationId,
    data: { applicationId: data.applicationId, candidateId: data.candidateId },
    disabled: !draggable || pending,
  })

  // Distinguish a click from a drag.
  //
  // The whole card is now a drag surface, not just a 6px dot that appeared on
  // hover. PointerSensor's 6px activation constraint starts a drag, but the
  // browser still fires `click` on pointerup; without this guard every drop
  // also opened the detail modal. We remember where the press started and
  // ignore the click if the pointer travelled more than the activation
  // distance.
  const pressStart = useRef<{ x: number; y: number } | null>(null)
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [resultsOpen, setResultsOpen] = useState(false)

  // Nested controls must not start a drag. The checkbox, the quick-move menu
  // and the menu items each stop pointerdown before it reaches the card.
  const stopPointer = (e: React.PointerEvent) => e.stopPropagation()
  const stopKey = (e: React.KeyboardEvent) => e.stopPropagation()

  const handleOpen = (e: React.MouseEvent) => {
    const start = pressStart.current
    pressStart.current = null
    // A stage change / drag just happened somewhere on the board.
    if (Date.now() < openSuppressUntil) return
    // The click came from a nested control or a menu portal, not the card body.
    const target = e.target as HTMLElement | null
    if (target?.closest(NO_OPEN_SELECTOR)) return
    // The pointer travelled far enough that this was a drag, not a click.
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6) return
    onOpen(data.applicationId)
  }

  const initials = (data.name || "?").trim().slice(0, 2).toUpperCase()

  // Same predicate as the List card: any call that left a result/record gets a
  // visible results button, including "Call incomplete" rows like PRINCE JAISWAL.
  // getCallTruth(null) is safe, so this also handles cards with no screening row.
  const callTruth = getCallTruth(data.participant)
  const canViewCallResults = Boolean(
    onViewCallResults && hasViewableCallResult(data.participant, callTruth),
  )

  return (
    <div
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      style={{ touchAction: "none" }}
      onPointerDownCapture={(e) => {
        if (e.button === 0) pressStart.current = { x: e.clientX, y: e.clientY }
      }}
      onClick={handleOpen}
      className={`group relative w-full min-w-0 rounded-xl border bg-white p-4 text-left shadow-sm transition-[border-color,box-shadow,opacity] dark:bg-zinc-900 ${
        isDragging
          ? "opacity-40"
          : pending
            ? "border-zinc-200 opacity-60 dark:border-zinc-800"
            : "border-zinc-200 hover:border-zinc-300 hover:shadow dark:border-zinc-800 dark:hover:border-zinc-700"
      } ${draggable && !pending ? "cursor-grab active:cursor-grabbing" : ""}`}
    >
      {/* SECTION 1 — HEADER: checkbox · avatar · name/badges · action icons.
          The actions are pinned to the RIGHT and cannot squeeze the identity. */}
      <div className="flex items-start gap-2">
        {onToggleSelect && (
          <button
            type="button"
            onPointerDown={stopPointer}
            onKeyDown={stopKey}
            onClick={(e) => {
              e.stopPropagation()
              onToggleSelect(data.applicationId)
            }}
            aria-label={data.selected ? `Deselect ${data.name}` : `Select ${data.name}`}
            className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
              data.selected
                ? "border-blue-500 bg-blue-500 text-white"
                : "border-zinc-300 bg-white opacity-0 group-hover:opacity-100 focus:opacity-100 max-sm:opacity-100 dark:border-zinc-600 dark:bg-zinc-800"
            }`}
          >
            {data.selected && <Check className="h-3 w-3" strokeWidth={3} />}
          </button>
        )}

        <span
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-[10px] font-bold text-white dark:bg-zinc-700"
          aria-hidden
        >
          {initials}
        </span>

        {/* identity grows; badges stay on their own line if space is tight */}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="break-normal text-sm font-semibold leading-snug text-zinc-900 dark:text-zinc-50">
              {data.name}
            </span>
            {data.isNew && (
              <span className="shrink-0 rounded bg-amber-100 px-1 py-px text-[9px] font-bold uppercase text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                New
              </span>
            )}
            {data.fitScore != null && (
              <span
                className={`shrink-0 rounded px-1.5 py-px text-[10px] font-bold tabular-nums ${fitTone(data.fitScore)}`}
                title={`Fit score ${data.fitScore}/100 — how well this resume matches the job description`}
              >
                {data.fitScore}
              </span>
            )}
          </div>
        </div>

        {/* ACTIONS — pinned right, never shrink, in their own flex container */}
        <div className="flex shrink-0 items-center gap-1">
          <GripVertical
            className="hidden h-3.5 w-3.5 text-zinc-300 opacity-0 transition-opacity group-hover:opacity-100 sm:block dark:text-zinc-600"
            aria-hidden
          />

          {/* Contact dropdown — call / nudge / schedule / call results */}
          {(onCallNow || onNudge) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`Contact ${data.name}`}
                  title="Call, WhatsApp nudge or schedule a call"
                  onPointerDown={stopPointer}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={stopKey}
                  disabled={callBusy || nudgeBusy}
                  className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-emerald-700 focus:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400 disabled:opacity-50 dark:hover:bg-zinc-800 dark:hover:text-emerald-300"
                >
                  {(callBusy || nudgeBusy) ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuLabel className="text-[10px] font-bold uppercase tracking-wide text-zinc-400">
                  Contact
                </DropdownMenuLabel>
                {onCallNow && (
                  <DropdownMenuItem
                    className="gap-2 text-xs"
                    disabled={callBusy || !data.phone}
                    onSelect={() => { suppressCardOpen(); onCallNow(data.candidateId) }}
                  >
                    <Phone className="h-3.5 w-3.5 text-blue-600" /> Call now
                  </DropdownMenuItem>
                )}
                {onNudge && (
                  <DropdownMenuItem
                    className="gap-2 text-xs"
                    disabled={nudgeBusy || !data.phone}
                    onSelect={() => { suppressCardOpen(); onNudge(data.candidateId) }}
                  >
                    <MessageCircle className="h-3.5 w-3.5 text-emerald-600" /> WhatsApp nudge
                  </DropdownMenuItem>
                )}
                {data.participant?.id && (
                  <DropdownMenuItem
                    className="gap-2 text-xs"
                    disabled={callBusy || nudgeBusy || !data.phone}
                    onSelect={(e) => { e.preventDefault(); suppressCardOpen(); setScheduleOpen(true) }}
                  >
                    <CalendarClock className="h-3.5 w-3.5 text-violet-600" /> Schedule call
                  </DropdownMenuItem>
                )}
                {!data.phone && (
                  <p className="px-2 py-1 text-[10px] leading-snug text-zinc-400">
                    No phone number on file.
                  </p>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {/* WhatsApp chat */}
          {(onOpenWhatsApp || data.phone) && (
            <button
              type="button"
              aria-label={`Open WhatsApp conversation with ${data.name}`}
              title="View WhatsApp conversation"
              onPointerDown={stopPointer}
              onClick={(e) => { e.stopPropagation(); onOpenWhatsApp?.(data.candidateId) }}
              onKeyDown={stopKey}
              className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-emerald-700 focus:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400 dark:hover:bg-zinc-800 dark:hover:text-emerald-300"
            >
              <MessageCircle className="h-4 w-4" />
            </button>
          )}

          {/* Move to stage */}
          {draggable && onMoveStage && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`Change stage for ${data.name}`}
                  title="Move to another stage"
                  onPointerDown={stopPointer}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={stopKey}
                  className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 focus:outline-none focus-visible:ring-1 focus-visible:ring-blue-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                >
                  <ArrowRightLeft className="h-4 w-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuLabel className="text-[10px] font-bold uppercase tracking-wide text-zinc-400">
                  Move to
                </DropdownMenuLabel>
                {STAGE_SELECT_OPTIONS.map((option) => {
                  const current = option.id === data.stage
                  return (
                    <DropdownMenuItem
                      key={option.id}
                      disabled={current}
                      onSelect={() => {
                        suppressCardOpen()
                        onMoveStage(data.applicationId, option.id)
                      }}
                      className="gap-2 text-xs"
                    >
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${option.chip}`} />
                      <span className="flex-1">{option.label}</span>
                      {current && <Check className="h-3 w-3 text-zinc-400" />}
                    </DropdownMenuItem>
                  )
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {/* SECTION 2 — PROFESSIONAL DETAILS: own block, natural wrapping */}
      <div className="mt-2.5 space-y-0.5">
        <p className="break-normal text-xs font-medium leading-snug text-zinc-700 dark:text-zinc-300" title={data.company || undefined}>
          {data.company || "—"}
          {data.role ? <span className="font-normal text-zinc-500 dark:text-zinc-400"> · {data.role}</span> : ""}
        </p>
        <p className="break-normal text-[11px] leading-snug text-zinc-400 dark:text-zinc-500">
          {[data.location, data.experience].filter(Boolean).join(" · ") || "—"}
        </p>
      </div>

      {/* SECTION 3 — STATUS: own row */}
      <div className="mt-2.5 flex items-center gap-2">
        <span
          className={`inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${TONE[data.status.tone]}`}
          title={data.status.label}
        >
          <StatusIcon icon={data.status.icon} />
          <span className="truncate">{data.status.label}</span>
        </span>
        <span className="ml-auto shrink-0 text-[10px] tabular-nums text-zinc-400" title="Time in this stage">
          {data.ageLabel}
        </span>
      </div>

      {/* SECTION 3b — CLIENT SHARE: Shortlist / Client review only. */}
      {data.jobId && (data.stage === "shortlist" || data.stage === "client_review" || (data.clientShare && data.clientShare.status !== "withdrawn")) ? (
        <ClientShareRow jobId={data.jobId} name={data.name} share={data.clientShare ?? null} />
      ) : null}

      {/* SECTION 4 — CALL RESULTS: visible on the card face whenever a
          screening row exists, so incomplete calls (PRINCE JAISWAL etc.) get
          a direct entry point without opening the detail modal. */}
      {Boolean(data.participant) && (
        <div className="mt-2">
          <button
            type="button"
            onPointerDown={stopPointer}
            onKeyDown={stopKey}
            onClick={(e) => {
              e.stopPropagation()
              suppressCardOpen()
              setResultsOpen(true)
              onViewCallResults?.(data.candidateId)
            }}
            aria-label={`View call results for ${data.name}`}
            title="Open recording, transcript, AI score and verdict"
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1.5 text-[11px] font-semibold text-indigo-700 transition-colors hover:bg-indigo-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-400 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-300 dark:hover:bg-indigo-900/40"
          >
            <BarChart3 className="h-3.5 w-3.5" />
            {data.participant?.ai_score != null && getCallTruth(data.participant).state === "completed"
              ? `${data.participant.ai_score}/10`
              : "View analysis"}
          </button>
        </div>
      )}

      {/* Controlled schedule dialog — NO standalone button; opened from dropdown */}
      {data.participant?.id && (
        <HrExactScheduleControl
          participant={data.participant}
          hasPhone={!!data.phone}
          open={scheduleOpen}
          onOpenChange={setScheduleOpen}
          onChanged={() => onScheduleCall?.(data.candidateId)}
        />
      )}

      {/* Results sheet — opened by the card's own View analysis button. */}
      {data.participant?.id && (
        <PhoneScreeningResultsSheet
          participantId={data.participant.id}
          open={resultsOpen}
          onOpenChange={setResultsOpen}
        />
      )}

      {pending && (
        <span className="absolute inset-0 flex items-center justify-center rounded-lg bg-white/50 dark:bg-zinc-900/50">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-500" />
          <span className="sr-only">Moving {data.name}</span>
        </span>
      )}
    </div>
  )
}, cardPropsEqual)

/**
 * Derive the single most important status for a candidate.
 *
 * Priority, highest first:
 *   1. The client rejected — nothing you do can fix it, but you must see it.
 *   2. The call failed on our side — a retry is needed.
 *   3. The screening needs a human decision.
 *   4. The candidate replied and is waiting on us.
 *   5. The call is booked / in progress.
 *   6. The screening scored and recommended.
 *   7. Nothing has happened yet.
 */
export function deriveCardStatus(args: {
  clientDecision: string | null
  callTruth: CallTruth | null
  aiRecommendation?: string | null
  aiScore?: number | null
  hasParticipant: boolean
}): PipelineCardStatus {
  const { clientDecision, callTruth, aiRecommendation, aiScore, hasParticipant } = args

  if (clientDecision === "rejected") {
    return { id: "client_rejected", label: "Client said no", tone: "bad", icon: "alert" }
  }
  if (clientDecision === "approved") {
    return { id: "client_approved", label: "Client approved", tone: "good", icon: "check" }
  }
  if (clientDecision === "pending") {
    return { id: "client_pending", label: "Client deciding", tone: "info", icon: "clock" }
  }

  if (callTruth) {
    // A row the AI flagged for a human comes back from getCallTruth with
    // state "not_placed" but bucket "review" — the call genuinely has not
    // been placed, but the reason it has not been placed is that a PERSON
    // has to look at it. Labelling that "No call yet" (a neutral grey pill)
    // buried the highest-priority rows on the board under the least
    // interesting ones. The bucket is the signal, not the state.
    //
    // `state !== "partial"` is load-bearing. getCallTruth reports FOUR
    // branches as bucket "review", and three of them are state "partial" —
    // a call that was cut off mid-conversation. Those are call OUTCOMES,
    // not pending decisions, and the filter chips already exclude them
    // (`bucket === "review" && state !== "partial"`). Without the same
    // guard here, every "1st screening incomplete" row was relabelled
    // "Needs decision" and lost its "retry the call" meaning.
    if (callTruth.bucket === "review" && callTruth.state !== "partial") {
      return { id: "needs_review", label: "Needs decision", tone: "warn", icon: "alert" }
    }

    switch (callTruth.state) {
      case "our_side_failed":
        return { id: "call_failed", label: "Call failed — retry", tone: "bad", icon: "alert" }
      case "partial":
        return { id: "call_partial", label: "Call incomplete", tone: "warn", icon: "alert" }
      case "no_answer":
      case "busy":
      case "voicemail":
        return { id: "no_answer", label: "No answer", tone: "warn", icon: "nocall" }
      case "not_placed":
        return { id: "not_placed", label: "No call yet", tone: "neutral", icon: "nocall" }
      case "scheduled":
        return { id: "scheduled", label: "Call booked", tone: "info", icon: "clock" }
      case "awaiting_provider":
      case "ringing":
      case "answered":
        return { id: "on_call", label: "On call", tone: "info", icon: "call" }
      case "retry_pending":
        return { id: "retry", label: "Retry booked", tone: "info", icon: "clock" }
      case "needs_review":
        // getCallTruth does not currently emit this state (it reports
        // review rows as not_placed + bucket "review", handled above), but
        // it is in the type union, so it is handled rather than falling
        // through.
        return { id: "needs_review", label: "Needs decision", tone: "warn", icon: "alert" }
      case "completed":
        if (aiRecommendation === "not_a_fit") {
          return { id: "not_a_fit", label: "AI says no", tone: "warn", icon: "spark" }
        }
        if (aiScore != null) {
          return { id: "screened", label: `Screened ${aiScore}/10`, tone: "good", icon: "check" }
        }
        return { id: "screened", label: "Screened", tone: "good", icon: "check" }
      case "rejected":
        return { id: "call_rejected", label: "Call rejected", tone: "bad", icon: "alert" }
    }
  }

  if (!hasParticipant) {
    return { id: "no_screening", label: "Not screened", tone: "neutral", icon: "nocall" }
  }
  return { id: "unknown", label: "—", tone: "neutral" }
}
