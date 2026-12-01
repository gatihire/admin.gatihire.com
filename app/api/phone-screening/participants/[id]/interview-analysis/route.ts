import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { planFromUserData } from "@/lib/interview-plan"
import { analyzeAndStoreInterview } from "@/lib/interview-analysis"
import { logger } from "@/lib/logger"

export const runtime = "nodejs"

async function loadTranscript(participantId: string, transcriptRaw: string | null): Promise<string> {
  if (transcriptRaw && transcriptRaw.trim()) return transcriptRaw
  const { data } = await supabaseAdmin
    .from("call_transcripts")
    .select("speaker, text, start_time_sec")
    .eq("participant_id", participantId)
    .order("start_time_sec", { ascending: true })
  return (data || [])
    .map((row: any) => {
      const stamp = row.start_time_sec != null ? `[${Math.round(Number(row.start_time_sec))}s] ` : ""
      return `${stamp}${row.speaker}: ${row.text}`
    })
    .join("\n")
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.view")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const { id } = await params
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("verdict_json")
    .eq("id", id)
    .maybeSingle()

  const verdict =
    data?.verdict_json && typeof data.verdict_json === "object" && !Array.isArray(data.verdict_json)
      ? (data.verdict_json as Record<string, unknown>)
      : {}
  return NextResponse.json({ analysis: verdict._interview_analysis ?? null })
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const { id } = await params
  const { data: participant, error } = await supabaseAdmin
    .from("phone_screening_participants")
    .select(`
      id, job_id, candidate_id, transcript_raw, call_duration_seconds, verdict_json, call_payload_json,
      candidates: candidate_id (id, name, current_role, current_company, total_experience, total_experience_years, location, technical_skills, resume_text),
      jobs: job_id (id, title, client_name, city, location, experience_min_years, experience_max_years, salary_min, salary_max, salary_type, skills_must_have, skills_good_to_have, description)
    `)
    .eq("id", id)
    .maybeSingle()

  if (error || !participant) {
    return NextResponse.json({ error: "Participant not found" }, { status: 404 })
  }

  const plan = planFromUserData((participant as any).call_payload_json)
  if (!plan?.topics?.length) {
    return NextResponse.json({ error: "No interview plan is stored for this call" }, { status: 400 })
  }

  const transcript = await loadTranscript(id, (participant as any).transcript_raw)
  if (!transcript || transcript.length < 200) {
    return NextResponse.json({ error: "No usable transcript for this call" }, { status: 400 })
  }

  const candidate: any = (participant as any).candidates
  const job: any = (participant as any).jobs
  if (!candidate || !job) {
    return NextResponse.json({ error: "Candidate or job missing for this participant" }, { status: 400 })
  }

  const { data: fitRow } = await supabaseAdmin
    .from("candidate_job_fit")
    .select("fit_score, fit_json")
    .eq("job_id", job.id)
    .eq("candidate_id", candidate.id)
    .maybeSingle()

  const verdict =
    (participant as any).verdict_json && typeof (participant as any).verdict_json === "object"
      ? ((participant as any).verdict_json as Record<string, unknown>)
      : {}

  const analysis = await analyzeAndStoreInterview({
    participantId: id,
    transcript,
    candidate,
    job,
    plan,
    fit: fitRow ? { ...(fitRow.fit_json as any), fit_score: fitRow.fit_score ?? (fitRow.fit_json as any)?.fit_score } : null,
    coverage: (verdict._call_coverage as Record<string, unknown> | undefined) ?? null,
    durationSeconds: Number((participant as any).call_duration_seconds || 0),
    jobTitle: job.title || null,
  })

  if (!analysis) {
    logger.warn("On-demand interview analysis produced no result", { participantId: id })
    return NextResponse.json({ error: "Analysis could not be generated from this transcript" }, { status: 422 })
  }

  return NextResponse.json({ analysis })
}
