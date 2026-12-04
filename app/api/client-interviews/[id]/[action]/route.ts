import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { sendHtmlEmail } from "@/lib/mailer"
import { EMPLOYER_URL, PORTAL_FROM, explainMailError } from "@/lib/portal-share"
import { bumpEmployerCache, portalContacts } from "@/lib/portal-share-data"
import { buildIcs, fmtIst, hrSlotProblem } from "@/lib/interview-ics"

export const runtime = "nodejs"
export const maxDuration = 60

const one = (v: any) => (Array.isArray(v) ? v[0] : v)
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

function shell(first: string, body: string, cta: { href: string; label: string }) {
  return `<!doctype html><html><body style="margin:0;background:#f7f6f3;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e7e4dd;border-radius:14px;padding:28px">
    <div style="font-weight:600;color:#d97706;margin-bottom:18px">GatiHire</div>
    <p style="margin:0 0 12px;color:#1c1b19">Hi ${esc(first)},</p>${body}
    <a href="${esc(cta.href)}" style="display:inline-block;background:#0f5c4d;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px;margin-top:6px">${esc(cta.label)}</a>
  </div></body></html>`
}

/**
 * HR actions on a client interview:
 *  confirm      { start }        — candidate agreed this time
 *  unavailable  { reason? }      — candidate can't make any of the client's times
 *  offer-times  { slots }        — times the candidate can do; client picks one
 *  done         {}               — follow-up handled (no-show call, cancellation told)
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; action: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) return NextResponse.json({ error: "You don't have permission to manage interviews." }, { status: 403 })
  const { id, action } = await params
  const body: any = await request.json().catch(() => ({}))

  const { data: iv } = await supabaseAdmin
    .from("client_interviews")
    .select("id, round, mode, status, proposed_slots, offered_slots, location_or_link, interviewer_name, duration_min, client_id, share_candidate_id, job_interview_id, shortlist_share_candidates:share_candidate_id (id, name, application_id, shortlist_shares:share_id (job_id, jobs:job_id (title)))")
    .eq("id", id)
    .maybeSingle()
  if (!iv) return NextResponse.json({ error: "Interview not found." }, { status: 404 })
  const sc: any = one((iv as any).shortlist_share_candidates)
  const share: any = sc && one(sc.shortlist_shares)
  const jobId: string = share?.job_id
  const jobTitle = String(one(share?.jobs)?.title || "the role").trim()
  const name = sc?.name || "the candidate"
  const first = String(name).split(" ")[0]
  const rn = Number(iv.round) >= 2 ? "second interview" : "first interview"
  const now = new Date().toISOString()
  const who = ctx.authUser.email || ctx.authUser.id
  const portalLink = (email: string) => {
    const u = new URL("/login", EMPLOYER_URL)
    u.searchParams.set("email", email)
    u.searchParams.set("next", `/roles/${jobId}?c=${sc?.id}`)
    return u.toString()
  }

  const emailClient = async (subject: string, body: (c: { name: string; email: string }) => string, cta: string, attach?: { filename: string; content: string; contentType: string }) => {
    const results: { name: string; email: string; ok: boolean; reason: string | null }[] = []
    for (const c of await portalContacts(iv.client_id)) {
      try {
        await sendHtmlEmail({ to: c.email, from: PORTAL_FROM(), subject, html: shell(c.name.split(" ")[0] || "there", body(c), { href: portalLink(c.email), label: cta }), attachments: attach ? [attach] : undefined })
        results.push({ name: c.name, email: c.email, ok: true, reason: null })
      } catch (e) {
        results.push({ name: c.name, email: c.email, ok: false, reason: explainMailError(e) })
      }
    }
    await supabaseAdmin.from("client_events").insert(results.map((r) => ({ client_id: iv.client_id, share_candidate_id: sc?.id, actor_email: who, type: r.ok ? "email_sent" : "email_failed", meta: { email: r.email, reason: r.reason, about: `interview_${action}` }, seen_at: now, seen_by: who })))
    return results
  }
  const finish = async (type: string, meta: Record<string, unknown>, emails: any[]) => {
    await supabaseAdmin.from("client_events").insert({ client_id: iv.client_id, share_candidate_id: sc?.id, actor_email: who, type, meta, seen_at: now, seen_by: who })
    await bumpEmployerCache(iv.client_id, [])
    return NextResponse.json({ ok: true, emails })
  }

  if (action === "confirm") {
    const start = String(body?.start || "")
    const p = hrSlotProblem(start)
    if (p) return NextResponse.json({ error: p }, { status: 400 })
    if (!["proposed", "needs_scheduling", "reschedule_requested"].includes(iv.status)) return NextResponse.json({ error: `This interview is ${iv.status.replace(/_/g, " ")} — refresh.` }, { status: 409 })
    const { data: upd } = await supabaseAdmin
      .from("client_interviews")
      .update({ status: "confirmed", chosen_slot: { start }, confirmed_at: now, candidate_confirmed_at: now, confirmed_by: who, feedback_due_at: new Date(Date.parse(start) + 24 * 3600_000).toISOString(), handled_at: now, handled_by: who, updated_at: now })
      .eq("id", id)
      .eq("status", iv.status)
      .select("id")
    if (!upd?.length) return NextResponse.json({ error: "Someone just changed this interview. Refresh." }, { status: 409 })

    // Keep admin's interview board in step: round "Client round N".
    if (jobId && sc?.application_id) {
      try {
        const roundName = `Client round ${Number(iv.round) >= 2 ? 2 : 1}`
        let { data: round } = await supabaseAdmin.from("job_interview_rounds").select("id").eq("job_id", jobId).eq("name", roundName).maybeSingle()
        if (!round) {
          const { data: created } = await supabaseAdmin.from("job_interview_rounds").insert({ job_id: jobId, name: roundName, sort_order: 10 + Number(iv.round || 1) }).select("id").single()
          round = created
        }
        if (round) {
          const { data: ji } = await supabaseAdmin.from("job_interviews").upsert({ round_id: round.id, application_id: sc.application_id, status: "scheduled", scheduled_at: start, notes: `Booked via employer portal by ${who}`, updated_at: now }, { onConflict: "round_id,application_id" }).select("id").single()
          if (ji) await supabaseAdmin.from("client_interviews").update({ job_interview_id: ji.id }).eq("id", id)
        }
        await supabaseAdmin.from("applications").update({ status: "interview" }).eq("id", sc.application_id).in("status", ["shortlist", "client_review"])
      } catch {}
    }

    const ics = buildIcs({
      uid: id, start, durationMin: iv.duration_min || 45,
      title: `Interview: ${name} (${jobTitle})`,
      description: `${rn[0].toUpperCase()}${rn.slice(1)} with ${name} for ${jobTitle}.${iv.interviewer_name ? `\nInterviewer: ${iv.interviewer_name}` : ""}\nProfile: ${EMPLOYER_URL}/roles/${jobId}?c=${sc?.id}`,
      location: iv.location_or_link || (iv.mode === "phone" ? "Phone call" : null),
      organizerEmail: PORTAL_FROM().replace(/.*</, "").replace(/>.*/, ""),
    })
    const emails = await emailClient(
      `Interview confirmed: ${name} · ${fmtIst(start)} IST`,
      () => `<p style="margin:0 0 12px;color:#1c1b19">${esc(name)} has confirmed the ${rn} for <b>${esc(jobTitle)}</b>:</p>
        <p style="margin:0 0 6px;font-size:18px;font-weight:600;color:#1c1b19">${esc(fmtIst(start))} IST</p>
        <p style="margin:0 0 16px;color:#57534e">${esc([({ video: "Video call", phone: "Phone call", in_person: "In person" } as any)[iv.mode] || "", iv.interviewer_name ? `with ${iv.interviewer_name}` : "", iv.location_or_link || ""].filter(Boolean).join(" · "))}</p>
        <p style="margin:0 0 16px;color:#57534e">The calendar invite is attached. After the interview, tell us how it went in the portal.</p>`,
      "Open in the portal",
      { filename: "interview.ics", content: ics, contentType: "text/calendar; method=PUBLISH" }
    )
    return finish("interview_confirmed", { interviewId: id, start }, emails)
  }

  if (action === "unavailable") {
    const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 300) || null : null
    const { data: upd } = await supabaseAdmin
      .from("client_interviews")
      .update({ status: "reschedule_requested", reschedule_by: "candidate", reschedule_reason: reason, chosen_slot: null, handled_at: now, handled_by: who, updated_at: now })
      .eq("id", id)
      .in("status", ["proposed", "confirmed", "needs_scheduling"])
      .select("id")
    if (!upd?.length) return NextResponse.json({ error: "This interview can't be changed now. Refresh." }, { status: 409 })
    const emails = await emailClient(
      `${first} needs other interview times — ${jobTitle}`,
      () => `<p style="margin:0 0 16px;color:#1c1b19">${esc(name)} can't make the times you suggested for the ${rn}${reason ? ` (“${esc(reason)}”)` : ""}. Please pick a few new ones — it takes a minute.</p>`,
      "Choose new times"
    )
    return finish("interview_candidate_unavailable", { interviewId: id, reason }, emails)
  }

  if (action === "offer-times") {
    const slots = (Array.isArray(body?.slots) ? body.slots : []).map((s: any) => String(s?.start || "")).filter(Boolean)
    if (!slots.length || slots.length > 3) return NextResponse.json({ error: "Offer 1 to 3 times." }, { status: 400 })
    for (const s of slots) { const p = hrSlotProblem(s); if (p) return NextResponse.json({ error: p }, { status: 400 }) }
    const offered = [...new Set<string>(slots.map((s: string) => new Date(s).toISOString()))].sort().map((start) => ({ start }))
    const { data: upd } = await supabaseAdmin
      .from("client_interviews")
      .update({ status: "needs_scheduling", offered_slots: offered, handled_at: now, handled_by: who, updated_at: now })
      .eq("id", id)
      .in("status", ["needs_scheduling", "reschedule_requested", "proposed"])
      .select("id")
    if (!upd?.length) return NextResponse.json({ error: "This interview can't be changed now. Refresh." }, { status: 409 })
    const emails = await emailClient(
      `Pick a time for ${first}'s interview — ${jobTitle}`,
      () => `<p style="margin:0 0 10px;color:#1c1b19">${esc(name)} is available for the ${rn} at:</p><ul style="margin:0 0 16px;padding-left:18px;color:#1c1b19">${offered.map((s) => `<li>${esc(fmtIst(s.start))} IST</li>`).join("")}</ul>`,
      "Pick a time"
    )
    return finish("interview_times_offered", { interviewId: id, offered }, emails)
  }

  if (action === "done") {
    await supabaseAdmin.from("client_interviews").update({ handled_at: now, handled_by: who }).eq("id", id)
    return finish("interview_followup_done", { interviewId: id, status: iv.status }, [])
  }

  return NextResponse.json({ error: "Unknown action." }, { status: 400 })
}
