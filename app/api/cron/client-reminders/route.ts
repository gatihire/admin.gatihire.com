import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { sendHtmlEmail } from "@/lib/mailer"
import { sweepPendingInvites } from "@/lib/interview-invite"
import { PORTAL_FROM, explainMailError, isWorkingDayIST, reminderDue, reminderEmailHtml, signInLink } from "@/lib/portal-share"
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
  // Google invites the employer app flagged (cancel/restore) — every day, Sundays too.
  const invites = dry ? [] : await sweepPendingInvites().catch(() => [])
  if (!isWorkingDayIST(now) && !dry) return NextResponse.json({ skipped: "Sunday", invites })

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
  // Interviews: remind the client the day before, and chase feedback once.
  const ivOut: any[] = []
  const { data: ivs } = await supabaseAdmin
    .from("client_interviews")
    .select("id, round, mode, client_id, chosen_slot, outcome, location_or_link, meet_link, invite_status, candidate_email, interviewer_name, clients:client_id (name), shortlist_share_candidates:share_candidate_id (id, name, shortlist_shares:share_id (job_id, jobs:job_id (title)))")
    .eq("status", "confirmed")
    .gte("confirmed_at", new Date(now.getTime() - 30 * 86400_000).toISOString())
  for (const iv of (ivs || []) as any[]) {
    const start = Date.parse(iv.chosen_slot?.start || "")
    if (!Number.isFinite(start)) continue
    const tomorrow = start > now.getTime() + 6 * 3600_000 && start < now.getTime() + 36 * 3600_000
    const feedbackDue = start < now.getTime() - 20 * 3600_000 && start > now.getTime() - 10 * 86400_000 && !iv.outcome
    if (!tomorrow && !feedbackDue) continue
    const type = tomorrow ? "interview_reminder" : "feedback_reminder"
    const { data: already } = await supabaseAdmin.from("client_events").select("id").eq("type", type).contains("meta", { interviewId: iv.id }).limit(1)
    if (already?.length) continue
    const sc = Array.isArray(iv.shortlist_share_candidates) ? iv.shortlist_share_candidates[0] : iv.shortlist_share_candidates
    const share = sc && (Array.isArray(sc.shortlist_shares) ? sc.shortlist_shares[0] : sc.shortlist_shares)
    const job = share && (Array.isArray(share.jobs) ? share.jobs[0] : share.jobs)
    const name = sc?.name || "the candidate"
    const title = String(job?.title || "the role").trim()
    const when = new Date(start).toLocaleString("en-IN", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })
    if (dry) { ivOut.push({ interviewId: iv.id, type }); continue }
    const results: Array<{ email: string; ok: boolean; reason: string | null }> = []
    for (const c of await portalContacts(iv.client_id)) {
      const link = signInLink(c.email, share?.job_id)
      try {
        await sendHtmlEmail({
          to: c.email,
          from: PORTAL_FROM(),
          subject: tomorrow ? `Tomorrow: interview with ${name} · ${when} IST` : `How did ${name}'s interview go? — ${title}`,
          html: `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:540px;margin:0 auto;padding:24px;color:#1c1b19"><p>Hi ${c.name.split(" ")[0]},</p><p>${tomorrow ? `A reminder: your ${Number(iv.round) >= 2 ? "second" : "first"} interview with <b>${name}</b> for <b>${title}</b> is on <b>${when} IST</b>${iv.location_or_link && !iv.meet_link ? ` (${iv.location_or_link})` : ""}.${iv.meet_link ? `</p><p><a href="${iv.meet_link}" style="color:#1a73e8;font-weight:600">Join Google Meet</a> · ${iv.meet_link}` : ""}` : `How did the interview with <b>${name}</b> on ${when} go? One click tells us: next round, offer, or not selected.`}</p><p><a href="${link}" style="display:inline-block;background:#0f5c4d;color:#fff;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:9px">${tomorrow ? "Open the profile" : "Give feedback"}</a></p></div>`,
        })
        results.push({ email: c.email, ok: true, reason: null })
      } catch (e) {
        results.push({ email: c.email, ok: false, reason: explainMailError(e) })
      }
    }
    // The candidate's own reminder (GatiHire-hosted invites only).
    if (tomorrow && iv.invite_status === "sent" && iv.candidate_email) {
      const first = String(name).split(" ")[0]
      const company = (Array.isArray(iv.clients) ? iv.clients[0] : iv.clients)?.name || "the company"
      try {
        await sendHtmlEmail({
          to: iv.candidate_email,
          from: PORTAL_FROM(),
          subject: `Tomorrow: your interview with ${company} · ${when} IST`,
          html: `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:540px;margin:0 auto;padding:24px;color:#1c1b19"><p>Hi ${first},</p><p>A reminder: your interview with <b>${company}</b> for <b>${title}</b> is on <b>${when} IST</b>${iv.interviewer_name ? ` with ${iv.interviewer_name}` : ""}.</p>${iv.meet_link ? `<p><a href="${iv.meet_link}" style="display:inline-block;background:#1a73e8;color:#fff;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:9px">Join Google Meet</a><br><span style="font-size:13px;color:#57534e">${iv.meet_link}</span></p><p>Join 5 minutes early from somewhere quiet.</p>` : iv.location_or_link ? `<p>${iv.location_or_link}</p>` : ""}<p style="color:#57534e">Can't make it? Reply to this email today so we can rearrange. All the best! — GatiHire</p></div>`,
        })
        results.push({ email: iv.candidate_email, ok: true, reason: null })
      } catch (e) {
        results.push({ email: iv.candidate_email, ok: false, reason: explainMailError(e) })
      }
    }
    await supabaseAdmin.from("client_events").insert({ client_id: iv.client_id, share_candidate_id: sc?.id, type, meta: { interviewId: iv.id, results } })
    ivOut.push({ interviewId: iv.id, type, sent: results.filter((r) => r.ok).length })
  }

  return NextResponse.json({ dry, roles: roles.size, actions: out, interviews: ivOut, invites })
}
