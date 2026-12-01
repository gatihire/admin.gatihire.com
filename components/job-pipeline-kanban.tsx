"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MeasuringStrategy,
  PointerSensor,
  closestCorners,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core"
import { Archive, ChevronDown, ChevronRight, ChevronUp, Inbox, UserX } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { WhatsAppConversationModal } from "@/components/whatsapp-conversation-modal"
import { PipelineCard, suppressCardOpen, type PipelineCardData } from "./job-pipeline-card"
import {
  PIPELINE_COLUMNS,
  type PipelineStageId,
  type StageSelection,
} from "./job-pipeline-stages"

/**
 * How many cards a column shows before it collapses into a "show more".
 *
 * The largest job has 326 applicants. Rendering 326 cards in one column
 * makes the column infinitely tall and pushes every other stage off the
 * screen — the board becomes unusable exactly where it is needed most.
 */
const COLUMN_PAGE_SIZE = 25

/**
 * The job pipeline, as a kanban board.
 *
 * WHY A KANBAN
 *
 * A kanban shows the SHAPE of the pipeline at a glance: which stage is
 * backed up, which stage is empty, where candidates are piling up.
 *
 * DESIGN RULES
 *
 *  - One card = one candidate. Three lines maximum.
 *  - ONE status pill per card, saying the most urgent thing about them.
 *  - The WHOLE CARD is draggable (not a 6px dot that appears on hover).
 *  - Every card has a "Move to…" menu, so a status change never requires a
 *    drag. Both paths go through the same confirmation rules, so a move into
 *    Rejected still asks for a reason.
 *  - Click a card to open the detail modal. The click is suppressed if the
 *    pointer travelled far enough to be a drag.
 */

export type PipelineViewMode = "board" | "list"

export interface PipelineKanbanProps {
  cards: PipelineCardData[]
  /** Every card, unfiltered — used for the column counts. */
  allCards?: PipelineCardData[]
  onOpen: (applicationId: string) => void
  onToggleSelect: (applicationId: string) => void
  /** Fired when a card is dropped on (or moved to) a different stage. */
  onMoveStage: (applicationId: string, toStage: StageSelection) => void
  /** Place a call now for a candidate. */
  onCallNow?: (candidateId: string) => void
  /** Send the WhatsApp nudge for a candidate. */
  onNudge?: (candidateId: string) => void
  /** Schedule a call for a candidate at a chosen time. */
  onScheduleCall?: (candidateId: string, scheduledAtISO: string, timezone: string) => void
  /** candidateId currently sending a nudge (for a spinner). */
  nudgeBusyCandidateId?: string | null
  /** candidateId currently placing a call. */
  callNowCandidateId?: string | null
  selectedIds: Set<string>
  /** Shown when there is nothing to show. */
  emptyState?: React.ReactNode
  /**
   * Rejected candidates.
   *
   * Rejected is not a column — it is where candidates leave. But they are
   * not invisible either: a recruiter sometimes needs to check that
   * somebody was rejected for the right reason, and 1,111 of them must not
   * be dumped into the Applied column. They live in a collapsed history
   * strip at the bottom of the board.
   */
  rejectedCards?: PipelineCardData[]
  /**
   * A stage to scroll to and highlight.
   *
   * The job list's metric badges deep-link to `?stage=ai_screen`. On the
   * board there is no single stage to show, so instead of dropping the
   * intent on the floor we scroll to that column and ring it — the
   * recruiter lands on exactly the slice the badge promised.
   */
  focusStage?: string | null
}

/**
 * Prefer the column under the pointer, then fall back to the nearest corner.
 *
 * `closestCorners` alone made a drop near a column edge land on the
 * neighbouring column. `pointerWithin` is exact, but returns nothing when
 * the pointer is over a card's drag overlay (which is not droppable), so we
 * fall back to closest-corners rather than failing the drop.
 */
const collisionDetection: CollisionDetection = (args) => {
  const within = pointerWithin(args)
  return within.length > 0 ? within : closestCorners(args)
}

function Column({
  stage,
  cards,
  total,
  selectedIds,
  onOpen,
  onToggleSelect,
  onMoveStage,
  onCallNow,
  onNudge,
  onScheduleCall,
  nudgeBusyCandidateId,
  callNowCandidateId,
  onOpenWhatsApp,
  focused,
}: {
  stage: (typeof PIPELINE_COLUMNS)[number]
  cards: PipelineCardData[]
  /** How many candidates are in this stage, BEFORE any filter. */
  total: number
  selectedIds: Set<string>
  onOpen: (id: string) => void
  onToggleSelect: (id: string) => void
  onMoveStage: (id: string, to: StageSelection) => void
  onCallNow?: (candidateId: string) => void
  onNudge?: (candidateId: string) => void
  onScheduleCall?: (candidateId: string) => void
  nudgeBusyCandidateId?: string | null
  callNowCandidateId?: string | null
  onOpenWhatsApp?: (candidateId: string) => void
  focused: boolean
}) {
  // The whole column is the drop target, including the header. Making only
  // the body droppable meant dropping on the header silently did nothing.
  const { setNodeRef, isOver } = useDroppable({ id: stage.id })
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    if (!focused) return
    scrollRef.current?.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" })
  }, [focused])

  // The column scrolls internally so one long column cannot push the other
  // seven off the screen.
  const visible = expanded ? cards : cards.slice(0, COLUMN_PAGE_SIZE)
  const hidden = cards.length - visible.length
  const filteredOut = Math.max(0, total - cards.length)

  return (
    <div
      ref={(node) => {
        scrollRef.current = node
        setNodeRef(node)
      }}
      className={`flex min-w-[300px] max-w-[420px] flex-1 basis-[320px] snap-start flex-col transition-opacity ${
        collapsed ? "" : "h-[calc(100vh-17rem)] min-h-[380px]"
      }`}
    >
      {/* Header: name + count + collapse. The hint is a tooltip, not
          permanent text — the board has to stay scannable, not a wall of
          explanation. */}
      <div className="mb-1.5 flex items-center gap-1.5 px-0.5">
        <span className={`h-2 w-2 shrink-0 rounded-full ${stage.dot}`} />
        <span
          className="truncate text-[11px] font-bold uppercase tracking-wide text-zinc-600 dark:text-zinc-300"
          title={stage.hint}
        >
          {stage.label}
        </span>
        {/*
          The count is the size of the STAGE, not the number of cards
          currently visible. A board whose counts move when you type in a
          search box cannot tell you which stage is backed up.
        */}
        <span
          className="rounded bg-zinc-100 px-1.5 py-px text-[10px] font-bold tabular-nums text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
          title={total === cards.length ? undefined : `${total} in this stage, ${cards.length} shown`}
        >
          {total}
        </span>
        {focused && (
          <span className="rounded bg-blue-100 px-1.5 py-px text-[9px] font-bold uppercase tracking-wide text-blue-700 dark:bg-blue-950 dark:text-blue-300">
            focused
          </span>
        )}
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-label={collapsed ? `Expand ${stage.label}` : `Collapse ${stage.label}`}
          className="ml-auto rounded p-0.5 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
        >
          {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </button>
      </div>

      {!collapsed && (
        <div
          className={`flex min-h-[120px] flex-1 flex-col gap-1.5 overflow-y-auto rounded-xl border p-1.5 transition-colors ${
            isOver
              ? "border-blue-400 bg-blue-50/70 ring-2 ring-blue-300/60 dark:border-blue-600 dark:bg-blue-950/30 dark:ring-blue-800"
              : "border-zinc-200/80 bg-zinc-50/70 dark:border-zinc-800 dark:bg-zinc-900/40"
          }`}
        >
          {visible.map((card) => (
            <PipelineCard
              key={card.applicationId}
              data={{ ...card, selected: selectedIds.has(card.applicationId) }}
              onOpen={onOpen}
              onToggleSelect={onToggleSelect}
              onMoveStage={onMoveStage}
              onCallNow={onCallNow}
              onNudge={onNudge}
              onScheduleCall={onScheduleCall}
              nudgeBusy={nudgeBusyCandidateId === card.candidateId}
              callBusy={callNowCandidateId === card.candidateId}
              onOpenWhatsApp={onOpenWhatsApp}
            />
          ))}

          {cards.length === 0 && (
            <div className="flex flex-1 flex-col items-center justify-center gap-1 py-6 text-center">
              <Inbox className="h-4 w-4 text-zinc-300 dark:text-zinc-600" />
              <p className="text-[11px] text-zinc-400 dark:text-zinc-600">Empty</p>
              {filteredOut > 0 && (
                <p className="text-[10px] text-zinc-400 dark:text-zinc-600">
                  {filteredOut} hidden by filters
                </p>
              )}
            </div>
          )}

          {hidden > 0 && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="mt-0.5 flex items-center justify-center gap-1 rounded-lg border border-zinc-200 bg-white py-1.5 text-[11px] font-medium text-zinc-500 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              <ChevronDown className="h-3 w-3" />
              Show {hidden} more
            </button>
          )}
          {expanded && cards.length > COLUMN_PAGE_SIZE && (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="mt-0.5 flex items-center justify-center gap-1 rounded-lg border border-zinc-200 bg-white py-1.5 text-[11px] font-medium text-zinc-500 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              <ChevronUp className="h-3 w-3" />
              Collapse
            </button>
          )}

          {/* A filtered column still says how many are hidden, so an empty
              looking column is never mistaken for an empty stage. */}
          {cards.length > 0 && filteredOut > 0 && (
            <p className="py-0.5 text-center text-[10px] text-zinc-400 dark:text-zinc-600">
              {filteredOut} more hidden by filters
            </p>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * The drop target for rejecting a candidate.
 *
 * Deliberately NOT a pipeline column: Rejected is where candidates leave.
 * It is a narrow strip below the board, so a recruiter cannot drop onto it
 * by accident, and it lights up when a card is dragged over it.
 */
function RejectZone() {
  const { setNodeRef, isOver } = useDroppable({ id: "rejected" })
  return (
    <div
      ref={setNodeRef}
      className={`sticky bottom-2 z-30 mt-2 flex items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-2.5 text-xs font-medium shadow-sm backdrop-blur transition-colors ${
        isOver
          ? "border-rose-400 bg-rose-50 text-rose-700 dark:border-rose-700 dark:bg-rose-950/50 dark:text-rose-300"
          : "border-zinc-200 bg-white/90 text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900/90 dark:text-zinc-600"
      }`}
    >
      <UserX className="h-3.5 w-3.5" />
      {isOver ? "Drop here to reject" : "Drag a candidate here to reject"}
    </div>
  )
}

export function PipelineKanban({
  cards,
  allCards = cards,
  onOpen,
  onToggleSelect,
  onMoveStage,
  onCallNow,
  onNudge,
  onScheduleCall,
  nudgeBusyCandidateId,
  callNowCandidateId,
  selectedIds,
  emptyState,
  rejectedCards = [],
  focusStage,
}: PipelineKanbanProps) {
  const [activeId, setActiveId] = useState<string | null>(null)
  const [showRejected, setShowRejected] = useState(false)
  const [scheduleFor, setScheduleFor] = useState<string | null>(null)
  const [scheduleValue, setScheduleValue] = useState<string>("")
  const [scheduling, setScheduling] = useState(false)
  const [whatsappFor, setWhatsappFor] = useState<string | null>(null)

  const openWhatsapp = (candidateId: string) => setWhatsappFor(candidateId)

  const openSchedule = (candidateId: string) => {
    setScheduleFor(candidateId)
    setScheduleValue("")
  }
  const [hideEmpty, setHideEmpty] = useState(false)

  // Only focus a column that actually exists on the board.
  const focusedStage =
    focusStage && PIPELINE_COLUMNS.some((c) => c.id === focusStage) ? focusStage : null

  // A small activation distance so a click on a card does not start a drag.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  )

  const byStage = useMemo(() => {
    const out: Record<string, PipelineCardData[]> = {}
    for (const col of PIPELINE_COLUMNS) out[col.id] = []
    for (const card of cards) {
      // A card whose stage is not a known column (a legacy value) still has
      // to be visible — Applied is where it belongs for review.
      const stage = card.stage in out ? card.stage : "applied"
      out[stage].push(card)
    }
    return out
  }, [cards])

  /**
   * The size of each stage, ignoring the filters.
   *
   * A board whose counts move when you type in a search box cannot tell you
   * which stage is backed up — which is the one question a kanban exists to
   * answer.
   */
  const stageTotals = useMemo(() => {
    const out: Record<string, number> = {}
    for (const col of PIPELINE_COLUMNS) out[col.id] = 0
    for (const card of allCards) {
      // `card.stage in out` — NOT `out[card.stage] ?`. The value is a
      // number, and 0 is falsy, so the truthiness test sent the first card
      // of every non-applied column to Applied and left those columns at
      // zero.
      const stage = card.stage in out ? card.stage : "applied"
      out[stage] = (out[stage] || 0) + 1
    }
    return out
  }, [allCards])

  const activeCard = useMemo(
    () => allCards.find((c) => c.applicationId === activeId) || null,
    [allCards, activeId],
  )

  // The participant behind the candidate whose WhatsApp modal is open.
  const whatsappParticipant = useMemo(() => {
    if (!whatsappFor) return null
    const card = allCards.find((c) => c.candidateId === whatsappFor) || cards.find((c) => c.candidateId === whatsappFor)
    return card?.participant || null
  }, [whatsappFor, allCards, cards])

  const visibleColumns = useMemo(
    () => (hideEmpty ? PIPELINE_COLUMNS.filter((c) => (stageTotals[c.id] || 0) > 0) : PIPELINE_COLUMNS),
    [hideEmpty, stageTotals],
  )

  const handleDragStart = (e: DragStartEvent) => {
    setActiveId(String(e.active.id))
  }

  const handleDragEnd = (e: DragEndEvent) => {
    const id = String(e.active.id)
    setActiveId(null)
    // A drop is never a click on the card underneath. Stop the post-drag
    // click from opening the detail modal — on this card or any other card
    // that has shifted under the pointer after the move re-rendered.
    suppressCardOpen()
    const over = e.over?.id
    if (!over) return

    // "rejected" is the dedicated drop zone, not a column.
    const isReject = over === "rejected"
    const target = PIPELINE_COLUMNS.find((c) => c.id === over)
    if (!target && !isReject) return

    const card = allCards.find((c) => c.applicationId === id) || cards.find((c) => c.applicationId === id)
    if (!card) return
    if (!isReject && card.stage === target!.id) return

    onMoveStage(id, isReject ? "rejected" : (target!.id as PipelineStageId))
  }

  // A card can disappear mid-drag when a live update lands. Clear the
  // overlay rather than leaving a ghost card pinned to the cursor.
  useEffect(() => {
    if (activeId && !allCards.some((c) => c.applicationId === activeId) && !cards.some((c) => c.applicationId === activeId)) {
      setActiveId(null)
    }
  }, [activeId, allCards, cards])

  if (cards.length === 0 && emptyState && rejectedCards.length === 0) {
    return <>{emptyState}</>
  }

  return (
    <div>
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setActiveId(null)}
      >
        <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
          <p className="text-[11px] text-zinc-400 dark:text-zinc-500">
            {cards.length} shown across {visibleColumns.length} stage{visibleColumns.length === 1 ? "" : "s"}
            <span className="ml-2 hidden sm:inline">Drag a card, or use the ⇄ menu on it.</span>
          </p>
          <button
            type="button"
            onClick={() => setHideEmpty((v) => !v)}
            aria-pressed={hideEmpty}
            className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
              hideEmpty
                ? "border-zinc-300 bg-zinc-900 text-white dark:border-zinc-600 dark:bg-zinc-100 dark:text-zinc-900"
                : "border-zinc-200 bg-white text-zinc-500 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800"
            }`}
          >
            Hide empty
          </button>
        </div>

        <div className="-mx-1 flex snap-x items-stretch gap-3 overflow-x-auto px-1 pb-4">
          {visibleColumns.map((col) => (
            <Column
              key={col.id}
              stage={col}
              cards={byStage[col.id] || []}
              total={stageTotals[col.id] || 0}
              selectedIds={selectedIds}
              onOpen={onOpen}
              onToggleSelect={onToggleSelect}
              onMoveStage={onMoveStage}
              onCallNow={onCallNow}
              onNudge={onNudge}
              onScheduleCall={openSchedule}
              nudgeBusyCandidateId={nudgeBusyCandidateId}
              callNowCandidateId={callNowCandidateId}
              onOpenWhatsApp={openWhatsapp}
              focused={focusedStage === col.id}
            />
          ))}

          {visibleColumns.length === 0 && (
            <div className="flex h-40 flex-1 items-center justify-center rounded-xl border border-dashed border-zinc-200 text-xs text-zinc-400 dark:border-zinc-800">
              Every stage is empty.
            </div>
          )}
        </div>

        {/* ── Reject drop zone ───────────────────────────────────────────
            Rejected is not a column — but a recruiter must be able to
            reject by dragging, not only through a dropdown. */}
        <RejectZone />

        {/* ── Rejected history ──────────────────────────────────────────
            Not a column: rejected candidates are out of the pipeline. But
            they are not invisible — a recruiter sometimes needs to check
            that somebody was rejected for the right reason. */}
        {rejectedCards.length > 0 && (
          <div className="mt-1 rounded-xl border border-zinc-200 bg-white p-2.5 dark:border-zinc-800 dark:bg-zinc-900">
            <button
              type="button"
              onClick={() => setShowRejected((v) => !v)}
              className="flex w-full items-center gap-2 text-left"
              aria-expanded={showRejected}
            >
              <Archive className="h-3.5 w-3.5 text-zinc-400" />
              <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                Rejected
              </span>
              <span className="rounded bg-zinc-100 px-1.5 py-px text-[10px] font-bold tabular-nums text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                {rejectedCards.length}
              </span>
              {showRejected ? (
                <ChevronUp className="ml-auto h-3.5 w-3.5 text-zinc-400" />
              ) : (
                <ChevronDown className="ml-auto h-3.5 w-3.5 text-zinc-400" />
              )}
            </button>

            {showRejected && (
              <div className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {rejectedCards.map((card) => (
                  <PipelineCard
                    key={card.applicationId}
                    data={{ ...card, selected: selectedIds.has(card.applicationId) }}
                    onOpen={onOpen}
                    onToggleSelect={onToggleSelect}
                    // A rejected card is history. Dragging it back onto a
                    // column would silently un-reject the candidate, so it
                    // is not draggable — reopening one is a deliberate
                    // action, done from its own card.
                    draggable={false}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* The card that follows the cursor. */}
        <DragOverlay dropAnimation={{ duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" }}>
          {activeCard ? (
            <div className="w-[300px] rotate-1 cursor-grabbing rounded-lg border border-blue-400 bg-white p-2 shadow-2xl dark:bg-zinc-900">
              <div className="flex items-center gap-1.5">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-zinc-900 text-[10px] font-bold text-white dark:bg-zinc-700">
                  {(activeCard.name || "?").trim().slice(0, 2).toUpperCase()}
                </span>
                <span className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">
                  {activeCard.name}
                </span>
                {activeCard.fitScore != null && (
                  <span className="ml-auto shrink-0 rounded bg-emerald-500/10 px-1.5 py-px text-[10px] font-bold tabular-nums text-emerald-700">
                    {activeCard.fitScore}
                  </span>
                )}
              </div>
              <p className="mt-0.5 truncate pl-[30px] text-[11px] text-zinc-500 dark:text-zinc-400">
                {activeCard.role || "—"}
              </p>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      {/* Schedule a call at a specific time. */}
      <Dialog open={!!scheduleFor} onOpenChange={(open) => { if (!open && !scheduling) setScheduleFor(null) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Schedule a call</DialogTitle>
            <DialogDescription>
              Pick when to place this candidate&apos;s screening call. It will be scheduled automatically.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <label className="text-xs font-medium text-zinc-600 dark:text-zinc-300">Date &amp; time</label>
            <input
              type="datetime-local"
              value={scheduleValue}
              onChange={(e) => setScheduleValue(e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
            <p className="text-[11px] text-zinc-400">
              Your local time ({Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"}).
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" disabled={scheduling} onClick={() => setScheduleFor(null)}>Cancel</Button>
            <Button
              size="sm"
              disabled={scheduling || !scheduleValue}
              onClick={async () => {
                if (!scheduleFor || !scheduleValue || !onScheduleCall) return
                setScheduling(true)
                try {
                  const iso = new Date(scheduleValue).toISOString()
                  await onScheduleCall(scheduleFor, iso, Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
                  setScheduleFor(null)
                } finally {
                  setScheduling(false)
                }
              }}
            >
              {scheduling ? "Scheduling…" : "Schedule"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* WhatsApp conversation — same modal the List uses. */}
      <WhatsAppConversationModal
        open={!!whatsappFor}
        onOpenChange={(open) => { if (!open) setWhatsappFor(null) }}
        history={whatsappParticipant?.whatsapp_history}
        candidateName={whatsappParticipant?.candidates?.name || whatsappParticipant?.name}
        participantId={whatsappParticipant?.id || whatsappParticipant?.participant_id}
      />
    </div>
  )
}
