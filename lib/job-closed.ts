import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import { cxEnabled } from "@/lib/cx-flags"
import { appendWhatsappHistory } from "@/lib/whatsapp-history"
import { sendCxTemplate } from "@/lib/cx-templates"

/**
 * A job was closed: stop its queued calls, and tell the people who had a call
 * booked. Everyone else simply is not rung (the placement guard refuses).
 */
export async function onJobClosed(jobId: string): Promise<{ cancelled: number; told: number }> {
  const { data } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("id, status, candidate_id, scheduled_call_at, whatsapp_reply_at, candidates: candidate_id (name, phone), jobs: job_id (title, client_name)")
    .eq("job_id", jobId)
    .or("next_retry_at.not.is.null,scheduled_call_at.not.is.null")
    .limit(500)
  const rows = ((data || []) as any[]).filter((r) => cxEnabled("guards", { jobId, candidateId: r.candidate_id }))
  if (!rows.length) return { cancelled: 0, told: 0 }
  const now = new Date()
  const { error } = await supabaseAdmin
    .from("phone_screening_participants")
    .update({ next_retry_at: null, scheduled_call_at: null, updated_at: now.toISOString() })
    .in("id", rows.map((r) => r.id))
  if (error) {
    logger.error("Could not cancel calls for a closed job", { jobId, error: error.message })
    return { cancelled: 0, told: 0 }
  }

  const { sendSessionMessage } = await import("@/lib/info-collector-v2/sender")
  const booked = rows.filter(
    (r) =>
      ["call_scheduled", "scheduled"].includes(r.status) &&
      Date.parse(r.scheduled_call_at || "") > now.getTime() &&
      r.candidates?.phone
  )
  let told = 0
  for (const r of booked) {
    const first = String(r.candidates.name || "").trim().split(/\s+/)[0] || "there"
    const text = `Hi ${first}, the ${r.jobs?.title || "job"} role has closed, so we won't call at the time you booked. We'll message you if another role fits.`
    const windowOpen = r.whatsapp_reply_at && now.getTime() - Date.parse(r.whatsapp_reply_at) < 86_100_000
    const sent = windowOpen
      ? await sendSessionMessage(r.candidates.phone, text)
      : await sendCxTemplate("role_closed", { phone: r.candidates.phone, candidateName: r.candidates.name, role: r.jobs?.title, company: r.jobs?.client_name })
    if (sent.success) told++
    await appendWhatsappHistory(r.id, { at: now.toISOString(), kind: "job_closed", direction: "out", text, status: sent.success ? "sent" : "failed", messageId: sent.messageId || null } as any)
  }
  return { cancelled: rows.length, told }
}
