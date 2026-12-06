import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { sendHtmlEmail } from "@/lib/mailer"
import { EMPLOYER_URL, PORTAL_FROM, explainMailError } from "@/lib/portal-share"
import { bumpEmployerCache, portalContacts } from "@/lib/portal-share-data"
import { buildIcs, fmtIst, hrSlotProblem } from "@/lib/interview-ics"
import { syncInterviewInvite, type InviteOutcome } from "@/lib/interview-invite"
import { meetConfig } from "@/lib/google-calendar"
import { loadIv, sendCandidateTimes } from "@/lib/interview-flow"
import { candidateConfirmedEmail, clientConfirmedEmail, clientNeedsTimesEmail, clientOfferedTimesEmail, type Email } from "@/lib/interview-emails"
import { textOf } from "@/lib/email-kit"

export const runtime = "nodejs"
export const maxDuration = 60

const one = (v: any) => (Array.isArray(v) ? v[0] : v)
/**
 * HR actions on a client interview:
 *  confirm      { start }        — candidate agreed this time
 *  unavailable  { reason? }      — candidate can't make any of the client's times
 *  offer-times  { slots }        — times the candidate can do; client picks one
 *  done         {}               — follow-up handled (no-show call, cancellation told)
 *  retry-invite {}               — Google invite failed earlier; try again
 *
 * With Google Meet on (MEET_ENABLED + service account), confirm also creates
 * the calendar event with a Meet link on the organiser's calendar; Google
 * sends the invite to candidate, client contacts and HR.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; action: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) return NextResponse.json({ error: "You don't have permission to manage interviews." }, { status: 403 })
  const { id, action } = await params
  const body: any = await request.json().catch(() => ({}))

  const { data: iv } = await supabaseAdmin
    .from("client_interviews")
    .select("id, round, mode, status, chosen_slot, proposed_slots, offered_slots, location_or_link, interviewer_name, duration_min, client_id, share_candidate_id, job_interview_id, host, calendar_event_id, invite_status, candidate_email, meet_link, clients:client_id (name), shortlist_share_candidates:share_candidate_id (id, name, application_id, candidate_id, shortlist_shares:share_id (job_id, jobs:job_id (title)))")
    .eq("id", id)
    .maybeSingle()
  if (!iv) return NextResponse.json({ error: "Interview not found." }, { status: 404 })
  const sc: any = one((iv as any).shortlist_share_candidates)
  const share: any = sc && one(sc.shortlist_shares)
  const jobId: string = share?.job_id
  const jobTitle = String(one(share?.jobs)?.title || "the role").trim()
  const name = sc?.name || "the candidate"
  const first = String(name).split(" ")[0]
  const rn = Number(iv.round) >= 2 ? "second interview" : "first interview"
  const now = new Date().toISOString()
  const who = ctx.authUser.email || ctx.authUser.id
  const portalLink = (email: string) => {
    const u = new URL("/login", EMPLOYER_URL)
    u.searchParams.set("email", email)
    u.searchParams.set("next", `/roles/${jobId}?c=${sc?.id}`)
    return u.toString()
  }

  const emailClient = async (build: (c: { first: string; href: string }) => Email, attach?: { filename: string; content: string; contentType: string }) => {
    const results: { name: string; email: string; ok: boolean; reason: string | null }[] = []
    for (const c of await portalContacts(iv.client_id)) {
      try {
        const e = build({ first: c.name.split(" ")[0] || "there", href: portalLink(c.email) })
        await sendHtmlEmail({ to: c.email, from: PORTAL_FROM(), subject: e.subject, html: e.html, text: textOf(e.html), attachments: attach ? [attach] : undefined })
        results.push({ name: c.name, email: c.email, ok: true, reason: null })
      } catch (e) {
        results.push({ name: c.name, email: c.email, ok: false, reason: explainMailError(e) })
      }
    }
    await supabaseAdmin.from("client_events").insert(results.map((r) => ({ client_id: iv.client_id, share_candidate_id: sc?.id, actor_email: who, type: r.ok ? "email_sent" : "email_failed", meta: { email: r.email, reason: r.reason, about: `interview_${action}` }, seen_at: now, seen_by: who })))
    return results
  }
  const finish = async (type: string, meta: Record<string, unknown>, emails: any[], extra: Record<string, unknown> = {}) => {
    await supabaseAdmin.from("client_events").insert({ client_id: iv.client_id, share_candidate_id: sc?.id, actor_email: who, type, meta, seen_at: now, seen_by: who })
    await bumpEmployerCache(iv.client_id, [])
    return NextResponse.json({ ok: true, emails, ...extra })
  }

  const clientName = one((iv as any).clients)?.name || "the company"
  const modeText = ({ video: "Video call", phone: "Phone call", in_person: "In person" } as Record<string, string>)[iv.mode] || ""

  /**
   * After a confirm (or a successful retry): the client email, and — when
   * GatiHire hosts the call — the candidate's own email with the link.
   * Google's invite is the calendar entry when it was sent, so no .ics then.
   */
  const sendConfirmedEmails = async (start: string, invite: InviteOutcome, isRetry = false) => {
    const meetLink = invite.state === "sent" ? invite.meetLink : null
    const where = meetLink || iv.location_or_link || null
    const ics = invite.state === "sent" ? undefined : {
      filename: "interview.ics",
      contentType: "text/calendar; method=PUBLISH",
      content: buildIcs({
        uid: id, start, durationMin: iv.duration_min || 45,
        title: `Interview: ${name} (${jobTitle})`,
        description: `${rn[0].toUpperCase()}${rn.slice(1)} with ${name} for ${jobTitle}.${iv.interviewer_name ? `\nInterviewer: ${iv.interviewer_name}` : ""}\nProfile: ${EMPLOYER_URL}/roles/${jobId}?c=${sc?.id}`,
        location: where || (iv.mode === "phone" ? "Phone call" : null),
        organizerEmail: PORTAL_FROM().replace(/.*</, "").replace(/>.*/, ""),
      }),
    }
    const emails = await emailClient((c) => clientConfirmedEmail({
      ...c, name, jobTitle, rn, when: fmtIst(start), how: modeText, interviewer: iv.interviewer_name || null, where: meetLink ? null : where,
      meetLink, inviteSent: invite.state === "sent", by: "hr", retry: isRetry,
    }), ics)

    // Candidate email: only when GatiHire runs invites (Meet on), so behaviour is unchanged while it's off.
    let candidate: { email: string; ok: boolean; reason: string | null } | null = null
    const to = invite.state === "sent" || invite.state === "failed" ? await candidateAddress() : null
    if (to && meetConfig().ready) {
      try {
        const e = candidateConfirmedEmail({ first, clientName, jobTitle, rn, when: fmtIst(start), how: modeText, interviewer: iv.interviewer_name || null, where: meetLink ? null : where, meetLink, inviteSent: invite.state === "sent" })
        await sendHtmlEmail({ to, from: PORTAL_FROM(), subject: e.subject, html: e.html, text: textOf(e.html), attachments: ics ? [ics] : undefined })
        candidate = { email: to, ok: true, reason: null }
      } catch (e) {
        candidate = { email: to, ok: false, reason: explainMailError(e) }
      }
      await supabaseAdmin.from("client_events").insert({ client_id: iv.client_id, share_candidate_id: sc?.id, actor_email: who, type: candidate.ok ? "candidate_email_sent" : "candidate_email_failed", meta: { email: to, reason: candidate.reason, interviewId: id }, seen_at: now, seen_by: who })
    }
    return { emails, candidate }
  }
  const candidateAddress = async (): Promise<string | null> => {
    const { data } = await supabaseAdmin.from("client_interviews").select("candidate_email").eq("id", id).maybeSingle()
    if ((data as any)?.candidate_email) return (data as any).candidate_email
    if (!sc?.candidate_id) return null
    const { data: c } = await supabaseAdmin.from("candidates").select("email").eq("id", sc.candidate_id).maybeSingle()
    return (c as any)?.email || null
  }

  if (action === "confirm") {
    const start = String(body?.start || "")
    const p = hrSlotProblem(start)
    if (p) return NextResponse.json({ error: p }, { status: 400 })
    if (!["proposed", "needs_scheduling", "reschedule_requested"].includes(iv.status)) return NextResponse.json({ error: `This interview is ${iv.status.replace(/_/g, " ")} — refresh.` }, { status: 409 })
    const candidateEmail = typeof body?.candidateEmail === "string" ? body.candidateEmail.trim().toLowerCase() : ""
    if (candidateEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(candidateEmail)) return NextResponse.json({ error: "That candidate email doesn't look right." }, { status: 400 })
    const { data: upd } = await supabaseAdmin
      .from("client_interviews")
      .update({
        status: "confirmed", chosen_slot: { start }, confirmed_at: now, candidate_confirmed_at: now, confirmed_by: who, feedback_due_at: new Date(Date.parse(start) + 24 * 3600_000).toISOString(), handled_at: now, handled_by: who, updated_at: now,
        ...(candidateEmail ? { candidate_email: candidateEmail } : {}),
        // A pending cancel from an earlier "can't make it" must not fire after this re-confirm.
        ...((iv as any).invite_status === "cancel_pending" ? { invite_status: "restore_pending" } : {}),
      })
      .eq("id", id)
      .eq("status", iv.status)
      .select("id")
    if (!upd?.length) return NextResponse.json({ error: "Someone just changed this interview. Refresh." }, { status: 409 })

    // Keep admin's interview board in step: round "Client round N".
    if (jobId && sc?.application_id) {
      try {
        const roundName = `Client round ${Number(iv.round) >= 2 ? 2 : 1}`
        let { data: round } = await supabaseAdmin.from("job_interview_rounds").select("id").eq("job_id", jobId).eq("name", roundName).maybeSingle()
        if (!round) {
          const { data: created } = await supabaseAdmin.from("job_interview_rounds").insert({ job_id: jobId, name: roundName, sort_order: 10 + Number(iv.round || 1) }).select("id").single()
          round = created
        }
        if (round) {
          const { data: ji } = await supabaseAdmin.from("job_interviews").upsert({ round_id: round.id, application_id: sc.application_id, status: "scheduled", scheduled_at: start, notes: `Booked via employer portal by ${who}`, updated_at: now }, { onConflict: "round_id,application_id" }).select("id").single()
          if (ji) await supabaseAdmin.from("client_interviews").update({ job_interview_id: ji.id }).eq("id", id)
        }
        await supabaseAdmin.from("applications").update({ status: "interview" }).eq("id", sc.application_id).in("status", ["shortlist", "client_review"])
      } catch {}
    }

    const invite = await syncInterviewInvite(id, { hrEmail: who, candidateEmail: candidateEmail || null })
    const { emails, candidate } = await sendConfirmedEmails(start, invite)
    return finish("interview_confirmed", { interviewId: id, start, invite: invite.state, meetLink: invite.state === "sent" ? invite.meetLink : null, inviteError: invite.state === "failed" ? invite.reason : null }, emails, { invite, candidate })
  }

  if (action === "retry-invite") {
    const start: string | undefined = (iv as any).chosen_slot?.start
    if (iv.status !== "confirmed" || !start) return NextResponse.json({ error: "Only a confirmed interview has an invite to send." }, { status: 409 })
    const invite = await syncInterviewInvite(id, { hrEmail: who })
    if (invite.state !== "sent") return NextResponse.json({ error: invite.state === "failed" || invite.state === "skipped" ? invite.reason : "Nothing to send." }, { status: 502 })
    const { emails, candidate } = await sendConfirmedEmails(start, invite, true)
    return finish("interview_invite_sent", { interviewId: id, meetLink: invite.meetLink }, emails, { invite, candidate })
  }

  if (action === "unavailable") {
    const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 300) || null : null
    const { data: upd } = await supabaseAdmin
      .from("client_interviews")
      .update({ status: "reschedule_requested", reschedule_by: "candidate", reschedule_reason: reason, chosen_slot: null, handled_at: now, handled_by: who, updated_at: now, ...((iv as any).calendar_event_id ? { invite_status: "cancel_pending" } : {}) })
      .eq("id", id)
      .in("status", ["proposed", "confirmed", "needs_scheduling"])
      .select("id")
    if (!upd?.length) return NextResponse.json({ error: "This interview can't be changed now. Refresh." }, { status: 409 })
    // Booked time is off: take it off everyone's calendar (re-confirming later revives the same event + link).
    if ((iv as any).calendar_event_id) await syncInterviewInvite(id)
    const emails = await emailClient((c) => clientNeedsTimesEmail({ ...c, name, jobTitle, rn, reason, afterConfirm: iv.status === "confirmed" }))
    return finish("interview_candidate_unavailable", { interviewId: id, reason }, emails)
  }

  if (action === "offer-times") {
    const slots = (Array.isArray(body?.slots) ? body.slots : []).map((s: any) => String(s?.start || "")).filter(Boolean)
    if (!slots.length || slots.length > 3) return NextResponse.json({ error: "Offer 1 to 3 times." }, { status: 400 })
    for (const s of slots) { const p = hrSlotProblem(s); if (p) return NextResponse.json({ error: p }, { status: 400 }) }
    const offered = [...new Set<string>(slots.map((s: string) => new Date(s).toISOString()))].sort().map((start) => ({ start }))
    const { data: upd } = await supabaseAdmin
      .from("client_interviews")
      .update({ status: "needs_scheduling", offered_slots: offered, handled_at: now, handled_by: who, updated_at: now })
      .eq("id", id)
      .in("status", ["needs_scheduling", "reschedule_requested", "proposed"])
      .select("id")
    if (!upd?.length) return NextResponse.json({ error: "This interview can't be changed now. Refresh." }, { status: 409 })
    const emails = await emailClient((c) => clientOfferedTimesEmail({ ...c, name, jobTitle, rn, times: offered.map((s) => fmtIst(s.start)) }))
    return finish("interview_times_offered", { interviewId: id, offered }, emails)
  }

  // ── HR overrides for the self-serve flow ──
  if (action === "resend-link" || action === "resume") {
    if (!["proposed", "needs_scheduling"].includes(iv.status)) return NextResponse.json({ error: "Only an interview waiting on the candidate has a link to send." }, { status: 409 })
    const loaded = await loadIv(id)
    if (!loaded) return NextResponse.json({ error: "Interview not found." }, { status: 404 })
    if (action === "resume") await supabaseAdmin.from("client_interviews").update({ candidate_response: null, candidate_note: null, escalated_at: null, automation_paused: false, handled_at: now, handled_by: who }).eq("id", id)
    const { sent, link } = await sendCandidateTimes(loaded, { reason: "retry" })
    await supabaseAdmin.from("client_events").insert({ client_id: iv.client_id, share_candidate_id: sc?.id, actor_email: who, type: action === "resume" ? "interview_resumed" : "candidate_link_resent", meta: { interviewId: id, ok: sent?.ok, reason: sent?.reason }, seen_at: now, seen_by: who })
    await bumpEmployerCache(iv.client_id, [])
    return NextResponse.json({ ok: true, link, candidate: sent })
  }
  if (action === "pause" || action === "unpause") {
    await supabaseAdmin.from("client_interviews").update({ automation_paused: action === "pause", handled_at: now, handled_by: who }).eq("id", id)
    return finish(action === "pause" ? "interview_hr_takeover" : "interview_hr_handback", { interviewId: id }, [])
  }
  if (action === "set-email") {
    const email = String(body?.email || "").trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return NextResponse.json({ error: "That email doesn't look right." }, { status: 400 })
    await supabaseAdmin.from("client_interviews").update({ candidate_email: email }).eq("id", id)
    return finish("candidate_email_changed", { interviewId: id, email }, [])
  }

  if (action === "done") {
    await supabaseAdmin.from("client_interviews").update({ handled_at: now, handled_by: who }).eq("id", id)
    return finish("interview_followup_done", { interviewId: id, status: iv.status }, [])
  }

  return NextResponse.json({ error: "Unknown action." }, { status: 400 })
}
