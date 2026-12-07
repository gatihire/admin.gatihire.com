/**
 * A candidate's interview choice arriving outside the talent page (today:
 * the WhatsApp Flow). Same rules as talent.gatihire.com/api/interview/[token]:
 *   s0..s2 → pick that time (first come, first served)
 *   none   → can't make these times (note goes to the client)
 *   no     → not interested (HR confirms first)
 * then the same admin flow events as the email link, so emails, the Google
 * invite and HR alerts are identical whichever channel the candidate used.
 */
import { supabaseAdmin } from "@/lib/supabase"
import { fmtRange } from "@/lib/interview-ics"
import { handleFlowEvent } from "@/lib/interview-flow"

export type ChoiceResult = { ok: boolean; message: string }

/** Other confirmed interviews of this client overlapping [start, start+dur). */
async function taken(clientId: string, selfId: string, start: string, durMin: number) {
  return (await takenSet(clientId, selfId, [start], durMin)).has(start)
}

/** Which of these starts clash with the client's other confirmed interviews (real time, first come first served). */
export async function takenSet(clientId: string, selfId: string, starts: string[], durMin: number): Promise<Set<string>> {
  if (!starts.length) return new Set()
  const { data } = await supabaseAdmin.from("client_interviews").select("chosen_slot, duration_min").eq("client_id", clientId).eq("status", "confirmed").neq("id", selfId)
  const booked = ((data || []) as any[]).map((x) => ({ s: Date.parse(x.chosen_slot?.start || ""), d: Number(x.duration_min || 45) * 60_000 })).filter((x) => Number.isFinite(x.s))
  const out = new Set<string>()
  for (const st of starts) {
    const a = Date.parse(st), b = a + durMin * 60_000
    if (booked.some((x) => a < x.s + x.d && x.s < b)) out.add(st)
  }
  return out
}

/** The client's times for this interview that are still open: ≥1 h ahead and not booked by another candidate. */
export async function openSlots(r: { id: string; client_id: string; proposed_slots: { start: string }[] | null; duration_min?: number | null }) {
  const future = (r.proposed_slots || []).filter((s) => Date.parse(s.start) > Date.now() + 60 * 60_000)
  const busy = await takenSet(r.client_id, r.id, future.map((s) => s.start), Number(r.duration_min || 45))
  return future.filter((s) => !busy.has(s.start))
}

export async function applyCandidateChoice(interviewId: string, round: number, choice: string, note: string | null, via: "whatsapp"): Promise<ChoiceResult> {
  const { data } = await supabaseAdmin.from("client_interviews").select("id, client_id, status, proposed_slots, rounds_of_times, duration_min, candidate_response").eq("id", interviewId).maybeSingle()
  const r: any = data
  if (!r) return { ok: false, message: "We couldn't find this interview. Reply here and our team will help." }
  if ((r.rounds_of_times || 0) !== round) return { ok: false, message: "These times have changed. Please use the latest message from us." }
  if (r.status === "cancelled") return { ok: false, message: "This interview was cancelled. We'll be in touch about other opportunities." }
  const now = new Date().toISOString()

  const m = choice.match(/^s(\d)$/)
  if (m) {
    if (r.status === "confirmed") return { ok: false, message: "Your interview is already confirmed. Check your email for the invite." }
    if (r.status !== "proposed") return { ok: false, message: "These times aren't open any more. We'll send you new ones." }
    // sN = position in the client's original list (see flowData); must still be ≥1 h ahead.
    const slot = (r.proposed_slots || [])[Number(m[1])] as { start: string } | undefined
    if (!slot || Date.parse(slot.start) <= Date.now() + 60 * 60_000) return { ok: false, message: "That time isn't available any more. Please use the latest message from us." }
    if (await taken(r.client_id, r.id, slot.start, Number(r.duration_min || 45))) return await afterClash(r, via)
    const { data: upd } = await supabaseAdmin.from("client_interviews").update({
      status: "confirmed", chosen_slot: { start: slot.start }, confirmed_at: now, candidate_confirmed_at: now, confirmed_by: `candidate:${via}`,
      candidate_response: "picked", candidate_responded_at: now, feedback_due_at: new Date(Date.parse(slot.start) + 24 * 3600_000).toISOString(),
      handled_at: now, handled_by: "candidate", updated_at: now,
    }).eq("id", r.id).eq("status", "proposed").select("id")
    if (!upd?.length) return { ok: false, message: "This interview just changed. Please check your latest message from us." }
    await handleFlowEvent(r.id, "candidate_picked").catch(() => null)
    return { ok: true, message: `You're booked for ${fmtRange(slot.start, r.duration_min)} IST. The calendar invite with the joining link is on its way to your email.` }
  }

  if (choice === "none") {
    if (!["proposed", "needs_scheduling"].includes(r.status)) return { ok: false, message: "This interview can't be changed here any more. Reply here and our team will help." }
    const { data: upd } = await supabaseAdmin.from("client_interviews").update({
      status: "reschedule_requested", reschedule_by: "candidate", reschedule_reason: note, candidate_response: "cant_make_it",
      candidate_note: note, candidate_responded_at: now, handled_at: now, handled_by: "candidate", updated_at: now,
    }).eq("id", r.id).in("status", ["proposed", "needs_scheduling"]).select("id")
    if (!upd?.length) return { ok: false, message: "This interview just changed. Please check your latest message from us." }
    await handleFlowEvent(r.id, "candidate_cant").catch(() => null)
    return { ok: true, message: "Thanks. We've asked the company for other times and will message you soon." }
  }

  if (choice === "no") {
    await supabaseAdmin.from("client_interviews").update({ candidate_response: "not_interested", candidate_note: note, candidate_responded_at: now, escalated_at: now, handled_at: null, updated_at: now }).eq("id", r.id)
    await handleFlowEvent(r.id, "candidate_not_interested").catch(() => null)
    return { ok: true, message: "Thanks for letting us know. Our team may call you briefly to confirm." }
  }

  return { ok: false, message: "Please choose one of the options in the form." }
}

/**
 * The picked time was just booked by another candidate (unhappy path).
 * Times still open → send them again straight away (fresh WhatsApp, same
 * interview). None left → ask the client for new times (email + HR), tell
 * the candidate new times are coming.
 */
async function afterClash(r: any, via: "whatsapp"): Promise<ChoiceResult> {
  const left = await openSlots(r)
  const { loadIv } = await import("@/lib/interview-flow")
  const iv = await loadIv(r.id)
  if (left.length && iv) {
    const { sendInterviewWhatsApp } = await import("@/lib/interview-whatsapp")
    await sendInterviewWhatsApp("pick", iv, { slots: left, force: true })
    await supabaseAdmin.from("client_events").insert({ client_id: r.client_id, share_candidate_id: iv.ctx.shareCandidateId, type: "interview_slot_clash", meta: { interviewId: r.id, left: left.length, via }, seen_at: new Date().toISOString(), seen_by: "system" })
    return { ok: false, message: `Sorry, that time was just booked by someone else. We've sent you the ${left.length === 1 ? "time" : "times"} still available.` }
  }
  const now = new Date().toISOString()
  const { data: upd } = await supabaseAdmin.from("client_interviews").update({
    status: "reschedule_requested", reschedule_by: "candidate", reschedule_reason: "All of the suggested times were booked by other candidates.",
    candidate_response: "cant_make_it", candidate_responded_at: now, handled_at: now, handled_by: "system", updated_at: now,
  }).eq("id", r.id).eq("status", "proposed").select("id")
  if (upd?.length) await handleFlowEvent(r.id, "candidate_cant").catch(() => null)
  return { ok: false, message: "Sorry, all of those times have just been booked. We've asked the company for new times and will message you soon." }
}
