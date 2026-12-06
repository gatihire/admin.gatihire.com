import { test } from "node:test"
import assert from "node:assert/strict"
import { isAwakeIST, nextNudge } from "../lib/interview-nudge-rules"
import { readAttendees } from "../lib/rsvp-rules"

const H = 3600_000
// 2026-12-07 12:00 IST = 06:30 UTC
const NOON_IST = Date.parse("2026-12-07T06:30:00Z")
const NIGHT_IST = Date.parse("2026-12-07T17:30:00Z") // 23:00 IST

test("quiet hours: email candidates 8 am–9 pm IST only", () => {
  assert.equal(isAwakeIST(NOON_IST), true)
  assert.equal(isAwakeIST(NIGHT_IST), false)
})

test("nudges: +6 h reminder, +20 h reminder, +24 h escalate, expire when times pass", () => {
  const future = [NOON_IST + 48 * H]
  assert.equal(nextNudge({ notifiedAt: NOON_IST - 2 * H, reminders: 0, escalated: false, slots: future, now: NOON_IST }), null)
  assert.equal(nextNudge({ notifiedAt: NOON_IST - 6 * H, reminders: 0, escalated: false, slots: future, now: NOON_IST }), "remind")
  assert.equal(nextNudge({ notifiedAt: NOON_IST - 10 * H, reminders: 1, escalated: false, slots: future, now: NOON_IST }), null)
  assert.equal(nextNudge({ notifiedAt: NOON_IST - 20 * H, reminders: 1, escalated: false, slots: future, now: NOON_IST }), "remind")
  assert.equal(nextNudge({ notifiedAt: NOON_IST - 25 * H, reminders: 2, escalated: false, slots: future, now: NOON_IST }), "escalate")
  assert.equal(nextNudge({ notifiedAt: NOON_IST - 25 * H, reminders: 2, escalated: true, slots: future, now: NOON_IST }), null)
  assert.equal(nextNudge({ notifiedAt: NOON_IST - 7 * H, reminders: 0, escalated: false, slots: future, now: NIGHT_IST }), null, "no reminders at night")
  assert.equal(nextNudge({ notifiedAt: NOON_IST - 2 * H, reminders: 0, escalated: false, slots: [NOON_IST + 30 * 60_000], now: NOON_IST }), "expire")
})

test("RSVP: candidate decline with note; client declined only when every contact declines", () => {
  const ev = { attendees: [
    { email: "Ravi@Example.com", responseStatus: "declined", comment: "Travelling" },
    { email: "a@client.in", responseStatus: "declined" },
    { email: "b@client.in", responseStatus: "needsAction" },
    { email: "hr@truckinzy.com", responseStatus: "accepted", organizer: true },
  ] }
  const r = readAttendees(ev, "ravi@example.com", ["a@client.in", "b@client.in"])
  assert.equal(r.candidate, "declined")
  assert.equal(r.candidateNote, "Travelling")
  assert.equal(r.client, "needsAction")
  const all = readAttendees({ attendees: [{ email: "a@client.in", responseStatus: "declined", comment: "Board meeting" }] }, null, ["a@client.in"])
  assert.equal(all.client, "declined")
  assert.equal(all.clientNote, "Board meeting")
  assert.equal(readAttendees({ attendees: [{ email: "a@client.in", responseStatus: "accepted" }] }, null, ["a@client.in"]).client, "accepted")
})
