/**
 * Self-serve interview flow (decided 4 Dec): the client's times go straight
 * to the candidate; the candidate taps a time in our email (one-tap page on
 * talent.gatihire.com); Google Calendar invites everyone and its Yes/No
 * drives the rest. HR is informed at every important step and can override
 * from admin.
 *
 * Every handler here is idempotent-ish and safe to call from: the employer
 * app (via /api/internal/interview-sync), the talent page (same endpoint),
 * HR actions in admin, the nudge job and Google push notifications.
 */
import { createHash, createHmac } from "crypto"
import { supabaseAdmin } from "@/lib/supabase"
import { EMPLOYER_URL, PORTAL_FROM } from "@/lib/portal-share"
import { buildIcs, fmtIst } from "@/lib/interview-ics"
import { syncInterviewInvite, type InviteOutcome } from "@/lib/interview-invite"
import { meetConfig } from "@/lib/google-calendar"
import { TALENT_URL, button, esc, notifyCandidate, notifyClient, notifyHr, quietLink, shell, type Ctx } from "@/lib/comms"

const one = (v: any) => (Array.isArray(v) ? v[0] : v)
const MODE: Record<string, string> = { video: "Video call", phone: "Phone call", in_person: "In person" }

export const selfServeOn = () => String(process.env.SELF_SERVE_INTERVIEWS || "").toLowerCase() === "true"
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex")

export type FlowEvent =
  | "requested"            // client asked for an interview (times or "ask the candidate")
  | "client_new_times"     // client sent new times (after can't-make-it, reschedule, no-show)
  | "client_picked"        // client picked one of the candidate's suggested times
  | "cancelled"            // client reject/hold/offer cancelled an interview
  | "restored"             // client undo
  | "candidate_picked"     // candidate confirmed a time on the talent page
  | "candidate_suggested"  // candidate sent their own times
  | "candidate_cant"       // candidate can't make any time (note only)
  | "candidate_not_interested"

const SELECT =
  "id, round, mode, host, status, proposed_slots, offered_slots, chosen_slot, location_or_link, interviewer_name, duration_min, client_id, share_candidate_id, candidate_email, candidate_token_hash, candidate_notified_at, candidate_reminders, candidate_response, candidate_note, reschedule_by, reschedule_reason, offered_by, automation_paused, rounds_of_times, meet_link, invite_status, calendar_event_id, clients:client_id (name), shortlist_share_candidates:share_candidate_id (id, name, candidate_id, candidates:candidate_id (email), shortlist_shares:share_id (job_id, jobs:job_id (title, recruiter_email)))"

export async function loadIv(id: string) {
  const { data } = await supabaseAdmin.from("client_interviews").select(SELECT).eq("id", id).maybeSingle()
  if (!data) return null
  const r: any = data
  const sc = one(r.shortlist_share_candidates)
  const share = one(sc?.shortlist_shares)
  const job = one(share?.jobs)
  const name = String(sc?.name || "the candidate")
  return {
    r,
    name,
    first: name.split(" ")[0],
    clientName: one(r.clients)?.name || "the company",
    jobId: share?.job_id as string,
    jobTitle: String(job?.title || "the role").trim(),
    recruiterEmail: (job?.recruiter_email as string) || null,
    candidateEmail: (r.candidate_email || one(sc?.candidates)?.email || null) as string | null,
    rn: Number(r.round) >= 2 ? "second interview" : "interview",
    ctx: { clientId: r.client_id, shareCandidateId: sc?.id || null, interviewId: r.id, about: "" } as Ctx,
    portalPath: `/roles/${share?.job_id}?c=${sc?.id}`,
  }
}
type Iv = NonNullable<Awaited<ReturnType<typeof loadIv>>>

const how = (iv: Iv) => [MODE[iv.r.mode] || "", iv.r.interviewer_name ? `with ${iv.r.interviewer_name}` : ""].filter(Boolean).join(" ")

/**
 * The candidate's one-tap link. Derived (HMAC) from the interview and its
 * "times generation" (rounds_of_times), so reminders reuse the same link and
 * old emails keep working until the client sends new times. Only the hash is
 * stored; the talent page looks the row up by hash.
 */
export function candidateToken(interviewId: string, generation: number) {
  const key = process.env.INTERVIEW_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || ""
  if (!key) throw new Error("INTERVIEW_LINK_SECRET is not set")
  return createHmac("sha256", key).update(`candidate-link:${interviewId}:${generation}`).digest("base64url")
}
async function freshToken(iv: Iv, until: number) {
  const raw = candidateToken(iv.r.id, iv.r.rounds_of_times || 0)
  await supabaseAdmin.from("client_interviews").update({ candidate_token_hash: hashToken(raw), candidate_token_expires_at: new Date(until).toISOString() }).eq("id", iv.r.id)
  return raw
}

/** Email the candidate the client's times as one-tap buttons (or "tell us when you're free"). */
export async function sendCandidateTimes(iv: Iv, opts: { reason?: "new" | "reschedule" | "client_no_show" | "retry" | "reminder" } = {}) {
  const slots: { start: string }[] = (iv.r.proposed_slots || []).filter((s: any) => Date.parse(s.start) > Date.now() + 60 * 60_000)
  const lastSlot = slots.length ? Math.max(...slots.map((s) => Date.parse(s.start))) : Date.now() + 3 * 86400_000
  const token = await freshToken(iv, lastSlot)
  const link = (q: string) => `${TALENT_URL}/interview/${token}${q}`
  const intro =
    opts.reason === "reschedule" ? `${iv.clientName} needs to move your ${iv.rn} for <b>${esc(iv.jobTitle)}</b>. Please pick a new time:`
    : opts.reason === "client_no_show" ? `Sorry — ${iv.clientName} couldn't make the ${iv.rn}. They'd like to meet you at one of these times instead:`
    : opts.reason === "reminder" ? `A quick reminder — ${iv.clientName} is waiting for you to pick a time for your ${iv.rn} for <b>${esc(iv.jobTitle)}</b>:`
    : `Good news — <b>${esc(iv.clientName)}</b> would like a ${iv.rn} with you for the <b>${esc(iv.jobTitle)}</b> role. Tap the time that suits you:`
  const body = slots.length
    ? `<p style="margin:0 0 14px">${intro}</p>
       ${slots.map((s, i) => button(link(`?s=${i}`), `${fmtIst(s.start)} IST`)).join("")}
       <p style="margin:6px 0 14px;color:#57534e;font-size:14px">${esc(how(iv) || "Interview")}${iv.r.mode === "video" && iv.r.host !== "own" ? " · Google Meet link comes with the calendar invite" : ""}</p>
       <p style="margin:0 0 6px">${quietLink(link("?a=other"), "None of these work — suggest other times")}</p>
       <p style="margin:0 0 14px">${quietLink(link("?a=no"), "I'm no longer interested")}</p>`
    : `<p style="margin:0 0 14px">Good news — <b>${esc(iv.clientName)}</b> would like a ${iv.rn} with you for the <b>${esc(iv.jobTitle)}</b> role. When are you free in the next few days?</p>
       ${button(link("?a=other"), "Tell us when you're free")}
       <p style="margin:6px 0 14px">${quietLink(link("?a=no"), "I'm no longer interested")}</p>`
  const html = shell(iv.first, `${body}<p style="margin:0;color:#57534e;font-size:13px">Questions? Just reply to this email.</p>`)
  const subj =
    opts.reason === "reschedule" ? `New time needed: your interview with ${iv.clientName}`
    : opts.reason === "reminder" ? `Reminder: pick your interview time with ${iv.clientName}`
    : `Interview with ${iv.clientName} — pick a time`
  const r = await notifyCandidate({ ...iv.ctx, about: `times_${opts.reason || "new"}` }, iv.candidateEmail, subj, html)
  await supabaseAdmin.from("client_interviews").update({
    ...(opts.reason === "reminder" ? { candidate_reminders: (iv.r.candidate_reminders || 0) + 1 } : { candidate_notified_at: new Date().toISOString(), candidate_reminders: 0, candidate_response: null, candidate_responded_at: null, escalated_at: null }),
    candidate_email: iv.candidateEmail,
  }).eq("id", iv.r.id)
  return { sent: r, link: link("") }
}

/** Candidate's confirmation email (time, how to join, tips). */
function candidateConfirmedHtml(iv: Iv, when: string, meetLink: string | null, inviteSent: boolean) {
  const where = meetLink ? null : iv.r.location_or_link
  return shell(iv.first, `
    <p style="margin:0 0 12px">Your ${esc(iv.rn)} with <b>${esc(iv.clientName)}</b> for <b>${esc(iv.jobTitle)}</b> is confirmed.</p>
    <p style="margin:0 0 4px;font-size:18px;font-weight:600">${esc(when)} IST</p>
    <p style="margin:0 0 16px;color:#57534e">${esc([how(iv), where || ""].filter(Boolean).join(" · "))}</p>
    ${meetLink ? `<p style="margin:0 0 16px"><a href="${esc(meetLink)}" style="display:inline-block;background:#1a73e8;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px">Join Google Meet</a><br><span style="font-size:13px;color:#57534e">${esc(meetLink)}</span></p>` : ""}
    <p style="margin:0 0 6px;font-weight:600">A few tips</p>
    <ul style="margin:0 0 16px;padding-left:18px;color:#3f3c37">
      ${meetLink ? "<li>Join 5 minutes early from a laptop or phone with a good connection.</li><li>Sit somewhere quiet with your face clearly visible.</li>" : "<li>Be ready 5 minutes early.</li>"}
      <li>Keep your résumé handy; be ready to talk about your current role, notice period and expected salary.</li>
    </ul>
    <p style="margin:0;color:#57534e;font-size:14px">${inviteSent ? "You'll also get a Google Calendar invite — tap <b>Yes</b> to add it. If you can't make it, tap <b>No</b> and add a note; we'll rearrange. " : "Can't make it? Reply to this email and we'll rearrange. "}</p>`)
}

/** After a time is fixed (by candidate, client or HR): Google invite + emails to client, candidate and HR. */
export async function onConfirmed(iv: Iv, by: "candidate" | "client" | "hr", hrEmail?: string | null) {
  const start: string = iv.r.chosen_slot?.start
  const invite: InviteOutcome = await syncInterviewInvite(iv.r.id, { hrEmail: hrEmail || iv.recruiterEmail })
  const fresh = (await loadIv(iv.r.id)) || iv
  const meetLink = invite.state === "sent" ? invite.meetLink : null
  const when = fmtIst(start)
  const ics = invite.state === "sent" ? undefined : {
    filename: "interview.ics", contentType: "text/calendar; method=PUBLISH",
    content: buildIcs({ uid: iv.r.id, start, durationMin: iv.r.duration_min || 45, title: `Interview: ${iv.name} (${iv.jobTitle})`, description: `${iv.rn} with ${iv.name} for ${iv.jobTitle}.`, location: fresh.r.location_or_link || null, organizerEmail: PORTAL_FROM().replace(/.*</, "").replace(/>.*/, "") }),
  }
  const client = await notifyClient({ ...iv.ctx, about: "confirmed" }, `Interview confirmed: ${iv.name} · ${when} IST`, () => `
    <p style="margin:0 0 12px">${esc(iv.name)} ${by === "candidate" ? "picked" : "is confirmed for"} the ${esc(iv.rn)} for <b>${esc(iv.jobTitle)}</b>:</p>
    <p style="margin:0 0 6px;font-size:18px;font-weight:600">${esc(when)} IST</p>
    <p style="margin:0 0 16px;color:#57534e">${esc(how(iv))}</p>
    ${meetLink ? `<p style="margin:0 0 16px"><a href="${esc(meetLink)}" style="display:inline-block;background:#1a73e8;color:#fff;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:9px">Join Google Meet</a><br><span style="font-size:13px;color:#57534e">${esc(meetLink)}</span></p>` : ""}
    <p style="margin:0 0 16px;color:#57534e">${invite.state === "sent" ? "A Google Calendar invite from GatiHire is in your inbox — tap Yes to add it. If something comes up, tap No or use Reschedule in the portal." : "The calendar invite is attached."}</p>`,
    { label: "Open in the portal", path: iv.portalPath }, ics)
  let candidate = null
  // The candidate's own email: whenever GatiHire runs candidate comms (self-serve or Meet on).
  if (selfServeOn() || meetConfig().ready) {
    candidate = await notifyCandidate({ ...iv.ctx, about: "confirmed" }, iv.candidateEmail, `Confirmed: your interview with ${iv.clientName} · ${when} IST`, candidateConfirmedHtml(iv, when, meetLink, invite.state === "sent"), ics)
  }
  await notifyHr({ ...iv.ctx, about: "confirmed" }, {
    recruiterEmail: iv.recruiterEmail,
    subject: `Confirmed: ${iv.name} × ${iv.clientName} · ${when} IST`,
    lines: [
      `${iv.name}'s ${iv.rn} with ${iv.clientName} (${iv.jobTitle}) is confirmed for ${when} IST — ${by === "candidate" ? "picked by the candidate" : by === "client" ? "picked by the client" : `confirmed by ${hrEmail || "HR"}`}.`,
      meetLink ? `Google Meet: ${meetLink} (on the hr@ calendar).` : invite.state === "failed" ? `Meet invite NOT sent: ${invite.reason}` : "",
    ].filter(Boolean),
    urgent: invite.state === "failed" || client.some((c) => !c.ok) || (candidate ? !candidate.ok : false),
    next: invite.state === "failed" ? "Retry the invite in Client updates." : undefined,
  })
  return { invite, client, candidate }
}

/** Entry point for every event. Returns a short summary for logs/tests. */
export async function handleFlowEvent(id: string, event: FlowEvent, opts: { hrEmail?: string | null } = {}) {
  const iv = await loadIv(id)
  if (!iv) return { ok: false, reason: "Interview not found." }
  const auto = selfServeOn() && !iv.r.automation_paused

  switch (event) {
    case "requested":
    case "client_new_times": {
      const re = event === "client_new_times"
      const rounds = (iv.r.rounds_of_times || 0) + (re ? 1 : 0)
      if (re) { await supabaseAdmin.from("client_interviews").update({ rounds_of_times: rounds }).eq("id", id); iv.r.rounds_of_times = rounds }
      const times = (iv.r.proposed_slots || []).map((s: any) => fmtIst(s.start)).join(" · ")
      let sent = null
      if (auto) sent = await sendCandidateTimes(iv, { reason: re ? (iv.r.reschedule_by === "client" ? "reschedule" : iv.r.reschedule_reason === "client_no_show" ? "client_no_show" : "new") : "new" })
      const failed = auto && sent && !sent.sent?.ok
      const hard = rounds >= 3
      if (failed || hard) await supabaseAdmin.from("client_interviews").update({ escalated_at: new Date().toISOString() }).eq("id", id)
      await notifyHr({ ...iv.ctx, about: event }, {
        recruiterEmail: iv.recruiterEmail,
        subject: `${iv.clientName} ${re ? "sent new times for" : "wants an interview with"} ${iv.name}`,
        lines: [
          `${iv.clientName} ${re ? "sent new interview times for" : "requested a " + iv.rn + " with"} ${iv.name} — ${iv.jobTitle}.`,
          times ? `Times (IST): ${times}` : "The client asked the candidate for their times.",
          auto ? (failed ? `We could NOT email the candidate: ${sent?.sent?.reason}.` : `We've emailed ${iv.first} to pick a time — nothing for you to do unless they don't respond.`) : "Automatic scheduling is off — confirm a time with the candidate in Client updates.",
          hard ? `This is round ${rounds} of new times — scheduling is getting stuck.` : "",
        ].filter(Boolean),
        urgent: !!failed || hard || !auto,
        next: failed ? "Fix the candidate's email or send them the link on WhatsApp (Copy link in Client updates)." : hard ? "Call both sides and fix a time." : undefined,
      })
      return { ok: true }
    }

    case "candidate_picked":
    case "client_picked":
      if (iv.r.status !== "confirmed") return { ok: false, reason: "Not confirmed." }
      await onConfirmed(iv, event === "candidate_picked" ? "candidate" : "client")
      return { ok: true }

    case "candidate_suggested": {
      const times: string[] = (iv.r.offered_slots || []).map((s: any) => fmtIst(s.start))
      await notifyClient({ ...iv.ctx, about: event }, `${iv.first} suggested other times — ${iv.jobTitle}`, () => `
        <p style="margin:0 0 10px">${esc(iv.name)} can't make your times for the ${esc(iv.rn)}, but is free at:</p>
        <ul style="margin:0 0 12px;padding-left:18px">${times.map((t) => `<li>${esc(t)} IST</li>`).join("")}</ul>
        ${iv.r.candidate_note ? `<p style="margin:0 0 12px;color:#57534e">“${esc(iv.r.candidate_note)}”</p>` : ""}
        <p style="margin:0 0 16px;color:#57534e">Pick one in the portal and everyone gets the calendar invite — or send different times.</p>`,
        { label: "Pick a time", path: iv.portalPath })
      await notifyHr({ ...iv.ctx, about: event }, { recruiterEmail: iv.recruiterEmail, subject: `${iv.name} suggested other times to ${iv.clientName}`, lines: [`${iv.name} can't do ${iv.clientName}'s times and suggested: ${times.join(" · ")} (IST).`, iv.r.candidate_note ? `Note: “${iv.r.candidate_note}”` : "", "The client has been asked to pick one."].filter(Boolean) })
      return { ok: true }
    }

    case "candidate_cant": {
      if (iv.r.calendar_event_id) await syncInterviewInvite(id)
      await notifyClient({ ...iv.ctx, about: event }, `${iv.first} needs other interview times — ${iv.jobTitle}`, () => `
        <p style="margin:0 0 12px">${esc(iv.name)} can't make ${iv.r.chosen_slot ? "the agreed time" : "the times you suggested"} for the ${esc(iv.rn)}.</p>
        ${iv.r.reschedule_reason ? `<p style="margin:0 0 12px;color:#57534e">“${esc(iv.r.reschedule_reason)}”</p>` : ""}
        <p style="margin:0 0 16px">Please send a few new times — it takes a minute.</p>`,
        { label: "Choose new times", path: iv.portalPath })
      await notifyHr({ ...iv.ctx, about: event }, { recruiterEmail: iv.recruiterEmail, subject: `${iv.name} can't make the interview with ${iv.clientName}`, lines: [`${iv.name} can't make the ${iv.rn} with ${iv.clientName} (${iv.jobTitle}).`, iv.r.reschedule_reason ? `Reason: “${iv.r.reschedule_reason}”` : "", "The client has been asked for new times."].filter(Boolean) })
      return { ok: true }
    }

    case "candidate_not_interested":
      await notifyHr({ ...iv.ctx, about: event }, {
        recruiterEmail: iv.recruiterEmail, urgent: true,
        subject: `${iv.name} says they're no longer interested (${iv.clientName})`,
        lines: [`${iv.name} clicked “I'm no longer interested” for the ${iv.rn} with ${iv.clientName} — ${iv.jobTitle}.`, iv.r.candidate_note ? `Reason: “${iv.r.candidate_note}”` : "No reason given.", `The client sees “GatiHire is checking with ${iv.first}”.`],
        next: `Call ${iv.first}. Then in Client updates either Pull back (client sees “no longer available”) or Resume (we re-send the times).`,
      })
      return { ok: true }

    case "cancelled": {
      const wasBooked = !!iv.r.calendar_event_id || !!iv.r.candidate_notified_at
      await syncInterviewInvite(id)
      if (auto && wasBooked) {
        await notifyCandidate({ ...iv.ctx, about: event }, iv.candidateEmail, `Update on your interview with ${iv.clientName}`,
          shell(iv.first, `<p style="margin:0 0 12px">${esc(iv.clientName)} has cancelled the ${esc(iv.rn)} for <b>${esc(iv.jobTitle)}</b>${iv.r.chosen_slot?.start ? ` on ${esc(fmtIst(iv.r.chosen_slot.start))}` : ""}. Sorry for the change — we'll keep you posted on this and other roles.</p><p style="margin:0;color:#57534e;font-size:14px">Questions? Just reply to this email.</p>`))
      }
      await notifyHr({ ...iv.ctx, about: event }, { recruiterEmail: iv.recruiterEmail, subject: `${iv.clientName} cancelled ${iv.name}'s interview`, lines: [`${iv.clientName} moved ${iv.name} out of interviews (${iv.jobTitle}); the interview is cancelled${wasBooked && auto ? " and the candidate was told" : ""}.`] })
      return { ok: true }
    }

    case "restored":
      await syncInterviewInvite(id)
      return { ok: true }
  }
  return { ok: false, reason: "Unknown event." }
}

/** Client portal deep link for emails. */
export const portalUrl = (path: string) => `${EMPLOYER_URL}${path}`
export { meetConfig }
