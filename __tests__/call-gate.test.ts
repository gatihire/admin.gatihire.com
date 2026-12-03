import { test } from "node:test"
import assert from "node:assert/strict"
import { decideDial, dedupeDials, DIAL_POLICY, type DialRecord } from "../lib/call-gate-policy"

const NOW = new Date("2026-12-03T14:30:00Z")
const ago = (min: number, extra: Partial<DialRecord> = {}): DialRecord => ({
  at: new Date(NOW.getTime() - min * 60 * 1000),
  ...extra,
})

test("first call to a number is allowed for every actor", () => {
  for (const actor of ["system", "hr", "candidate"] as const) {
    assert.equal(decideDial(actor, [], NOW).allow, true)
  }
})

test("3 Dec replay: nine automatic dials in an hour become two, an hour apart", () => {
  // Real dial times for +919711310042 (UTC): 13:19 13:20 13:28 13:34 13:36 13:44 14:12 14:15 14:19
  const times = ["13:19", "13:20", "13:28", "13:34", "13:36", "13:44", "14:12", "14:15", "14:19"]
  const history: DialRecord[] = []
  let allowed = 0
  for (const t of times) {
    const at = new Date(`2026-12-03T${t}:00Z`)
    const d = decideDial("system", history, at)
    if (d.allow) {
      allowed++
      history.push({ at })
    }
  }
  // 13:19 passes; everything until 14:19 is held by the 60-minute cooldown.
  assert.equal(allowed, 2)
})

test("a live call on any row blocks every actor, HR included", () => {
  const d = decideDial("hr", [ago(2, { live: true })], NOW)
  assert.equal(d.allow, false)
  assert.equal(!d.allow && d.reason, "already_on_call")
})

test("a 'live' status that never resolved stops blocking after the stale window", () => {
  const d = decideDial("hr", [ago(DIAL_POLICY.liveStaleMinutes + 5, { live: true })], NOW)
  assert.equal(d.allow, true)
})

test("collision window applies to humans too (double click, two tabs)", () => {
  const d = decideDial("hr", [ago(1)], NOW)
  assert.equal(!d.allow && d.reason, "collision")
  assert.equal(decideDial("hr", [ago(DIAL_POLICY.collisionMinutes + 1)], NOW).allow, true)
})

test("automatic dials wait out the cooldown; HR and candidate do not", () => {
  const history = [ago(20)]
  const sys = decideDial("system", history, NOW)
  assert.equal(!sys.allow && sys.reason, "cooldown")
  assert.ok(!sys.allow && sys.retryAfter && sys.retryAfter.getTime() === NOW.getTime() + 40 * 60 * 1000)
  assert.equal(decideDial("hr", history, NOW).allow, true)
  assert.equal(decideDial("candidate", history, NOW).allow, true)
})

test("automatic daily cap hands the person to a recruiter (no retry time)", () => {
  const history = [ago(70), ago(200), ago(400)]
  const d = decideDial("system", history, NOW)
  assert.equal(!d.allow && d.reason, "daily_cap")
  assert.equal(!d.allow && d.retryAfter, null)
  assert.equal(decideDial("hr", history, NOW).allow, true)
})

test("hard daily cap stops everyone", () => {
  const history = [ago(10), ago(30), ago(60), ago(90), ago(120), ago(150)]
  const d = decideDial("hr", history, NOW)
  assert.equal(!d.allow && d.reason, "daily_cap")
})

test("dials older than 24 h do not count", () => {
  const history = [ago(25 * 60), ago(26 * 60), ago(27 * 60)]
  assert.equal(decideDial("system", history, NOW).allow, true)
})

test("one dial seen by ledger, row and activity log counts once", () => {
  const at = new Date(NOW.getTime() - 30 * 60 * 1000)
  const merged = dedupeDials([
    { at, actor: "system", participantId: "p1" },
    { at: new Date(at.getTime() + 2000), participantId: "p1", live: false },
    { at: new Date(at.getTime() + 1000), participantId: "p1" },
  ])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].actor, "system")
})

test("dials on different rows minutes apart stay separate", () => {
  const merged = dedupeDials([
    { at: new Date("2026-12-03T13:19:00Z"), participantId: "a" },
    { at: new Date("2026-12-03T13:20:00Z"), participantId: "b" },
  ])
  assert.equal(merged.length, 2)
})

test("a candidate asking to be called is not refused by the daily cap", () => {
  const history = [ago(10), ago(30), ago(60), ago(90), ago(120), ago(150)]
  assert.equal(decideDial("candidate", history, NOW).allow, true)
})
