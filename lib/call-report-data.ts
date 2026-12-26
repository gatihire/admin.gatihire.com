import { supabaseAdmin } from "@/lib/supabase"
import type { ReportCall } from "@/lib/call-report"

/** Latest call per screening row. An earlier call the same day on the same row is replaced. */
export async function loadReportCalls(from: Date, to: Date): Promise<ReportCall[]> {
  const out: ReportCall[] = []
  for (let page = 0; ; page++) {
    const { data, error } = await supabaseAdmin
      .from("phone_screening_participants")
      .select(`id, call_duration_seconds, ai_score, ai_recommendation, call_cost_cents, call_hangup_reason, hangup_by, call_ended_at,
        verdict_json, rating:screening_context->candidateRating, review:screening_context->>candidateReview, candidates: candidate_id (name), jobs: job_id (title)`)
      .gte("call_ended_at", from.toISOString())
      .lt("call_ended_at", to.toISOString())
      .order("id")
      .range(page * 500, page * 500 + 499)
    if (error) throw new Error(error.message)
    for (const r of (data || []) as any[]) {
      const v = r.verdict_json && typeof r.verdict_json === "object" ? r.verdict_json : {}
      const raw = r.ai_score == null ? null : Number(r.ai_score)
      out.push({
        participantId: r.id,
        name: String(r.candidates?.name || "Unknown").trim(),
        role: String(r.jobs?.title || "Role").trim(),
        durationSec: Number(r.call_duration_seconds) || 0,
        score: raw == null || !Number.isFinite(raw) ? null : raw > 10 ? Math.round(raw) / 10 : raw,
        recommendation: r.ai_recommendation || null,
        classification: v._classification_outcome || null,
        earlyExit: v._call_coverage?.early_exit_not_relevant === true,
        costUnits: (Number(r.call_cost_cents) || 0) / 100,
        hangupReason: r.call_hangup_reason || null,
        hangupBy: r.hangup_by || null,
        endedAt: r.call_ended_at,
        agentId: v._call_signals?.agent_id || null,
        signals: v._call_signals || null,
        rating: r.rating == null ? null : Number(r.rating),
        review: r.review || null,
      })
    }
    if ((data || []).length < 500) return out
  }
}
