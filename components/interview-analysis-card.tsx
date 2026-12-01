"use client"

import { AlertTriangle, CheckCircle2, HelpCircle, Loader2, Quote, RefreshCw, XCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"

type Status = "verified" | "partial" | "contradicted" | "not_answered" | "declined" | "not_asked"

interface EvidenceItem {
  must_have_id: string
  label: string
  asked: boolean
  answer_quote: string | null
  answer_timestamp: string | null
  status: Status
  grounded: boolean
  rationale: string
  red_flags?: string[]
  cv_claim: string | null
  cv_status: string | null
  cv_vs_call: string
}

interface InterviewAnalysisData {
  cv_evidence_score: number | null
  interview_evidence_score: number
  cv_vs_call_delta: number | null
  pattern: string
  recommendation: string
  confidence: number
  analysis_status: "complete" | "provisional" | "failed"
  coverage: {
    topics_planned: number
    topics_asked: number
    topics_with_evidence: number
    digs_asked: number
    duration_seconds: number
    coverage_ok: boolean
    ratio: number
  }
  evidence: EvidenceItem[]
  notes?: string
}

export type { InterviewAnalysisData }

const STATUS_META: Record<Status, { label: string; className: string; Icon: typeof CheckCircle2 }> = {
  verified: { label: "Verified", className: "bg-emerald-100 text-emerald-700", Icon: CheckCircle2 },
  partial: { label: "Partial", className: "bg-amber-100 text-amber-700", Icon: AlertTriangle },
  contradicted: { label: "Contradicted", className: "bg-red-100 text-red-700", Icon: XCircle },
  not_answered: { label: "No answer", className: "bg-zinc-100 text-zinc-600", Icon: HelpCircle },
  declined: { label: "Declined", className: "bg-zinc-100 text-zinc-600", Icon: HelpCircle },
  not_asked: { label: "Not asked", className: "bg-zinc-100 text-zinc-500", Icon: HelpCircle },
}

const RECOMMENDATION_META: Record<string, { label: string; className: string }> = {
  strong_yes: { label: "Strong yes", className: "bg-emerald-100 text-emerald-700" },
  yes: { label: "Yes", className: "bg-green-100 text-green-700" },
  hold: { label: "Hold", className: "bg-amber-100 text-amber-700" },
  hold_insufficient_evidence: { label: "Hold — insufficient evidence", className: "bg-amber-100 text-amber-800" },
  no: { label: "No", className: "bg-red-100 text-red-700" },
}

function formatDelta(delta: number | null): string {
  if (delta == null) return "—"
  if (delta === 0) return "0"
  return `${delta > 0 ? "+" : ""}${delta}`
}

export function InterviewAnalysisCard({
  analysis,
  onRun,
  running,
  canRun,
}: {
  analysis: InterviewAnalysisData | null | undefined
  onRun?: () => void
  running?: boolean
  canRun?: boolean
}) {
  if (!analysis) {
    if (!canRun) return null
    return (
      <div className="px-4 pb-3">
        <div className="p-3 rounded-xl border border-zinc-200 bg-zinc-50/60 flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-zinc-700">CV vs interview analysis</p>
            <p className="text-xs text-zinc-500">Compare the CV claims with what this call actually established.</p>
          </div>
          <Button size="sm" variant="outline" className="text-xs shrink-0" onClick={onRun} disabled={running}>
            {running ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1" />}
            {running ? "Analyzing…" : "Run analysis"}
          </Button>
        </div>
      </div>
    )
  }

  const recommendation = RECOMMENDATION_META[analysis.recommendation] || {
    label: analysis.recommendation.replace(/_/g, " "),
    className: "bg-zinc-100 text-zinc-700",
  }
  const delta = analysis.cv_vs_call_delta
  const provisional = analysis.analysis_status !== "complete"

  return (
    <div className="px-4 pb-3">
      <div className="p-3 rounded-xl border border-zinc-200 bg-white space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-[10px] font-bold text-zinc-400 uppercase">CV vs interview</p>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-0.5">
              <span className="text-sm font-semibold text-zinc-800">
                CV {analysis.cv_evidence_score ?? "—"}
              </span>
              <span className="text-zinc-400">→</span>
              <span className="text-sm font-semibold text-zinc-800">
                Call {analysis.interview_evidence_score}
              </span>
              <span className={`text-xs font-bold ${delta != null && delta < 0 ? "text-red-600" : delta != null && delta > 0 ? "text-emerald-600" : "text-zinc-500"}`}>
                Δ {formatDelta(delta)}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {provisional && (
              <Badge variant="outline" className="text-[10px] bg-amber-50 text-amber-800 border-amber-200">
                Provisional
              </Badge>
            )}
            <Badge variant="outline" className={`text-[10px] border-none ${recommendation.className}`}>
              {recommendation.label}
            </Badge>
          </div>
        </div>

        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-zinc-500">
          <span>
            Coverage {analysis.coverage.topics_with_evidence}/{analysis.coverage.topics_planned} topics
          </span>
          <span>{analysis.coverage.digs_asked} digs</span>
          {analysis.coverage.duration_seconds > 0 && <span>{analysis.coverage.duration_seconds}s call</span>}
          <span>Confidence {Math.round((analysis.confidence || 0) * 100)}%</span>
          <span className="capitalize">{analysis.pattern.replace(/_/g, " ")}</span>
        </div>

        <div className="space-y-2">
          {analysis.evidence.map((item) => {
            const meta = STATUS_META[item.status] || STATUS_META.not_answered
            const Icon = meta.Icon
            return (
              <div key={item.must_have_id} className="rounded-lg border border-zinc-100 bg-zinc-50/50 p-2.5">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-xs font-semibold text-zinc-800 leading-snug">{item.label}</p>
                  <span className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold shrink-0 ${meta.className}`}>
                    <Icon className="h-3 w-3" />
                    {meta.label}
                  </span>
                </div>

                {item.answer_quote ? (
                  <div className="mt-1.5 flex items-start gap-1.5">
                    <Quote className="h-3 w-3 text-zinc-300 mt-0.5 shrink-0" />
                    <p className="text-[11px] text-zinc-600 leading-relaxed">
                      {item.answer_quote}
                      {item.answer_timestamp && (
                        <span className="ml-1.5 text-[10px] font-medium text-zinc-400">▶ {item.answer_timestamp}</span>
                      )}
                    </p>
                  </div>
                ) : (
                  <p className="mt-1.5 text-[11px] text-zinc-500">
                    {item.status === "not_asked"
                      ? "Not covered — the call closed before this topic."
                      : "No quotable answer in the transcript."}
                  </p>
                )}

                {item.cv_claim && (
                  <p className="mt-1 text-[10px] text-zinc-400">
                    CV said: <span className="text-zinc-500">{item.cv_claim}</span>
                  </p>
                )}
                {item.rationale && <p className="mt-1 text-[10px] text-zinc-500">{item.rationale}</p>}
                {item.red_flags && item.red_flags.length > 0 && (
                  <p className="mt-1 text-[10px] text-red-600">Flag: {item.red_flags.join("; ")}</p>
                )}
              </div>
            )
          })}
        </div>

        {onRun && (
          <div className="flex justify-end">
            <Button size="sm" variant="ghost" className="text-[11px] h-7 text-zinc-500" onClick={onRun} disabled={running}>
              {running ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
              {running ? "Re-analyzing…" : "Re-run analysis"}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
