"use client"

import { useState, useEffect, useRef, useCallback } from "react"
import { Button } from "@/components/ui/button"
import {
  Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle,
} from "@/components/ui/sheet"
import { Badge } from "@/components/ui/badge"
import {
  Loader2, Star, Target, AlertTriangle, CheckCircle, Clock, Sparkles,
  DollarSign, User, Phone as PhoneIcon,
  ExternalLink, ThumbsUp, ThumbsDown, PhoneCall, Play, Pause,
  MessageSquare, BarChart3, Mic, MessageCircle,
  ArrowDown, CircleDot, Volume2, Download, Bot, Settings,
  RefreshCw, UserX, ListChecks, Languages
} from "lucide-react"
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select"
import { useToast } from "@/hooks/use-toast"
import { failureToast, HrActionError } from "@/lib/client/hr-action-feedback"
import { cn } from "@/lib/utils"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { CollectedInfoView, PreScreenVerdict } from "@/components/candidate-collected-info"
import { WhatsAppConversationModal } from "@/components/whatsapp-conversation-modal"
import { HrExactScheduleControl } from "@/components/hr-exact-schedule-control"
import { InterviewAnalysisCard } from "@/components/interview-analysis-card"
import { getCallTruth, describeCallEnd, MAX_TOTAL_CALL_ATTEMPTS as MAX_CALL_ATTEMPTS } from "@/lib/call-truth"

interface TranscriptSegment {
  id: string
  speaker: "ai" | "candidate"
  text: string
  start_time_sec: number | null
  end_time_sec: number | null
}

interface ScreeningAnswer {
  id: string
  question_key: string
  question_text: string
  answer_text: string
  sentiment: string | null
}

interface CallResultView {
  attempt: number
  is_current?: boolean
  /** A dialled attempt whose older row did not retain call details. */
  no_record?: boolean
  executionId?: string | null
  bolna_execution_id?: string | null
  status?: string | null
  bolna_status?: string | null
  classification_outcome?: string | null
  call_ended_at?: string | null
  call_duration_seconds?: number | null
  recording_url?: string | null
  transcript_raw?: string | null
  transcripts?: TranscriptSegment[]
  answers?: any[]
  ai_score?: number | null
  ai_recommendation?: string | null
  ai_summary?: string | null
  verdict_json?: Record<string, unknown> | string | null
  hangup_by?: string | null
  call_hangup_reason?: string | null
  call_disconnect_reason?: string | null
  call_is_partial?: boolean | null
}

interface CallActivityAttempt {
  attempt: number
  started_at: string | null
  ended_at: string | null
  duration_seconds: number | null
  execution_id: string | null
  classification_outcome?: string | null
  reason?: string | null
  outcome: string | null
}

type WhatsAppMessage = {
  at?: string
  sentAt?: string
  template?: string
  status?: string
  messageId?: string
  kind?: string
  [key: string]: unknown
}

interface ParticipantDetail {
  id: string
  status: string
  call_is_partial?: boolean | null
  origin?: string
  ai_score: number | null
  ai_summary: string | null
  ai_recommendation: string | null
  call_duration_seconds: number | null
  call_started_at: string | null
  call_ended_at?: string | null
  scheduled_call_at?: string | null
  recording_url: string | null
  call_attempts?: number | null
  bolna_status?: string | null
  review_status?: string | null
  reviewed_by?: string | null
  review_note?: string | null
  callback_preference?: string | null
  verdict_json?: Record<string, unknown> | string | null
  enriched_summary?: {
    comprehensive_summary?: string
    fit_assessment?: string
    strengths?: string[]
    concerns?: string[]
    salary_analysis?: { current?: string; expected?: string; risk?: string; notes?: string }
    relocation_assessment?: string
    not_confirmed?: string[]
    overall_verdict?: string
    confidence_score?: number
  } | null
  call_cost_cents?: number | null
  cost_breakdown?: Record<string, number> | null
  carrier?: string | null
  hangup_by?: string | null
  call_hangup_reason?: string | null
  call_disconnect_reason?: string | null
  transcript_raw?: string | null
  bolna_execution_id?: string | null
  ring_duration?: number | null
  call_voicemail?: boolean | null
  whatsapp_sent_at?: string | null
  whatsapp_delivery_status?: string | null
  whatsapp_reply_text?: string | null
  whatsapp_reply_at?: string | null
  whatsapp_history?: WhatsAppMessage[] | null
  call_payload_json?: Record<string, unknown> | null
  generated_questions?: string | null
  info_data?: Record<string, unknown> | null
  info_sources?: Record<string, string> | null
  info_step?: string | null
  info_confirmed?: boolean | null
  prescreen_decision?: string | null
  prescreen_reason?: string | null
  screening_context?: {
    jobTitle?: string
    clientName?: string
    origin?: string
    salaryRange?: string
    mustHaveSkills?: string
    experienceRange?: string
    location?: string
    preScreenResult?: {
      decision?: string
      reasons?: string[]
      summary?: string
      evaluatedAt?: string
    }
  } | null
  candidates: {
    name: string
    email: string
    phone: string
    current_role: string
    current_company: string
    total_experience: string
    location: string
  }
  jobs?: { id: string; title: string; client_name?: string | null } | null
  transcripts: TranscriptSegment[]
  answers: ScreeningAnswer[]
  call_attempt_history?: any[]
  call_activity_attempts?: CallActivityAttempt[]
  call_results?: CallResultView[]
}

function ScoreBadge({ score }: { score: number }) {
  let color: string
  if (score >= 7) color = "bg-green-100 text-green-700 border-green-300"
  else if (score >= 4) color = "bg-amber-100 text-amber-700 border-amber-300"
  else color = "bg-red-100 text-red-700 border-red-300"

  return (
    <div className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border ${color}`}>
      <Star className="h-4 w-4 fill-current" />
      <span className="font-black text-lg">{score}</span>
      <span className="text-xs font-semibold opacity-70">/10</span>
    </div>
  )
}

function RecommendationBadge({ recommendation }: { recommendation: string }) {
  const config: Record<string, { label: string; color: string }> = {
    advance: { label: "Advance", color: "bg-green-100 text-green-700 border-green-300" },
    further_review: { label: "Further Review", color: "bg-amber-100 text-amber-700 border-amber-300" },
    not_a_fit: { label: "Not a Fit", color: "bg-red-100 text-red-700 border-red-300" },
  }
  const c = config[recommendation] || { label: recommendation, color: "bg-zinc-100 text-zinc-600" }
  return (
    <Badge variant="outline" className={`gap-1.5 px-3 py-1.5 text-xs font-bold ${c.color}`}>
      <Target className="h-3.5 w-3.5" />
      {c.label}
    </Badge>
  )
}

function formatDuration(seconds: number | null): string {
  if (!seconds) return "--"
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${m}m ${s}s`
}

function formatCallTime(iso: string): string {
  const d = new Date(iso)
  return d.toLocaleString("en-IN", {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  })
}

/**
 * Open the sheet on the call HR actually needs to see.
 *
 * Attempts are listed 1st → 10th, but older attempts often have no retained
 * record. Defaulting to index 0 opened an empty "call was placed" placeholder
 * while the recording and result sat on a later tab — exactly the report that
 * a finished call had "no recording and no result". Prefer the current attempt,
 * then any attempt with stored evidence, and only then fall back to the first
 * tab.
 */
function ordinalLabel(n: number): string {
  const mod100 = n % 100
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`
  switch (n % 10) {
    case 1: return `${n}st`
    case 2: return `${n}nd`
    case 3: return `${n}rd`
    default: return `${n}th`
  }
}

function callAttemptLabel(attempt: number): string {
  return `${ordinalLabel(attempt)} Call`
}

/** Match a stored call result to the activity-log entry for the same dial. */
function activityForResult(
  cr: CallResultView,
  activities?: CallActivityAttempt[] | null
): CallActivityAttempt | null {
  if (!activities?.length) return null
  const execId = cr.bolna_execution_id || cr.executionId
  if (execId) {
    const byExec = activities.find((a) => a.execution_id && a.execution_id === execId)
    if (byExec) return byExec
  }
  return activities.find((a) => Number(a.attempt) === Number(cr.attempt)) ?? null
}

function preferredCallIndex(results?: CallResultView[] | null): number {
  if (!results?.length) return 0
  const hasEvidence = (r: CallResultView) => Boolean(
    r?.recording_url ||
    r?.transcript_raw ||
    (r?.transcripts && r.transcripts.length) ||
    r?.verdict_json ||
    r?.ai_summary ||
    r?.ai_score != null ||
    r?.call_ended_at
  )
  const current = results.findIndex((r) => r?.is_current && hasEvidence(r))
  if (current >= 0) return current
  const evidenced = results.findIndex(hasEvidence)
  return evidenced >= 0 ? evidenced : 0
}

function formatTimeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return "just now"
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  return `${days}d ago`
}

function formatCost(cents: number | null | undefined): string {
  if (!cents) return "--"
  return `₹${(cents / 100).toFixed(2)}`
}

/** Initials for the avatar. Tolerates a missing/blank name. */
function initials(name?: string | null): string {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return "?"
  return parts.slice(0, 2).map((p) => p[0]).join("").toUpperCase()
}

type TabId = "transcript" | "whatsapp" | "recording" | "qa" | "jd_fit" | "agent_config"

const TABS: { id: TabId; label: string; icon: React.ElementType }[] = [
  { id: "transcript", label: "Transcript", icon: MessageSquare },
  { id: "whatsapp", label: "WhatsApp", icon: MessageCircle },
  { id: "recording", label: "Recording", icon: Mic },
  { id: "qa", label: "Q&A", icon: BarChart3 },
  { id: "jd_fit", label: "JD Fit", icon: Target },
  { id: "agent_config", label: "AI Context", icon: Settings },
]

export function PhoneScreeningResultsSheet({
  participantId,
  open,
  onOpenChange,
  onReviewed,
  stageLabel,
}: {
  participantId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onReviewed?: () => void
  /** Optional current pipeline stage (e.g. "shortlist") shown in the header so the HR always sees where the candidate stands. */
  stageLabel?: string | null
}) {
  const [loading, setLoading] = useState(false)
  const [showWhatsAppThread, setShowWhatsAppThread] = useState(false)
  const [data, setData] = useState<ParticipantDetail | null>(null)
  const [selectedCallIndex, setSelectedCallIndex] = useState(0)
  const [approveStage, setApproveStage] = useState("shortlist")
  const [reviewBusy, setReviewBusy] = useState(false)
  const [retryDialogOpen, setRetryDialogOpen] = useState(false)
  const [retryReason, setRetryReason] = useState("")
  const [activeTab, setActiveTab] = useState<TabId>("transcript")
  const [isPlaying, setIsPlaying] = useState(false)
  const [audioProgress, setAudioProgress] = useState(0)
  const [audioDuration, setAudioDuration] = useState(0)
  const [audioError, setAudioError] = useState(false)
  const [refreshingRecording, setRefreshingRecording] = useState(false)
  const [generatingSummary, setGeneratingSummary] = useState(false)
  const [analysisBusy, setAnalysisBusy] = useState(false)
  const audioRef = useRef<HTMLAudioElement>(null)
  const { toast } = useToast()

  const refreshRecording = async () => {
    if (!participantId) return
    setRefreshingRecording(true)
    try {
      const res = await fetch(`/api/bolna/sync-execution?participantId=${encodeURIComponent(participantId)}&sync=1&force=1`)
      const json = await res.json()
      if (!res.ok) throw new Error(json?.error || "Failed to refresh recording")
      if (json?.synced?.recording_url || json?.participant?.recording_url) {
        toast({ title: "Recording refreshed" })
      } else {
        toast({ title: "Synced", description: "No new recording URL found from Bolna yet." })
      }
      setAudioError(false)
      await loadParticipant()
    } catch (e: any) {
      toast({ title: "Refresh failed", description: e.message, variant: "destructive" })
    } finally {
      setRefreshingRecording(false)
    }
  }

  const generateSummary = async () => {
    if (!participantId) return
    setGeneratingSummary(true)
    try {
      const res = await fetch(`/api/bolna/sync-execution?participantId=${encodeURIComponent(participantId)}&sync=1&force=1`)
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || "Failed to generate summary")
      await loadParticipant()
      toast({ title: "Summary updated", description: "Re-synced from Bolna and regenerated summary/verdict where available." })
    } catch (e: any) {
      toast({ title: "Generate summary failed", description: e.message || "Could not generate summary", variant: "destructive" })
    } finally {
      setGeneratingSummary(false)
    }
  }

  // Extracted so a message sent from the WhatsApp composer can refresh the row
  // in place. Without this the thread only updates when the sheet is reopened,
  // so a recruiter who had just typed a reply could not see whether it landed.
  const loadParticipant = useCallback(() => {
    if (!participantId) return
    return fetch(`/api/phone-screening/participants/${participantId}`)
      .then((res) => res.json())
      .then((json) => { setData(json); setSelectedCallIndex(preferredCallIndex(json?.call_results)) })
      .catch(() => setData(null))
  }, [participantId])

  // On-demand CV-vs-interview analysis. Normally produced automatically once a
  // call is enriched; this covers legacy calls and lets HR re-run it after a
  // transcript is corrected. The server merges the result into verdict_json, so
  // a reload keeps it in sync with whatever else is on the row.
  const runInterviewAnalysis = async () => {
    if (!participantId) return
    setAnalysisBusy(true)
    try {
      const res = await fetch(
        `/api/phone-screening/participants/${participantId}/interview-analysis`,
        { method: "POST" }
      )
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || "Analysis could not be generated")
      await loadParticipant()
      toast({ title: "CV vs interview analysis ready" })
    } catch (e: any) {
      toast({
        title: "Analysis failed",
        description: e.message || "Could not analyze this transcript",
        variant: "destructive",
      })
    } finally {
      setAnalysisBusy(false)
    }
  }

  useEffect(() => {
    if (!open || !participantId) return
    setLoading(true)
    setData(null)
    setSelectedCallIndex(0)
    setActiveTab("transcript")
    setIsPlaying(false)
    setAudioProgress(0)
    setAudioError(false)

    loadParticipant()?.finally(() => setLoading(false))
  }, [open, participantId, loadParticipant])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    const onTimeUpdate = () => setAudioProgress(audio.currentTime)
    const onLoadedMetadata = () => setAudioDuration(audio.duration)
    const onEnded = () => setIsPlaying(false)
    audio.addEventListener("timeupdate", onTimeUpdate)
    audio.addEventListener("loadedmetadata", onLoadedMetadata)
    audio.addEventListener("ended", onEnded)
    return () => {
      audio.removeEventListener("timeupdate", onTimeUpdate)
      audio.removeEventListener("loadedmetadata", onLoadedMetadata)
      audio.removeEventListener("ended", onEnded)
    }
    // The <audio> element only exists while the Recording tab is showing.
  }, [data?.recording_url, activeTab, selectedCallIndex, audioError])

  useEffect(() => {
    setAudioError(false)
    setIsPlaying(false)
    setAudioProgress(0)
    setAudioDuration(0)
  }, [selectedCallIndex, activeTab])

  const togglePlayPause = () => {
    const audio = audioRef.current
    if (!audio) return
    if (isPlaying) { audio.pause() } else { audio.play() }
    setIsPlaying(!isPlaying)
  }

  const seekAudio = (e: React.MouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current
    if (!audio || !audioDuration) return
    const rect = e.currentTarget.getBoundingClientRect()
    const pct = (e.clientX - rect.left) / rect.width
    audio.currentTime = pct * audioDuration
  }

  const submitReview = async (decision: "approve" | "reject") => {
    if (!participantId) return
    setReviewBusy(true)
    try {
      const body: any = { decision }
      if (decision === "approve") body.nextStatus = approveStage
      const res = await fetch(`/api/phone-screening/participants/${participantId}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || "Failed to save decision")
      toast({
        title: decision === "approve" ? "Approved" : "Rejected",
        description:
          decision === "approve"
            ? approveStage === "shortlist"
              ? "Candidate shortlisted — now shareable with the client"
              : "Candidate moved to interview"
            : "Candidate moved to rejected",
      })
      // The column stores "approved"/"rejected" (not the request verb), and the
      // "already reviewed" badge keys off those exact values. Writing the verb
      // here left the approve/reject buttons on screen after a successful
      // decision, which read as "the button didn't work".
      setData((prev) =>
        prev ? { ...prev, review_status: decision === "approve" ? "approved" : "rejected" } : prev,
      )
      onReviewed?.()
    } catch (e: any) {
      toast({ title: "Failed", description: e.message, variant: "destructive" })
    } finally {
      setReviewBusy(false)
    }
  }

  const RETRY_REASON_MIN = 10

  const openRetryDialog = () => {
    setRetryReason("")
    setRetryDialogOpen(true)
  }

  const handleRetryCall = async () => {
    if (!participantId) return
    if (retryReason.trim().length < RETRY_REASON_MIN) {
      toast({
        title: "Reason required",
        description: `Give at least ${RETRY_REASON_MIN} characters so the audit trail records why this attempt was spent.`,
        variant: "destructive",
      })
      return
    }
    setReviewBusy(true)
    try {
      const res = await fetch(`/api/phone-screening/participants/${participantId}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: retryReason.trim() }),
      })
      const json = await res.json()
      if (!res.ok) {
        // A 409 on the attempt cap is a permanent refusal, not a transient error.
        // Reflect it in the local counter so the button locks immediately instead
        // of inviting another click that will also fail.
        if (json?.reason === "attempt_cap") {
          setData((prev) =>
            prev ? { ...prev, call_attempts: json.maxAttempts ?? MAX_CALL_ATTEMPTS } : prev
          )
        }
        throw new HrActionError(res.status, json, "Failed to retry call")
      }
      setRetryDialogOpen(false)
      toast({
        title: "Call queued",
        description: `AI call will be placed shortly — attempt ${json.callAttempts} of ${json.maxAttempts}.`,
      })
      setData((prev) =>
        prev
          ? {
              ...prev,
              status: "calling",
              review_status: "pending",
              call_attempts: json.callAttempts ?? (prev.call_attempts ?? 0) + 1,
              bolna_status: json.bolnaStatus || "queued",
            }
          : prev
      )
    } catch (e: any) {
      toast(failureToast(e, "Retry failed"))
    } finally {
      setReviewBusy(false)
    }
  }

  // Every one of these is written by different jobs (basic screening, enrichment
  // pass, legacy rows) and several of them store prose rather than JSON — e.g.
  // ai_summary on 2 of 5 completed calls is a plain paragraph. Parsing must
  // therefore never be able to throw: a failed parse used to bubble out of the
  // component and blank the whole sheet, taking the recording player with it.
  const safeParse = (raw: unknown): Record<string, unknown> | null => {
    if (!raw) return null
    if (typeof raw === "object") return raw as Record<string, unknown>
    try {
      const parsed = JSON.parse(String(raw))
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
    } catch {
      // Prose summary, not JSON — surface it as the summary text instead of
      // discarding the only human-readable outcome we have.
      return { __text: String(raw) }
    }
  }

  const parsedSummary = safeParse(data?.ai_summary)
  const verd = safeParse(data?.verdict_json)
  // Stored CV-vs-interview analysis (written automatically after enrichment or
  // by the on-demand endpoint). Kept separate from the narrative summary.
  const interviewAnalysis = (verd?._interview_analysis ?? null) as
    | import("@/components/interview-analysis-card").InterviewAnalysisData
    | null

  const enriched = data?.enriched_summary as Record<string, unknown> | null | undefined

  // Prefer enriched summary over basic verdict
  const pluses: string[] = (enriched?.strengths as string[]) || (verd?.pluses as string[]) || ((parsedSummary?.pluses as string[]) || [])
  const minuses: string[] = (enriched?.concerns as string[]) || (verd?.minuses as string[]) || ((parsedSummary?.minuses as string[]) || [])
  // Bolna sometimes only leaves its own metadata in ai_summary/verdict_json
  // ({"General":{"Call Summary":{"subjective":"…"}}}). That's JSON with no
  // verdict fields, so the logic above would render a blank box — dig out the
  // prose Bolna actually produced instead of showing nothing.
  const pokeSubjective = (o: Record<string, unknown> | null | undefined): string => {
    if (!o) return ""
    const general = (o as { General?: { "Call Summary"?: { subjective?: unknown } } }).General
    const viaCallSummary = general?.["Call Summary"]?.subjective
    if (typeof viaCallSummary === "string") return viaCallSummary
    const direct = (o as { subjective?: unknown }).subjective
    return typeof direct === "string" ? direct : ""
  }

  const verdictExplanation =
    (enriched?.comprehensive_summary as string)
    || (verd?.verdict_explanation as string)
    || (parsedSummary?.verdict_explanation as string)
    // A prose (non-JSON) ai_summary is the whole summary; showing it beats
    // showing nothing at all.
    || (parsedSummary?.__text as string)
    || pokeSubjective(parsedSummary)
    || pokeSubjective(verd)
    || ""
  const fitAssessment = (enriched?.fit_assessment as string) || ""
  const salaryAnalysis = (enriched?.salary_analysis as { current?: string; expected?: string; risk?: string; notes?: string }) || null
  const relocationAssessment = (enriched?.relocation_assessment as string) || ""
  // Replaces Recommended Next Steps / Interview Focus Areas. Those asked the
  // next interviewer to verify what this call should have asked; HR wants that
  // question asked in the call, so the card only reports open evidence now.
  const notConfirmed = (enriched?.not_confirmed as string[]) || []
  const overallVerdict = (enriched?.overall_verdict as string) || ""
  const confidenceScore = (enriched?.confidence_score as number) || null

  const jdFit = (parsedSummary?.jd_fit ?? null) as {
    matched_skills?: string[]; missing_skills?: string[]; experience_fit?: string; overall?: string
  } | null

  const whatsappHistory = data?.whatsapp_history || []

  // Salary / notice / relocation are usually gathered BEFORE the call, over
  // WhatsApp or from the board-app application. The call is only meant to
  // confirm fit, so preferring the call-derived values meant the summary showed
  // "not disclosed" even when we already held the candidate's numbers. Prefer
  // what we already know; fall back to the call only when we don't.
  const collected = (data?.info_data || {}) as Record<string, unknown>
  const collectedSources = (data?.info_sources || {}) as Record<string, string>
  const cand = (data?.candidates || {}) as Record<string, any>
  const pick = (...vals: unknown[]) =>
    vals.find((v) => typeof v === "string" && v.trim() && v.trim().toLowerCase() !== "not disclosed") as
      | string
      | undefined

  const preCallCurrent = pick(collected.current_ctc, cand.current_ctc, cand.current_salary)
  const preCallExpected = pick(collected.expected_ctc, cand.expected_ctc, cand.expected_salary)
  const preCallNotice = pick(collected.notice_period, cand.notice_period)
  const preCallRelocate = pick(collected.willing_to_relocate, cand.willing_to_relocate)
  const hasPreCall = Boolean(preCallCurrent || preCallExpected || preCallNotice || preCallRelocate)
  const sourceLabel = (field: string) => {
    const s = collectedSources[field] || (cand[field] ? "application" : "")
    if (s === "whatsapp") return "WhatsApp"
    if (s === "resume") return "resume"
    if (s === "application") return "application"
    return ""
  }

  // TypeScript guard - data is checked in JSX but TS needs explicit narrowing
  const d = data!
  if (!d) return null

  // Determine if we have any summary/verdict data
  const hasSummaryData = verd || enriched || d.ai_summary || d.verdict_json

  /**
   * Is there ANY read-able screening output for this candidate — a transcript,
   * a recording, a summary, a score? If not, the sheet has nothing to show and
   * must say so plainly rather than rendering an empty page.
   */
  const hasAnyScreening = Boolean(
    hasSummaryData ||
      d.ai_score != null ||
      d.ai_recommendation ||
      d.recording_url ||
      d.transcript_raw ||
      (d.transcripts && d.transcripts.length > 0) ||
      (d.answers && d.answers.length > 0) ||
      d.call_duration_seconds
  )

  // Determine call outcome for action buttons — driven by the same truth
  // derivation the cards use, so the sheet never contradicts the pipeline.
  const callTruth = getCallTruth(d)
  const isTerminal = callTruth.terminal
  const isSuccessfulCompletion = callTruth.state === "completed"
  const isFailedOrPartial = callTruth.state === "our_side_failed" || callTruth.state === "partial" || callTruth.state === "not_placed"
  const vjRaw: any = (d as any).verdict_json
  const vjObj = typeof vjRaw === "string" ? (() => { try { return JSON.parse(vjRaw) } catch { return null } })() : vjRaw
  const classificationOutcome = (d as any).classification_outcome || vjObj?._classification_outcome || vjObj?.classification_outcome
  const coverage = vjObj?._call_coverage as
    | { assessable?: boolean; topics_asked?: number; topics_planned?: number; digs_asked?: number; closed_before_coverage?: boolean; early_language_switch?: boolean }
    | undefined
  const isIncompleteScreening = callTruth.state === "partial" || classificationOutcome === "not_screened" || classificationOutcome === "incomplete" || classificationOutcome === "interrupted" || !!(d as any).call_is_partial || d?.status === "failed_partial"
  const callEndInfo = describeCallEnd(d)

  // Call attempt results (max 2): "Call 1 / Call 2" tabs + two summary cards above
  const parseVerdictObj = (vj: any) => {
    if (!vj) return null
    if (typeof vj === "string") { try { return JSON.parse(vj) } catch { return null } }
    return vj
  }
  const parseTranscriptSegments = (raw?: string | null): TranscriptSegment[] => {
    if (!raw) return []
    const aiPatterns = /^(assistant|ai|agent|bot|system|hiring manager|recruiter):\s*(.*)$/i
    const candidatePatterns = /^(user|candidate|human|applicant|interviewee|respondent):\s*(.*)$/i
    const segments: TranscriptSegment[] = []
    for (const rawLine of String(raw).split("\n")) {
      const line = rawLine.trim()
      if (!line) continue
      const aiMatch = line.match(aiPatterns)
      const candidateMatch = line.match(candidatePatterns)
      if (aiMatch) {
        if (aiMatch[2]?.trim()) segments.push({ id: `raw-${segments.length}`, speaker: "ai", text: aiMatch[2].trim(), start_time_sec: null, end_time_sec: null })
      } else if (candidateMatch) {
        if (candidateMatch[2]?.trim()) segments.push({ id: `raw-${segments.length}`, speaker: "candidate", text: candidateMatch[2].trim(), start_time_sec: null, end_time_sec: null })
      } else if (segments.length) {
        segments[segments.length - 1].text = `${segments[segments.length - 1].text} ${line}`
      }
    }
    if (!segments.length && String(raw).trim()) segments.push({ id: "raw-0", speaker: "ai", text: String(raw).trim(), start_time_sec: null, end_time_sec: null })
    return segments
  }
  const callResultsView: CallResultView[] = (Array.isArray((d as any).call_results) && (d as any).call_results.length)
    ? (d as any).call_results.slice(0, MAX_CALL_ATTEMPTS)
    : [{
        attempt: Math.max(1, Number(d?.call_attempts || 1)),
        is_current: true,
        bolna_execution_id: d?.bolna_execution_id || null,
        status: d?.status || null,
        bolna_status: d?.bolna_status || null,
        classification_outcome: classificationOutcome,
        call_ended_at: d?.call_ended_at || null,
        call_duration_seconds: d?.call_duration_seconds ?? null,
        recording_url: d?.recording_url || null,
        transcript_raw: (d as any)?.transcript_raw || null,
        transcripts: d?.transcripts || [],
        answers: d?.answers || [],
        ai_score: d?.ai_score ?? null,
        ai_recommendation: d?.ai_recommendation || null,
        ai_summary: d?.ai_summary || null,
        verdict_json: d?.verdict_json || null,
        hangup_by: d?.hangup_by || null,
        call_hangup_reason: (d as any)?.call_hangup_reason || null,
        call_disconnect_reason: (d as any)?.call_disconnect_reason || null,
        call_is_partial: d?.call_is_partial ?? null,
      }]
  const selectedCall = callResultsView[Math.min(selectedCallIndex, Math.max(0, callResultsView.length - 1))] || callResultsView[0]
  const selectedVerdict = parseVerdictObj(selectedCall?.verdict_json) || (selectedCall?.is_current ? verd : null)
  const selectedTranscripts = (selectedCall?.transcripts && selectedCall.transcripts.length)
    ? selectedCall.transcripts
    : (selectedCall?.is_current ? (d.transcripts || []) : parseTranscriptSegments(selectedCall?.transcript_raw))
  // Played through our own route: Bolna's links need our API key.
  const selectedRecordingUrl = (selectedCall?.recording_url || (selectedCall as any)?.recording_on_bolna || (selectedCall?.is_current ? d.recording_url : null))
    ? `/api/phone-screening/participants/${participantId}/recording${
        selectedCall?.bolna_execution_id ? `?execution_id=${encodeURIComponent(selectedCall.bolna_execution_id)}` : ""
      }`
    : null
  const selectedAnswers = (selectedCall?.answers && selectedCall.answers.length) ? selectedCall.answers : (selectedCall?.is_current ? (d.answers || []) : [])
  const selectedCls = selectedCall?.classification_outcome || parseVerdictObj(selectedCall?.verdict_json)?._classification_outcome
  const selectedIncomplete = !!(selectedCall?.call_is_partial || selectedCall?.status === "failed_partial" || selectedCls === "not_screened" || selectedCls === "incomplete" || selectedCls === "interrupted" || selectedCall?.bolna_status === "stopped" || selectedCall?.bolna_status === "canceled" || (selectedCall?.is_current && isIncompleteScreening))
  // One gate for every judgement on this sheet. Transcript review notes may
  // still be shown, but a score, fit badge, confidence or strengths/concerns
  // belong only to a call that actually completed a screening.
  const hideScoring = isIncompleteScreening || selectedIncomplete
  const selectedCallEndInfo = describeCallEnd({
    hangup_by: selectedCall?.hangup_by,
    call_hangup_reason: selectedCall?.call_hangup_reason,
    call_disconnect_reason: selectedCall?.call_disconnect_reason,
    verdict_json: selectedCall?.verdict_json,
    classification_outcome: selectedCall?.classification_outcome,
  } as any)

  // Shared attempt budget. Every placement path — the automatic ladder, the
  // pipeline "Call Now" action and this retry button — draws from the same
  // counter, so this is the number HR has left, not a per-button allowance.
  const attemptsUsed = data?.call_attempts ?? 0
  const attemptsLeft = Math.max(0, MAX_CALL_ATTEMPTS - attemptsUsed)
  const atAttemptCap = attemptsUsed >= MAX_CALL_ATTEMPTS

  // Why the last attempt ended, so the recruiter retries knowingly rather than
  // blindly re-dialling a candidate who asked to be called back later.
  const lastFailureReason: string | null = (() => {
    if (!data) return null
    if (data.callback_preference) return `Candidate asked to be called: ${data.callback_preference}`
    if (data.bolna_status === "busy") return "Line was busy"
    if (data.bolna_status === "no-answer") return "Nobody answered"
    if (data.bolna_status === "voicemail") return "Reached voicemail, not a human"
    if (data.bolna_status === "failed_partial") return "Candidate hung up mid-conversation"
    if (data.call_cost_cents != null) return `Previous attempt cost ₹${(data.call_cost_cents / 100).toFixed(2)}`
    return null
  })()
  const alreadyReviewed = d.review_status === "approved" || d.review_status === "rejected"

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-[560px] p-0 flex flex-col overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center h-full py-20">
            <Loader2 className="h-6 w-6 animate-spin text-zinc-400" />
          </div>
        ) : !data ? (
          <div className="text-center py-20 text-zinc-400 font-semibold text-sm">No data available</div>
        ) : (
          // Single scroll container. Previously the header was `shrink-0` inside a
          // fixed-height flex column, so a tall verdict block squeezed the tab
          // content area to zero height — the tabs were clickable but showed
          // nothing. Now the header scrolls away, the tabs stick to the top, and
          // the tab panel is always rendered in normal flow beneath them.
          <div className="flex-1 min-h-0 overflow-y-auto">
            {/* Header + Score + Verdict + Actions */}
            <div className="border-b border-zinc-200 bg-white">
              <div className="p-4 pb-0">
                <SheetHeader className="mb-3">
                  <SheetTitle className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-full bg-zinc-200 flex items-center justify-center shrink-0">
                      <span className="text-sm font-bold text-zinc-600">
                        {initials(data.candidates?.name)}
                      </span>
                    </div>
                    <div className="min-w-0">
                      <span className="flex items-center gap-2">
                        <span className="truncate">{data.candidates?.name || "Candidate"}</span>
                        {stageLabel && (
                          <span className="inline-flex shrink-0 items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                            Stage: {stageLabel.replace(/_/g, " ")}
                          </span>
                        )}
                      </span>
                      <SheetDescription className="text-xs">{data.candidates?.current_role || "—"}</SheetDescription>
                    </div>
                  </SheetTitle>
                </SheetHeader>

                <div className="flex items-center gap-2 flex-wrap mb-3">
                  {isIncompleteScreening ? (
                    <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border bg-amber-100 text-amber-800 border-amber-300">
                      <AlertTriangle className="h-4 w-4" />
                      <span className="font-semibold text-sm">1st screening incomplete — call not completed properly</span>
                    </div>
                  ) : (
                    <>
                      {!hideScoring && data.ai_score && <ScoreBadge score={data.ai_score} />}
                      {!hideScoring && data.ai_recommendation && <RecommendationBadge recommendation={data.ai_recommendation} />}
                    </>
                  )}
                  {data.call_duration_seconds && (
                    <Badge variant="outline" className="gap-1.5 px-3 py-1.5 text-xs bg-zinc-50 border-zinc-200">
                      <Clock className="h-3.5 w-3.5" />
                      {formatDuration(data.call_duration_seconds)}
                    </Badge>
                  )}
                  {coverage?.assessable && (
                    <Badge
                      variant="outline"
                      className={`gap-1.5 px-3 py-1.5 text-xs ${
                        coverage.closed_before_coverage
                          ? "bg-amber-50 border-amber-300 text-amber-800"
                          : "bg-zinc-50 border-zinc-200"
                      }`}
                      title={
                        coverage.closed_before_coverage
                          ? "The agent closed before the interview plan was covered"
                          : "Interview plan coverage"
                      }
                    >
                      <ListChecks className="h-3.5 w-3.5" />
                      {coverage.topics_asked ?? 0}/{coverage.topics_planned ?? 0} topics · {coverage.digs_asked ?? 0} digs
                    </Badge>
                  )}
                  {coverage?.early_language_switch && (
                    <Badge
                      variant="outline"
                      className="gap-1.5 px-3 py-1.5 text-xs bg-amber-50 border-amber-300 text-amber-800"
                      title="The agent switched to Hinglish before the candidate used any Hindi or Hinglish word"
                    >
                      <Languages className="h-3.5 w-3.5" />
                      Language switched early
                    </Badge>
                  )}
                  {data.call_cost_cents != null && (
                    <Badge variant="outline" className="gap-1.5 px-3 py-1.5 text-xs bg-zinc-50 border-zinc-200">
                      <DollarSign className="h-3.5 w-3.5" />
                      {formatCost(data.call_cost_cents)}
                    </Badge>
                  )}
                </div>

                {isIncompleteScreening && (
                  <div className="flex items-start gap-2 p-2.5 rounded-lg border border-orange-200 bg-orange-50/60 text-sm text-orange-900 mb-3">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-bold">{callEndInfo.short}.</span>{" "}
                      {coverage?.closed_before_coverage
                        ? `The agent closed the call before the interview plan was covered (${coverage.topics_asked ?? 0}/${coverage.topics_planned ?? 0} topics, ${coverage.digs_asked ?? 0} digs). No score was given. Review the transcript and send the call again.`
                        : classificationOutcome === "not_screened"
                          ? "The call did not complete a proper screening (e.g., candidate couldn’t hear, hung up early, or auto-cut). Review the transcript/notes and send the call again."
                          : "A partial transcript/verdict may be available. Review what was recorded and send the call again if needed."}
                    </div>
                  </div>
                )}

                {data.callback_preference && (
                  <div className="flex items-start gap-2 p-2.5 rounded-lg border border-blue-100 bg-blue-50/50 text-sm text-blue-800 mb-3">
                    <PhoneCall className="h-4 w-4 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-bold">Callback requested:</span>{" "}
                      {data.callback_preference}
                      <div className="text-xs text-blue-600 mt-0.5">
                        {data.scheduled_call_at
                          ? `Re-dial scheduled for ${formatCallTime(data.scheduled_call_at)}`
                          : "Retry queued — next call placed automatically"}
                      </div>
                    </div>
                  </div>
                )}

                {/* HR can book/cancel the exact slot without leaving the results sheet. */}
                <div className="flex flex-wrap items-center gap-2 mb-3">
                  <HrExactScheduleControl
                    participant={data}
                    hasPhone={!!data.candidates?.phone}
                    onChanged={() => { void loadParticipant() }}
                  />
                </div>
              </div>

              {/* Verdict summary — always visible */}
              {((verd || enriched) && (verdictExplanation || pluses.length > 0 || minuses.length > 0 || fitAssessment) || hideScoring) && (
                <div className="px-4 pb-3">
                  <div className="p-3 rounded-xl border border-zinc-200 bg-zinc-50/60 space-y-2">
                    {hideScoring && (
                      <p className="text-xs font-semibold text-amber-800">
                        Review notes only — no score or fit verdict was given.
                      </p>
                    )}
                    {verdictExplanation && (
                      <p className="text-sm text-zinc-700 leading-relaxed">{verdictExplanation}</p>
                    )}
                    {!hideScoring && fitAssessment && fitAssessment !== verdictExplanation && (
                      <div>
                        <p className="text-[10px] font-bold text-zinc-400 uppercase mb-1">Fit Assessment</p>
                        <p className="text-xs text-zinc-600 leading-relaxed">{fitAssessment}</p>
                      </div>
                    )}
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                      {!hideScoring && pluses.length > 0 && (
                        <div className="flex items-start gap-1.5">
                          <ThumbsUp className="h-3.5 w-3.5 text-green-500 mt-0.5 shrink-0" />
                          <span className="text-green-700">{pluses.length} strengths</span>
                        </div>
                      )}
                      {!hideScoring && minuses.length > 0 && (
                        <div className="flex items-start gap-1.5">
                          <ThumbsDown className="h-3.5 w-3.5 text-amber-500 mt-0.5 shrink-0" />
                          <span className="text-amber-700">{minuses.length} concerns</span>
                        </div>
                      )}
                      {!hideScoring && overallVerdict && d.ai_score != null && (
                        <Badge variant="outline" className={`text-[10px] font-bold px-2 py-0.5 rounded-full border-none shadow-sm ${
                          overallVerdict === "strong_fit" ? "bg-emerald-100 text-emerald-700" :
                          overallVerdict === "good_fit" ? "bg-green-100 text-green-700" :
                          overallVerdict === "possible_fit" ? "bg-amber-100 text-amber-700" :
                          "bg-red-100 text-red-700"
                        }`}>
                          {overallVerdict.replace(/_/g, " ")}
                        </Badge>
                      )}
                      {!hideScoring && confidenceScore != null && d.ai_score != null && (
                        <span className="text-[10px] text-zinc-400">Confidence: {Math.round(confidenceScore * 100)}%</span>
                      )}
                    </div>
                    {hasPreCall && (
                      <div className="pt-2 border-t border-zinc-200">
                        <p className="text-[10px] font-bold text-zinc-400 uppercase mb-1">
                          Candidate details
                          <span className="ml-1.5 font-medium normal-case text-zinc-400">(pre-call — WhatsApp / application)</span>
                        </p>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                          {preCallCurrent && (
                            <span>Current CTC: <span className="font-semibold text-zinc-700">{preCallCurrent}</span>
                              {sourceLabel("current_ctc") && <span className="ml-1 text-[10px] text-zinc-400">· {sourceLabel("current_ctc")}</span>}
                            </span>
                          )}
                          {preCallExpected && (
                            <span>Expected CTC: <span className="font-semibold text-zinc-700">{preCallExpected}</span>
                              {sourceLabel("expected_ctc") && <span className="ml-1 text-[10px] text-zinc-400">· {sourceLabel("expected_ctc")}</span>}
                            </span>
                          )}
                          {preCallNotice && (
                            <span>Notice: <span className="font-semibold text-zinc-700">{preCallNotice}</span></span>
                          )}
                          {preCallRelocate && (
                            <span>Relocate: <span className="font-semibold text-zinc-700">{preCallRelocate}</span></span>
                          )}
                        </div>
                      </div>
                    )}
                    {/* Only surface the call's own salary/relocation read when we do
                        not already hold it — otherwise it just repeats "not disclosed". */}
                    {!hasPreCall && salaryAnalysis && (salaryAnalysis.current || salaryAnalysis.expected) && (
                      <div className="pt-2 border-t border-zinc-200">
                        <p className="text-[10px] font-bold text-zinc-400 uppercase mb-1">Salary Analysis</p>
                        <div className="flex flex-wrap gap-3 text-xs">
                          {salaryAnalysis.current && <span>Current: <span className="font-semibold text-zinc-700">{salaryAnalysis.current}</span></span>}
                          {salaryAnalysis.expected && <span>Expected: <span className="font-semibold text-zinc-700">{salaryAnalysis.expected}</span></span>}
                          {salaryAnalysis.risk && <span>Risk: <span className={`font-semibold ${salaryAnalysis.risk === "high" ? "text-red-600" : salaryAnalysis.risk === "medium" ? "text-amber-600" : "text-green-600"}`}>{salaryAnalysis.risk}</span></span>}
                        </div>
                        {salaryAnalysis.notes && <p className="text-xs text-zinc-500 mt-1">{salaryAnalysis.notes}</p>}
                      </div>
                    )}
                    {!preCallRelocate && relocationAssessment && (
                      <div className="pt-2 border-t border-zinc-200">
                        <p className="text-[10px] font-bold text-zinc-400 uppercase mb-1">Relocation</p>
                        <p className="text-xs text-zinc-600">{relocationAssessment}</p>
                      </div>
                    )}
                    {notConfirmed.length > 0 && (
                      <div className="pt-2 border-t border-zinc-200">
                        <p className="text-[10px] font-bold text-zinc-400 uppercase mb-1">Not Confirmed On This Call</p>
                        <ul className="text-xs text-zinc-600 space-y-0.5">
                          {notConfirmed.map((item, i) => (
                            <li key={i} className="flex items-start gap-1.5">
                              <span className="text-zinc-400 shrink-0">•</span>
                              {item}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* CV vs interview — grounded evidence matrix. Only meaningful when
                  a transcript exists and the call actually ran; the card itself
                  offers a "Run analysis" button for legacy calls. */}
              {(interviewAnalysis || (isSuccessfulCompletion && d.transcript_raw)) && !isIncompleteScreening && (
                <InterviewAnalysisCard
                  analysis={interviewAnalysis}
                  onRun={runInterviewAnalysis}
                  running={analysisBusy}
                  canRun={Boolean(isSuccessfulCompletion && d.transcript_raw)}
                />
              )}

              {/* Nothing was ever screened — say so plainly instead of leaving
                  a blank panel. The old fallback only fired for terminal rows,
                  so a candidate who never got a call opened a sheet with
                  nothing in it, which read as a broken page. */}
              {!hasAnyScreening && (
                <div className="px-4 pb-3">
                  <div className="p-4 rounded-xl border border-amber-200 bg-amber-50/60 space-y-2">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                      <div>
                        <p className="text-sm font-semibold text-amber-900">No screening recorded yet</p>
                        <p className="text-xs text-amber-800 mt-0.5">
                          This candidate has not had an AI screening call — there is no transcript,
                          summary or score to review.
                        </p>
                        <p className="text-xs text-amber-700 mt-1.5">
                          Close this and use <span className="font-semibold">Send Call Again</span> or
                          <span className="font-semibold"> WhatsApp</span> to collect their details and
                          screen them.
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Fallback when no AI summary/verdict available */}
              {isTerminal && !hasSummaryData && !data.call_is_partial && (
                <div className="px-4 pb-3">
                  <div className="p-3 rounded-xl border border-zinc-200 bg-zinc-50/60 space-y-2">
                    <div className="flex items-start gap-2">
                      <Bot className="h-4 w-4 text-zinc-400 shrink-0 mt-0.5" />
                      <div>
                        <p className="text-sm font-semibold text-zinc-700">AI screening summary not available</p>
                        <p className="text-xs text-zinc-500 mt-0.5">
                          The call completed but no structured analysis was generated. You can review the transcript
                          and recording tabs below, or trigger a manual re-screen.
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-xs"
                        onClick={generateSummary}
                        disabled={generatingSummary || !d?.bolna_execution_id}
                        title={!d?.bolna_execution_id ? "No Bolna execution linked for this participant" : "Re-sync from Bolna and generate summary/verdict"}
                      >
                        {generatingSummary ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Sparkles className="h-3.5 w-3.5 mr-1" />}
                        {generatingSummary ? "Generating summary…" : "Generate summary"}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-xs"
                        onClick={openRetryDialog}
                        disabled={reviewBusy || atAttemptCap}
                        title={atAttemptCap ? "All attempts used" : "Send call again"}
                      >
                        <PhoneCall className="h-3.5 w-3.5 mr-1" />
                        Send Call Again
                      </Button>
                    </div>
                    {!d?.bolna_execution_id && (
                      <p className="text-[11px] text-zinc-500">No Bolna execution is linked. Summary can only be auto-generated when execution/transcript data is available.</p>
                    )}
                  </div>
                </div>
              )}

              {/* Actions — always visible for terminal states */}
              {isTerminal && !alreadyReviewed && (
                <div className="px-4 pb-3">
                  {/* Successful completion — Approve/Reject with Shortlist/Interview */}
                  {isSuccessfulCompletion && (
                    <div className="flex flex-col sm:flex-row gap-2 items-start">
                      <Select value={approveStage} onValueChange={setApproveStage}>
                        <SelectTrigger className="h-9 w-full sm:w-[190px] text-xs bg-white">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="shortlist">Shortlist</SelectItem>
                          <SelectItem value="interview">Interview</SelectItem>
                        </SelectContent>
                      </Select>
                      <div className="flex gap-2 w-full sm:w-auto">
                        <Button size="sm" className="h-9 text-xs bg-green-600 hover:bg-green-700 gap-1 flex-1 sm:flex-none" onClick={() => submitReview("approve")} disabled={reviewBusy}>
                          {reviewBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsUp className="h-3.5 w-3.5" />}
                          Approve
                        </Button>
                        <Button size="sm" className="h-9 text-xs bg-red-600 hover:bg-red-700 gap-1 flex-1 sm:flex-none" onClick={() => submitReview("reject")} disabled={reviewBusy}>
                          <ThumbsDown className="h-3.5 w-3.5" />
                          Reject
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Failed/Unreachable/Partial — Manual Follow-up & Retry */}
                  {isFailedOrPartial && (
                    <div className="flex flex-col sm:flex-row gap-2 items-start">
                      <div className="flex items-start gap-2 p-2.5 rounded-lg border border-red-100 bg-red-50/50 text-sm text-red-800 w-full">
                        <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                        <div>
                          <span className="font-bold">{callTruth.label}</span>
                          <p className="text-xs text-red-700 mt-0.5">{callTruth.detail}</p>
                        </div>
                      </div>
                      <div className="flex gap-2 w-full sm:w-auto flex-wrap">
                        <Button
                          size="sm"
                          className="h-9 text-xs bg-blue-600 hover:bg-blue-700 gap-1 flex-1 sm:flex-none"
                          onClick={openRetryDialog}
                          disabled={reviewBusy || atAttemptCap}
                          title={
                            atAttemptCap
                              ? `All ${MAX_CALL_ATTEMPTS} attempts used — this candidate is flagged for manual followup`
                              : `Place attempt ${attemptsUsed + 1} of ${MAX_CALL_ATTEMPTS}`
                          }
                        >
                          {reviewBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PhoneCall className="h-3.5 w-3.5" />}
                          {atAttemptCap ? "No attempts left" : "Send Call Again"}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-9 text-xs gap-1 flex-1 sm:flex-none border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                          onClick={() => setActiveTab("whatsapp")}
                          disabled={reviewBusy}
                        >
                          <MessageCircle className="h-3.5 w-3.5" />
                          WhatsApp
                        </Button>
                        <Button size="sm" variant="outline" className="h-9 text-xs gap-1 flex-1 sm:flex-none" onClick={() => submitReview("reject")} disabled={reviewBusy}>
                          <UserX className="h-3.5 w-3.5" />
                          Manual Follow-up
                        </Button>
                      </div>
                      {/* Spend visibility: which attempt this is, what is left, and
                          why the last one ended. Without this the recruiter cannot
                          tell "one more try" from "this is the last try". */}
                      <div className="w-full sm:w-auto sm:min-w-[15rem]">
                        <p className="text-[11px] text-zinc-600">
                          Attempt <span className="font-semibold text-zinc-900">{attemptsUsed}</span> of{" "}
                          <span className="font-semibold text-zinc-900">{MAX_CALL_ATTEMPTS}</span>
                          {attemptsLeft > 0 ? (
                            <span> · {attemptsLeft} left</span>
                          ) : (
                            <span className="font-semibold text-red-700"> · limit reached</span>
                          )}
                        </p>
                        {lastFailureReason && (
                          <p className="text-[11px] text-zinc-500 mt-0.5">Last attempt: {lastFailureReason}</p>
                        )}
                      </div>
                    </div>
                  )}
                  {/* Even when the call failed or was cut short, HR can still move
                      the candidate forward — the call is one input, not the whole
                      decision. */}
                  {isFailedOrPartial && (
                    <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center mt-2">
                      <Select value={approveStage} onValueChange={setApproveStage}>
                        <SelectTrigger className="h-9 w-full sm:w-[190px] text-xs bg-white">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="shortlist">Shortlist</SelectItem>
                          <SelectItem value="interview">Interview</SelectItem>
                        </SelectContent>
                      </Select>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-9 text-xs gap-1 border-green-200 text-green-700 hover:bg-green-50"
                        onClick={() => submitReview("approve")}
                        disabled={reviewBusy}
                      >
                        {reviewBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsUp className="h-3.5 w-3.5" />}
                        Approve anyway
                      </Button>
                    </div>
                  )}

                  {/* Partial call — show partial transcript notice */}
                  {data.call_is_partial && data.status === "completed" && (
                    <div className="p-2.5 rounded-lg border border-orange-200 bg-orange-50/60 text-sm text-orange-900 mb-2">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span className="font-bold">Partial transcript only.</span> The call disconnected before completion.
                      Consider retrying for a full screening.
                    </div>
                  )}
                </div>
              )}

              {/* Already reviewed status */}
              {data.review_status && data.review_status !== "pending" && (
                <div className="px-4 pb-3">
                  <Badge variant="outline" className={`gap-1.5 px-3 py-1.5 text-xs font-bold ${
                    data.review_status === "approved" ? "bg-green-50 text-green-700 border-green-200" : "bg-red-50 text-red-600 border-red-200"
                  }`}>
                    {data.review_status === "approved" ? <CheckCircle className="h-3.5 w-3.5" /> : <ThumbsDown className="h-3.5 w-3.5" />}
                    {data.review_status === "approved" ? "Approved by team" : "Rejected by team"}
                  </Badge>
                </div>
              )}

            </div>

            {/* At-a-glance attempt history. HR should not have to click through
                tabs — or read the WhatsApp thread — to learn that call 1 was
                short, call 2 was busy and call 3 produced the recording. */}
            {callResultsView.length > 0 && (
              <div className="px-4 pt-3">
                <p className="text-[11px] font-bold uppercase tracking-wide text-zinc-400 mb-2">Attempt history</p>
                <div className="overflow-hidden rounded-xl border border-zinc-200">
                  {callResultsView.map((cr, idx) => {
                    const crVerd = parseVerdictObj(cr.verdict_json)
                    const crCls = cr.classification_outcome || crVerd?._classification_outcome
                    const crEnd = describeCallEnd({
                      hangup_by: cr.hangup_by,
                      call_hangup_reason: cr.call_hangup_reason,
                      call_disconnect_reason: cr.call_disconnect_reason,
                      verdict_json: cr.verdict_json,
                      classification_outcome: crCls,
                    } as any)
                    const act = activityForResult(cr, d?.call_activity_attempts)
                    const incomplete = crCls === "not_screened" || crCls === "incomplete" || crCls === "interrupted" || cr.call_is_partial || cr.status === "failed_partial" || (cr.no_record && !!act?.outcome)
                    const outcome = cr.no_record
                      ? act?.outcome || "Call placed — no detailed record retained"
                      : incomplete
                        ? "Ended before screening finished — no score"
                        : cr.ai_score != null
                          ? `Score ${Math.round(Number(cr.ai_score))} · ${crEnd.short || "Completed"}`
                          : crEnd.short || cr.status || "Call ended"
                    const atTime = cr.call_ended_at || act?.ended_at || act?.started_at
                    const atDuration = cr.call_duration_seconds ?? act?.duration_seconds ?? null
                    const active = idx === Math.min(selectedCallIndex, callResultsView.length - 1)
                    return (
                      <button
                        key={`history-${cr.bolna_execution_id || cr.attempt}-${idx}`}
                        type="button"
                        onClick={() => setSelectedCallIndex(idx)}
                        className={cn(
                          "grid w-full grid-cols-[5.5rem_6.5rem_1fr] items-center gap-2 px-3 py-2 text-left text-[11px] border-b border-zinc-100 last:border-b-0 transition-colors",
                          active ? "bg-zinc-900 text-white" : "bg-white hover:bg-zinc-50 text-zinc-700"
                        )}
                      >
                        <span className="font-bold">{callAttemptLabel(cr.attempt)}</span>
                        <span className={active ? "text-zinc-300" : "text-zinc-400"}>
                          {atTime ? formatCallTime(atTime) : "No time recorded"}
                        </span>
                        <span className={cn("truncate", active ? "text-zinc-100" : incomplete ? "text-amber-700" : "text-zinc-600")}>
                          {outcome}{atDuration ? ` · ${formatDuration(atDuration)}` : ""}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Call results summary cards (one per attempt, up to the hard cap) */}
            {callResultsView.length > 0 && (
              <div className="px-4 pt-3">
                <p className="text-[11px] font-bold uppercase tracking-wide text-zinc-400 mb-2">Call results</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {callResultsView.slice(0, MAX_CALL_ATTEMPTS).map((cr, idx) => {
                    const crVerd = parseVerdictObj(cr.verdict_json)
                    const crCls = cr.classification_outcome || crVerd?._classification_outcome
                    const crEnd = describeCallEnd({ hangup_by: cr.hangup_by, call_hangup_reason: cr.call_hangup_reason, call_disconnect_reason: cr.call_disconnect_reason, verdict_json: cr.verdict_json, classification_outcome: crCls } as any)
                    const crIncomplete = cr.status === "failed_partial" || cr.call_is_partial || crCls === "not_screened" || crCls === "incomplete" || crCls === "interrupted" || cr.bolna_status === "stopped" || cr.bolna_status === "canceled"
                    // A dialled call with no candidate turn is still an attempt
                    // HR must be able to see; it is not the same as "not called".
                    const crCandidateSpoke = (cr.transcripts || []).some((s: any) => s?.speaker === "candidate") || /(^|\n)\s*(user|candidate)\s*:/i.test(String(cr.transcript_raw || ""))
                    const crAct = activityForResult(cr, d?.call_activity_attempts)
                    const active = idx === Math.min(selectedCallIndex, callResultsView.length - 1)
                    return (
                      <button
                        key={`${cr.bolna_execution_id || cr.attempt}-${idx}`}
                        type="button"
                        onClick={() => setSelectedCallIndex(idx)}
                        className={cn(
                          "text-left rounded-xl border p-3 transition-colors",
                          active ? "border-zinc-900 bg-zinc-50" : "border-zinc-200 bg-white hover:bg-zinc-50",
                          crIncomplete && "border-amber-200"
                        )}
                      >
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <span className="text-xs font-bold text-zinc-800">{callAttemptLabel(cr.attempt)}</span>
                          {crIncomplete ? (
                            <Badge variant="outline" className="text-[10px] bg-amber-50 text-amber-700 border-amber-200">Incomplete</Badge>
                          ) : cr.ai_score != null ? (
                            <Badge variant="outline" className="text-[10px]">Score {Math.round(Number(cr.ai_score))}</Badge>
                          ) : (
                            <Badge variant="outline" className="text-[10px]">{cr.status || "—"}</Badge>
                          )}
                        </div>
                        <p className="text-[11px] text-zinc-600 line-clamp-2">{crEnd.short}{(cr.call_duration_seconds ?? crAct?.duration_seconds) ? ` · ${formatDuration(cr.call_duration_seconds ?? crAct?.duration_seconds ?? null)}` : ""}</p>
                        {!crCandidateSpoke && <p className="text-[10px] text-zinc-400 mt-1">{cr.no_record ? (crAct?.outcome || "Call was placed — no detailed record retained") : "Call placed — no candidate response recorded"}</p>}
                        {cr.ai_summary && <p className="text-[11px] text-zinc-500 mt-1 line-clamp-2">{String(cr.ai_summary)}</p>}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Call attempt tabs — one per dialled call, up to the hard cap (3) */}
            {callResultsView.length > 0 && (
              <div className="px-4 pt-3 pb-1">
                <div className="inline-flex rounded-lg border border-zinc-200 bg-zinc-50 p-0.5">
                  {callResultsView.slice(0, MAX_CALL_ATTEMPTS).map((cr, idx) => {
                    const label = callAttemptLabel(cr.attempt)
                    const active = idx === Math.min(selectedCallIndex, callResultsView.length - 1)
                    return (
                      <button
                        key={`calltab-${cr.bolna_execution_id || idx}`}
                        type="button"
                        onClick={() => setSelectedCallIndex(idx)}
                        className={cn(
                          "px-3 py-1.5 text-xs font-semibold rounded-md transition-colors",
                          active ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-700"
                        )}
                      >
                        {label}
                      </button>
                    )
                  })}
                </div>
                {callResultsView.length < MAX_CALL_ATTEMPTS && (d?.call_attempts ?? 0) < MAX_CALL_ATTEMPTS && (
                  <p className="text-[11px] text-zinc-400 mt-1">Only {Math.max(1, d?.call_attempts ?? 1)} call attempt so far.</p>
                )}
              </div>
            )}

            {/* Tabs — sticky so the panel opened below is always in view */}
            <div className="sticky top-0 z-20 bg-white/95 backdrop-blur border-b border-zinc-200 px-2">
              <div className="flex overflow-x-auto">
                {TABS.map((tab) => {
                  const Icon = tab.icon
                  const count = tab.id === "whatsapp" ? whatsappHistory.length :
                                tab.id === "transcript" ? selectedTranscripts.length :
                                tab.id === "qa" ? selectedAnswers.length :
                                tab.id === "recording" ? (selectedRecordingUrl ? 1 : 0) :
                                tab.id === "jd_fit" ? (jdFit ? 1 : 0) : 0
                  return (
                    <button
                      key={tab.id}
                      onClick={() => setActiveTab(tab.id)}
                      className={cn(
                        "flex items-center gap-1.5 px-2.5 py-2.5 text-xs font-semibold border-b-2 transition-colors -mb-px whitespace-nowrap",
                        activeTab === tab.id
                          ? "border-zinc-900 text-zinc-900"
                          : "border-transparent text-zinc-400 hover:text-zinc-600"
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {tab.label}
                      {count > 0 && (
                        <span className={cn(
                          "ml-0.5 rounded-full px-1.5 py-px text-[10px] font-bold",
                          activeTab === tab.id ? "bg-zinc-900 text-white" : "bg-zinc-100 text-zinc-500"
                        )}>
                          {count}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* TAB CONTENT — rendered in normal flow, so a click always reveals it */}
            <div className="p-4">
              {/* WhatsApp Flow Tab */}
              {activeTab === "whatsapp" && (
                <div className="space-y-4">
                  <WhatsAppConversationModal
                    history={data.whatsapp_history}
                    candidateName={data.candidates?.name}
                    participantId={data.id}
                    onSent={() => void loadParticipant()}
                    open={showWhatsAppThread}
                    onOpenChange={setShowWhatsAppThread}
                  />
                  <button
                    type="button"
                    onClick={() => setShowWhatsAppThread(true)}
                    className="flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
                  >
                    <MessageCircle className="h-3.5 w-3.5" />
                    Open full WhatsApp conversation
                    {whatsappHistory.length > 0 && (
                      <span className="rounded-full bg-white px-1.5 py-px text-[10px] tabular-nums">
                        {whatsappHistory.length}
                      </span>
                    )}
                  </button>

                  {data.whatsapp_reply_text && (
                    <div>
                      <p className="text-xs font-bold text-zinc-700 mb-1">Candidate Reply</p>
                      <div className="inline-block p-2.5 rounded-xl bg-green-50 border border-green-100 text-sm text-zinc-800 max-w-full whitespace-pre-wrap">
                        {data.whatsapp_reply_text}
                      </div>
                      {data.whatsapp_reply_at && (
                        <p className="text-xs text-zinc-400 mt-1">{formatTimeAgo(data.whatsapp_reply_at)}</p>
                      )}
                    </div>
                  )}

                  {/* Structured reply: fields ingested via WhatsApp Flow / Gemini */}
                  {((data.info_data && Object.keys(data.info_data).length > 0) ||
                    data.screening_context?.preScreenResult) && (
                    <div className="space-y-3">
                      {data.screening_context?.preScreenResult && (
                        <PreScreenVerdict result={data.screening_context.preScreenResult} />
                      )}
                      {data.info_data && Object.keys(data.info_data).length > 0 && (
                        <CollectedInfoView
                          infoData={data.info_data}
                          infoSources={(data as any).info_sources}
                          fallback={(data as any).candidates}
                        />
                      )}
                      {data.prescreen_decision && !data.screening_context?.preScreenResult && (
                        <p className="text-xs text-zinc-400">
                          Decision: <span className="font-semibold text-zinc-600">{data.prescreen_decision}</span>
                          {data.prescreen_reason ? ` — ${data.prescreen_reason}` : ""}
                        </p>
                      )}
                    </div>
                  )}

                  {whatsappHistory.length === 0 &&
                    !data.whatsapp_sent_at &&
                    !data.whatsapp_reply_text &&
                    !(data.info_data && Object.keys(data.info_data).length > 0) && (
                      <p className="text-sm text-zinc-400 text-center py-8">No WhatsApp messages sent</p>
                    )}
                </div>
              )}

              {/* Transcript Tab */}
              {activeTab === "transcript" && (
                <div>
                  {selectedTranscripts.length === 0 ? (
                    <div className="text-center py-8 space-y-2">
                      <p className="text-sm text-zinc-400">No transcript available{selectedCall ? ` for ${selectedCall.attempt === 1 ? "1st" : selectedCall.attempt === 2 ? "2nd" : selectedCall.attempt + "th"} call` : ""}</p>
                      {selectedCall?.ai_summary && <p className="text-xs text-zinc-500 max-w-md mx-auto">{String(selectedCall.ai_summary)}</p>}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {selectedTranscripts.map((t) => (
                        <div
                          key={t.id}
                          className={`p-3 rounded-xl text-sm ${
                            t.speaker === "ai"
                              ? "bg-blue-50 border border-blue-100 ml-0"
                              : "bg-zinc-50 border border-zinc-100 ml-8"
                          }`}
                        >
                          <p className={`text-xs font-bold mb-1 ${
                            t.speaker === "ai" ? "text-blue-600" : "text-zinc-500"
                          }`}>
                            {t.speaker === "ai" ? "AI Screener" : "Candidate"}
                          </p>
                          <p className="text-zinc-700">{t.text}</p>
                        </div>
                      ))}
                      {/* Who ended the call / auto-cut — critical for HR triage of incomplete screenings */}
                      {(selectedCall?.hangup_by || selectedCall?.call_hangup_reason || selectedCall?.call_disconnect_reason || selectedCall?.call_ended_at) && (
                        <div className={cn(
                          "p-3 rounded-xl border text-sm",
                          selectedIncomplete ? "bg-amber-50 border-amber-200" : "bg-zinc-50 border-zinc-200"
                        )}>
                          <p className="text-xs font-bold text-zinc-600 mb-1">Call ended ({selectedCall?.attempt === 1 ? "1st call" : selectedCall?.attempt === 2 ? "2nd call" : `call ${selectedCall?.attempt || ""}`})</p>
                          <p className="text-zinc-800">{selectedCallEndInfo.short}</p>
                          <p className="text-[11px] text-zinc-500 mt-1">
                            Raw: hangup_by={String(selectedCall?.hangup_by || "—")}
                            {selectedCall?.call_hangup_reason ? ` · hangup_reason=${String(selectedCall.call_hangup_reason)}` : ""}
                            {selectedCall?.call_disconnect_reason ? ` · disconnect_reason=${String(selectedCall.call_disconnect_reason)}` : ""}
                            {selectedCall?.call_ended_at ? ` · ended_at=${new Date(selectedCall.call_ended_at).toLocaleString("en-IN")}` : ""}
                          </p>
                          {selectedIncomplete && (
                            <p className="text-[11px] text-amber-700 mt-1 font-medium">
                              Screening incomplete — use “Send Call Again” (or WhatsApp/schedule flow where enabled). Inbound is disabled on current numbers.
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Recording Tab */}
              {activeTab === "recording" && (
                <div>
                  {!selectedRecordingUrl ? (
                    <div className="text-center py-8 space-y-3">
                      <div>
                        <p className="text-sm text-zinc-400 mb-1">No recording available</p>
                        {isIncompleteScreening && (
                          <p className="text-xs text-amber-600">{callEndInfo.short}. Needs to be recalled (send call again).</p>
                        )}
                      </div>
                      <Button variant="outline" size="sm" className="h-8 text-xs" onClick={refreshRecording} disabled={refreshingRecording}>
                        {refreshingRecording ? "Refreshing…" : "Refresh from Bolna"}
                      </Button>
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {/* Hidden audio element. If the file can't be loaded, say so
                          instead of leaving a dead play button. */}
                      <audio
                        ref={audioRef}
                        src={selectedRecordingUrl || ""}
                        preload="metadata"
                        onError={() => setAudioError(true)}
                      />

                      {audioError ? (
                        <div className="p-3 rounded-xl border border-amber-200 bg-amber-50/60 text-xs text-amber-900 space-y-2">
                          <p className="font-semibold flex items-center gap-1.5">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            The recording could not be loaded
                          </p>
                          <p>
                            The transcript and the AI screening summary are unaffected.
                          </p>
                          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setAudioError(false)}>
                            Try again
                          </Button>
                        </div>
                      ) : (
                      /* Player card */
                      <div className="p-4 rounded-xl border border-zinc-200 bg-white">
                        <div className="flex items-center gap-3 mb-4">
                          <button
                            onClick={togglePlayPause}
                            className="h-12 w-12 rounded-full bg-zinc-900 flex items-center justify-center shrink-0 hover:bg-zinc-800 transition-colors"
                          >
                            {isPlaying
                              ? <Pause className="h-5 w-5 text-white fill-white" />
                              : <Play className="h-5 w-5 text-white fill-white ml-0.5" />
                            }
                          </button>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-bold text-zinc-800">Call Recording</p>
                            <p className="text-xs text-zinc-500">
                              {formatDuration(data.call_duration_seconds)}
                              {data.call_started_at && ` · ${formatCallTime(data.call_started_at)}`}
                            </p>
                          </div>
                        </div>

                        {/* Progress bar */}
                        <div className="mb-2">
                          <div
                            className="h-2 bg-zinc-100 rounded-full cursor-pointer relative overflow-hidden"
                            onClick={seekAudio}
                          >
                            <div
                              className="h-full bg-zinc-900 rounded-full transition-all"
                              style={{ width: audioDuration ? `${(audioProgress / audioDuration) * 100}%` : "0%" }}
                            />
                          </div>
                          <div className="flex justify-between mt-1">
                            <span className="text-[10px] text-zinc-400 font-mono">
                              {formatDuration(Math.floor(audioProgress))}
                            </span>
                            <span className="text-[10px] text-zinc-400 font-mono">
                              {formatDuration(Math.floor(audioDuration))}
                            </span>
                          </div>
                        </div>

                        <div className="flex gap-2">
                          <Button variant="outline" size="sm" className="h-8 text-xs gap-1.5 flex-1" asChild>
                            <a href={selectedRecordingUrl || "#"} target="_blank" rel="noopener noreferrer">
                              <Download className="h-3.5 w-3.5" />
                              Download
                            </a>
                          </Button>
                          <Button variant="outline" size="sm" className="h-8 text-xs gap-1.5 flex-1" asChild>
                            <a href={selectedRecordingUrl || "#"} target="_blank" rel="noopener noreferrer">
                              <ExternalLink className="h-3.5 w-3.5" />
                              Open
                            </a>
                          </Button>
                        </div>
                      </div>
                      )}

                      {/* Call details */}
                      <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-100">
                        <p className="text-xs font-bold text-zinc-500 mb-2">Call Details</p>
                        {isIncompleteScreening && (
                          <div className="mb-2 px-2 py-1 rounded bg-amber-50 text-amber-700 border border-amber-200 text-xs font-semibold">
                            1st screening incomplete — {callEndInfo.short}. Send call again to complete screening.
                          </div>
                        )}
                        <div className="grid grid-cols-2 gap-2 text-sm">
                          <div>
                            <span className="text-zinc-400 text-xs block">Duration</span>
                            <span className="text-zinc-700">{formatDuration(data.call_duration_seconds)}</span>
                          </div>
                          <div>
                            <span className="text-zinc-400 text-xs block">Cost</span>
                            <span className="text-zinc-700">{formatCost(data.call_cost_cents)}</span>
                          </div>
                          {data.carrier && (
                            <div>
                              <span className="text-zinc-400 text-xs block">Carrier</span>
                              <span className="text-zinc-700">{data.carrier}</span>
                            </div>
                          )}
                          {(data.hangup_by || (data as any).call_hangup_reason || (data as any).call_disconnect_reason) && (
                            <div className="col-span-2">
                              <span className="text-zinc-400 text-xs block">Call ended by / reason</span>
                              <span className="text-zinc-700">{callEndInfo.short}</span>
                              {data.hangup_by && (
                                <span className="text-zinc-400 text-xs ml-1">(hangup_by: {data.hangup_by}{(data as any).call_hangup_reason ? `, reason: ${(data as any).call_hangup_reason}` : ""})</span>
                              )}
                            </div>
                          )}
                          {data.ring_duration != null && (
                            <div>
                              <span className="text-zinc-400 text-xs block">Ring time</span>
                              <span className="text-zinc-700">{data.ring_duration}s</span>
                            </div>
                          )}
                          {data.call_voicemail != null && (
                            <div>
                              <span className="text-zinc-400 text-xs block">Voicemail</span>
                              <span className="text-zinc-700">{data.call_voicemail ? "Yes" : "No"}</span>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Cost breakdown */}
                      {data.cost_breakdown && Object.keys(data.cost_breakdown).length > 0 && (
                        <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-100">
                          <p className="text-xs font-bold text-zinc-500 mb-2">Cost Breakdown</p>
                          <div className="space-y-1.5">
                            {Object.entries(data.cost_breakdown).map(([key, val]) => (
                              <div key={key} className="flex justify-between text-sm">
                                <span className="text-zinc-500 capitalize">{key}</span>
                                <span className="text-zinc-700 font-mono">₹{(val / 100).toFixed(2)}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Q&A Tab */}
              {activeTab === "qa" && (
                <div>
                  {selectedAnswers.length === 0 ? (
                    <p className="text-sm text-zinc-400 text-center py-8">No screening answers available</p>
                  ) : (
                    <div className="space-y-3">
                      {selectedAnswers.map((a: any) => (
                        <div key={a.id} className="p-3 rounded-xl bg-zinc-50 border border-zinc-100">
                          <p className="text-xs font-semibold text-zinc-400 mb-1">{a.question_text}</p>
                          <p className="text-sm text-zinc-800">{a.answer_text || "Not disclosed"}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* JD Fit Tab */}
              {activeTab === "jd_fit" && (
                <div>
                  {!jdFit ? (
                    <p className="text-sm text-zinc-400 text-center py-8">No JD fit analysis available</p>
                  ) : (
                    <div className="space-y-4">
                      {jdFit.matched_skills && jdFit.matched_skills.length > 0 && (
                        <div className="p-3 rounded-xl bg-green-50 border border-green-100">
                          <p className="text-xs font-bold text-green-600 mb-1.5 flex items-center gap-1">
                            <CheckCircle className="h-3.5 w-3.5" /> Matched Skills
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {jdFit.matched_skills.map((s, i) => (
                              <Badge key={i} variant="outline" className="text-xs bg-green-100 text-green-700 border-green-200 px-2 py-0.5">
                                {s}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      )}
                      {jdFit.missing_skills && jdFit.missing_skills.length > 0 && (
                        <div className="p-3 rounded-xl bg-red-50 border border-red-100">
                          <p className="text-xs font-bold text-red-600 mb-1.5 flex items-center gap-1">
                            <AlertTriangle className="h-3.5 w-3.5" /> Missing Skills
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {jdFit.missing_skills.map((s, i) => (
                              <Badge key={i} variant="outline" className="text-xs bg-red-100 text-red-700 border-red-200 px-2 py-0.5">
                                {s}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      )}
                      {jdFit.experience_fit && (
                        <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-100">
                          <p className="text-xs font-bold text-zinc-500 mb-1">Experience Fit</p>
                          <p className="text-sm text-zinc-700">{jdFit.experience_fit}</p>
                        </div>
                      )}
                      {jdFit.overall && (
                        <div className="p-3 rounded-xl bg-blue-50/40 border border-blue-100">
                          <p className="text-xs font-bold text-blue-600 mb-1">Overall Assessment</p>
                          <p className="text-sm text-zinc-700 leading-relaxed">{jdFit.overall}</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Agent Config Tab */}
              {activeTab === "agent_config" && (
                <div className="space-y-4">
                  {/* Screening Context */}
                  {data.screening_context && (
                    <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-100">
                      <p className="text-xs font-bold text-zinc-500 mb-2">Screening Context</p>
                      <div className="grid grid-cols-2 gap-2 text-xs">
                        {data.screening_context.jobTitle && (
                          <div>
                            <span className="text-zinc-400">Job Title:</span>
                            <span className="text-zinc-700 ml-1 font-medium">{data.screening_context.jobTitle}</span>
                          </div>
                        )}
                        {data.screening_context.clientName && (
                          <div>
                            <span className="text-zinc-400">Client:</span>
                            <span className="text-zinc-700 ml-1 font-medium">{data.screening_context.clientName}</span>
                          </div>
                        )}
                        {data.screening_context.location && (
                          <div>
                            <span className="text-zinc-400">Location:</span>
                            <span className="text-zinc-700 ml-1 font-medium">{data.screening_context.location}</span>
                          </div>
                        )}
                        {data.screening_context.experienceRange && (
                          <div>
                            <span className="text-zinc-400">Experience:</span>
                            <span className="text-zinc-700 ml-1 font-medium">{data.screening_context.experienceRange}</span>
                          </div>
                        )}
                        {data.screening_context.salaryRange && (
                          <div>
                            <span className="text-zinc-400">Salary:</span>
                            <span className="text-zinc-700 ml-1 font-medium">{data.screening_context.salaryRange}</span>
                          </div>
                        )}
                        {data.screening_context.origin && (
                          <div>
                            <span className="text-zinc-400">Origin:</span>
                            <Badge variant="outline" className={`ml-1 text-[10px] font-bold ${
                              data.screening_context.origin === "outbound" ? "bg-violet-100 text-violet-700 border-violet-200" : "bg-blue-100 text-blue-700 border-blue-200"
                            }`}>
                              {data.screening_context.origin}
                            </Badge>
                          </div>
                        )}
                      </div>
                      {data.screening_context.mustHaveSkills && (
                        <div className="mt-2">
                          <span className="text-zinc-400 text-xs">Required Skills:</span>
                          <div className="flex flex-wrap gap-1 mt-1">
                            {data.screening_context.mustHaveSkills.split(",").filter(Boolean).map((skill, i) => (
                              <Badge key={i} variant="outline" className="text-[10px] bg-white text-zinc-600 border-zinc-200">
                                {skill.trim()}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Generated Questions */}
                  {data.generated_questions && (
                    <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-100">
                      <p className="text-xs font-bold text-emerald-600 mb-2 flex items-center gap-1">
                        <Bot className="h-3.5 w-3.5" /> AI-Generated Screening Questions
                      </p>
                      <ol className="space-y-1.5">
                        {data.generated_questions.split("\n").filter(Boolean).map((q, i) => (
                          <li key={i} className="flex gap-2 text-xs text-zinc-700">
                            <span className="font-bold text-emerald-600 shrink-0">{i + 1}.</span>
                            <span>{q.replace(/^\d+\.\s*/, "")}</span>
                          </li>
                        ))}
                      </ol>
                    </div>
                  )}

                  {/* Full Bolna User Data */}
                  {data.call_payload_json && Object.keys(data.call_payload_json).length > 0 && (
                    <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-100">
                      <p className="text-xs font-bold text-zinc-500 mb-2">Full Bolna Agent User Data</p>
                      <div className="space-y-2">
                        {Object.entries(data.call_payload_json).map(([key, value]) => {
                          if (key === "resume_text" || key === "questions") return null // Skip large fields
                          const displayValue = typeof value === "object" ? JSON.stringify(value) : String(value || "")
                          if (!displayValue) return null
                          return (
                            <div key={key} className="text-xs">
                              <span className="text-zinc-400 font-mono">{key}:</span>
                              <span className="text-zinc-700 ml-2 break-words">{displayValue.slice(0, 200)}{displayValue.length > 200 ? "..." : ""}</span>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {/* No data fallback */}
                  {!data.screening_context && !data.generated_questions && !data.call_payload_json && (
                    <p className="text-sm text-zinc-400 text-center py-8">No agent configuration data available for this call</p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </SheetContent>

      {/* Retry confirmation. Every retry spends one of a candidate's three shared
          attempts, so it is a spend decision: it names the candidate and job, shows
          the remaining budget, requires a reason for the audit trail, and cannot be
          submitted at the cap. */}
      <Dialog open={retryDialogOpen} onOpenChange={setRetryDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base">Retry AI screening call</DialogTitle>
            <DialogDescription className="text-xs">
              This places a real phone call and uses one of the candidate&rsquo;s{" "}
              {MAX_CALL_ATTEMPTS} total attempts
              {attemptsLeft === 1 ? "" : "s"}.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs space-y-0.5">
              <p>
                <span className="text-zinc-500">Candidate: </span>
                <span className="font-medium text-zinc-900">{cand?.name || "—"}</span>
              </p>
              <p>
                <span className="text-zinc-500">Role: </span>
                <span className="font-medium text-zinc-900">
                  {data?.jobs?.title || cand?.current_role || "—"}
                </span>
              </p>
              <p>
                <span className="text-zinc-500">Number: </span>
                <span className="font-mono text-zinc-900">{cand?.phone || "—"}</span>
              </p>
              <p>
                <span className="text-zinc-500">Attempts: </span>
                <span className="font-medium text-zinc-900">
                  {attemptsUsed} of {MAX_CALL_ATTEMPTS} used · {attemptsLeft} remaining
                </span>
              </p>
            </div>

            {lastFailureReason && (
              <p className="text-[11px] text-zinc-600">Last attempt: {lastFailureReason}</p>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="retry-reason" className="text-xs font-medium">
                Why are you retrying? <span className="text-red-600">*</span>
              </Label>
              <Textarea
                id="retry-reason"
                value={retryReason}
                onChange={(e) => setRetryReason(e.target.value)}
                placeholder="e.g. Candidate was in a meeting, asked us to call back after 4pm"
                rows={3}
                className="text-xs"
                autoFocus
              />
              <p className="text-[11px] text-zinc-500">
                Recorded against the candidate for the audit trail.
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setRetryDialogOpen(false)}
              disabled={reviewBusy}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              className="bg-zinc-700 hover:bg-zinc-800"
              onClick={handleRetryCall}
              disabled={reviewBusy || retryReason.trim().length < RETRY_REASON_MIN || atAttemptCap}
            >
              {reviewBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              Place attempt {attemptsUsed + 1}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Sheet>
  )
}
