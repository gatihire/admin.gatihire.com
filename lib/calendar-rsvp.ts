/**
 * Google Calendar Yes/No/Maybe drives the interview after it's booked:
 *  - candidate says No       → "can't make it": event cancelled, client asked for new times
 *  - every client contact No → client needs to reschedule: candidate told, client asked for new times
 *  - Yes / Maybe             → stored and shown ("Ravi accepted ✓")
 *
 * Read via push notifications (events.watch on the organiser calendar) and a
 * 30-minute safety-net check from the nudge job.
 */
import { createHash, randomBytes } from "crypto"
import { supabaseAdmin } from "@/lib/supabase"
import { portalContacts } from "@/lib/portal-share-data"
import { CAL, gfetch, meetConfig } from "@/lib/google-calendar"
import { handleFlowEvent, loadIv } from "@/lib/interview-flow"
import { notifyCandidate, notifyClient, notifyHr, shell, esc, ADMIN_URL } from "@/lib/comms"
import { syncInterviewInvite } from "@/lib/interview-invite"
import { fmtIst } from "@/lib/interview-ics"

import { readAttendees } from "@/lib/rsvp-rules"
export { readAttendees }

export async function applyRsvp(interviewId: string, event?: any) {
  const iv = await loadIv(interviewId)
  if (!iv || iv.r.status !== "confirmed" || !iv.r.calendar_event_id) return { changed: false }
  const start = Date.parse(iv.r.chosen_slot?.start || "")
  if (!Number.isFinite(start) || start < Date.now() - 60 * 60_000) return { changed: false }
  let ev = event
  if (!ev) {
    const r = await gfetch(`${CAL(meetConfig().organizer)}/${iv.r.calendar_event_id}`)
    if (!r.ok) return { changed: false, reason: r.reason }
    ev = r.json
  }
  if (ev?.status === "cancelled") return { changed: false }
  const contacts = await portalContacts(iv.r.client_id)
  const a = readAttendees(ev, iv.candidateEmail, contacts.map((c) => c.email))
  const now = new Date().toISOString()
  const { data: prev } = await supabaseAdmin.from("client_interviews").select("candidate_rsvp, client_rsvp").eq("id", interviewId).maybeSingle()
  await supabaseAdmin.from("client_interviews").update({ candidate_rsvp: a.candidate, client_rsvp: a.client, rsvp_note: a.candidateNote || a.clientNote, rsvp_checked_at: now }).eq("id", interviewId)

  // Candidate declined in Google → can't make it.
  if (a.candidate === "declined" && (prev as any)?.candidate_rsvp !== "declined") {
    const { data: upd } = await supabaseAdmin.from("client_interviews")
      .update({ status: "reschedule_requested", reschedule_by: "candidate", reschedule_reason: a.candidateNote, chosen_slot: null, candidate_response: "cant_make_it", candidate_responded_at: now, invite_status: "cancel_pending", handled_at: null, updated_at: now })
      .eq("id", interviewId).eq("status", "confirmed").select("id")
    if (upd?.length) {
      await supabaseAdmin.from("client_events").insert({ client_id: iv.r.client_id, share_candidate_id: iv.ctx.shareCandidateId, type: "candidate_declined_invite", meta: { interviewId, note: a.candidateNote, start: iv.r.chosen_slot?.start }, seen_at: now, seen_by: "system" })
      await handleFlowEvent(interviewId, "candidate_cant")
      return { changed: true, what: "candidate_declined" }
    }
  }

  // Every client contact declined → the client needs another time.
  if (a.client === "declined" && (prev as any)?.client_rsvp !== "declined") {
    const was = iv.r.chosen_slot?.start
    const { data: upd } = await supabaseAdmin.from("client_interviews")
      .update({ status: "reschedule_requested", reschedule_by: "client", reschedule_reason: a.clientNote, chosen_slot: null, invite_status: "cancel_pending", handled_at: null, updated_at: now })
      .eq("id", interviewId).eq("status", "confirmed").select("id")
    if (upd?.length) {
      await syncInterviewInvite(interviewId)
      await supabaseAdmin.from("client_events").insert({ client_id: iv.r.client_id, share_candidate_id: iv.ctx.shareCandidateId, type: "client_declined_invite", meta: { interviewId, note: a.clientNote, start: was }, seen_at: now, seen_by: "system" })
      await notifyClient({ ...iv.ctx, about: "client_declined" }, `Pick a new time for ${iv.first}'s interview`, () => `<p style="margin:0 0 16px">You declined the ${esc(iv.rn)} with ${esc(iv.name)}${was ? ` on ${esc(fmtIst(was))}` : ""}. Send a few new times and we'll pass them to ${esc(iv.first)} straight away.</p>`, { label: "Choose new times", path: iv.portalPath })
      if (!iv.r.automation_paused) await notifyCandidate({ ...iv.ctx, about: "client_declined" }, iv.candidateEmail, `Your interview with ${iv.clientName} is moving`, shell(iv.first, `<p style="margin:0 0 12px">${esc(iv.clientName)} can't make the ${esc(iv.rn)}${was ? ` on ${esc(fmtIst(was))}` : ""} and will send new times shortly — we'll email you to pick one. Sorry for the change.</p>`))
      const lastMinute = was ? Date.parse(was) - Date.now() < 3 * 3600_000 : false
      await notifyHr({ ...iv.ctx, about: "client_declined" }, { recruiterEmail: iv.recruiterEmail, urgent: lastMinute, subject: `${iv.clientName} declined ${iv.name}'s interview${lastMinute ? " (last minute)" : ""}`, lines: [`${iv.clientName} declined the calendar invite for ${iv.name}${was ? ` (${fmtIst(was)} IST)` : ""}.`, a.clientNote ? `Note: “${a.clientNote}”` : "", "The client has been asked for new times; the candidate was told."].filter(Boolean), next: lastMinute ? `Call ${iv.first} and apologise for the short notice.` : undefined })
      return { changed: true, what: "client_declined" }
    }
  }
  return { changed: false }
}

/** Safety net: check RSVPs on upcoming booked interviews. */
export async function pollRsvps(limit = 40) {
  if (!meetConfig().ready) return []
  const { data } = await supabaseAdmin.from("client_interviews").select("id, chosen_slot")
    .eq("status", "confirmed").not("calendar_event_id", "is", null).eq("invite_status", "sent")
    .order("rsvp_checked_at", { ascending: true, nullsFirst: true }).limit(limit)
  const out = []
  for (const r of (data || []) as any[]) {
    if (Date.parse(r.chosen_slot?.start || "") < Date.now() - 3600_000) continue
    out.push({ id: r.id, ...(await applyRsvp(r.id)) })
  }
  return out
}

// ── push notifications ───────────────────────────────────────────────────────

const sha = (s: string) => createHash("sha256").update(s).digest("hex")

/** Make sure a live watch channel exists on the organiser calendar (renew 1 day before expiry). */
export async function ensureCalendarWatch() {
  const c = meetConfig()
  if (!c.ready) return { ok: false, reason: "Meet not configured" }
  const { data: live } = await supabaseAdmin.from("calendar_watch").select("id, expires_at").eq("calendar", c.organizer).gt("expires_at", new Date(Date.now() + 86400_000).toISOString()).limit(1)
  if (live?.length) return { ok: true, existing: true }
  const id = `gh-${randomBytes(12).toString("hex")}`
  const token = randomBytes(24).toString("hex")
  const r = await gfetch(`${CAL(c.organizer)}/watch`, { method: "POST", body: JSON.stringify({ id, type: "web_hook", address: `${ADMIN_URL}/api/google/calendar-push`, token, params: { ttl: String(7 * 86400) } }) })
  if (!r.ok) return { ok: false, reason: r.reason }
  await supabaseAdmin.from("calendar_watch").insert({ id, resource_id: r.json.resourceId, calendar: c.organizer, token_hash: sha(token), expires_at: new Date(Number(r.json.expiration) || Date.now() + 7 * 86400_000).toISOString() })
  return { ok: true, created: id }
}

/** A push says "something changed": look at events updated in the last 10 minutes that are ours. */
export async function onCalendarPush(channelId: string, channelToken: string) {
  const { data: ch } = await supabaseAdmin.from("calendar_watch").select("id, token_hash, calendar").eq("id", channelId).maybeSingle()
  if (!ch || (ch as any).token_hash !== sha(channelToken)) return { ok: false, reason: "unknown channel" }
  const since = new Date(Date.now() - 10 * 60_000).toISOString()
  const r = await gfetch(`${CAL((ch as any).calendar)}?updatedMin=${encodeURIComponent(since)}&showDeleted=false&maxResults=50&singleEvents=true`)
  if (!r.ok) return { ok: false, reason: r.reason }
  const items: any[] = r.json?.items || []
  const ids = items.map((e) => e.id).filter((x: string) => x?.startsWith("gh"))
  if (!ids.length) return { ok: true, checked: 0 }
  const { data: rows } = await supabaseAdmin.from("client_interviews").select("id, calendar_event_id").in("calendar_event_id", ids)
  let n = 0
  for (const row of (rows || []) as any[]) {
    await applyRsvp(row.id, items.find((e) => e.id === row.calendar_event_id))
    n++
  }
  return { ok: true, checked: n }
}

export const _adminLink = `${ADMIN_URL}/client-updates`
