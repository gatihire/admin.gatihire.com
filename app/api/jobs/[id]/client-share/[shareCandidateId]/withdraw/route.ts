import { syncInterviewInvite } from "@/lib/interview-invite"
import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { bumpEmployerCache, shareRowForJob } from "@/lib/portal-share-data"

export const runtime = "nodejs"

/**
 * Pull back: the client sees "No longer available", open interview requests
 * are cancelled, and the application returns to Shortlist if it was waiting
 * on the client. Body: { reason?: string }
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; shareCandidateId: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const { id, shareCandidateId } = await params
  const body: any = await request.json().catch(() => ({}))
  const found = await shareRowForJob(id, shareCandidateId)
  if (!found) return NextResponse.json({ error: "This candidate isn't shared for this job." }, { status: 404 })
  const { row, clientId, shareId } = found
  if (row.status === "withdrawn") return NextResponse.json({ ok: true, already: true })

  const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 300) || null : null
  const now = new Date().toISOString()
  // Conditional on the status we read, so a client decision made a moment ago isn't overwritten silently.
  const { data: updated, error } = await supabaseAdmin
    .from("shortlist_share_candidates")
    .update({ status: "withdrawn", previous_status: row.status, withdrawn_at: now, withdrawn_reason: reason, undo_until: null })
    .eq("id", shareCandidateId)
    .eq("status", row.status)
    .select("id")
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!updated?.length) return NextResponse.json({ error: "The client just changed this candidate. Refresh and try again." }, { status: 409 })

  const { data: cancelledIvs } = await supabaseAdmin
    .from("client_interviews")
    .update({ status: "cancelled", updated_at: now })
    .eq("share_candidate_id", shareCandidateId)
    .in("status", ["proposed", "reschedule_requested", "needs_scheduling", "confirmed"])
    .select("id, calendar_event_id")
  // Booked interviews: Google tells every guest it's cancelled.
  for (const c of (cancelledIvs || []) as any[]) if (c.calendar_event_id) await syncInterviewInvite(c.id).catch(() => null)
  if (row.application_id) {
    await supabaseAdmin.from("applications").update({ status: "shortlist" }).eq("id", row.application_id).eq("status", "client_review")
  }
  await bumpEmployerCache(clientId, [shareCandidateId])
  await supabaseAdmin.from("client_events").insert({
    client_id: clientId, share_id: shareId, share_candidate_id: shareCandidateId, actor_email: ctx.authUser.email,
    type: "withdrawn", meta: { reason, previous_status: row.status },
  })
  return NextResponse.json({ ok: true, previousStatus: row.status })
}
