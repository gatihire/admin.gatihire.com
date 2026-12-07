/**
 * WhatsApp for client interviews (candidates only; decided 6 Dec).
 *
 * Sends the approved Utility templates in whatsapp/interview-templates.ts.
 * The "choose a time" messages open a WhatsApp Flow listing the client's
 * times; the reply comes back to the Meta webhook as an nfm_reply whose
 * flow_token is "iv:{interviewId}:{round_of_times}" and is handled here with
 * the same rules as the talent.gatihire.com one-tap page.
 *
 * Off unless WHATSAPP_INTERVIEWS_ENABLED=true. Never throws: email is the
 * primary channel and always goes out first.
 */
import { supabaseAdmin } from "@/lib/supabase"
import { getWhatsAppService } from "@/lib/whatsapp"
import { resolvePhone, toDial } from "@/lib/phone"
import { fmtRange } from "@/lib/interview-ics"
import { isAwakeIST } from "@/lib/interview-nudge-rules"
import type { WaTemplate } from "@/whatsapp/interview-templates"
import { components, flowData, flowToken, meetCode, nfmFlowToken, parseFlowToken } from "@/lib/interview-whatsapp-rules"
export { flowToken, parseFlowToken, meetCode }

export const waInterviewsOn = () => String(process.env.WHATSAPP_INTERVIEWS_ENABLED || "").toLowerCase() === "true"

export type WaKind = WaTemplate["key"]

/** System-initiated messages wait for waking hours; replies to the candidate's own action don't. */
const QUIET: WaKind[] = ["pick", "pick_reminder", "new_times", "cancelled", "missed", "tomorrow"]

async function log(clientId: string, shareCandidateId: string | null, type: string, meta: Record<string, unknown>) {
  await supabaseAdmin.from("client_events").insert({ client_id: clientId, share_candidate_id: shareCandidateId, type, meta, seen_at: new Date().toISOString(), seen_by: "system" })
}

/**
 * Send one interview WhatsApp to the candidate. `iv` is the loadIv() shape
 * from lib/interview-flow.ts. Returns why it didn't send (for logs/tests).
 */
export async function sendInterviewWhatsApp(kind: WaKind, iv: any, opts: { slots?: { start: string }[]; when?: string; force?: boolean } = {}): Promise<{ sent: boolean; reason?: string }> {
  try {
    if (!waInterviewsOn()) return { sent: false, reason: "off" }
    if (iv.r.automation_paused && !opts.force) return { sent: false, reason: "paused" }
    if (QUIET.includes(kind) && !isAwakeIST(Date.now()) && !opts.force) return { sent: false, reason: "quiet hours" }
    const sc = Array.isArray(iv.r.shortlist_share_candidates) ? iv.r.shortlist_share_candidates[0] : iv.r.shortlist_share_candidates
    const { data: cand } = await supabaseAdmin.from("candidates").select("phone").eq("id", sc?.candidate_id).maybeSingle()
    const raw = (cand as any)?.phone
    if (!raw) return { sent: false, reason: "no phone" }
    const { e164 } = await resolvePhone(raw)
    if (!e164) return { sent: false, reason: "bad phone" }

    const mode = iv.r.mode as string
    const how = mode === "video" && iv.r.host !== "own" ? "Google Meet video call" : mode === "phone" ? "Phone call" : mode === "in_person" ? "In person" : "Video call"
    let k: WaKind = kind
    if (k === "confirmed" && !meetCode(iv.r.meet_link)) k = "confirmed_offline"
    if (k === "tomorrow" && !meetCode(iv.r.meet_link)) return { sent: false, reason: "tomorrow needs a Meet link" }
    // Only times that are still open: never offer one another candidate already booked.
    const { openSlots } = await import("@/lib/interview-choice")
    const slots = opts.slots || (await openSlots({ id: iv.r.id, client_id: iv.r.client_id, proposed_slots: iv.r.proposed_slots, duration_min: iv.r.duration_min }))
    if ((k === "pick" || k === "pick_reminder" || k === "new_times") && !slots.length) return { sent: false, reason: "no open times" }
    const when = opts.when || (iv.r.chosen_slot?.start ? `${fmtRange(iv.r.chosen_slot.start, iv.r.duration_min)} IST${k === "confirmed_offline" ? ` (${how.toLowerCase()})` : ""}` : undefined)

    const c = components(k, {
      first: iv.first, company: iv.clientName, role: iv.jobTitle, when, meetLink: iv.r.meet_link, interviewId: iv.r.id,
      token: flowToken(iv.r.id, iv.r.rounds_of_times || 0),
      data: flowData({ clientName: iv.clientName, jobTitle: iv.jobTitle, how, slots, all: iv.r.proposed_slots || [] }),
    })
    if (!c) return { sent: false, reason: "no Meet link" }
    const res = await getWhatsAppService().sendTemplateMessage({ to: e164, templateName: c.template, languageCode: "en", components: c.components })
    await log(iv.r.client_id, sc?.id || null, res.success ? "candidate_whatsapp_sent" : "candidate_whatsapp_failed", {
      interviewId: iv.r.id, about: k, template: c.template, messageId: res.messageId || null, delivery: res.success ? "accepted" : "failed",
      reason: res.success ? null : [131042, 132001].includes(Number(res.errorCode)) ? "This WhatsApp template isn't approved in Meta yet." : res.error || "WhatsApp send failed",
    })
    return res.success ? { sent: true } : { sent: false, reason: res.error || "failed" }
  } catch (e: any) {
    return { sent: false, reason: String(e?.message || e) }
  }
}

// ── replies ───────────────────────────────────────────────────────────────────

/** Session reply (we're inside the 24 h window: the candidate just wrote to us). */
async function reply(to: string, text: string) {
  try {
    await fetch(`https://graph.facebook.com/${process.env.WHATSAPP_API_VERSION || "v21.0"}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: toDial(to), type: "text", text: { body: text } }),
    })
  } catch {}
}

/**
 * A Flow submission for an interview. Same rules as the talent one-tap page:
 * pick (first come, first served), none-work with a note, not interested.
 * Returns true when it was an interview Flow (the webhook then stops).
 */
export async function handleInterviewFlowReply(from: string, nfm: { flow_token?: string; response_json?: string }): Promise<boolean> {
  const tok = parseFlowToken(nfmFlowToken(nfm))
  if (!tok) return false
  let resp: any = {}
  try { resp = JSON.parse(nfm.response_json || "{}") } catch {}
  const choice = String(resp.choice || "")
  const note = String(resp.note || "").trim().slice(0, 300) || null
  const { applyCandidateChoice } = await import("@/lib/interview-choice")
  const out = await applyCandidateChoice(tok.interviewId, tok.round, choice, note, "whatsapp")
  await reply(from, out.message)
  return true
}

/** "Yes, still interested" / "Not interested" after a missed interview: tell HR, nothing automatic. */
export async function handleInterviewButton(from: string, payload: string): Promise<boolean> {
  const m = String(payload || "").match(/^iv:([0-9a-f-]{36}):(still_interested|not_interested)$/i)
  if (!m) return false
  const { data } = await supabaseAdmin.from("client_interviews").select("id, client_id, share_candidate_id").eq("id", m[1]).maybeSingle()
  if (!data) return true
  const r: any = data
  await log(r.client_id, r.share_candidate_id, "candidate_whatsapp_reply", { interviewId: r.id, answer: m[2] })
  const { notifyHr } = await import("@/lib/comms")
  const { loadIv } = await import("@/lib/interview-flow")
  const iv = await loadIv(r.id)
  if (iv) await notifyHr({ ...iv.ctx, about: "missed_reply" }, { recruiterEmail: iv.recruiterEmail, urgent: m[2] === "still_interested", subject: `${iv.name} replied on WhatsApp: ${m[2] === "still_interested" ? "still interested" : "not interested"}`, lines: [`After missing the interview with ${iv.clientName}, ${iv.name} tapped “${m[2] === "still_interested" ? "Yes, still interested" : "Not interested"}”.`], next: m[2] === "still_interested" ? "Ask the client for new times, or offer them in admin." : "Pull the candidate back on the job page." })
  await reply(from, m[2] === "still_interested" ? "Thanks. We'll check with the company and get back to you." : "Thanks for letting us know.")
  return true
}

/**
 * Delivery status from Meta for an interview WhatsApp (sent / delivered /
 * read / failed + reason). Recorded on the client_events row that logged the
 * send, so admin shows what actually reached the candidate. Returns true if
 * the message was one of ours.
 */
export async function recordInterviewWhatsAppStatus(status: any): Promise<boolean> {
  const id = status?.id
  if (!id) return false
  const { data } = await supabaseAdmin.from("client_events").select("id, meta").eq("type", "candidate_whatsapp_sent").contains("meta", { messageId: id }).limit(1)
  const row: any = data?.[0]
  if (!row) return false
  const err = status.errors?.[0]
  await supabaseAdmin.from("client_events").update({
    meta: { ...row.meta, delivery: status.status, deliveredAt: status.status === "delivered" ? new Date().toISOString() : row.meta?.deliveredAt || null, error: err ? `${err.code}: ${err.title || err.message}${err.error_data?.details ? ` (${err.error_data.details})` : ""}` : row.meta?.error || null },
  }).eq("id", row.id)
  return true
}
