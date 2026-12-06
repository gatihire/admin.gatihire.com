/**
 * Keeps one client interview's Google Calendar invite (and Meet) in step
 * with its row in client_interviews. The row is the source of truth:
 *  - confirmed               → event exists at chosen time (create / move / restore)
 *  - cancelled               → event deleted (Google emails "Cancelled")
 *  - invite_status *_pending → set by the employer app, which has no Google access
 */
import { supabaseAdmin } from "@/lib/supabase"
import { portalContacts } from "@/lib/portal-share-data"
import { EMPLOYER_URL } from "@/lib/portal-share"
import { cancelInterviewEvent, guestList, meetConfig, meetNotReadyReason, upsertInterviewEvent } from "@/lib/google-calendar"

const one = (v: any) => (Array.isArray(v) ? v[0] : v)
const MODE: Record<string, string> = { video: "Video call", phone: "Phone call", in_person: "In person" }

export type InviteOutcome =
  | { state: "skipped"; reason: string }            // Meet switched off / not set up: behave as before
  | { state: "sent"; meetLink: string | null; warning: string | null; guests: string[] }
  | { state: "cancelled" }
  | { state: "nothing" }                            // nothing to do for this status
  | { state: "failed"; reason: string }

export const INTERVIEW_SELECT =
  "id, round, mode, host, status, chosen_slot, location_or_link, interviewer_name, duration_min, client_id, candidate_email, calendar_event_id, invite_status, meet_link, clients:client_id (name), shortlist_share_candidates:share_candidate_id (id, name, candidate_id, shortlist_shares:share_id (job_id, jobs:job_id (title, recruiter_email))), created_by"

/** Who gets the invite: candidate, client portal contacts, HR owner (optional). */
export async function inviteGuests(iv: any, hrEmail: string | null) {
  const sc = one(iv.shortlist_share_candidates)
  const job = one(one(sc?.shortlist_shares)?.jobs)
  let candidateEmail = iv.candidate_email as string | null
  if (!candidateEmail && sc?.candidate_id) {
    const { data } = await supabaseAdmin.from("candidates").select("email").eq("id", sc.candidate_id).maybeSingle()
    candidateEmail = (data as any)?.email || null
  }
  const contacts = await portalContacts(iv.client_id)
  const guests = guestList([
    { email: candidateEmail, name: sc?.name },
    ...contacts.map((c: any) => ({ email: c.email, name: c.name })),
    { email: job?.recruiter_email || hrEmail, optional: true },
  ])
  return { guests, candidateEmail, contacts }
}

export async function syncInterviewInvite(interviewId: string, opts: { hrEmail?: string | null; candidateEmail?: string | null } = {}): Promise<InviteOutcome> {
  const { data: iv } = await supabaseAdmin.from("client_interviews").select(INTERVIEW_SELECT).eq("id", interviewId).maybeSingle()
  if (!iv) return { state: "failed", reason: "Interview not found." }
  const r: any = iv
  const notReady = meetNotReadyReason()
  const now = new Date().toISOString()

  // Cancelled (by HR, client, or the employer app's pending flag).
  if (r.status === "cancelled" || r.invite_status === "cancel_pending") {
    if (!r.calendar_event_id) {
      if (r.invite_status === "cancel_pending") await supabaseAdmin.from("client_interviews").update({ invite_status: "cancelled" }).eq("id", interviewId)
      return { state: "nothing" }
    }
    if (notReady) return { state: "skipped", reason: notReady }
    const c = await cancelInterviewEvent(interviewId)
    if (!c.ok) {
      await supabaseAdmin.from("client_interviews").update({ invite_status: "cancel_pending", invite_error: c.reason }).eq("id", interviewId)
      return { state: "failed", reason: c.reason }
    }
    await supabaseAdmin.from("client_interviews").update({ invite_status: "cancelled", invite_error: null }).eq("id", interviewId)
    return { state: "cancelled" }
  }

  if (r.status !== "confirmed" || !r.chosen_slot?.start) {
    // A restore flag on an interview that isn't booked has nothing to restore.
    if (r.invite_status === "restore_pending") await supabaseAdmin.from("client_interviews").update({ invite_status: r.calendar_event_id ? "cancelled" : "none" }).eq("id", interviewId)
    return { state: "nothing" }
  }
  if (notReady) return { state: "skipped", reason: notReady }
  // Never invite people to a time that has passed (e.g. a flag left from before Meet was switched on).
  if (Date.parse(r.chosen_slot.start) < Date.now()) {
    if (r.invite_status === "restore_pending") await supabaseAdmin.from("client_interviews").update({ invite_status: r.calendar_event_id ? "sent" : "none" }).eq("id", interviewId)
    return { state: "nothing" }
  }

  if (opts.candidateEmail) r.candidate_email = opts.candidateEmail
  const sc = one(r.shortlist_share_candidates)
  const share = one(sc?.shortlist_shares)
  const jobTitle = String(one(share?.jobs)?.title || "the role").trim()
  const clientName = one(r.clients)?.name || "the client"
  const name = sc?.name || "Candidate"
  const rn = Number(r.round) >= 2 ? "Second interview" : "First interview"
  const withMeet = r.mode === "video" && r.host !== "own"
  const { guests, candidateEmail } = await inviteGuests(r, opts.hrEmail || null)
  if (!guests.length) return { state: "failed", reason: "No one to invite — add the candidate's email or a client contact." }

  const res = await upsertInterviewEvent({
    interviewId,
    start: r.chosen_slot.start,
    durationMin: r.duration_min || 45,
    title: `Interview: ${name} × ${clientName} · ${jobTitle}`,
    description: [
      `${rn} for ${jobTitle} at ${clientName}.`,
      `Candidate: ${name}`,
      r.interviewer_name ? `Interviewer: ${r.interviewer_name}` : null,
      `Mode: ${MODE[r.mode] || r.mode}${!withMeet && r.location_or_link ? ` — ${r.location_or_link}` : ""}`,
      withMeet ? "Join with the Google Meet link on this invite. Please join 5 minutes early." : null,
      "",
      `For ${clientName}: profile and feedback at ${EMPLOYER_URL}/roles/${share?.job_id}?c=${sc?.id}`,
      "Arranged by GatiHire. Need to change the time? Reply to this invite or call us.",
    ].filter((x) => x !== null).join("\n"),
    withMeet,
    location: withMeet ? null : r.location_or_link || (r.mode === "phone" ? "Phone call" : null),
    attendees: guests,
  })

  if (!res.ok) {
    await supabaseAdmin.from("client_interviews").update({ invite_status: "failed", invite_error: res.reason, candidate_email: candidateEmail }).eq("id", interviewId)
    return { state: "failed", reason: res.reason }
  }
  await supabaseAdmin.from("client_interviews").update({
    invite_status: "sent", invite_error: res.meetWarning, invite_sent_at: now, calendar_event_id: res.eventId,
    calendar_html_link: res.htmlLink, meet_link: res.meetLink, candidate_email: candidateEmail,
    ...(withMeet && res.meetLink ? { location_or_link: res.meetLink } : {}),
  }).eq("id", interviewId)
  return { state: "sent", meetLink: res.meetLink, warning: res.meetWarning, guests: guests.map((g) => g.email) }
}

/** Rows the employer app flagged, plus earlier failures of cancels. Called by cron and Client updates. */
export async function sweepPendingInvites(limit = 20) {
  if (!meetConfig().ready) return []
  const { data } = await supabaseAdmin
    .from("client_interviews")
    .select("id")
    .in("invite_status", ["cancel_pending", "restore_pending"])
    .order("updated_at", { ascending: true })
    .limit(limit)
  const results: { id: string; state: string }[] = []
  for (const r of (data || []) as any[]) {
    const o = await syncInterviewInvite(r.id)
    results.push({ id: r.id, state: o.state })
  }
  return results
}
