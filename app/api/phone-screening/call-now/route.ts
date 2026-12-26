import { NextRequest, NextResponse } from "next/server"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { placeCallImmediately, MAX_TOTAL_CALL_ATTEMPTS, markRecruiterApproval } from "@/lib/scheduled-call"
import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import { recordHrAction } from "@/lib/hr-action-history"

export const runtime = "nodejs"

// Manually place the AI call for a single participant, skipping/overriding a
// WhatsApp-first nudge (used by the per-row "Call Now" action in the pipeline).
export async function POST(request: NextRequest) {
  try {
    const ctx = await getInternalAuthContext(request)
    if (!ctx) {
      return NextResponse.json({ error: "Session expired — please log in again", code: "SESSION_EXPIRED" }, { status: 401 })
    }
    if (!hasPermission(ctx, "applications.manage") && !hasPermission(ctx, "outreach.send")) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    const body = await request.json().catch(() => ({}))
    const participantId = String(body?.participantId || "")
    if (!participantId) return NextResponse.json({ error: "participantId required" }, { status: 400 })

    // HR clicked "Call now": an explicit human override of the accidental
    // double-dial guard (it still applies to the WhatsApp and automated paths).
    // It is NOT an override of the hard attempt budget — placeCallForParticipant
    // refuses to dial past MAX_TOTAL_CALL_ATTEMPTS even with force, and flags the
    // row for manual followup when it does.
    // There is no calling-hours guard any more. The attempt cap and live-call
    // guard still apply. `bypassCallingHours` is kept only for older callers.
    const result = await placeCallImmediately(participantId, {
      force: true,
      actor: "hr",
    })

    if (!result.success) {
      // Every refusal gets the same visible treatment as a success: a
      // timestamped note on the candidate's thread plus a machine-readable
      // reason for the UI. `already_calling` is not a server fault (502) — HR
      // asked to dial a candidate who is already on a call, and needs to be
      // pointed at that call's row instead of clicking again.
      const reason = result.reason || "provider_rejected"
      const error = result.error || "Failed to place call"
      const action = await recordHrAction(participantId, {
        action: "call",
        status: "failed",
        actor: ctx.authUser?.email || ctx.authUser?.id || null,
        detail: error,
      })
      const base = { error, callPlaced: false, reason, action }

      if (reason === "attempt_cap") {
        return NextResponse.json(
          { ...base, maxAttempts: MAX_TOTAL_CALL_ATTEMPTS },
          { status: 409 }
        )
      }
      if (reason === "already_calling") {
        return NextResponse.json(
          { ...base, liveParticipantId: result.liveParticipantId || null },
          { status: 409 }
        )
      }
      if (reason === "dial_blocked" || reason === "not_callable") {
        // Our phone gate held it (dialled minutes ago / daily cap). Not a fault.
        return NextResponse.json(base, { status: 409 })
      }
      if (reason === "provider_paused") {
        return NextResponse.json({ ...base, paused: true }, { status: 503 })
      }
      return NextResponse.json(base, { status: reason === "not_found" ? 404 : 502 })
    }

    // Return the execution id so the UI can show a verifiable reference instead of
    // a generic "call triggered" claim.
    const { data: row } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("bolna_execution_id, bolna_status, call_attempts, last_attempt_at")
      .eq("id", participantId)
      .maybeSingle()

    // Record the human decision where the eligibility gate can see it. An HR
    // "Call Now" IS the gate's first door, and without this the missed-call nudge
    // we send afterwards offers [Call Now] buttons the gate then refuses — the
    // candidate taps a button we invited them to tap and nothing happens.
    await markRecruiterApproval(
      participantId,
      "recruiter_call_now",
      ctx.authUser?.email ?? ctx.authUser?.id ?? null
    )

    const executionId = row?.bolna_execution_id || null
    const action = await recordHrAction(participantId, {
      action: "call",
      status: executionId ? "started" : "failed",
      actor: ctx.authUser?.email ?? ctx.authUser?.id ?? null,
      detail: executionId ? undefined : "Provider accepted the request but no execution id was saved",
      executionId,
    })

    return NextResponse.json({
      success: true,
      callPlaced: !!executionId,
      executionId,
      bolnaStatus: row?.bolna_status || "queued",
      callAttempts: row?.call_attempts || 1,
      placedAt: row?.last_attempt_at || new Date().toISOString(),
      action,
    })
  } catch (error: any) {
    logger.error("Call-now failed", { error: error.message })
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 })
  }
}
