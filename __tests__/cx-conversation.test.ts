import { applyEnrichedVerdict } from "../lib/call-scoring"
import { test } from "node:test"
import assert from "node:assert/strict"
import { clientAnswer, isFresherRole, openingLine, startLanguageFor, withCallVariables } from "../lib/call-opening"
import { BOLNA_HANGUP_PROMPT_V2, BOLNA_MASTER_PROMPT_V2, planTextForV2 } from "../lib/bolna-prompt-v2"
import { BOLNA_MASTER_PROMPT, buildBolnaAgentPayload } from "../lib/bolna"
import { EARLY_EXIT_CLOSING, analyzeCallCoverage } from "../lib/call-coverage"
import { buildTemplatePlan, renderInterviewPlan } from "../lib/interview-plan"
import { bandOf, buildCallReport, headline, istDay, reportEmailHtml, shiftDay, type ReportCall } from "../lib/call-report"

test("opener: name, who, why, one question, 20 words or fewer", () => {
  for (const jobTitle of ["Fleet Manager", "Senior Key Account Manager", "Warehouse Executive - Delhi"]) for (const outbound of [true, false]) for (const language of ["English", "Hinglish"] as const) {
    const line = openingLine({ firstName: "Ravi", jobTitle, outbound, language })
    assert.ok(line.split(/\s+/).length <= 21, `${line.split(/\s+/).length}: ${line}`)
    assert.match(line, /^Hi Ravi, .*Ayush.*\?$/)
    assert.match(line, /Truckinzy/)
  }
  assert.doesNotMatch(openingLine({ firstName: "Ravi", jobTitle: "Driver", outbound: true, language: "English" }), /your .* application/, "outbound people never applied")
  assert.match(openingLine({ firstName: "there", jobTitle: "Driver", outbound: false, language: "English" }), /^Hello, /)
})
test("language: Hinglish for operations roles, English for the rest", () => {
  for (const t of ["Fleet Manager", "Warehouse Supervisor", "Dispatch Executive", "Truck Driver", "POD Executive"]) assert.equal(startLanguageFor(t, "+919876543210"), "Hinglish", t)
  for (const t of ["Key Account Manager", "HR Executive", "Senior Operations Manager", "Regional Head - Fleet", "Accounts Executive", ""]) assert.equal(startLanguageFor(t, "+919876543210"), "English", t)
  assert.equal(startLanguageFor("Farm Supervisor", "+27821234567"), "English")
})
test("client name: said when asked, never invented", () => {
  assert.equal(clientAnswer("ABC Logistics"), "The job is with ABC Logistics.")
  for (const c of ["", null, "Confidential", "N/A"]) assert.match(clientAnswer(c), /recruiter will share/)
  const v = withCallVariables({ candidate_name: "Ravi Kumar", job_title: "Fleet Manager", origin: "inbound", hiring_company_name: "ABC Logistics" }, "+919876543210")
  assert.doesNotMatch(String(v.opening_line), /ABC/, "never in the opener")
  assert.equal(v.start_language, "Hinglish")
})
test("fresher roles are asked about training, not past cases", () => {
  assert.equal(isFresherRole("Operations Trainee"), true)
  assert.equal(isFresherRole("Fleet Manager", 8), false)
  assert.equal(isFresherRole("Executive", 1), true)
  assert.equal(isFresherRole("Executive", ""), false)
  assert.equal(isFresherRole("International Sales Manager"), false)
})
test("v2 prompt: size, kept rules, every variable is supplied", () => {
  assert.ok(BOLNA_MASTER_PROMPT_V2.length < 8000)
  assert.ok(BOLNA_MASTER_PROMPT_V2.includes("This is your interview, and the client will read these answers. Please explain properly"))
  assert.ok(BOLNA_MASTER_PROMPT_V2.includes("Yes, I'm an AI assistant"))
  assert.ok(BOLNA_MASTER_PROMPT_V2.includes("NEVER CLOSE WITH A TOPIC UNASKED"))
  assert.match(BOLNA_MASTER_PROMPT_V2, EARLY_EXIT_CLOSING)
  const known = new Set(BOLNA_MASTER_PROMPT.match(/\{[a-z_]+\}/g))
  const added = new Set(["{start_language}", "{candidate_level}", "{client_answer}"])
  for (const v of BOLNA_MASTER_PROMPT_V2.match(/\{[a-z_]+\}/g)!) assert.ok(known.has(v) || added.has(v), `nobody fills ${v}`)
  assert.match(BOLNA_HANGUP_PROMPT_V2, /"Hello".*never a reason to end/)
})
test("the live India agent is v2 with a 10-minute cap; v1 is only for rollback", () => {
  const v2: any = buildBolnaAgentPayload("https://x.test")
  const v1: any = buildBolnaAgentPayload("https://x.test", { version: "v1" })
  assert.equal(v2.agent_config.tasks[0].task_config.call_terminate, 600)
  assert.equal(v1.agent_config.tasks[0].task_config.call_terminate, 480)
  assert.equal(v1.agent_prompts.task_1.system_prompt, BOLNA_MASTER_PROMPT)
  const intl: any = buildBolnaAgentPayload("https://x.test", { version: "v2", international: true })
  assert.equal(intl.agent_config.tasks[0].task_config.call_terminate, 480, "v2 is India only")
})
test("stored plans lose the 'at least two follow-ups' rule for v2", () => {
  const plan = buildTemplatePlan({ title: "Fleet Manager" } as any, {} as any)
  const before = renderInterviewPlan(plan)
  const after = planTextForV2(before)
  assert.match(before, /at least 2 follow-ups/)
  assert.doesNotMatch(after, /at least (2|two)/)
  assert.doesNotMatch(after, /stay on the topic|second follow-up/)
  assert.match(after, /hard stop 10/)
})
test("new closings are not mistaken for an unfinished interview", () => {
  const t = "assistant: Hi Ravi, Ayush from Truckinzy here.\nuser: I am driving, call me later\nassistant: No problem. What time should I call you?\nuser: 6 pm\nassistant: Okay, we'll call you back. I'm also sending a WhatsApp. Goodbye."
  assert.equal(analyzeCallCoverage({ transcript: t, plan: buildTemplatePlan({ title: "Driver" } as any, {} as any), durationSec: 25 }).closed_before_coverage, false)
})

const c = (p: Partial<ReportCall>): ReportCall => ({ participantId: "p", name: "A", role: "R", durationSec: 300, score: 5, recommendation: null, classification: "screened", earlyExit: false, costUnits: 1, hangupReason: null, hangupBy: null, endedAt: "2026-12-26T06:00:00Z", agentId: null, signals: null, rating: null, ...p })
test("daily analysis: weak calls that ran long and strong calls cut short are named", () => {
  assert.equal(bandOf(c({ score: 9, earlyExit: true })), "weak")
  assert.equal(bandOf(c({ score: null })), "unscored")
  const r = buildCallReport([
    c({ name: "Long Weak", score: 2, durationSec: 400 }), c({ score: 2, durationSec: 150 }),
    c({ name: "Cut Strong", score: 9, durationSec: 480 }), c({ name: "Fine Strong", score: 8, durationSec: 420 }),
    c({ name: "Canary Strong", score: 9, durationSec: 480, agentId: "canary" }),
    c({ durationSec: 0, score: null, classification: null }), c({ rating: 5, signals: { ending: "callback", helloTurns: 3 } }), c({ rating: 3 }),
    c({ endedAt: "2026-12-26T19:00:00Z" }),
  ], "canary")
  assert.deepEqual(r.weakTooLong.map((x) => x.name), ["Long Weak"])
  assert.deepEqual(r.strongCutShort.map((x) => x.name), ["Cut Strong"], "480 s is the live agent's cap, not the canary's")
  assert.equal(r.ratingAvg, 4)
  assert.equal(r.helloLoops, 1)
  assert.equal(r.outsideHours, 1)
  assert.match(headline(r), /1 of 2 weak candidates stayed over 4 minutes/)
  assert.equal(headline(buildCallReport([])), "No calls.")
  assert.doesNotMatch(reportEmailHtml(buildCallReport([c({ name: "<b>x", score: 1, durationSec: 300 })]), "2026-12-26", "https://x"), /<b>x/)
})
test("the report day is an Indian day", () => {
  assert.equal(istDay("2026-12-26").from.toISOString(), "2026-12-25T18:30:00.000Z")
  assert.equal(shiftDay("2027-01-01", -1), "2026-12-31")
})
test("v2 prompt: no repeated question, no question joined to the goodbye, no unbooked promise", () => {
  assert.match(BOLNA_MASTER_PROMPT_V2, /never ask the same question twice in a call/)
  assert.match(BOLNA_MASTER_PROMPT_V2, /Never put a question and a closing in one turn/)
  assert.match(BOLNA_MASTER_PROMPT_V2, /You'll get a WhatsApp to confirm/)
  assert.doesNotMatch(BOLNA_MASTER_PROMPT_V2, /say their time back/)
})
test("calls after 9 pm count as outside hours, one that began before does not", () => {
  const c = (endedAt: string, durationSec: number): any => ({ participantId: "x", name: "A", role: "R", durationSec, score: null, recommendation: null, classification: null, earlyExit: false, costUnits: 0, hangupReason: null, hangupBy: null, endedAt, agentId: null, signals: null, rating: null })
  assert.equal(buildCallReport([c("2026-12-24T21:20:00+05:30", 60), c("2026-12-24T21:03:00+05:30", 300), c("2026-12-24T12:00:00+05:30", 60)]).outsideHours, 1)
})
test("a finished call with no score is scored, a bare 'further review' is not a score", () => {
  const got = applyEnrichedVerdict({ verdictJson: {}, aiScore: null, aiRecommendation: "further_review", isIncomplete: false, overallVerdict: "good_fit" })
  assert.equal(got?.score, 7)
  assert.equal(applyEnrichedVerdict({ verdictJson: {}, aiScore: 5, aiRecommendation: "further_review", isIncomplete: false, overallVerdict: "good_fit" }), null)
})
