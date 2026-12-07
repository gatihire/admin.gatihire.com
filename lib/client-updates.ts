/**
 * Admin "Client updates": everything clients do in employer.gatihire.com,
 * as action items for HR plus an activity feed.
 */
import { supabaseAdmin } from "@/lib/supabase"
import { fmtIst } from "@/lib/interview-ics"

export type UpdateKind =
  | "interview_request"   // client gave times → confirm one with the candidate
  | "reschedule_request"  // client changed a confirmed time
  | "offer_times"         // client asked GatiHire to suggest times
  | "candidate_no_show"   // call the candidate
  | "client_no_show"      // apologise to the candidate, re-arrange
  | "interview_cancelled" // tell the candidate it's off
  | "feedback_overdue"    // call the client for feedback
  | "offer_response"      // accepted / declined
  | "email_failed"        // a share email didn't reach the client
  | "review_overdue"      // shortlist waiting 4+ days
  | "invite_failed"       // Google Meet / calendar invite didn't go out (or didn't cancel)
  | "candidate_not_interested" // candidate clicked "no longer interested" — call them
  | "candidate_no_response"    // candidate hasn't picked a time (24 h) or couldn't be emailed
  | "role_request"             // client asked for a new role (draft job waiting for HR)
  | "whatsapp_failed"          // an interview WhatsApp didn't reach the candidate
  | "role_state"               // client paused / filled a role (or changed headcount)

export interface UpdateItem {
  key: string
  kind: UpdateKind
  tone: "action" | "urgent" | "info"
  clientId: string | null
  clientName: string
  jobId: string | null
  jobTitle: string
  recruiterEmail: string | null
  candidate: string | null
  shareCandidateId: string | null
  interviewId: string | null
  eventId: number | null
  shareId: string | null
  at: string
  title: string
  detail: string
  /** Interview context for inline actions. */
  interview?: {
    round: number
    mode: string | null
    location: string | null
    interviewer: string | null
    proposed: { start: string }[]
    offered: { start: string }[]
    chosen: string | null
    note: string | null
    host: string | null
    meetLink: string | null
    inviteStatus: string | null
    inviteError: string | null
    candidateEmail: string | null
    candidateResponse: string | null
    candidateNote: string | null
    notifiedAt: string | null
    reminders: number
    paused: boolean
    rsvp: string | null
  }
  /** Interviews tab: where it stands in plain words + who it's waiting on. */
  state?: string
  waitingOn?: "candidate" | "client" | "gatihire" | "nobody"
  timeline?: { at: string; text: string }[]
}

export interface ActivityRow {
  id: number
  at: string
  clientName: string
  who: string
  text: string
  jobId: string | null
  jobTitle: string | null
  seen: boolean
}

const one = (v: any) => (Array.isArray(v) ? v[0] : v)
const roundName = (n: number) => (n >= 2 ? "second interview" : "first interview")
const MODE: Record<string, string> = { video: "video call", phone: "phone call", in_person: "in person" }
const H = 3600_000

const EVENT_TEXT: Record<string, (m: any) => string> = {
  "moved:interview_r1": () => "asked for a first interview with",
  "moved:interview_r2": () => "asked for a second interview with",
  "moved:offer": () => "made an offer to",
  "moved:rejected": (m) => `marked not a fit${m?.reason ? ` (${String(m.reason).replace(/_/g, " ")})` : ""}:`,
  "moved:on_hold": () => "put on hold:",
  undo: () => "undid a decision on",
  card_viewed: () => "opened the profile of",
  resume_opened: () => "opened the résumé of",
  recording_played: () => "listened to the call with",
  transcript_opened: () => "read the call transcript of",
  signed_in: () => "signed in",
  interview_new_times: () => "sent new interview times for",
  interview_reschedule: () => "asked to reschedule the interview with",
  interview_picked: (m) => `picked ${m?.start ? fmtIst(m.start) : "a time"} for`,
  interview_feedback: (m) => `gave interview feedback (${String(m?.outcome || "").replace(/_/g, " ")}) on`,
  offer_accepted: () => "says the offer was accepted by",
  offer_declined: () => "says the offer was declined by",
  email_sent: (m) => `was emailed the shortlist (${m?.email || ""})`,
  email_failed: (m) => `— shortlist email failed: ${m?.reason || ""}`,
  reminder_sent: () => "got a reminder email",
  interview_confirmed: (m) => `— GatiHire confirmed the interview${m?.start ? ` for ${fmtIst(m.start)}` : ""}${m?.invite === "sent" ? " (Meet invite sent)" : m?.invite === "failed" ? " (Meet invite failed)" : ""} with`,
  interview_invite_sent: () => "— Meet invite sent (retry) for",
  candidate_email_sent: (m) => `— candidate emailed the interview details (${m?.email || ""}):`,
  candidate_email_failed: (m) => `— candidate email failed (${m?.reason || ""}):`,
  candidate_whatsapp_sent: (m) => `— WhatsApp to candidate (${String(m?.about || "").replace(/_/g, " ")}${m?.delivery ? `, ${m.delivery}` : ""}):`,
  candidate_whatsapp_failed: (m) => `— WhatsApp to candidate failed (${m?.reason || ""}):`,
  candidate_whatsapp_reply: (m) => `— candidate replied on WhatsApp (${String(m?.answer || "").replace(/_/g, " ")}):`,
  interview_slot_clash: () => "— time clash, remaining times re-sent to",
  role_requested: (m) => `requested a new role: ${m?.title || ""}${m?.city ? ` (${m.city})` : ""}`,
  team_member_added: (m) => `added ${m?.name || "a colleague"} (${m?.email || ""}) to the portal`,
  team_member_removed: (m) => `removed ${m?.name || "a colleague"} from the portal`,
  phone_copied: () => "copied the phone number of",
  note_added: (m) => `left a note${m?.body ? ` (“${String(m.body).slice(0, 120)}”)` : ""} on`,
  scorecard_added: (m) => `rated the interview ${m?.rating ? `${m.rating}/5` : ""}${m?.body ? ` (“${String(m.body).slice(0, 120)}”)` : ""} for`,
  role_state_changed: (m) => `set ${m?.title || "a role"} to ${String(m?.label || m?.state || "").toLowerCase()}`,
  email_copied: () => "copied the email of",
}

/** Where an interview stands, for the Interviews tab. */
function describe(r: any, first: string, client: string): { state: string; waitingOn: "candidate" | "client" | "gatihire" | "nobody" } {
  const sent = r.candidate_notified_at ? ` · sent ${fmtIst(r.candidate_notified_at)}` : ""
  if (r.automation_paused) return { state: "HR is handling this one (automatic messages paused)", waitingOn: "gatihire" }
  if (r.candidate_response === "not_interested") return { state: `${first} said not interested — call them`, waitingOn: "gatihire" }
  switch (r.status) {
    case "proposed": return r.candidate_notified_at ? { state: `Waiting for ${first} to pick a time${sent}${r.candidate_reminders ? ` · ${r.candidate_reminders} reminder(s)` : ""}`, waitingOn: "candidate" } : { state: "Requested — not yet sent to the candidate", waitingOn: "gatihire" }
    case "needs_scheduling":
      if (r.offered_by === "candidate") return { state: `${first} suggested times — waiting for ${client} to pick`, waitingOn: "client" }
      if ((r.offered_slots || []).length) return { state: `GatiHire offered times — waiting for ${client}`, waitingOn: "client" }
      return r.candidate_notified_at ? { state: `Asked ${first} for their times${sent}`, waitingOn: "candidate" } : { state: "Needs times", waitingOn: "gatihire" }
    case "reschedule_requested":
      if (r.outcome === "candidate_no_show") return { state: `${first} missed the interview`, waitingOn: "gatihire" }
      return { state: `${r.reschedule_by === "client" ? client : first} needs another time${r.reschedule_reason ? ` (“${r.reschedule_reason}”)` : ""} — waiting for ${client}'s new times`, waitingOn: "client" }
    case "confirmed": {
      const rsvp = r.candidate_rsvp === "accepted" ? ` · ${first} accepted ✓` : r.candidate_rsvp === "tentative" ? ` · ${first}: maybe` : r.invite_status === "sent" ? ` · ${first} hasn't answered the invite` : ""
      const past = r.chosen_slot?.start && Date.parse(r.chosen_slot.start) < Date.now()
      return { state: `${past ? "Took place" : "Booked"} ${r.chosen_slot?.start ? fmtIst(r.chosen_slot.start) : ""}${r.meet_link ? " · Meet" : ""}${rsvp}${past && !r.outcome ? ` · waiting for ${client}'s feedback` : ""}`, waitingOn: past ? "client" : "nobody" }
    }
  }
  return { state: String(r.status).replace(/_/g, " "), waitingOn: "nobody" }
}

const TIMELINE_TEXT = (e: any) => {
  const m = e.meta || {}
  const who = e.actor_email && e.actor_email !== "system" ? e.actor_email : null
  const T: Record<string, string> = {
    candidate_email_sent: `Email to candidate (${String(m.about || "").replace(/_/g, " ")})`,
    candidate_email_failed: `Email to candidate FAILED — ${m.reason || ""}`,
    email_sent: `Email to client (${String(m.about || "").replace(/_/g, " ")})`,
    email_failed: `Email to client FAILED — ${m.reason || ""}`,
    interview_confirmed: `Confirmed by HR${m.start ? ` for ${fmtIst(m.start)}` : ""}`,
    interview_picked: `Client picked ${m.start ? fmtIst(m.start) : "a time"}`,
    interview_new_times: "Client sent new times",
    interview_reschedule: `Client rescheduled${m.reason ? ` (“${m.reason}”)` : ""}`,
    candidate_declined_invite: `Candidate said No in Google Calendar${m.note ? ` (“${m.note}”)` : ""}`,
    client_declined_invite: `Client said No in Google Calendar${m.note ? ` (“${m.note}”)` : ""}`,
    candidate_link_resent: "HR resent the candidate link",
    interview_resumed: "HR resumed scheduling",
    interview_hr_takeover: "HR took over (automatic messages paused)",
    interview_hr_handback: "HR handed back to automatic scheduling",
    interview_feedback: `Client feedback: ${String(m.outcome || "").replace(/_/g, " ")}`,
    candidate_whatsapp_sent: `WhatsApp to candidate (${String(m.about || "").replace(/_/g, " ")})${m.delivery ? ` · ${m.delivery}` : ""}${m.error ? ` · ${m.error}` : ""}`,
    candidate_whatsapp_failed: `WhatsApp to candidate FAILED: ${m.reason || ""}`,
    candidate_whatsapp_reply: `Candidate replied on WhatsApp: ${String(m.answer || "").replace(/_/g, " ")}`,
    interview_slot_clash: `Time clash: picked time was taken, ${m.left || 0} open time(s) re-sent`,
  }
  return `${T[e.type] || String(e.type).replace(/[_:]/g, " ")}${who && !T[e.type]?.includes(who) && e.type.startsWith("interview_") ? ` · ${who}` : ""}`
}

export async function loadClientUpdates(now = Date.now()) {
  const since60 = new Date(now - 60 * 86400_000).toISOString()
  const [ivRes, evRes, shareRes, pendRes] = await Promise.all([
    supabaseAdmin
      .from("client_interviews")
      .select("id, round, mode, status, proposed_slots, offered_slots, chosen_slot, location_or_link, interviewer_name, note, outcome, reschedule_by, reschedule_reason, created_at, updated_at, confirmed_at, handled_at, created_by, client_id, host, meet_link, invite_status, invite_error, candidate_email, candidate_response, candidate_note, candidate_notified_at, candidate_reminders, automation_paused, escalated_at, offered_by, candidate_rsvp, rounds_of_times, clients:client_id (name), shortlist_share_candidates:share_candidate_id (id, name, candidates:candidate_id (email), shortlist_shares:share_id (job_id, jobs:job_id (title, recruiter_email)))")
      .gte("created_at", since60)
      .order("created_at", { ascending: false })
      .limit(500),
    supabaseAdmin
      .from("client_events")
      .select("id, type, created_at, actor_email, meta, seen_at, client_id, share_id, clients:client_id (name), client_contacts:contact_id (name), shortlist_share_candidates:share_candidate_id (id, name, shortlist_shares:share_id (job_id, jobs:job_id (title, recruiter_email)))")
      .not("type", "in", "(switched_company,contact_added,contact_updated,contact_removed)")
      .order("created_at", { ascending: false })
      .limit(300),
    supabaseAdmin
      .from("shortlist_shares")
      .select("id, job_id, client_id, email_status, email_error, created_at, clients:client_id (name), jobs:job_id (title, recruiter_email)")
      .in("email_status", ["failed", "partial"])
      .gte("created_at", new Date(now - 30 * 86400_000).toISOString())
      .limit(100),
    supabaseAdmin
      .from("shortlist_share_candidates")
      .select("id, created_at, shortlist_shares!inner(job_id, client_id, clients:client_id (name), jobs:job_id (title, recruiter_email))")
      .eq("status", "pending")
      .not("shortlist_shares.client_id", "is", null)
      .lte("created_at", new Date(now - 96 * H).toISOString())
      .gte("created_at", new Date(now - 180 * 86400_000).toISOString())
      .limit(1000),
  ])

  const needs: UpdateItem[] = []
  const upcoming: UpdateItem[] = []
  const inflight: UpdateItem[] = []

  for (const r of (ivRes.data || []) as any[]) {
    const sc = one(r.shortlist_share_candidates)
    const share = sc && one(sc.shortlist_shares)
    const job = share && one(share.jobs)
    const base = {
      clientId: r.client_id,
      clientName: one(r.clients)?.name || "Client",
      jobId: share?.job_id || null,
      jobTitle: String(job?.title || "Role").trim(),
      recruiterEmail: job?.recruiter_email || null,
      candidate: sc?.name || "Candidate",
      shareCandidateId: sc?.id || null,
      interviewId: r.id,
      eventId: null,
      shareId: null,
      interview: {
        round: Number(r.round || 1),
        mode: r.mode,
        location: r.location_or_link,
        interviewer: r.interviewer_name,
        proposed: r.proposed_slots || [],
        offered: r.offered_slots || [],
        chosen: r.chosen_slot?.start || null,
        note: r.note,
        host: r.host || null,
        meetLink: r.meet_link || null,
        inviteStatus: r.invite_status || null,
        inviteError: r.invite_error || null,
        candidateEmail: r.candidate_email || one(sc?.candidates)?.email || null,
        candidateResponse: r.candidate_response || null,
        candidateNote: r.candidate_note || null,
        notifiedAt: r.candidate_notified_at || null,
        reminders: Number(r.candidate_reminders || 0),
        paused: !!r.automation_paused,
        rsvp: r.candidate_rsvp || null,
      },
    }
    const first = String(base.candidate).split(" ")[0]
    const rn = roundName(base.interview.round)
    const how = [MODE[r.mode] || null, r.interviewer_name ? `with ${r.interviewer_name}` : null].filter(Boolean).join(" ")
    const open = !r.handled_at
    const age = now - Date.parse(r.updated_at || r.created_at)

    // Google invite problems come first: a booked interview nobody got a link for.
    if (r.status === "confirmed" && r.invite_status === "failed" && base.interview.chosen && Date.parse(base.interview.chosen) > now - H) {
      needs.push({ ...base, key: `iv:${r.id}:invite`, kind: "invite_failed", tone: "urgent", at: r.updated_at || r.created_at, title: `Meet invite not sent — ${first}'s ${rn} with ${base.clientName}`, detail: `${fmtIst(base.interview.chosen)} · ${r.invite_error || "Google didn't accept the invite."} The client got the time with a calendar file; retry to send the Meet link.` })
    } else if (r.invite_status === "cancel_pending" && r.invite_error) {
      needs.push({ ...base, key: `iv:${r.id}:invite`, kind: "invite_failed", tone: "urgent", at: r.updated_at || r.created_at, title: `Calendar invite still active — ${first}'s ${rn} with ${base.clientName} was cancelled`, detail: `${r.invite_error} We'll keep retrying; or delete it in the interviews calendar and tell guests.` })
    }

    // Every live interview also goes to the Interviews tab with its state.
    if (r.status !== "cancelled" && r.status !== "completed") inflight.push({ ...base, key: `all:${r.id}`, kind: "interview_request", tone: "info", at: r.updated_at || r.created_at, title: `${first} · ${rn} · ${base.clientName}`, detail: "", ...describe(r, first, base.clientName) })

    // Self-serve: the candidate picks; HR only steps in when something's off.
    const selfServe = !!r.candidate_notified_at && !r.automation_paused
    if ((r.status === "proposed" || r.status === "needs_scheduling") && r.candidate_response === "not_interested" && !r.handled_at) {
      needs.push({ ...base, key: `iv:${r.id}:ni`, kind: "candidate_not_interested", tone: "urgent", at: r.updated_at, title: `${first} says they're no longer interested — ${base.clientName}`, detail: `${r.candidate_note ? `“${r.candidate_note}” · ` : ""}The client sees “GatiHire is checking with ${first}”. Call, then Pull back (job page) or Resume.` })
      continue
    }
    if (selfServe && (r.status === "proposed" || (r.status === "needs_scheduling" && !r.offered_by)) && open) {
      if (r.escalated_at) needs.push({ ...base, key: `iv:${r.id}:nr`, kind: "candidate_no_response", tone: "urgent", at: r.escalated_at, title: `${first} hasn't picked a time — ${base.clientName}`, detail: `Times sent ${fmtIst(r.candidate_notified_at)} IST · ${r.candidate_reminders || 0} reminder(s)${(r.rounds_of_times || 0) >= 3 ? " · 3+ rounds of new times — scheduling is stuck" : ""}. Call ${first}, resend or copy the link, or confirm a time for them.` })
      continue
    }
    if (selfServe && r.status === "needs_scheduling" && r.offered_by === "candidate") continue // waiting on the client to pick

    if (r.status === "proposed" && open) {
      const re = r.reschedule_by === "client"
      needs.push({
        ...base, key: `iv:${r.id}`, kind: re ? "reschedule_request" : "interview_request", tone: age > 24 * H ? "urgent" : "action", at: r.updated_at || r.created_at,
        title: re ? `${base.clientName} wants to reschedule ${first}'s ${rn}` : `${base.clientName} wants a ${rn} with ${first}`,
        detail: `${(base.interview.proposed as any[]).map((s) => fmtIst(s.start)).join(" · ")}${how ? ` · ${how}` : ""}${r.reschedule_reason ? ` · “${r.reschedule_reason}”` : ""}${age > 24 * H ? " · waiting over a day" : ""}`,
      })
    } else if (r.status === "needs_scheduling" && open && !(r.offered_slots || []).length) {
      needs.push({ ...base, key: `iv:${r.id}`, kind: "offer_times", tone: age > 24 * H ? "urgent" : "action", at: r.created_at, title: `${base.clientName} wants a ${rn} with ${first} — suggest times`, detail: `Check ${first}'s availability and offer the client 2–3 times${how ? ` · ${how}` : ""}` })
    } else if (r.status === "reschedule_requested" && open && r.outcome === "candidate_no_show") {
      needs.push({ ...base, key: `iv:${r.id}`, kind: "candidate_no_show", tone: "urgent", at: r.updated_at, title: `${first} missed the ${rn} with ${base.clientName}`, detail: "Call the candidate, find out why, and tell the client." })
    } else if (r.status === "reschedule_requested" && open && r.outcome === "client_no_show") {
      needs.push({ ...base, key: `iv:${r.id}`, kind: "client_no_show", tone: "action", at: r.updated_at, title: `${base.clientName} couldn't make ${first}'s ${rn}`, detail: `Apologise to ${first}; the client will send new times.` })
    } else if (r.status === "cancelled" && open && r.confirmed_at) {
      needs.push({ ...base, key: `iv:${r.id}`, kind: "interview_cancelled", tone: "action", at: r.updated_at, title: `${first}'s ${rn} with ${base.clientName} is off`, detail: `${base.interview.chosen ? `Was ${fmtIst(base.interview.chosen)} · ` : ""}tell the candidate.` })
    } else if (r.status === "confirmed" && base.interview.chosen) {
      const t = Date.parse(base.interview.chosen)
      if (t > now - H && t < now + 14 * 86400_000) {
        upcoming.push({ ...base, key: `iv:${r.id}`, kind: "interview_request", tone: "info", at: base.interview.chosen, title: `${first} · ${rn} · ${base.clientName}`, detail: `${fmtIst(base.interview.chosen)}${how ? ` · ${how}` : ""}${r.invite_status === "sent" ? " · invite sent" : ""}${r.invite_status === "sent" && r.invite_error ? ` · ⚠ ${r.invite_error}` : ""}` })
      } else if (t < now - 72 * H && !r.outcome) {
        needs.push({ ...base, key: `iv:${r.id}:fb`, kind: "feedback_overdue", tone: "action", at: base.interview.chosen, title: `No feedback from ${base.clientName} on ${first}'s ${rn}`, detail: `Interview was ${fmtIst(base.interview.chosen)}. Call the client.` })
      }
    }
  }

  const activity: ActivityRow[] = []
  for (const e of (evRes.data || []) as any[]) {
    const sc = one(e.shortlist_share_candidates)
    const share = sc && one(sc.shortlist_shares)
    const job = share && one(share.jobs)
    const clientName = one(e.clients)?.name || "Client"
    const who = one(e.client_contacts)?.name || (String(e.type).startsWith("email_") || e.type === "reminder_sent" ? clientName : e.actor_email || clientName)
    const verb = EVENT_TEXT[e.type]?.(e.meta) || String(e.type).replace(/[_:]/g, " ")
    activity.push({ id: e.id, at: e.created_at, clientName, who, text: `${verb}${sc?.name ? ` ${sc.name}` : ""}`, jobId: share?.job_id || null, jobTitle: job?.title ? String(job.title).trim() : null, seen: !!e.seen_at })
    if (e.type === "role_requested" && !e.seen_at) {
      const m = e.meta || {}
      needs.push({
        key: `ev:${e.id}`, kind: "role_request", tone: m.urgent ? "urgent" : "action", clientId: e.client_id, clientName, jobId: m.jobId || null, jobTitle: String(m.title || "New role"), recruiterEmail: null,
        candidate: null, shareCandidateId: null, interviewId: null, eventId: e.id, shareId: null, at: e.created_at,
        title: `${clientName} requested a new role: ${m.title || "role"}${m.city ? ` (${m.city})` : ""}`,
        detail: [`${who} asked for ${m.openings > 1 ? `${m.openings} people` : "one hire"}${m.urgent ? ", urgent" : ""}.`, "It's a draft job (not public). Complete the JD, assign a recruiter and publish."].join(" "),
      })
    }
    if (e.type === "role_state_changed" && !e.seen_at && e.meta?.state && e.meta.state !== "active") {
      const m = e.meta
      needs.push({
        key: `ev:${e.id}`, kind: "role_state", tone: "action", clientId: e.client_id, clientName, jobId: m.jobId || null, jobTitle: String(m.title || "Role").trim(), recruiterEmail: null,
        candidate: null, shareCandidateId: null, interviewId: null, eventId: e.id, shareId: null, at: e.created_at,
        title: `${clientName} ${m.state === "filled" ? "filled" : "paused"} ${String(m.title || "a role").trim()}`,
        detail: `${who}: “${m.label}”. ${m.state === "filled" ? "Close the job or ask if they need more people." : "Pause sourcing and outreach for this role until they resume."}`,
      })
    }
    const failedWa = (e.type === "candidate_whatsapp_failed" || (e.type === "candidate_whatsapp_sent" && e.meta?.delivery === "failed")) && !e.seen_at
    if (failedWa) {
      const m = e.meta || {}
      needs.push({
        key: `ev:${e.id}`, kind: "whatsapp_failed", tone: "action", clientId: e.client_id, clientName, jobId: share?.job_id || null, jobTitle: String(job?.title || "Role").trim(), recruiterEmail: job?.recruiter_email || null,
        candidate: sc?.name || null, shareCandidateId: sc?.id || null, interviewId: m.interviewId || null, eventId: e.id, shareId: null, at: e.created_at,
        title: `WhatsApp didn't reach ${sc?.name || "the candidate"} (${String(m.about || "").replace(/_/g, " ")})`,
        detail: `${m.error || m.reason || "Meta couldn't deliver it."} The email still went out. Call the candidate or check their number.`,
      })
    }
    if ((e.type === "offer_accepted" || e.type === "offer_declined") && !e.seen_at) {
      needs.push({
        key: `ev:${e.id}`, kind: "offer_response", tone: e.type === "offer_accepted" ? "action" : "urgent", clientId: e.client_id, clientName, jobId: share?.job_id || null, jobTitle: String(job?.title || "Role").trim(), recruiterEmail: job?.recruiter_email || null,
        candidate: sc?.name || null, shareCandidateId: sc?.id || null, interviewId: null, eventId: e.id, shareId: e.share_id, at: e.created_at,
        title: `${sc?.name || "Candidate"} ${e.type === "offer_accepted" ? "accepted" : "declined"} ${clientName}'s offer`,
        detail: [e.meta?.joiningDate ? `Joining ${e.meta.joiningDate}` : null, e.meta?.note ? `“${e.meta.note}”` : null, e.type === "offer_accepted" ? "Confirm joining with the candidate." : "Ask the client if they want more candidates."].filter(Boolean).join(" · "),
      })
    }
  }

  for (const s of (shareRes.data || []) as any[]) {
    const job = one(s.jobs)
    needs.push({
      key: `share:${s.id}`, kind: "email_failed", tone: "urgent", clientId: s.client_id, clientName: one(s.clients)?.name || "Client", jobId: s.job_id, jobTitle: String(job?.title || "Role").trim(), recruiterEmail: job?.recruiter_email || null,
      candidate: null, shareCandidateId: null, interviewId: null, eventId: null, shareId: s.id, at: s.created_at,
      title: `Shortlist email ${s.email_status === "partial" ? "partly " : ""}failed — ${one(s.clients)?.name || "client"}`,
      detail: s.email_error || "Open the job → Share with client → Retry, or send the sign-in link.",
    })
  }

  const overdue = new Map<string, { n: number; oldest: string; s: any }>()
  for (const r of (pendRes.data || []) as any[]) {
    const s = one(r.shortlist_shares)
    const k = `${s.client_id}:${s.job_id}`
    const cur = overdue.get(k)
    if (!cur) overdue.set(k, { n: 1, oldest: r.created_at, s })
    else { cur.n++; if (r.created_at < cur.oldest) cur.oldest = r.created_at }
  }
  for (const [k, v] of overdue) {
    const job = one(v.s.jobs)
    const days = Math.floor((now - Date.parse(v.oldest)) / 86400_000)
    needs.push({
      key: `due:${k}`, kind: "review_overdue", tone: "info", clientId: v.s.client_id, clientName: one(v.s.clients)?.name || "Client", jobId: v.s.job_id, jobTitle: String(job?.title || "Role").trim(), recruiterEmail: job?.recruiter_email || null,
      candidate: null, shareCandidateId: null, interviewId: null, eventId: null, shareId: null, at: v.oldest,
      title: `${one(v.s.clients)?.name || "Client"} hasn't reviewed ${v.n} candidate${v.n === 1 ? "" : "s"} — ${String(job?.title || "role").trim()}`,
      detail: `Oldest waiting ${days} days; reminders already sent. Call the client.`,
    })
  }

  // Timeline per interview from the event log (client, candidate, HR, system).
  const byIv = new Map<string, { at: string; text: string }[]>()
  for (const e of (evRes.data || []) as any[]) {
    const id = e.meta?.interviewId
    if (!id) continue
    const list = byIv.get(id) || []
    list.push({ at: e.created_at, text: TIMELINE_TEXT(e) })
    byIv.set(id, list)
  }
  for (const it of inflight) it.timeline = (byIv.get(it.interviewId!) || []).sort((a, b) => a.at.localeCompare(b.at))
  inflight.sort((a, b) => b.at.localeCompare(a.at))

  const rank = { urgent: 0, action: 1, info: 2 }
  needs.sort((a, b) => rank[a.tone] - rank[b.tone] || a.at.localeCompare(b.at))
  upcoming.sort((a, b) => a.at.localeCompare(b.at))
  const actionCount = needs.filter((n) => n.kind !== "review_overdue").length
  return { needs, upcoming, activity, inflight, counts: { needsAction: actionCount, upcoming: upcoming.length, unseen: activity.filter((a) => !a.seen).length } }
}
