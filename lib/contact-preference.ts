import { supabaseAdmin } from "@/lib/supabase"
import { liftSuppression, suppressNumber } from "@/lib/call-guard"
import { sendCallAlert } from "@/lib/call-alerts"
import { appendWhatsappHistory } from "@/lib/whatsapp-history"
import { messageText } from "@/lib/call-recovery"

/** Whole-message match only: "please don't stop my application" is not a STOP. */
export function contactKeyword(text: string | null | undefined): "stop" | "start" | null {
  const t = String(text || "").trim().toLowerCase().replace(/[.!\s]+$/, "")
  if (/^(stop|unsubscribe|stop messages?|stop all|opt ?out|band karo|बंद करो|do not (?:contact|message|call) me|don'?t (?:contact|message|call) me)$/.test(t)) return "stop"
  if (/^start$/.test(t)) return "start"
  return null
}

/** True when the message was a STOP or START and has been dealt with. */
export async function handleContactKeyword(participant: any, text: string, phone: string): Promise<boolean> {
  const word = contactKeyword(text)
  if (!word || !phone) return false
  const { sendSessionMessage } = await import("@/lib/info-collector-v2/sender")
  const now = new Date().toISOString()
  await appendWhatsappHistory(participant.id, { at: now, kind: "text", direction: "in", text } as any)

  let reply: string
  if (word === "stop") {
    const saved = await suppressNumber({ phone, reason: "opted_out", source: "whatsapp", participantId: participant.id, said: text })
    if (!saved) {
      // Do not promise what we could not record; put it in front of a person.
      await sendCallAlert("opt_out_not_saved", { participantId: participant.id, note: "Wrote STOP on WhatsApp." })
      await supabaseAdmin.from("phone_screening_participants").update({ needs_manual_followup: true, updated_at: now }).eq("id", participant.id)
      return true
    }
    if (participant.status !== "completed") {
      await supabaseAdmin
        .from("phone_screening_participants")
        .update({ status: "not_interested", needs_manual_followup: false, updated_at: now })
        .eq("id", participant.id)
    }
    reply = messageText("opt_out_ack", { firstName: "", role: "", callAt: null, now: new Date() })
  } else {
    await liftSuppression(phone)
    reply = "Welcome back. We'll message you when there is a role for you."
  }
  const sent = await sendSessionMessage(phone, reply)
  await appendWhatsappHistory(participant.id, { at: now, kind: "contact_preference", direction: "out", text: reply, status: sent.success ? "sent" : "failed", messageId: sent.messageId || null } as any)
  return true
}
