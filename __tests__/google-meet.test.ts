import { test } from "node:test"
import assert from "node:assert/strict"
import { eventIdFor, guestList, meetNotReadyReason } from "../lib/google-calendar"

test("event id is stable per interview and valid for Google (base32hex, 5–1024)", () => {
  const a = eventIdFor("6f1c2e9a-0000-4000-8000-000000000001")
  assert.equal(a, eventIdFor("6f1c2e9a-0000-4000-8000-000000000001"))
  assert.notEqual(a, eventIdFor("6f1c2e9a-0000-4000-8000-000000000002"))
  assert.match(a, /^[a-v0-9]{5,1024}$/)
})

test("guest list: lower-cased, de-duplicated, invalid dropped, first wins", () => {
  const g = guestList([
    { email: "Ravi@Example.com", name: "Ravi" },
    { email: "hr@client.in", name: "HR" },
    { email: "ravi@example.com", name: "dupe" },
    { email: "not-an-email" },
    { email: null },
    { email: "owner@truckinzy.com", optional: true },
  ])
  assert.deepEqual(g.map((x) => x.email), ["ravi@example.com", "hr@client.in", "owner@truckinzy.com"])
  assert.equal(g[0].name, "Ravi")
  assert.equal(g[2].optional, true)
})

test("Meet stays off until switched on and configured, with a reason", () => {
  const keep = { ...process.env }
  delete process.env.MEET_ENABLED
  assert.match(meetNotReadyReason() || "", /switched off/)
  process.env.MEET_ENABLED = "true"
  process.env.INTERVIEW_ORGANIZER = ""
  assert.match(meetNotReadyReason() || "", /INTERVIEW_ORGANIZER/)
  process.env.INTERVIEW_ORGANIZER = "interviews@truckinzy.com"
  process.env.GOOGLE_CALENDAR_SA_EMAIL = "sa@x.iam.gserviceaccount.com"
  process.env.GOOGLE_CALENDAR_SA_KEY = "k"
  assert.equal(meetNotReadyReason(), null)
  process.env = keep
})
