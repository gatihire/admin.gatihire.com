import { test } from "node:test"
import assert from "node:assert/strict"
import { buildClientCard, cleanTranscript, isGarbledTurn } from "../lib/client-card"

const loop = Array.from({ length: 40 }, (_, i) => `26${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i % 26]}`).join(", ")

const participant = {
  call_duration_seconds: 312,
  call_is_partial: false,
  recording_url: "https://example.com/rec.mp3",
  transcript_raw: [
    "assistant: Hi Ravi, this is Aparna from Truckinzy. Do you have about five minutes?",
    "user: yes",
    "assistant: How many drivers were on your team?",
    "user: We had eighty drivers",
    "user: across two hubs in Pune",
    "assistant: What did you do after the breakdown?",
    `user: ${loop}`,
    "user: I arranged the nearest service centre and informed the customer",
  ].join("\n"),
  enriched_summary: {
    comprehensive_summary: "Ran a team of 80 drivers across two hubs.",
    fit_assessment: "Strong on driver management.",
    strengths: ["Driver management at scale"],
    concerns: ["GPS tools not confirmed"],
    not_confirmed: ["Budget ownership"],
    overall_verdict: "good_fit",
    confidence_score: 0.72,
  },
  verdict_json: {
    _call_coverage: { coverage_ok: true },
    _classification_outcome: "screened",
    _interview_analysis: {
      cv_vs_call_delta: 12,
      evidence: [
        { label: "Driver management", status: "verified", answer_quote: "We had eighty drivers", answer_timestamp: null, rationale: "Gave a number." },
        { label: "Breakdowns", status: "partial", answer_quote: "something never said on the call", rationale: "x" },
      ],
    },
  },
  cost_breakdown: { total: 12.4 },
  call_payload_json: { interview_plan: "secret plan" },
  whatsapp_history: [{ text: "hi" }],
}

const candidate = {
  name: "Ravi Kumar", phone: "+919876543210", email: "ravi@example.com",
  current_role: "Fleet Manager", current_company: "ABC Logistics", total_experience_years: 8,
  location: "Pune", technical_skills: ["Fleet", "GPS"], current_ctc: "6 LPA",
}

test("client card carries no internal fields", () => {
  const card = buildClientCard({ candidate, participant, fit: { fit_score: 74, fit_json: { pros: ["8 yrs fleet"], misses: ["No SAP"], interview_probes: ["Ask about SAP"] } } })
  const json = JSON.stringify(card)
  for (const leak of ["_call_coverage", "_classification_outcome", "_interview_analysis", "cv_vs_call_delta", "cost", "12.4", "secret plan", "interview_probes", "Ask about SAP", "whatsapp"]) {
    assert.ok(!json.includes(leak), `leaked: ${leak}`)
  }
  assert.equal(card.contact.phone, "+919876543210")
  assert.equal(card.call.verdict, "good_fit")
  assert.equal(card.resume_fit.score, 74)
})

test("evidence keeps only quotes that are in the transcript", () => {
  const card = buildClientCard({ candidate, participant })
  assert.equal(card.call.evidence[0].quote, "We had eighty drivers")
  assert.equal(card.call.evidence[1].quote, null)
})

test("transcript: keyword loops removed, candidate fragments merged", () => {
  assert.ok(isGarbledTurn(loop))
  assert.ok(!isGarbledTurn("I arranged the nearest service centre and informed the customer"))
  const { lines, hiddenReason } = cleanTranscript(participant.transcript_raw)
  assert.equal(hiddenReason, null)
  assert.ok(!lines.some((l) => l.text.includes("26C")))
  assert.ok(lines.some((l) => l.text === "We had eighty drivers across two hubs in Pune"))
})

test("transcript hidden when mostly garbled", () => {
  const raw = ["assistant: Tell me about your day", `user: ${loop}`, "assistant: Go on", `user: ${loop}`, "assistant: And then?", `user: ${loop}`].join("\n")
  const { lines, hiddenReason } = cleanTranscript(raw)
  assert.ok(hiddenReason)
  assert.equal(lines.length, 0)
})

test("partial or missing call shows résumé-only card", () => {
  const card = buildClientCard({ candidate, participant: { ...participant, call_is_partial: true } })
  assert.equal(card.call.available, false)
  assert.equal(card.call.summary, null)
  assert.equal(card.call.transcript.length, 0)
  const none = buildClientCard({ candidate })
  assert.equal(none.call.available, false)
  assert.equal(none.facts.find((f) => f.label === "Current CTC")?.value, "6 LPA")
})
