import assert from "node:assert/strict"
import { test } from "node:test"

// The module pulls in the shared Supabase client at import time. These pure
// functions never touch the network, but the import must not throw on missing
// env in CI, so set placeholders before the dynamic import.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= "http://localhost:54321"
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= "test-anon-key"
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-key"

type AnalysisModule = typeof import("../lib/interview-analysis")
type InterviewPlan = import("../lib/interview-plan").InterviewPlan
type InterviewEvidenceItem = import("../lib/interview-analysis").InterviewEvidenceItem

async function load(): Promise<AnalysisModule> {
  return import("../lib/interview-analysis")
}

const TRANSCRIPT = [
  "Agent: Aapne kitni shipments handle ki hain per month?",
  "Candidate: I personally handled about 40 shipments a month across 12 ports.",
  "Agent: Kaunsa licence hai?",
  "Candidate: I have a commercial driving licence and a forklift permit.",
].join("\n")

test("isGroundedQuote accepts a verbatim span", async () => {
  const { isGroundedQuote } = await load()
  assert.ok(isGroundedQuote("handled about 40 shipments a month", TRANSCRIPT))
})

test("isGroundedQuote normalises whitespace and punctuation", async () => {
  const { isGroundedQuote } = await load()
  assert.ok(isGroundedQuote("I personally handled   about 40 shipments a month across 12 ports.", TRANSCRIPT))
  assert.ok(isGroundedQuote("handled about 40 shipments a month across 12 ports", TRANSCRIPT))
})

test("isGroundedQuote rejects fabricated or too-short quotes", async () => {
  const { isGroundedQuote } = await load()
  assert.ok(!isGroundedQuote("handled 400 shipments a month", TRANSCRIPT))
  assert.ok(!isGroundedQuote("haan", TRANSCRIPT))
  assert.ok(!isGroundedQuote("", TRANSCRIPT))
  assert.ok(!isGroundedQuote(null, TRANSCRIPT))
  assert.ok(!isGroundedQuote("commercial driving licence", ""))
})

function makePlan(): InterviewPlan {
  return {
    version: 3,
    job_id: "job-1",
    generated_at: new Date().toISOString(),
    language: "bilingual",
    call_shape: { target_seconds: 420, hard_cap_seconds: 600, topics: 1, max_digs_per_topic: 2 },
    topics: [
      {
        id: "freight_volume",
        label: "Monthly freight volume",
        source: "jd_must_have",
        must_have: true,
        order: 1,
        ask: "Kitni shipments har mahine hoti hain?",
        ask_en: "How many shipments a month?",
        digs: [],
        strong: "Names a number and scope",
        weak: "No example",
        resume_hook: null,
      },
    ],
    dealbreakers: [],
  }
}

function evidenceItem(overrides: Partial<InterviewEvidenceItem> = {}): InterviewEvidenceItem {
  return {
    must_have_id: "freight_volume",
    topic_id: "freight_volume",
    label: "Monthly freight volume",
    asked: true,
    question_quote: null,
    question_timestamp: null,
    answer_quote: "I personally handled about 40 shipments a month across 12 ports.",
    answer_timestamp: null,
    status: "verified",
    strength: 4,
    grounded: true,
    rationale: "",
    red_flags: [],
    follow_up_used: null,
    cv_claim: null,
    cv_status: "met",
    cv_vs_call: "consistent",
    ...overrides,
  }
}

test("a CV overclaim (CV met, call not verified) yields a negative delta", async () => {
  const { buildInterviewAnalysis } = await load()
  const analysis = buildInterviewAnalysis(
    {
      participantId: "p-1",
      transcript: TRANSCRIPT,
      plan: makePlan(),
      fit: { fit_score: 90, must_haves: [{ id: "freight_volume", label: "Monthly freight volume", status: "met", weight: 3 }] },
      durationSeconds: 240,
    },
    {
      items: [evidenceItem({ status: "partial", strength: 2, cv_status: "met", cv_vs_call: "overclaim" })],
      unplanned: [],
      notes: "",
    }
  )
  assert.ok(analysis.cv_vs_call_delta != null && analysis.cv_vs_call_delta < 0)
  assert.equal(analysis.cv_evidence_score, 90)
  assert.ok(analysis.interview_evidence_score < analysis.cv_evidence_score!)
})

test("not_asked items are excluded from scoring, not counted as weakness", async () => {
  const { buildInterviewAnalysis } = await load()
  const analysis = buildInterviewAnalysis(
    {
      participantId: "p-1",
      transcript: TRANSCRIPT,
      plan: makePlan(),
      fit: { fit_score: 70, must_haves: [] },
      durationSeconds: 240,
    },
    {
      items: [evidenceItem({ status: "not_asked", grounded: true, answer_quote: null, strength: null })],
      unplanned: [],
      notes: "",
    }
  )
  assert.equal(analysis.recommendation, "hold_insufficient_evidence")
  assert.equal(analysis.counts.not_asked, 1)
})

test("strong grounded evidence with full coverage recommends strong_yes", async () => {
  const { buildInterviewAnalysis } = await load()
  const analysis = buildInterviewAnalysis(
    {
      participantId: "p-1",
      transcript: TRANSCRIPT,
      plan: makePlan(),
      fit: { fit_score: 90, must_haves: [] },
      durationSeconds: 300,
    },
    { items: [evidenceItem()], unplanned: [], notes: "" }
  )
  assert.equal(analysis.interview_evidence_score, 100)
  assert.equal(analysis.recommendation, "strong_yes")
  assert.equal(analysis.pattern, "aligned")
  assert.ok(analysis.coverage.coverage_ok)
})

test("a short call can never be a clean yes", async () => {
  const { buildInterviewAnalysis } = await load()
  const analysis = buildInterviewAnalysis(
    {
      participantId: "p-1",
      transcript: TRANSCRIPT,
      plan: makePlan(),
      fit: { fit_score: 80, must_haves: [] },
      durationSeconds: 45,
    },
    { items: [evidenceItem()], unplanned: [], notes: "" }
  )
  assert.equal(analysis.recommendation, "hold_insufficient_evidence")
  assert.equal(analysis.analysis_status, "provisional")
  assert.ok(analysis.confidence < 1)
})

test("ungrounded evidence does not inflate the score", async () => {
  const { buildInterviewAnalysis } = await load()
  const analysis = buildInterviewAnalysis(
    {
      participantId: "p-1",
      transcript: TRANSCRIPT,
      plan: makePlan(),
      fit: { fit_score: null, must_haves: [] },
      durationSeconds: 300,
    },
    {
      items: [evidenceItem({ grounded: false, answer_quote: "fabricated quote not in transcript" })],
      unplanned: [],
      notes: "",
    }
  )
  assert.notEqual(analysis.recommendation, "strong_yes")
  assert.ok(analysis.interview_evidence_score < 100)
})

test("contradicting a CV-met must-have is a hard no", async () => {
  const { buildInterviewAnalysis } = await load()
  const analysis = buildInterviewAnalysis(
    {
      participantId: "p-1",
      transcript: TRANSCRIPT,
      plan: makePlan(),
      fit: { fit_score: 85, must_haves: [{ id: "freight_volume", label: "Monthly freight volume", status: "met", weight: 3 }] },
      durationSeconds: 300,
    },
    {
      items: [evidenceItem({ status: "contradicted", strength: 0, cv_status: "met", cv_vs_call: "contradiction" })],
      unplanned: [],
      notes: "",
    }
  )
  assert.equal(analysis.recommendation, "no")
})

test("CV underclaim (CV not_met, call verified) is a positive delta", async () => {
  const { buildInterviewAnalysis } = await load()
  const analysis = buildInterviewAnalysis(
    {
      participantId: "p-1",
      transcript: TRANSCRIPT,
      plan: makePlan(),
      fit: { fit_score: 40, must_haves: [{ id: "freight_volume", label: "Monthly freight volume", status: "not_met", weight: 3 }] },
      durationSeconds: 300,
    },
    { items: [evidenceItem({ cv_status: "not_met", cv_vs_call: "underclaim" })], unplanned: [], notes: "" }
  )
  assert.ok(analysis.cv_vs_call_delta != null && analysis.cv_vs_call_delta > 0)
  assert.equal(analysis.pattern, "cv_underclaim")
})

test("no CV score leaves delta null", async () => {
  const { buildInterviewAnalysis } = await load()
  const analysis = buildInterviewAnalysis(
    { participantId: "p-1", transcript: TRANSCRIPT, plan: makePlan(), fit: null, durationSeconds: 300 },
    { items: [evidenceItem()], unplanned: [], notes: "" }
  )
  assert.equal(analysis.cv_evidence_score, null)
  assert.equal(analysis.cv_vs_call_delta, null)
})

test("an ungrounded verified claim is downgraded and labelled consistently", async () => {
  const { normaliseEvidenceItems } = await load()
  const mustHaves = [{ id: "freight_volume", label: "Monthly freight volume", status: "not_met", weight: 3 }] as any
  const byId = new Map([
    [
      "freight_volume",
      { asked: true, status: "verified", strength: 4, answer_quote: "I handled 500 shipments a month" },
    ],
  ])
  const [item] = normaliseEvidenceItems(mustHaves, byId, TRANSCRIPT)
  assert.equal(item.status, "not_answered")
  assert.equal(item.grounded, false)
  assert.equal(item.answer_quote, null)
  // The label must describe the row the recruiter actually sees, not the
  // model's rejected claim.
  assert.equal(item.cv_vs_call, "unresolved")
})
