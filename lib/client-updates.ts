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
  }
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
}

export async function loadClientUpdates(now = Date.now()) {
  const since60 = new Date(now - 60 * 86400_000).toISOString()
  const [ivRes, evRes, shareRes, pendRes] = await Promise.all([
    supabaseAdmin
      .from("client_interviews")
      .select("id, round, mode, status, proposed_slots, offered_slots, chosen_slot, location_or_link, interviewer_name, note, outcome, reschedule_by, reschedule_reason, created_at, updated_at, confirmed_at, handled_at, created_by, client_id, clients:client_id (name), shortlist_share_candidates:share_candidate_id (id, name, shortlist_shares:share_id (job_id, jobs:job_id (title, recruiter_email)))")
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
      },
    }
    const first = String(base.candidate).split(" ")[0]
    const rn = roundName(base.interview.round)
    const how = [MODE[r.mode] || null, r.interviewer_name ? `with ${r.interviewer_name}` : null].filter(Boolean).join(" ")
    const open = !r.handled_at
    const age = now - Date.parse(r.updated_at || r.created_at)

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
        upcoming.push({ ...base, key: `iv:${r.id}`, kind: "interview_request", tone: "info", at: base.interview.chosen, title: `${first} · ${rn} · ${base.clientName}`, detail: `${fmtIst(base.interview.chosen)}${how ? ` · ${how}` : ""}` })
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

  const rank = { urgent: 0, action: 1, info: 2 }
  needs.sort((a, b) => rank[a.tone] - rank[b.tone] || a.at.localeCompare(b.at))
  upcoming.sort((a, b) => a.at.localeCompare(b.at))
  const actionCount = needs.filter((n) => n.kind !== "review_overdue").length
  return { needs, upcoming, activity, counts: { needsAction: actionCount, upcoming: upcoming.length, unseen: activity.filter((a) => !a.seen).length } }
}
