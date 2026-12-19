/**
 * Regressions from the 2 Dec 2026 calls: every Gemini plan was rejected by the
 * validator, every call ran on the generic template, no call passed 2 minutes,
 * and one call was hung up by the agent while the candidate was mid-answer.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  validateInterviewPlan,
  buildTemplatePlan,
  toBolnaUserData,
  MAX_DIGS_PER_TOPIC,
  type InterviewPlan,
} from "../lib/interview-plan"
import {
  buildBolnaAgentPayload,
  BOLNA_MASTER_PROMPT,
  BOLNA_HANGUP_PROMPT,
  BOLNA_WELCOME_MESSAGE,
} from "../lib/bolna"

function topic(id: string, ask_en: string, ask: string, digs: [string, string][]) {
  return {
    id,
    label: id,
    source: "jd_must_have",
    must_have: true,
    order: 1,
    ask,
    ask_en,
    digs: digs.map(([prompt_en, prompt], i) => ({ key: `d${i}`, prompt, prompt_en })),
    strong: "real instance",
    weak: "theory only",
    resume_hook: null,
    if_no_experience: "Yeh nahi kiya to kaun sa milta-julta kaam kiya?",
    if_no_experience_en: "If not, which similar work have you done?",
  }
}

const geminiLikePlan = {
  version: 3,
  job_id: "j1",
  generated_at: new Date().toISOString(),
  language: "bilingual",
  topics: [
    topic("breakdown", "Which one major vehicle breakdown did you handle last month?", "Pichle mahine kaun sa bada breakdown handle kiya?", [
      // Exact digs rejected on 2 Dec for "names no real instance".
      ["How many technicians were involved in that repair?", "Us repair mein kitne technician the?"],
      ["What technical check did you perform yourself in that case?", "Us case mein aapne khud kaun sa check kiya?"],
      ["How long did it take to get that vehicle back on the road?", "Gaadi wapas road par kitne din mein aayi?"],
    ]),
    topic("pm", "Which vehicle's preventive maintenance did you plan last quarter?", "Pichle quarter kis gaadi ka preventive maintenance plan kiya?", [
      ["Which parts were replaced during that maintenance?", "Us maintenance mein kaun se parts badle?"],
      // Over-long and a process question: must be dropped, not sink the plan.
      ["How did you decide the whole schedule for every single vehicle in the entire fleet that year?", "Poora schedule kaise decide kiya?"],
    ]),
  ],
  dealbreakers: [],
} as unknown as InterviewPlan

test("follow-ups that refer back to the answer are accepted", () => {
  const r = validateInterviewPlan(geminiLikePlan, { clientNames: [], allowedText: "" })
  assert.equal(r.ok, true, r.errors.join("\n"))
  assert.equal(r.plan.topics[0].digs.length, 3)
})

// 19 Dec report: "which one / how many" follow-ups only → 27% recall questions,
// 35% of answers three words or fewer. A follow-up about THEIR case may ask how.
test("a follow-up may ask how they handled it; a topic's opening ask still may not", () => {
  const plan = JSON.parse(JSON.stringify(geminiLikePlan))
  const t0 = plan.topics[0]
  t0.digs = [
    { key: "handling", prompt: "Us delay ko aapne kaise handle kiya?", prompt_en: "How did you handle that delay?" },
    ...t0.digs.slice(1),
  ]
  const ok = validateInterviewPlan(plan, { clientNames: [], allowedText: "" })
  assert.ok(ok.plan.topics[0].digs.some((d) => d.key === "handling"), ok.warnings.join("\n"))

  const bad = JSON.parse(JSON.stringify(geminiLikePlan))
  bad.topics[0].ask_en = "How did you plan dispatch in your last role?"
  bad.topics[0].ask = "Pichle role mein dispatch kaise plan kiya?"
  const r = validateInterviewPlan(bad, { clientNames: [], allowedText: "" })
  assert.ok([...r.errors, ...r.warnings].some((e) => /process question/.test(e)))
})

test("one bad dig is dropped instead of rejecting the plan", () => {
  const r = validateInterviewPlan(geminiLikePlan, { clientNames: [], allowedText: "" })
  const pm = r.plan.topics.find((t) => t.id === "pm")!
  assert.ok(pm.digs.every((d) => !/whole schedule/.test(d.prompt_en || "")))
  assert.ok(pm.digs.length >= 2, "topped up with universal follow-ups")
  assert.ok(r.warnings.some((w) => w.startsWith("dig dropped")))
})

test("template never says shipment to a non-logistics role, or internship to an experienced hire", () => {
  const plan = buildTemplatePlan(
    { id: "j", title: "HR Manager", skills_must_have: ["HR Operations", "Payroll Management"] } as any,
    { id: "c", current_role: "Service Manager", total_experience_years: 17, resume_text: "" } as any
  )
  const spoken = plan.topics.flatMap((t) => [t.ask_en, ...t.digs.map((d) => d.prompt_en)]).join(" ")
  assert.doesNotMatch(spoken, /shipment/i)
  assert.doesNotMatch(spoken, /internship/i)
  for (const t of plan.topics) assert.equal(t.digs.length, MAX_DIGS_PER_TOPIC)
})

test("the agent closes on evidence, not question counts (12 Dec)", () => {
  // Goal: enough evidence per topic to decide whether to share with the client.
  // 7 of 34 calls skipped a topic because the agent dug deep early and hit the 8-minute cut.
  assert.ok(MAX_DIGS_PER_TOPIC >= 2)
  assert.match(BOLNA_MASTER_PROMPT, /EVIDENCE, NOT COUNTS/)
  assert.match(BOLNA_MASTER_PROMPT, /follow up only while the answer is vague/)
  assert.match(BOLNA_MASTER_PROMPT, /Every topic before any extra depth/)
  assert.match(BOLNA_MASTER_PROMPT, /a topic is still unasked, go to it now/)
  assert.match(BOLNA_MASTER_PROMPT, /NEVER CLOSE WITH A TOPIC UNASKED/)
  assert.match(BOLNA_MASTER_PROMPT, /only after every planned topic has been asked, ask the STRETCH TOPIC/)
  assert.doesNotMatch(BOLNA_MASTER_PROMPT, /at least 9 questions/)
  assert.doesNotMatch(BOLNA_MASTER_PROMPT, /at least two follow-ups each/)
})

test("the agent cannot hang up mid-answer", () => {
  assert.match(BOLNA_HANGUP_PROMPT, /never end when your last message was a question/i)
  assert.match(BOLNA_HANGUP_PROMPT, /Ending without first saying a closing line is never allowed/)
})

test("live payload: voicemail on, no platform goodbye, patient listening", () => {
  const p: any = buildBolnaAgentPayload("https://example.com")
  const task = p.agent_config.tasks[0]
  assert.equal(task.task_config.voicemail, true)
  assert.equal(task.task_config.call_hangup_message, null)
  assert.equal(task.task_config.call_terminate, 480)
  // Strong calls extend dynamically but must close inside the 8-minute cut (19 Dec).
  assert.match(BOLNA_MASTER_PROMPT, /at most TWO follow-ups/)
  assert.match(BOLNA_MASTER_PROMPT, /after question 13 always close/)
  assert.ok(task.task_config.trigger_user_online_message_after >= 25, "do not prod people who are thinking")
  assert.doesNotMatch(BOLNA_MASTER_PROMPT, /normal day look like\?"/)
  assert.notEqual(task.task_config.backchanneling, true, "no agent sounds while the candidate talks")
  assert.equal(task.tools_config.transcriber.model, "flux-general-multi")
  assert.equal(task.tools_config.transcriber.eot_timeout_ms, 3000)
  // Flux waits for end-of-turn itself; extra delay is only a small buffer.
  assert.ok(task.task_config.incremental_delay <= 300)
  assert.ok(task.task_config.trigger_user_online_message_after < task.task_config.hangup_after_silence)
  assert.match(BOLNA_MASTER_PROMPT, /BEFORE ANY CLOSING/)
  assert.match(BOLNA_MASTER_PROMPT, /"bataiye"/)
})

test("greeting names the role and never renders an empty name", () => {
  assert.match(BOLNA_WELCOME_MESSAGE, /\{job_title\}/)
  assert.equal(toBolnaUserData({ candidate_name: "sujal zore" }).candidate_first_name, "Sujal")
  assert.equal(toBolnaUserData({ job_title: "x" }).candidate_first_name, "there")
  assert.equal(toBolnaUserData({ candidate_first_name: "Prince" }).candidate_first_name, "Prince")
})

test("language: English default, never asks, switches once", () => {
  assert.match(BOLNA_MASTER_PROMPT, /Never ask which language they prefer/)
  assert.match(BOLNA_MASTER_PROMPT, /stay in Hinglish for the rest of the call/)
  assert.doesNotMatch(BOLNA_WELCOME_MESSAGE, /Hindi|English/)
  const p: any = buildBolnaAgentPayload("https://example.com")
  // 3 Dec: Sarvam ignored endpointing (agent spoke after every fragment) and
  // hallucinated keyword loops. Deepgram with endpointing is the default.
  const tr = p.agent_config.tasks[0].tools_config.transcriber
  assert.equal(tr.provider, "deepgram")
  assert.equal(tr.model, "flux-general-multi")
  assert.match(BOLNA_MASTER_PROMPT, /never close in English after switching/)
  // 12 Dec: back to the Ashutosh voice, so the agent is Ayush and speaks in masculine forms.
  assert.match(BOLNA_MASTER_PROMPT, /You are Ayush/)
  assert.match(BOLNA_MASTER_PROMPT, /main Ayush bol raha hoon/)
  assert.doesNotMatch(BOLNA_MASTER_PROMPT.replace(/Never "samajh gayi"[^.]*\./, ""), /samajh gayi|rahi hoon/i)
  const syn = p.agent_config.tasks[0].tools_config.synthesizer.provider_config
  assert.equal(syn.voice_id, "ashutosh")
  assert.equal(syn.model, "bulbul:v3")
})

test("adaptive: early exit is a finished call, not an incomplete one", async () => {
  const { analyzeCallCoverage } = await import("../lib/call-coverage")
  const plan = buildTemplatePlan(
    { id: "j", title: "HR Manager", skills_must_have: ["HR Operations"] } as any,
    { id: "c", total_experience_years: 6 } as any
  )
  const transcript = [
    "assistant: Hi Ravi, this is Aparna from Truckinzy. Do you have about five minutes?",
    "user: yes",
    "assistant: To start, tell me about your current role — what does a normal day look like?",
    "user: i do photography shoots for weddings",
    "assistant: Tell me about one recent piece of work in HR Operations.",
    "user: no i have not done that",
    "assistant: That's fine — which closest piece of work have you done?",
    "user: only photography",
    "assistant: What volume or how many people were involved?",
    "user: just me",
    "assistant: What was the result?",
    "user: client was happy",
    "assistant: Thank you for walking me through your work. The team will review it and message you on WhatsApp. Goodbye.",
    "user: bye",
  ].join("\n")
  const c = analyzeCallCoverage({ transcript, plan, durationSec: 140 })
  assert.equal(c.early_exit_not_relevant, true)
  assert.equal(c.closed_before_coverage, false, "must not be redialled as incomplete")
})

test("adaptive: an early exit after two questions is still incomplete", async () => {
  const { analyzeCallCoverage } = await import("../lib/call-coverage")
  const plan = buildTemplatePlan({ id: "j", title: "HR Manager", skills_must_have: ["HR Operations"] } as any, null)
  const transcript = [
    "assistant: To start, tell me about your current role — what does a normal day look like?",
    "user: hmm",
    "assistant: Thank you for walking me through your work. The team will review it and message you on WhatsApp. Goodbye.",
  ].join("\n")
  const c = analyzeCallCoverage({ transcript, plan, durationSec: 40 })
  assert.equal(c.early_exit_not_relevant, false)
})

test("strong candidates have a stretch topic to extend into", () => {
  const plan = buildTemplatePlan({ id: "j", title: "Store Incharge", skills_must_have: ["Inventory"] } as any, null)
  assert.ok(plan.stretch?.ask_en)
  const r = validateInterviewPlan(plan, { clientNames: [], allowedText: "" })
  assert.ok(r.plan.stretch, r.warnings.join("\n"))
  assert.match(BOLNA_MASTER_PROMPT, /STRETCH TOPIC/)
})

test("phones: never invent +91 for a foreign number", async () => {
  const { toE164, dialCodeForLocation } = await import("../lib/phone")
  // The 2 Dec shape: South African local number stored as "+91 0…".
  assert.equal(toE164("+910821234567", dialCodeForLocation("Cape Town, South Africa")), "+27821234567")
  assert.equal(toE164("+910821234567"), "", "unknown country is rejected, not dialled in India")
  assert.equal(toE164("082 123 4567", "27"), "+27821234567")
  assert.equal(toE164("333 123 4567", dialCodeForLocation("Milano, Italy")), "+393331234567")
  assert.equal(toE164("+27 82 123 4567"), "+27821234567")
  // Indian numbers unchanged.
  assert.equal(toE164("9876543210"), "+919876543210")
  assert.equal(toE164("+91-98765 43210"), "+919876543210")
  assert.equal(toE164("09876543210"), "+919876543210")
  assert.equal(dialCodeForLocation("Hoedspruit, Limpopo"), "27")
})

test("routing: Indian numbers use the main agent, others the English-only international agent", async () => {
  const { agentIdForRecipient, BOLNA_MASTER_PROMPT_INTERNATIONAL } = await import("../lib/bolna")
  process.env.BOLNA_AGENT_ID = "main-agent"
  delete process.env.BOLNA_AGENT_ID_INTERNATIONAL
  assert.equal(agentIdForRecipient("+919876543210"), "main-agent")
  assert.equal(agentIdForRecipient("+27821234567"), "61356893-9178-4ca8-ab2a-17b64152c513")
  assert.equal(agentIdForRecipient("+393331234567"), "61356893-9178-4ca8-ab2a-17b64152c513")
  assert.match(BOLNA_MASTER_PROMPT_INTERNATIONAL, /LANGUAGE — English only/)
  assert.doesNotMatch(BOLNA_MASTER_PROMPT_INTERNATIONAL, /Switch to Hinglish/)
  const p: any = buildBolnaAgentPayload("https://example.com", { international: true })
  const tr = p.agent_config.tasks[0].tools_config.transcriber
  assert.equal(tr.provider, "deepgram")
  assert.equal(tr.language, "en")
  assert.match(tr.keywords, /citrus/)
})

test("coverage: a brisk call that covered every topic is complete, not partial", async () => {
  const { analyzeCallCoverage, FULL_SCREEN_QUESTION_TURNS } = await import("../lib/call-coverage")
  assert.equal(FULL_SCREEN_QUESTION_TURNS, 8)
  const plan = buildTemplatePlan({ id: "j", title: "Accounts Executive", skills_must_have: ["Tally"] } as any, { id: "c", total_experience_years: 4 } as any)
  const lines: string[] = ["assistant: Hi Ravi, this is Aparna from Truckinzy. Do you have about five minutes?", "user: yes"]
  for (const t of plan.topics) {
    lines.push(`assistant: ${t.ask_en}`, "user: I reconciled the vendor ledger for forty two suppliers every month in Tally and fixed the mismatches myself")
    for (const d of t.digs) lines.push(`assistant: ${d.prompt_en}`, "user: around three hundred invoices and I personally matched them against the bank statement")
  }
  lines.push("assistant: Thank you for your time. If you're shortlisted for the next round, we'll let you know on WhatsApp. Goodbye.")
  const c = analyzeCallCoverage({ transcript: lines.join("\n"), plan, durationSec: 216 })
  assert.ok(c.question_turns >= 8)
  assert.equal(c.closed_before_coverage, false, c.reasons.join("; "))
})

// 19 Dec founder feedback: one-word answers get one firm "explain properly",
// not more questions; the question ceiling moves with answer length.
test("short answers get one 'explain properly'; pace follows answer length", () => {
  assert.match(BOLNA_MASTER_PROMPT, /This is your interview, and the client will read these answers/)
  assert.match(BOLNA_MASTER_PROMPT, /Yeh aapka interview hai, client yeh jawab padhenge/)
  assert.match(BOLNA_MASTER_PROMPT, /ONCE per call/)
  assert.match(BOLNA_MASTER_PROMPT, /do not add questions/)
  assert.match(BOLNA_MASTER_PROMPT, /PACE BY ANSWERS/)
  assert.match(BOLNA_MASTER_PROMPT, /close by question 10/)
  assert.match(BOLNA_MASTER_PROMPT, /after question 13 always close/)
})
