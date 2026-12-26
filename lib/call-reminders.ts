import { Client } from "@upstash/qstash"
import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import { cxEnabled } from "@/lib/cx-flags"
import { describeIst } from "@/lib/callback-time"
import { appendWhatsappHistory } from "@/lib/whatsapp-history"

/** Two short reminders before a booked call: one hour and ten minutes. */
export const REMINDER_MINUTES = [60, 10] as const

/** Which reminders still make sense for a call at `dueAt`. */
export function remindersFor(dueAt: Date, now: Date): Array<{ minutes: number; at: Date }> {
  return REMINDER_MINUTES.map((minutes) => ({ minutes, at: new Date(dueAt.getTime() - minutes * 60_000) }))
    // A reminder minutes after the booking is noise.
    .filter((r) => r.at.getTime() - now.getTime() >= 10 * 60_000)
}

export async function schedulePreCallReminders(participantId: string, dueAt: Date): Promise<void> {
  const { data } = await supabaseAdmin.from("phone_screening_participants").select("job_id, candidate_id").eq("id", participantId).maybeSingle()
  if (!data || !cxEnabled("reminders", { jobId: (data as any).job_id, candidateId: (data as any).candidate_id })) return
  const token = process.env.QSTASH_TOKEN || ""
  const base = process.env.PHONE_SCREENING_WEBHOOK_BASE || ""
  if (!token || !base.startsWith("http")) return
  const client = new Client({ token })
  for (const r of remindersFor(dueAt, new Date())) {
    try {
      await client.publishJSON({
        url: `${base}/api/phone-screening/outreach-followup`,
        body: { participantId, action: "precall", minutes: r.minutes, callAt: dueAt.toISOString() },
        notBefore: Math.floor(r.at.getTime() / 1000),
      })
    } catch (e: any) {
      logger.warn("Could not queue a pre-call reminder", { participantId, minutes: r.minutes, error: e?.message })
    }
  }
}

export async function sendPreCallReminder(participantId: string, callAt: string, minutes: number): Promise<{ sent: boolean; reason?: string }> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("id, status, job_id, candidate_id, scheduled_call_at, whatsapp_reply_at, candidates: candidate_id (name, phone), jobs: job_id (title, status, client_name)")
    .eq("id", participantId)
    .maybeSingle()
  const row = data as any
  if (!row) return { sent: false, reason: "not found" }
  if (!cxEnabled("reminders", { jobId: row.job_id, candidateId: row.candidate_id })) return { sent: false, reason: "off" }
  // Moved, cancelled or already called: this reminder is about a call that is not happening.
  if (!["call_scheduled", "scheduled"].includes(row.status) || Date.parse(row.scheduled_call_at || "") !== Date.parse(callAt)) {
    return { sent: false, reason: "booking changed" }
  }
  if (row.jobs?.status && String(row.jobs.status).toLowerCase() !== "open") return { sent: false, reason: "job closed" }
  if (!row.candidates?.phone) return { sent: false, reason: "no phone" }
  const windowOpen = row.whatsapp_reply_at && Date.now() - Date.parse(row.whatsapp_reply_at) <= 86_100_000
  const { cxTemplatesReady, sendCxTemplate } = await import("@/lib/cx-templates")
  if (!windowOpen && !cxTemplatesReady()) return { sent: false, reason: "24-hour window closed" }

  const { getSuppression } = await import("@/lib/call-guard")
  const { toE164 } = await import("@/lib/phone")
  if (await getSuppression(toE164(row.candidates.phone))) return { sent: false, reason: "do not contact" }

  const first = String(row.candidates.name || "").trim().split(/\s+/)[0]
  const { AI_CALLER_NUMBER, getWhatsAppService } = await import("@/lib/whatsapp")
  const body =
    minutes >= 60
      ? `Hi ${first || "there"}, your ${row.jobs?.title || "job"} call is ${describeIst(new Date(callAt))}. It comes from ${AI_CALLER_NUMBER} and takes about five minutes. A quiet place helps.`
      : `Hi ${first || "there"}, we'll call you in about 10 minutes from ${AI_CALLER_NUMBER}. Not a good time? Pick another.`
  const sent: { success: boolean; messageId?: string; error?: string; renderedBody?: string | null } = !windowOpen
    ? await sendCxTemplate("call_reminder", {
        phone: row.candidates.phone, candidateName: row.candidates.name, role: row.jobs?.title, company: row.jobs?.client_name,
        when: minutes >= 60 ? describeIst(new Date(callAt)) : "in about 10 minutes",
      })
    : await getWhatsAppService().sendInteractiveButtons({
    phoneNumber: row.candidates.phone,
    body,
    buttons: [
      { id: "in_1_hour", title: "In 1 hour" },
      { id: "today_evening", title: "Today evening" },
      { id: "tomorrow_morning", title: "Tomorrow morning" },
    ],
  })
  if (sent.success) {
    await appendWhatsappHistory(participantId, {
      at: new Date().toISOString(), kind: "precall_reminder", direction: "out", template: windowOpen ? null : "call_reminder", text: sent.renderedBody || body, status: "sent", messageId: sent.messageId || null,
    } as any)
  }
  return { sent: sent.success, reason: sent.error }
}
