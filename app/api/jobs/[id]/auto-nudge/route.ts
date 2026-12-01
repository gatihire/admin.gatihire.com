import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import {
  previewJobAutoNudge,
  resolveAutoNudgeMinScore,
  runJobAutoNudge,
  scheduleJobAutoNudge,
} from "@/lib/job-auto-nudge"

export const runtime = "nodejs"
export const maxDuration = 60

async function authorize(request: NextRequest) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
  if (!hasPermission(ctx, "jobs.edit") && !hasPermission(ctx, "jobs.post")) {
    return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) }
  }
  return { ctx }
}

/**
 * Dry run: who would receive the auto-nudge at this threshold, and what does
 * the last automatic run look like? Nothing is sent.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await authorize(request)
    if (auth.error) return auth.error

    const { id } = await params
    const { searchParams } = new URL(request.url)
    const minScoreParam = searchParams.get("minScore")
    const minScore = minScoreParam ? Number(minScoreParam) : null

    const preview = await previewJobAutoNudge({ jobId: id, minScore })

    const { data: job } = await supabaseAdmin
      .from("jobs")
      .select("id, title, status, auto_nudge_sent_at, auto_nudge_summary")
      .eq("id", id)
      .maybeSingle()

    return NextResponse.json({
      ...preview,
      auto_nudge_sent_at: job?.auto_nudge_sent_at ?? null,
      auto_nudge_summary: job?.auto_nudge_summary ?? null,
    })
  } catch (error: any) {
    const message = String(error?.message || error)
    return NextResponse.json({ error: message }, { status: message === "Job not found" ? 404 : 500 })
  }
}

/**
 * Manually run (or enqueue) the auto-nudge for this job. The automatic trigger
 * fires on job open; this exists so HR can re-run with a lower threshold or
 * verify the recipient list without waiting for a new job.
 *
 * Body: { minScore?: number, inline?: boolean, force?: boolean }
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await authorize(request)
    if (auth.error) return auth.error

    const { id } = await params
    const body = await request.json().catch(() => ({}))
    const minScore = resolveAutoNudgeMinScore(
      body?.minScore === undefined || body?.minScore === null ? null : Number(body.minScore)
    )

    const { data: job, error } = await supabaseAdmin
      .from("jobs")
      .select("id, title, status, auto_matchmaking_enabled")
      .eq("id", id)
      .maybeSingle()

    if (error || !job) return NextResponse.json({ error: "Job not found" }, { status: 404 })
    if (String(job.status || "").toLowerCase() !== "open") {
      return NextResponse.json(
        { error: "Only open jobs can send the automatic nudge. Re-open the job first." },
        { status: 409 }
      )
    }

    if (body?.inline === true) {
      const result = await runJobAutoNudge({
        jobId: id,
        minScore,
        reason: "manual",
        createdBy: auth.ctx!.authUser.id,
        force: body?.force === true,
      })
      return NextResponse.json({ success: true, inline: true, result })
    }

    const queued = await scheduleJobAutoNudge({
      jobId: id,
      minScore,
      reason: "manual",
      createdBy: auth.ctx!.authUser.id,
      force: body?.force === true,
    })

    return NextResponse.json({ success: queued.queued, queued, minScore })
  } catch (error: any) {
    return NextResponse.json({ error: String(error?.message || error) }, { status: 500 })
  }
}
