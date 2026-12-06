import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { sweepPendingInvites } from "@/lib/interview-invite"
import { ensureCalendarWatch, pollRsvps } from "@/lib/calendar-rsvp"
import { loadIv, selfServeOn, sendCandidateTimes } from "@/lib/interview-flow"
import { notifyClient, notifyHr } from "@/lib/comms"
import { nextNudge } from "@/lib/interview-nudge-rules"
import { fmtIst } from "@/lib/interview-ics"

export const runtime = "nodejs"
export const maxDuration = 120

/**
 * Every 30 min (QStash schedule, Authorization: Bearer CRON_SECRET):
 * candidate reminders, 24 h HR escalation, expiry of offered times,
 * Google RSVP check, pending calendar cancels/restores, watch renewal.
 * ?dry=1 reports without sending.
 */
async function run(request: NextRequest) {
  const secret = process.env.CRON_SECRET || ""
  const auth = request.headers.get("authorization") || ""
  if (!secret || (auth !== `Bearer ${secret}` && request.headers.get("x-cron-secret") !== secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const dry = request.nextUrl.searchParams.get("dry") === "1"
  const now = Date.now()
  const out: any = { dry }

  if (!dry) {
    out.watch = await ensureCalendarWatch().catch((e) => ({ ok: false, reason: String(e) }))
    out.invites = await sweepPendingInvites().catch(() => [])
    out.rsvps = await pollRsvps().catch(() => [])
  }

  out.nudges = []
  if (selfServeOn()) {
    const { data } = await supabaseAdmin.from("client_interviews")
      .select("id, status, proposed_slots, offered_by, candidate_notified_at, candidate_reminders, escalated_at, automation_paused")
      .in("status", ["proposed", "needs_scheduling"]).is("candidate_responded_at", null).not("candidate_notified_at", "is", null).eq("automation_paused", false)
      .limit(200)
    for (const r of (data || []) as any[]) {
      if (r.status === "needs_scheduling" && r.offered_by) continue // waiting on the client, not the candidate
      const slots = (r.proposed_slots || []).map((s: any) => Date.parse(s.start)).filter(Number.isFinite)
      const n = nextNudge({ notifiedAt: Date.parse(r.candidate_notified_at), reminders: r.candidate_reminders || 0, escalated: !!r.escalated_at, slots, now })
      if (!n) continue
      out.nudges.push({ id: r.id, n })
      if (dry) continue
      const iv = await loadIv(r.id)
      if (!iv) continue
      if (n === "remind") await sendCandidateTimes(iv, { reason: "reminder" })
      if (n === "escalate") {
        await supabaseAdmin.from("client_interviews").update({ escalated_at: new Date().toISOString() }).eq("id", r.id)
        await notifyHr({ ...iv.ctx, about: "no_response" }, { recruiterEmail: iv.recruiterEmail, urgent: true, subject: `No response from ${iv.name} for 24 h (${iv.clientName})`, lines: [`${iv.name} hasn't picked a time for the ${iv.rn} with ${iv.clientName} (${iv.jobTitle}) after 24 hours and ${r.candidate_reminders || 0} reminder(s).`, `The client sees “GatiHire is following up with ${iv.first}”.`], next: `Call or WhatsApp ${iv.first} (Copy link in Client updates), or confirm a time for them.` })
      }
      if (n === "expire") {
        const { data: upd } = await supabaseAdmin.from("client_interviews").update({ status: "reschedule_requested", reschedule_by: "candidate", reschedule_reason: "The candidate didn't pick a time before your times passed.", handled_at: null, updated_at: new Date().toISOString() }).eq("id", r.id).eq("status", r.status).select("id")
        if (upd?.length) {
          await notifyClient({ ...iv.ctx, about: "times_expired" }, `Send new times for ${iv.first}'s interview`, () => `<p style="margin:0 0 16px">${iv.name} didn't confirm before your suggested times (${(iv.r.proposed_slots || []).map((s: any) => fmtIst(s.start)).join(", ")}) passed. Please send a few new times — we're following up with ${iv.first} too.</p>`, { label: "Choose new times", path: iv.portalPath })
          await notifyHr({ ...iv.ctx, about: "times_expired" }, { recruiterEmail: iv.recruiterEmail, urgent: true, subject: `${iv.name} didn't pick a time — ${iv.clientName}'s times expired`, lines: [`All of ${iv.clientName}'s times for ${iv.name} have passed without a pick. The client was asked for new times.`], next: `Call ${iv.first} to check they're still interested.` })
        }
      }
    }
  }
  return NextResponse.json(out)
}

export const GET = run
export const POST = run
