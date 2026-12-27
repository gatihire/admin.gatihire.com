import { sendCallAlert } from "@/lib/call-alerts"
import { supabaseAdmin } from "@/lib/supabase"
import { cxEnabled } from "@/lib/cx-flags"
import { appendWhatsappHistory } from "@/lib/whatsapp-history"
import { getWhatsAppService } from "@/lib/whatsapp"
import { sendCxTemplate } from "@/lib/cx-templates"

/** "How was the call?" WhatsApp allows three buttons, so 5 / 3 / 1. */
const BUTTONS = [
  { id: "cxrate_5", title: "Good" },
  { id: "cxrate_3", title: "Okay" },
  { id: "cxrate_1", title: "Not good" },
]

export function ratingFromButton(id: string | null | undefined): number | null {
  const m = /^cxrate_([135])$/.exec(String(id || ""))
  return m ? Number(m[1]) : null
}

export async function sendCallRatingRequest(participantId: string): Promise<void> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("job_id, candidate_id, whatsapp_reply_at, screening_context, candidates: candidate_id (name, phone), jobs: job_id (title, client_name)")
    .eq("id", participantId)
    .maybeSingle()
  const row = data as any
  const phone = row?.candidates?.phone
  if (!phone || !cxEnabled("rating", { jobId: row.job_id, candidateId: row.candidate_id })) return
  const ctx = row.screening_context || {}
  if (ctx.ratingAskedAt || ctx.afterCall?.ending === "opted_out") return
  const windowOpen = !!row.whatsapp_reply_at && Date.now() - Date.parse(row.whatsapp_reply_at) <= 86_100_000
  let body = "One quick question: how was the call with us? Your answer does not affect your application."
  const sent: { success: boolean; messageId?: string | null; error?: string; renderedBody?: string | null } = windowOpen
    ? await getWhatsAppService().sendInteractiveButtons({ phoneNumber: phone, body, buttons: BUTTONS })
    : await sendCxTemplate("call_rating", { phone, candidateName: row.candidates?.name, role: row.jobs?.title, company: row.jobs?.client_name })
  if (!windowOpen && sent.renderedBody) body = sent.renderedBody
  const now = new Date().toISOString()
  if (!sent.success) {
    await appendWhatsappHistory(participantId, {
      at: now, kind: "rating_request_skipped", direction: "internal", status: "failed",
      text: `Rating not asked: ${windowOpen ? "" : "the 24-hour WhatsApp window is closed and "}${sent.error || "the message was not sent"}.`,
    } as any)
    return
  }
  await supabaseAdmin.from("phone_screening_participants").update({ screening_context: { ...ctx, ratingAskedAt: now } }).eq("id", participantId)
  await appendWhatsappHistory(participantId, { at: now, kind: "rating_request", direction: "out", text: body, status: "sent", messageId: sent.messageId || null } as any)
}

/** Save the tap, then ask once for a few words. */
export async function saveCallRating(participantId: string, rating: number): Promise<void> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("screening_context, candidates: candidate_id (phone)")
    .eq("id", participantId)
    .maybeSingle()
  const ctx = (data as any)?.screening_context || {}
  const phone = (data as any)?.candidates?.phone
  const now = new Date().toISOString()
  const askReview = !!phone && !ctx.reviewAskedAt
  await supabaseAdmin
    .from("phone_screening_participants")
    .update({ screening_context: { ...ctx, candidateRating: rating, candidateRatedAt: now, ...(askReview ? { reviewAskedAt: now } : {}) } })
    .eq("id", participantId)
  await appendWhatsappHistory(participantId, { at: now, kind: "rating", direction: "in", text: `Rated the call ${rating} of 5` } as any)
  if (rating === 1) await sendCallAlert("bad_rating", { participantId, note: "The candidate rated the call Not good." })
  if (askReview) await say(participantId, phone, reviewQuestion(rating), "review_request")
}

export function reviewQuestion(rating: number): string {
  return rating >= 5
    ? "Thank you! In a few words, what did you like about the call?"
    : "Thank you for telling us. In a few words, what should we do better?"
}

/** What a text sent after "what should we do better?" is. */
export function readReview(text: string | null | undefined): "review" | "nothing_to_add" | "other" {
  const t = String(text || "").trim()
  if (!t) return "other"
  if (/^(ok(ay)?|k|(ok(ay)?[ ,]*)?thanks?( you)?( so much)?|thank u|no|nothing|nahi|theek hai|ठीक है|नहीं|👍|🙏)[\s.!🙏👍]*$/iu.test(t)) return "nothing_to_add"
  // A question, or a request to be called, needs a real answer, not "review saved".
  if (/\?|^(when|what|where|who|which|how (?:much|long|do|can)|can|could|is|kab|kya|kitn|kaun|कब|क्या|कितन|कौन)(?![a-z])|\b(?:next (?:step|round)|result|salary|call me|reschedule|not interested)\b/iu.test(t)) return "other"
  return "review"
}

/** True when the message was the candidate's review and needs nothing more. */
export async function handleReviewText(participant: any, text: string): Promise<boolean> {
  const kind = readReview(text)
  if (kind === "other" || !participant?.candidate_id) return false
  // A person can be on several jobs, so the text may be matched to another row.
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("id, screening_context, candidates: candidate_id (phone)")
    .eq("candidate_id", participant.candidate_id)
    .limit(20)
  const open = ((data || []) as any[])
    .filter((r) => {
      const c = r.screening_context || {}
      return c.reviewAskedAt && !c.reviewClosedAt && Date.now() - Date.parse(c.reviewAskedAt) < 86_100_000
    })
    .sort((a, b) => Date.parse(b.screening_context.reviewAskedAt) - Date.parse(a.screening_context.reviewAskedAt))[0]
  if (!open) return false
  const now = new Date().toISOString()
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({ screening_context: { ...open.screening_context, reviewClosedAt: now, ...(kind === "review" ? { candidateReview: text.trim().slice(0, 1000) } : {}) } })
    .eq("id", open.id)
  if (error) return false
  await appendWhatsappHistory(open.id, { at: now, kind: "review", direction: "in", text } as any)
  if (kind === "review") await say(open.id, open.candidates?.phone, "Thank you, we have noted this. It helps us improve our calls.", "review_thanks")
  return true
}

async function say(participantId: string, phone: string | null | undefined, text: string, kind: string): Promise<void> {
  if (!phone) return
  const { sendSessionMessage } = await import("@/lib/info-collector-v2/sender")
  const sent = await sendSessionMessage(phone, text)
  await appendWhatsappHistory(participantId, { at: new Date().toISOString(), kind, direction: "out", text, status: sent.success ? "sent" : "failed", messageId: sent.messageId || null } as any)
}
