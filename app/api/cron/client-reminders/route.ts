import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { sendHtmlEmail } from "@/lib/mailer"
import { PORTAL_FROM, explainMailError, isWorkingDayIST, reminderDue, reminderEmailHtml } from "@/lib/portal-share"
import { portalContacts } from "@/lib/portal-share-data"

export const runtime = "nodejs"
export const maxDuration = 120

/**
 * Daily 10:00 IST (vercel.json). For each client role with candidates still
 * pending in the employer portal: reminder 1 after a day, reminder 2 after two
 * days, then stop (Today shows "call the client" from day 4). One email per
 * role per contact, never per candidate. ?dry=1 lists what would be sent.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET || ""
  const auth = request.headers.get("authorization") || ""
  if (!secret || (auth !== `Bearer ${secret}` && request.headers.get("x-cron-secret") !== secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }
  const dry = request.nextUrl.searchParams.get("dry") === "1"
  const now = new Date()
  if (!isWorkingDayIST(now) && !dry) return NextResponse.json({ skipped: "Sunday" })

  const { data: rows, error } = await supabaseAdmin
    .from("shortlist_share_candidates")
    .select("created_at, shortlist_shares!inner(job_id, client_id, jobs:job_id (title))")
    .eq("status", "pending")
    .not("shortlist_shares.client_id", "is", null)
    .gte("created_at", new Date(now.getTime() - 30 * 86400_000).toISOString())
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Group per client + role.
  const roles = new Map<string, { clientId: string; jobId: string; title: string; oldest: string; pending: number }>()
  for (const r of (rows || []) as any[]) {
    const s = Array.isArray(r.shortlist_shares) ? r.shortlist_shares[0] : r.shortlist_shares
    const job = Array.isArray(s.jobs) ? s.jobs[0] : s.jobs
    const key = `${s.client_id}:${s.job_id}`
    const cur = roles.get(key)
    if (!cur) roles.set(key, { clientId: s.client_id, jobId: s.job_id, title: String(job?.title || "Role").trim(), oldest: r.created_at, pending: 1 })
    else { cur.pending++; if (r.created_at < cur.oldest) cur.oldest = r.created_at }
  }

  const out: any[] = []
  for (const role of roles.values()) {
    // Reminders already sent for this role since its oldest pending share.
    const { data: sent } = await supabaseAdmin
      .from("client_events")
      .select("created_at")
      .eq("client_id", role.clientId)
      .eq("type", "reminder_sent")
      .contains("meta", { job_id: role.jobId })
      .gte("created_at", role.oldest)
      .order("created_at", { ascending: false })
    const nth = reminderDue(role.oldest, sent?.length || 0, sent?.[0]?.created_at ?? null, now)
    if (!nth) continue
    const contacts = await portalContacts(role.clientId)
    if (!contacts.length) { out.push({ ...role, nth, skipped: "no portal contact" }); continue }
    if (dry) { out.push({ ...role, nth, to: contacts.length }); continue }

    const results: Array<{ email: string; ok: boolean; reason: string | null }> = []
    for (const c of contacts) {
      try {
        await sendHtmlEmail({
          to: c.email,
          from: PORTAL_FROM(),
          subject: nth === 1 ? `${role.pending} candidate${role.pending === 1 ? "" : "s"} waiting — ${role.title}` : `Still waiting: ${role.title}`,
          html: reminderEmailHtml({ contactName: c.name, contactEmail: c.email, jobId: role.jobId, jobTitle: role.title, pending: role.pending, nth }),
        })
        results.push({ email: c.email, ok: true, reason: null })
      } catch (e) {
        results.push({ email: c.email, ok: false, reason: explainMailError(e) })
      }
    }
    const anyOk = results.some((r) => r.ok)
    await supabaseAdmin.from("client_events").insert({
      client_id: role.clientId,
      type: anyOk ? "reminder_sent" : "reminder_failed",
      meta: { job_id: role.jobId, nth, pending: role.pending, results },
    })
    out.push({ jobId: role.jobId, nth, sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length })
  }
  return NextResponse.json({ dry, roles: roles.size, actions: out })
}
