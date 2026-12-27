import { test, beforeEach, mock } from "node:test"
import assert from "node:assert/strict"

// Real modules, fake network: every Supabase, WhatsApp, queue and Bolna request
// is answered here, so nothing can reach a real person.
Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: "https://db.test", SUPABASE_URL: "https://db.test",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "k", SUPABASE_SERVICE_ROLE_KEY: "k",
  BOLNA_API_KEY: "k", BOLNA_AGENT_ID: "live", QSTASH_TOKEN: "k", PHONE_SCREENING_WEBHOOK_BASE: "https://app.test",
  WHATSAPP_PHONE_NUMBER_ID: "1", WHATSAPP_ACCESS_TOKEN: "k", CX_V2: "on",
})
for (const k of ["CX_V2_JOBS", "CX_V2_DISABLE", "BOLNA_AGENT_ID_CANARY", "CALL_ALERT_TO", "CX_TEMPLATES", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]) delete process.env[k]

type Req = { method: string; url: string; body: any }
let reqs: Req[] = []
let row: any
let suppressed: string | null = null
let tableMissing = false
let dbDown = false

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = decodeURIComponent(String(input?.url || input))
  const method = String(init.method || input?.method || "GET").toUpperCase()
  let body: any = null
  try { body = init.body ? JSON.parse(String(init.body)) : null } catch { body = init.body }
  reqs.push({ method, url, body })
  if (url.includes("contact_suppressions")) {
    if (dbDown) return json({ message: "down", code: "500" }, 400)
    if (tableMissing) return json({ message: "missing", code: "PGRST205" }, 404)
    if (method === "GET") return json(suppressed ? [{ reason: suppressed }] : [])
    return json([], 201)
  }
  if (url.includes("phone_screening_participants")) {
    if (method === "PATCH") {
      const claiming = url.includes("recoveredExecutionId")
      const already = row.screening_context?.recoveredExecutionId
      if (claiming && already && url.includes(`neq.${already}`)) return json([])
      Object.assign(row, body)
      return json([{ id: row.id }])
    }
    const single = String(new Headers(init.headers).get("accept") || "").includes("vnd.pgrst.object")
    // The review lookup: all rows of one person.
    if (url.includes(`candidate_id=eq.${row.candidate_id}`) && url.includes("limit=20")) return json([row])
    // Any filter this fake does not model (siblings, screened rows) finds nobody.
    if (!url.includes(`id=eq.${row.id}`) || url.includes(`id=neq.`)) return json([])
    return json(single ? row : [row])
  }
  if (url.includes("db.test")) return json([])
  if (url.includes("graph.facebook.com")) return json({ messages: [{ id: "wamid.1" }] })
  if (url.includes("api.bolna.ai")) return json({ execution_id: "ex-new" })
  return json({ messageId: "q1" })
}) as any

const NOW = new Date("2026-12-26T09:30:00Z")
// These calls happen "now", whatever day the tests run on.
mock.timers.enable({ apis: ["Date"], now: NOW })
beforeEach(() => {
  reqs = []; suppressed = null; tableMissing = false; dbDown = false
  process.env.CX_V2 = "on"
  delete process.env.BOLNA_AGENT_ID_CANARY
  delete process.env.CX_TEMPLATES
  row = {
    id: "p1", status: "failed", job_id: "j1", candidate_id: "c1", call_attempts: 1, verdict_json: { score: 0 }, screening_context: { keep: "me" },
    whatsapp_reply_at: "2026-12-26T08:00:00Z", whatsapp_history: [],
    candidates: { id: "c1", name: "Ravi Kumar", phone: "+919876543210" }, jobs: { id: "j1", title: "Fleet Manager", client_name: "ABC", status: "open" },
  }
})
const ex = (id: string, ...user: string[]): any => ({
  id, status: "completed", conversation_duration: 25, agent_id: "live", telephony_data: { hangup_reason: "Call recipient hungup" },
  transcript: ["assistant: Hi Ravi. Good time to talk?", ...user.flatMap((u) => [`user: ${u}`, "assistant: Okay."])].join("\n"),
})
const wa = () => reqs.filter((r) => r.url.includes("graph.facebook.com"))
const queued = () => reqs.filter((r) => /qstash/i.test(r.url))
const recover = async (execution: any, classification = "not_screened", extra: any = {}) =>
  (await import("../lib/call-recovery")).recoverAfterCall({ participantId: "p1", execution, classification, now: NOW, ...extra })

test("'call me at 6 pm' books the call, says so on WhatsApp, and keeps other context", async () => {
  assert.equal(await recover(ex("e1", "I am busy, call me at 6 pm")), true)
  assert.equal(row.status, "call_scheduled")
  assert.equal(row.scheduled_call_at, "2026-12-26T12:30:00.000Z")
  assert.equal(row.booking_source, "candidate_requested")
  assert.equal(row.needs_manual_followup, false)
  assert.equal(row.screening_context.keep, "me")
  assert.equal(row.verdict_json._call_signals.ending, "callback")
  assert.match(JSON.stringify(wa()[0].body), /We'll call you today, 6:00 pm about the Fleet Manager role/)
  assert.ok(queued().length >= 1)
})
test("the same finished call handled twice acts once", async () => {
  await recover(ex("e2", "call me at 6 pm"))
  const sent = wa().length
  assert.equal(await recover(ex("e2", "call me at 6 pm")), true)
  assert.equal(wa().length, sent)
})
test("'do not call again' is recorded, nothing is queued", async () => {
  await recover(ex("e3", "Not interested. Do not call me again"))
  const saved = reqs.find((r) => r.url.includes("contact_suppressions") && r.method === "POST")
  assert.equal(saved?.body.phone_e164, "+919876543210")
  assert.equal(saved?.body.reason, "opted_out")
  assert.equal(row.status, "not_interested")
  assert.equal(row.next_retry_at, null)
  assert.equal(queued().length, 0)
})
test("voicemail with a closed WhatsApp window uses the approved template and one retry", async () => {
  row.whatsapp_reply_at = null
  await recover(ex("e4"), "voicemail")
  assert.equal(wa()[0].body.template.name, "missed_call_reschedule")
  assert.equal(row.status, "failed")
  assert.equal(row.next_retry_at, "2026-12-26T11:30:00.000Z")
  assert.ok(row.screening_context.redialOfferedAt, "their Call Now tap will be honoured")
})
test("rejected twice: no more automatic calls, HR takes over", async () => {
  // Bolna reports a reject as "no-answer" with this reason, or as "busy".
  row.screening_context = { call_attempt_history: [{ bolna_status: "no-answer", call_hangup_reason: "Call recipient rejected" }, { bolna_status: "no-answer", call_hangup_reason: "Call unanswered" }] }
  await recover({ ...ex("e5"), status: "busy", transcript: "", telephony_data: { hangup_reason: "Call recipient was busy" } }, "retry")
  assert.equal(row.next_retry_at, null)
  assert.equal(row.needs_manual_followup, true)
  assert.equal(queued().length, 0)
})
test("rejected once, or unanswered twice: one more try", async () => {
  await recover({ ...ex("e8"), status: "no-answer", transcript: "", telephony_data: { hangup_reason: "Call recipient rejected" } }, "retry")
  assert.ok(row.next_retry_at)
  row.screening_context = { call_attempt_history: [{ bolna_status: "no-answer", call_hangup_reason: "Call unanswered" }] }
  await recover({ ...ex("e9"), status: "busy", transcript: "", telephony_data: {} }, "retry")
  assert.ok(row.next_retry_at)
})
test("job closed during the call: no message, no retry, no HR flag", async () => {
  row.jobs.status = "inactive"
  await recover(ex("e6"), "voicemail")
  assert.equal(wa().length, 0)
  assert.equal(queued().length, 0)
  assert.equal(row.needs_manual_followup, false)
})
test("switched off: nothing is written, the old path runs", async () => {
  process.env.CX_V2 = "off"
  assert.equal(await recover(ex("e7", "call me at 6 pm")), false)
  assert.equal(reqs.filter((r) => r.method !== "GET").length, 0)
})

const dial = async (actor: "system" | "hr" | "candidate" = "hr", userData: any = { job_title: "Fleet Manager", candidate_name: "Ravi Kumar", interview_plan: "x" }) =>
  (await import("../lib/bolna")).placeBolnaCall({ to: "+919876543210", userData, actor, participantId: "p1" } as any)
const dialled = () => reqs.filter((r) => r.url.includes("api.bolna.ai"))

test("an opted-out number is never dialled, by the system or by HR", async () => {
  suppressed = "opted_out"
  for (const actor of ["system", "hr"] as const) {
    const r = await dial(actor)
    assert.equal(r.kind, "not_callable")
    assert.equal(r.notCallable?.reason, "opted_out")
  }
  assert.equal(dialled().length, 0)
})
test("closed job and missing name are refused before dialling", async () => {
  row.jobs.status = "inactive"
  assert.equal((await dial()).notCallable?.reason, "job_closed")
  row.jobs.status = "open"; row.candidates.name = "Unknown"
  assert.equal((await dial()).notCallable?.reason, "name_missing")
  assert.equal(dialled().length, 0)
})
test("if the do-not-call list cannot be read, do not dial; if it is not migrated yet, do", async () => {
  dbDown = true
  const r = await dial()
  assert.equal(r.success, false)
  assert.equal(r.retryable, true)
  assert.equal(dialled().length, 0)
  dbDown = false; tableMissing = true
  assert.equal((await dial()).success, true)
})
test("the canary agent is used only when it exists and the switch is on", async () => {
  await dial()
  assert.equal(dialled()[0].body.agent_id, "live")
  assert.match(dialled()[0].body.user_data.opening_line, /^Hi Ravi, main Truckinzy se Ayush/)
  process.env.BOLNA_AGENT_ID_CANARY = "canary"
  await dial()
  assert.equal(dialled()[1].body.agent_id, "canary")
  assert.match(dialled()[1].body.user_data.opening_line, /^Hi Ravi, main Truckinzy se Ayush/)
  process.env.CX_V2 = "off"
  await dial()
  assert.equal(dialled()[2].body.agent_id, "live")
})
test("a template to an opted-out number is not sent", async () => {
  suppressed = "opted_out"
  const { getWhatsAppService } = await import("../lib/whatsapp")
  const r = await getWhatsAppService().sendMissedCallReschedule({ phoneNumber: "+919876543210", candidateName: "Ravi", jobTitle: "x", companyName: "y" })
  assert.equal(r.success, false)
  assert.equal(wa().length, 0)
})
test("STOP and START are whole messages, not words inside one", async () => {
  const { contactKeyword } = await import("../lib/contact-preference")
  assert.equal(contactKeyword(" Stop. "), "stop")
  assert.equal(contactKeyword("START"), "start")
  for (const t of ["please don't stop my application", "I can start on Monday", "", "stop by the office?"]) assert.equal(contactKeyword(t), null, t)
})
test("reminders: an hour and ten minutes before, never right after booking", async () => {
  const { remindersFor } = await import("../lib/call-reminders")
  const mins = (m: number) => remindersFor(new Date(NOW.getTime() + m * 60_000), NOW).map((r) => r.minutes)
  assert.deepEqual(mins(180), [60, 10])
  assert.deepEqual(mins(60), [10])
  assert.deepEqual(mins(15), [])
})

const sentTemplate = () => wa().map((r) => r.body?.template).filter(Boolean)
test("after 24 hours: the approved wording for each case, only once approved", async () => {
  row.whatsapp_reply_at = "2026-12-20T08:00:00Z"
  await recover(ex("t1", "I am busy, call me at 6 pm"))
  assert.equal(sentTemplate().length, 0)
  process.env.CX_TEMPLATES = "on"
  row.screening_context = {}
  await recover(ex("t2", "I am busy, call me at 6 pm"))
  assert.equal(sentTemplate()[0].name, "call_back_confirmed")
  assert.match(sentTemplate()[0].components[0].parameters[3].text, /6:00 pm/)
  reqs = []
  row.status = "failed"
  await recover(ex("t3", "Yes I work in fleet operations"))
  assert.equal(sentTemplate()[0].name, "call_cut_off")
})
test("templates: every variable has a value and none starts or ends the text", async () => {
  const { CX_TEMPLATES, sendCxTemplate } = await import("../lib/cx-templates")
  process.env.CX_TEMPLATES = "on"
  for (const [name, t] of Object.entries(CX_TEMPLATES)) {
    const vars = [...t.body.matchAll(/\{\{(\d)\}\}/g)].map((m) => Number(m[1]))
    assert.deepEqual(vars, vars.map((_, i) => i + 1), name)
    assert.equal(t.example.length, vars.length, name)
    assert.doesNotMatch(t.body, /^\{\{|\}\}\.?$/, name)
    reqs = []
    await sendCxTemplate(name as any, { phone: "+919876543210", when: "today, 6:00 pm" })
    assert.equal(sentTemplate()[0].components[0].parameters.length, vars.length, name)
  }
})

const said = () => wa().map((r) => r.body?.text?.body).filter(Boolean)
test("review: tap a rating, write a few words, saved once and thanked", async () => {
  const { saveCallRating, handleReviewText } = await import("../lib/call-rating")
  await saveCallRating("p1", 3)
  assert.equal(row.screening_context.candidateRating, 3)
  assert.equal(row.screening_context.keep, "me")
  assert.match(said()[0], /what should we do better/)
  // A question must still reach the normal reply path, and the review stays open.
  assert.equal(await handleReviewText(row, "When is the next round?"), false)
  assert.equal(await handleReviewText(row, "Voice was not clear and it was too fast"), true)
  assert.equal(row.screening_context.candidateReview, "Voice was not clear and it was too fast")
  assert.match(said()[1], /noted this/)
  assert.equal(await handleReviewText(row, "I live in Pune"), false)
  await saveCallRating("p1", 5)
  assert.equal(said().length, 2)
})
test("review: nobody asked, or too late, is not a review", async () => {
  const { handleReviewText, readReview } = await import("../lib/call-rating")
  assert.equal(await handleReviewText(row, "Good call"), false)
  row.screening_context = { reviewAskedAt: new Date(Date.now() - 25 * 3600_000).toISOString() }
  assert.equal(await handleReviewText(row, "Good call"), false)
  assert.equal(readReview("ok thanks"), "nothing_to_add")
  for (const t of ["Thanks", "ok", "ठीक है", "🙏"]) assert.equal(readReview(t), "nothing_to_add", t)
  for (const t of ["Call me tomorrow", "kab tak result aayega", "कब बताओगे", "Is the job in Pune"]) assert.equal(readReview(t), "other", t)
  for (const t of ["Bahut accha tha", "Agent was polite", "Questions samajh nahi aaye"]) assert.equal(readReview(t), "review", t)
})
test("every India call carries the opening line, even with the switch off; other countries do not", async () => {
  process.env.CX_V2 = "off"
  await dial()
  assert.match(dialled()[0].body.user_data.opening_line, /^Hi Ravi/)
  assert.ok(dialled()[0].body.user_data.client_answer)
  await (await import("../lib/bolna")).placeBolnaCall({ to: "+14155550123", userData: { job_title: "Fleet Manager" }, actor: "hr" } as any)
  assert.equal(dialled()[1].body.user_data.opening_line, undefined)
})

const interview = (n: number, close = "That's all my questions, thank you. Goodbye.", reply = "Ok, bye") => [
  "assistant: Hi Ravi, Ayush from Truckinzy here. Good time to talk?", "user: Yes, good time",
  ...Array.from({ length: n }, (_, i) => [`assistant: Which trip did you plan in week ${i + 1}?`, "user: I planned the Pune trip with four trucks and spoke to every driver before loading"]).flat(),
  `assistant: ${close}`, `user: ${reply}`,
].join("\n")
const done = (id: string, sec: number | null, transcript: string, extra: any = {}): any => ({
  id, status: "completed", agent_id: "live", conversation_duration: sec, updated_at: NOW.toISOString(), transcript, telephony_data: { hangup_by: "Callee", hangup_reason: "Call recipient hungup" }, ...extra,
})
const bodies = () => JSON.stringify(wa().map((r) => r.body))

test("the first webhook has no call length: nothing is decided until the final one", async () => {
  const t = interview(5)
  assert.equal(await recover(done("a3", null, t)), true)
  assert.equal(reqs.filter((r) => r.method !== "GET").length, 0, "no claim, no message, no retry")
  await recover(done("a3", 234, t), "screened")
  assert.equal(row.screening_context.afterCall.ending, "screened")
  assert.equal(wa().length, 0)
  assert.ok(!row.next_retry_at)
  assert.equal(queued().length, 0)
})
test("the whole handler: early webhook then final webhook gives one thank-you and no retry", async () => {
  const { handleCompletedExecution } = await import("../lib/bolna-execution")
  row.call_attempts = 1
  const t = interview(5)
  await handleCompletedExecution("p1", { ...done("h1", null, t), status: "call-disconnected" })
  assert.equal(reqs.filter((r) => r.method !== "GET").length, 0)
  await handleCompletedExecution("p1", done("h1", 234, t))
  assert.equal(row.screening_context.afterCall.ending, "screened")
  assert.ok(!row.next_retry_at)
  assert.doesNotMatch(bodies(), /cut off/)
  assert.equal(row.whatsapp_history.filter((h: any) => h.kind === "post_call_message").length, 1)
  assert.equal(row.verdict_json._call_signals.ending, "screened", "signals survive")
  await handleCompletedExecution("p1", done("h1", 234, t))
  assert.equal(row.verdict_json._call_signals.ending, "screened", "and survive a second pass")
  assert.equal(row.whatsapp_history.filter((h: any) => h.kind === "post_call_message").length, 1)
})
test("a later pass takes back a wrong first reading, without a second message", async () => {
  await recover(done("a4", 58, "assistant: Good time to talk?\nuser: Yes\nassistant: What do you handle?\nuser: I handle the"))
  assert.match(bodies(), /cut off/)
  assert.ok(row.next_retry_at)
  const sent = wa().length
  await recover(done("a4", 234, interview(5)), "screened")
  assert.equal(row.next_retry_at, null)
  assert.equal(row.scheduled_call_at, null)
  assert.equal(row.status, "completed")
  assert.equal(row.screening_context.afterCall.ending, "screened")
  assert.equal(row.verdict_json._call_signals.ending, "screened")
  assert.equal(row.screening_context.keep, "me")
  assert.equal(wa().length, sent)
  assert.ok(reqs.some((r) => r.method === "DELETE" && /qstash/i.test(r.url)), "queued call cancelled")
})
test("a time agreed out loud is the time we book", async () => {
  await recover(done("b1", 27, [
    "assistant: Namaste Ravi, main Ayush, Truckinzy se. Abhi baat karein?", "user: nahi thoda main idhar ko call karta hoon",
    "assistant: Koi baat nahi. Kis time call karun?", "user: three thirty three thirty",
    "assistant: Theek hai, 3:30 baje call karenge. WhatsApp bhi bhej raha hoon. Goodbye.",
  ].join("\n"), { telephony_data: { hangup_by: "Plivo", hangup_reason: "end_call_tool" } }), "not_screened", { now: new Date("2026-12-26T08:47:00Z") })
  assert.equal(row.status, "call_scheduled")
  assert.equal(row.scheduled_call_at, "2026-12-26T10:00:00.000Z")
  assert.equal(row.booking_source, "candidate_requested")
  assert.ok(row.callback_preference)
  assert.match(bodies(), /We'll call you today, 3:30 pm/)
  assert.doesNotMatch(bodies(), /cut off/)
})
test("no clear time: buttons, no call booked, HR after 48 hours or at once if the message fails", async () => {
  const { handOverIfStillWaiting } = await import("../lib/call-recovery")
  await recover(ex("w1", "I am busy call me later"))
  assert.equal(row.next_retry_at, null)
  assert.equal(row.needs_manual_followup, false)
  assert.equal(queued().length, 1)
  assert.equal(await handOverIfStillWaiting("p1"), false)
  assert.equal(queued().length, 2, "a day later it waits another day")
  row.screening_context.afterCall.at = new Date(NOW.getTime() - 48 * 3600_000).toISOString()
  assert.equal(await handOverIfStillWaiting("p1"), true)
  assert.equal(row.needs_manual_followup, true)
})
test("placing a new call saves the earlier one, and a missed call does not inherit its recording", async () => {
  const { snapshotPreviousCallAttempt } = await import("../lib/call-attempts")
  Object.assign(row, { bolna_execution_id: "one", bolna_status: "completed", call_ended_at: "2026-12-25T08:00:00Z", recording_url: "https://r.test/1", transcript_raw: "user: hi", ai_score: 5, call_duration_seconds: 27 })
  await snapshotPreviousCallAttempt("p1", "two")
  assert.equal(row.screening_context.call_attempt_history[0].recording_url, "https://r.test/1")
  await snapshotPreviousCallAttempt("p1", "two")
  assert.equal(row.screening_context.call_attempt_history.length, 1)
  Object.assign(row, { bolna_execution_id: "two", bolna_status: "no-answer", call_attempts: 2 })
  await snapshotPreviousCallAttempt("p1", "three")
  const [second, first] = row.screening_context.call_attempt_history
  assert.equal(second.bolna_execution_id, "two")
  assert.equal(second.recording_url, null)
  assert.equal(second.ai_score, null)
  assert.equal(first.ai_score, 5)
  assert.equal(row.screening_context.keep, "me")
})
test("a short new call does not show an old call's score", async () => {
  const { handleCompletedExecution } = await import("../lib/bolna-execution")
  Object.assign(row, { ai_score: 6, ai_recommendation: "further_review", enriched_summary: { overall_verdict: "possible_fit" }, call_ended_at: "2026-11-24T13:00:00Z", last_attempt_at: "2026-12-26T09:28:00Z", call_attempts: 2 })
  await handleCompletedExecution("p1", done("c1", 58, "assistant: Good time to talk?\nuser: Yes\nassistant: What do you handle?\nuser: Sorry"))
  assert.equal(row.ai_score, null)
  assert.equal(row.enriched_summary, null)
  assert.equal(row.verdict_json._insufficient_evidence, true)
})
test("rating: approved template when the window is closed, and a skip is written down", async () => {
  const { sendCallRatingRequest } = await import("../lib/call-rating")
  row.whatsapp_reply_at = null
  await sendCallRatingRequest("p1")
  assert.equal(row.whatsapp_history.at(-1).kind, "rating_request_skipped")
  process.env.CX_TEMPLATES = "on"
  await sendCallRatingRequest("p1")
  const t = wa().at(-1)!.body.template
  assert.equal(t.name, "call_rating")
  assert.deepEqual(t.components.filter((c: any) => c.type === "button").map((c: any) => c.parameters[0].payload), ["cxrate_5", "cxrate_3", "cxrate_1"])
  assert.equal(row.whatsapp_history.at(-1).kind, "rating_request")
})
test("an earlier call's recording: from history, from Bolna, never someone else's", async () => {
  const { recordingUrlForAttempt } = await import("../lib/call-attempts")
  const real = globalThis.fetch
  const withDialled = (to: string) => { globalThis.fetch = (async (u: any, i: any) => String(u?.url || u).includes("api.bolna.ai") ? json({ id: "old-call-1", telephony_data: { to_number: to, recording_url: "https://r.test/old" } }) : real(u, i)) as any }
  try {
    assert.equal(await recordingUrlForAttempt({ ...row, screening_context: { call_attempt_history: [{ bolna_execution_id: "saved-call", recording_url: "https://r.test/s" }] } }, "saved-call"), "https://r.test/s")
    withDialled("+91 98765 43210")
    assert.equal(await recordingUrlForAttempt(row, "old-call-1"), "https://r.test/old")
    withDialled("+91 90000 00000")
    assert.equal(await recordingUrlForAttempt(row, "old-call-1"), null)
    assert.equal(await recordingUrlForAttempt(row, "../x"), null)
  } finally { globalThis.fetch = real }
})
