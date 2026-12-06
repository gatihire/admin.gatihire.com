import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { layout, textOf, details, esc } from "../lib/email-kit"
import * as E from "../lib/interview-emails"

const EVIL = `Ravi <script>alert(1)</script> & "Co"`
const base = { first: EVIL, href: "https://employer.gatihire.com/login?email=a%40b.co", name: EVIL, jobTitle: EVIL, rn: "first interview" }

/** Every template with hostile input. */
function all() {
  return {
    times: E.candidateTimesEmail({ first: EVIL, clientName: EVIL, jobTitle: EVIL, rn: "interview", how: "Video call", gatiMeet: true, slots: [{ href: "https://t/1", label: "Wed, 9 Dec, 11:00 am" }], otherHref: "https://t/o", noHref: "https://t/n", reason: "new" }),
    timesNone: E.candidateTimesEmail({ first: "Ravi", clientName: "Acme", jobTitle: "Driver", rn: "interview", how: "", gatiMeet: false, slots: [], otherHref: "https://t/o", noHref: "https://t/n", reason: "reminder" }),
    candConfirmed: E.candidateConfirmedEmail({ first: EVIL, clientName: EVIL, jobTitle: EVIL, rn: "interview", when: "Wed, 9 Dec, 11:00 am", how: "Video call", interviewer: EVIL, where: null, meetLink: "https://meet.google.com/abc-defg-hij", inviteSent: true }),
    moving: E.candidateMovingEmail({ first: EVIL, clientName: EVIL, rn: "interview", was: "Wed" }),
    cancelled: E.candidateCancelledEmail({ first: EVIL, clientName: EVIL, jobTitle: EVIL, rn: "interview", when: null }),
    candTomorrow: E.candidateTomorrowEmail({ first: EVIL, clientName: EVIL, jobTitle: EVIL, when: "Wed", interviewer: null, meetLink: null, where: EVIL }),
    clientConfirmed: E.clientConfirmedEmail({ ...base, when: "Wed", how: "Video call", interviewer: null, where: null, meetLink: "https://meet.google.com/abc-defg-hij", inviteSent: true, by: "candidate" }),
    suggested: E.clientSuggestedEmail({ ...base, times: ["Wed"], note: EVIL }),
    needs: E.clientNeedsTimesEmail({ ...base, reason: EVIL, afterConfirm: false }),
    declined: E.clientDeclinedEmail({ ...base, was: "Wed" }),
    expired: E.clientTimesExpiredEmail({ ...base, times: ["Wed"] }),
    tomorrow: E.clientTomorrowEmail({ ...base, when: "Wed", interviewer: EVIL, meetLink: null, where: EVIL }),
    feedback: E.clientFeedbackEmail({ ...base, when: "Wed" }),
    offered: E.clientOfferedTimesEmail({ ...base, times: ["Wed"] }),
  }
}

test("every template escapes people's text and has a subject", () => {
  for (const [k, e] of Object.entries(all())) {
    assert.ok(e.subject.length > 5, k)
    assert.ok(!e.html.includes("<script>"), `${k} leaks raw HTML`)
    assert.ok(e.html.includes("gatihire-email-white.png"), `${k} has no logo`)
  }
})

test("client-facing copy avoids filler and dash asides", () => {
  const banned = [/no password needed/i, /just reply/i, /don't worry/i, /it takes a minute/i, / — /]
  for (const [k, e] of Object.entries(all())) {
    const text = textOf(e.html) + " " + e.subject
    for (const b of banned) assert.ok(!b.test(text), `${k}: "${text.match(b)?.[0]}"`)
  }
})

test("plain-text twin keeps links and drops markup", () => {
  const t = textOf(E.clientConfirmedEmail({ ...base, first: "Ravi", jobTitle: "Driver", name: "Ravi", when: "Wed", how: "Video", interviewer: null, where: null, meetLink: "https://meet.google.com/abc-defg-hij", inviteSent: false, by: "hr" }).html)
  assert.ok(t.includes("Join Google Meet: https://meet.google.com/abc-defg-hij"))
  assert.ok(!/<[a-z]/i.test(t))
})

test("details skips empty rows and escapes", () => {
  const h = details([["When", "Wed"], ["Where", null], ["With", "<b>x</b>"]])
  assert.ok(!h.includes("Where"))
  assert.ok(h.includes(esc("<b>x</b>")))
  assert.ok(layout({ title: "T", body: "" }).startsWith("<!doctype html>"))
})

test("kit is identical in admin and employer (when both repos are checked out)", () => {
  const mine = readFileSync(join(__dirname, "../lib/email-kit.ts"), "utf8")
  let theirs: string
  try { theirs = readFileSync(join(__dirname, "../../employer.gatihire.com/lib/email-kit.ts"), "utf8") } catch { return }
  assert.equal(mine, theirs)
})
