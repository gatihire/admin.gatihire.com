/**
 * Every interview email, in one place, on the GatiHire email kit.
 * Builders are pure (no I/O) so they're easy to test and preview.
 *
 * Copy rules: short, plain, one idea per line, the button says what happens.
 */
import { b, bullets, choices, details, esc, items, layout, link, meet, note, p } from "@/lib/email-kit"

export type Email = { subject: string; html: string }
const ist = (s: string) => `${s} IST`

// ── candidate ────────────────────────────────────────────────────────────────

export type TimesReason = "new" | "reschedule" | "client_no_show" | "retry" | "reminder"

export function candidateTimesEmail(i: {
  first: string; clientName: string; jobTitle: string; rn: string; how: string; gatiMeet: boolean
  slots: { href: string; label: string }[]; otherHref: string; noHref: string; reason: TimesReason
}): Email {
  const title =
    i.reason === "reschedule" ? "Please choose a new interview time"
    : i.reason === "client_no_show" ? "Let's find a new interview time"
    : i.reason === "reminder" ? "Reminder: choose your interview time"
    : `${i.clientName} would like to interview you`
  const lead =
    i.reason === "reschedule" ? `${b(i.clientName)} needs to move your ${esc(i.rn)} for ${b(i.jobTitle)}.`
    : i.reason === "client_no_show" ? `${b(i.clientName)} couldn't make the ${esc(i.rn)}. Sorry about that. Here are new times.`
    : i.reason === "reminder" ? `${b(i.clientName)} is waiting for you to choose a time for your ${esc(i.rn)} for ${b(i.jobTitle)}.`
    : `Good news. ${b(i.clientName)} would like a ${esc(i.rn)} with you for ${b(i.jobTitle)}.`
  const body = i.slots.length
    ? p(lead) + p("Tap the time that suits you:", { tight: true }) +
      choices(i.slots.map((s) => ({ href: s.href, label: ist(s.label) }))) +
      p(esc([i.how, i.gatiMeet ? "Google Meet link comes with the invite" : ""].filter(Boolean).join(" · ")), { muted: true, small: true }) +
      p(`${link(i.otherHref, "None of these work")} &nbsp;·&nbsp; ${link(i.noHref, "I'm no longer interested")}`, { small: true })
    : p(lead) + p("When are you free over the next few days?") + choices([{ href: i.otherHref, label: "Share my free times" }]) +
      p(link(i.noHref, "I'm no longer interested"), { small: true })
  return {
    subject:
      i.reason === "reschedule" ? `New time needed: interview with ${i.clientName}`
      : i.reason === "reminder" ? `Reminder: choose your interview time with ${i.clientName}`
      : `Interview with ${i.clientName}: choose a time`,
    html: layout({ preheader: `${i.clientName} · ${i.jobTitle}`, title, greeting: i.first, body, footer: "Questions? Reply to this email." }),
  }
}

export function candidateConfirmedEmail(i: {
  first: string; clientName: string; jobTitle: string; rn: string; when: string; how: string; interviewer: string | null
  where: string | null; meetLink: string | null; inviteSent: boolean
}): Email {
  const body =
    p(`Your ${esc(i.rn)} with ${b(i.clientName)} is confirmed.`) +
    details([["When", ist(i.when)], ["Role", i.jobTitle], ["Format", i.how], ["With", i.interviewer], ["Where", i.where]]) +
    (i.meetLink ? meet(i.meetLink) : "") +
    p("Before you join", { tight: true }) +
    bullets([
      i.meetLink ? "Join 5 minutes early from a quiet place with good internet." : "Be ready 5 minutes early.",
      "Keep your CV handy. Be ready to talk about your current role, notice period and expected salary.",
    ]) +
    p(i.inviteSent ? "A Google Calendar invite is on its way. Tap Yes to add it. If you can't make it, tap No and add a note." : "Can't make it? Reply to this email and we'll rearrange.", { muted: true, small: true })
  return {
    subject: `Confirmed: interview with ${i.clientName} · ${ist(i.when)}`,
    html: layout({ preheader: `${ist(i.when)} · ${i.jobTitle}`, title: "Your interview is confirmed", greeting: i.first, body }),
  }
}

export function candidateMovingEmail(i: { first: string; clientName: string; rn: string; was: string | null }): Email {
  return {
    subject: `Your interview with ${i.clientName} is moving`,
    html: layout({
      title: "Your interview is moving", greeting: i.first,
      body: p(`${b(i.clientName)} can't make the ${esc(i.rn)}${i.was ? ` on ${esc(ist(i.was))}` : ""}.`) + p("They'll send new times shortly and we'll email you to choose one. Sorry for the change."),
    }),
  }
}

export function candidateCancelledEmail(i: { first: string; clientName: string; jobTitle: string; rn: string; when: string | null }): Email {
  return {
    subject: `Update on your interview with ${i.clientName}`,
    html: layout({
      title: "Interview cancelled", greeting: i.first, footer: "Questions? Reply to this email.",
      body: p(`${b(i.clientName)} has cancelled the ${esc(i.rn)} for ${b(i.jobTitle)}${i.when ? ` on ${esc(ist(i.when))}` : ""}.`) + p("Sorry for the change. We'll keep you posted on this and other roles."),
    }),
  }
}

export function candidateTomorrowEmail(i: { first: string; clientName: string; jobTitle: string; when: string; interviewer: string | null; meetLink: string | null; where: string | null }): Email {
  return {
    subject: `Tomorrow: interview with ${i.clientName} · ${ist(i.when)}`,
    html: layout({
      title: "Your interview is tomorrow", greeting: i.first, preheader: `${ist(i.when)} · ${i.clientName}`,
      body: details([["When", ist(i.when)], ["Company", i.clientName], ["Role", i.jobTitle], ["With", i.interviewer], ["Where", i.meetLink ? null : i.where]]) +
        (i.meetLink ? meet(i.meetLink) + p("Join 5 minutes early from a quiet place.", { muted: true, small: true }) : "") +
        p("Can't make it? Reply to this email today so we can rearrange.", { muted: true, small: true }),
    }),
  }
}

// ── client (one email per portal contact; `href` is their sign-in deep link) ──

type ToClient = { first: string; href: string }

export function clientConfirmedEmail(i: ToClient & {
  name: string; jobTitle: string; rn: string; when: string; how: string; interviewer: string | null; where: string | null
  meetLink: string | null; inviteSent: boolean; by: "candidate" | "client" | "hr"; retry?: boolean
}): Email {
  const lead = i.retry ? `Here is the Google Meet link for the ${esc(i.rn)} with ${b(i.name)}.`
    : i.by === "candidate" ? `${b(i.name)} picked a time for the ${esc(i.rn)}.`
    : `The ${esc(i.rn)} with ${b(i.name)} is confirmed.`
  return {
    subject: i.retry ? `Google Meet link: ${i.name} · ${ist(i.when)}` : `Interview confirmed: ${i.name} · ${ist(i.when)}`,
    html: layout({
      title: i.retry ? "Your Google Meet link" : "Interview confirmed", greeting: i.first, preheader: `${ist(i.when)} · ${i.jobTitle}`,
      body: p(lead) + details([["When", ist(i.when)], ["Candidate", i.name], ["Role", i.jobTitle], ["Format", i.how], ["With", i.interviewer], ["Where", i.meetLink ? null : i.where]]) +
        (i.meetLink ? meet(i.meetLink) : "") +
        p(i.inviteSent ? "A Google Calendar invite is in your inbox. Tap Yes to add it." : "The calendar invite is attached.", { muted: true, small: true }),
      cta: { href: i.href, label: "Open in portal", variant: "outline" },
    }),
  }
}

export function clientSuggestedEmail(i: ToClient & { name: string; jobTitle: string; rn: string; times: string[]; note: string | null }): Email {
  return {
    subject: `${i.name} suggested other times · ${i.jobTitle}`,
    html: layout({
      title: `${i.name} suggested other times`, greeting: i.first,
      body: p(`${b(i.name)} can't make your times for the ${esc(i.rn)} but is free at:`) +
        items(i.times.map((t) => ({ title: ist(t) }))) + (i.note ? note(i.note, i.name) : "") +
        p("Pick one and everyone gets the calendar invite.", { muted: true }),
      cta: { href: i.href, label: "Pick a time" },
    }),
  }
}

export function clientNeedsTimesEmail(i: ToClient & { name: string; jobTitle: string; rn: string; reason: string | null; afterConfirm: boolean }): Email {
  return {
    subject: `${i.name} needs other interview times · ${i.jobTitle}`,
    html: layout({
      title: "New interview times needed", greeting: i.first,
      body: p(`${b(i.name)} can't make ${i.afterConfirm ? "the agreed time" : "the times you suggested"} for the ${esc(i.rn)}.`) +
        (i.reason ? note(i.reason, i.name) : "") + p("Please send a few new times."),
      cta: { href: i.href, label: "Choose new times" },
    }),
  }
}

export function clientDeclinedEmail(i: ToClient & { name: string; rn: string; was: string | null }): Email {
  return {
    subject: `Pick a new time for ${i.name}'s interview`,
    html: layout({
      title: "Pick a new interview time", greeting: i.first,
      body: p(`You declined the ${esc(i.rn)} with ${b(i.name)}${i.was ? ` on ${esc(ist(i.was))}` : ""}.`) + p(`Send a few new times and we'll pass them to ${esc(i.name.split(" ")[0])} straight away.`),
      cta: { href: i.href, label: "Choose new times" },
    }),
  }
}

export function clientTimesExpiredEmail(i: ToClient & { name: string; times: string[] }): Email {
  return {
    subject: `Send new times for ${i.name}'s interview`,
    html: layout({
      title: "Your interview times have passed", greeting: i.first,
      body: p(`${b(i.name)} didn't confirm before these times passed:`) + items(i.times.map((t) => ({ title: ist(t) }))) +
        p(`Please send a few new times. We're following up with ${esc(i.name.split(" ")[0])} too.`),
      cta: { href: i.href, label: "Choose new times" },
    }),
  }
}

export function clientTomorrowEmail(i: ToClient & { name: string; jobTitle: string; rn: string; when: string; interviewer: string | null; meetLink: string | null; where: string | null }): Email {
  return {
    subject: `Tomorrow: interview with ${i.name} · ${ist(i.when)}`,
    html: layout({
      title: "Interview tomorrow", greeting: i.first, preheader: `${ist(i.when)} · ${i.jobTitle}`,
      body: details([["When", ist(i.when)], ["Candidate", i.name], ["Role", i.jobTitle], ["Round", i.rn], ["With", i.interviewer], ["Where", i.meetLink ? null : i.where]]) + (i.meetLink ? meet(i.meetLink) : ""),
      cta: { href: i.href, label: "Open profile", variant: "outline" },
    }),
  }
}

export function clientFeedbackEmail(i: ToClient & { name: string; jobTitle: string; when: string }): Email {
  return {
    subject: `How did ${i.name}'s interview go?`,
    html: layout({
      title: `How did it go with ${i.name}?`, greeting: i.first,
      body: p(`You interviewed ${b(i.name)} for ${b(i.jobTitle)} on ${esc(ist(i.when))}.`) + p("Tell us the outcome: next round, offer or not selected."),
      cta: { href: i.href, label: "Give feedback" },
    }),
  }
}

export function clientOfferedTimesEmail(i: ToClient & { name: string; jobTitle: string; rn: string; times: string[] }): Email {
  return {
    subject: `Pick a time for ${i.name}'s interview · ${i.jobTitle}`,
    html: layout({
      title: `${i.name} is available`, greeting: i.first,
      body: p(`${b(i.name)} can do the ${esc(i.rn)} at:`) + items(i.times.map((t) => ({ title: ist(t) }))) +
        p("Pick one and everyone gets the calendar invite.", { muted: true }),
      cta: { href: i.href, label: "Pick a time" },
    }),
  }
}
