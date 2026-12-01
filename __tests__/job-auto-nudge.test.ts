import assert from "node:assert/strict"
import { test } from "node:test"
import {
  autoNudgeConfig,
  normalizeMatchPercent,
  resolveAutoNudgeMinScore,
  selectAutoNudgeRecipients,
} from "../lib/job-auto-nudge-core"

test("normalizeMatchPercent handles both stored scales", () => {
  assert.equal(normalizeMatchPercent(0.8), 80)
  assert.equal(normalizeMatchPercent(1), 100)
  assert.equal(normalizeMatchPercent(0.4375), 43.75)
  assert.equal(normalizeMatchPercent(100), 100)
  assert.equal(normalizeMatchPercent(83), 83)
  assert.equal(normalizeMatchPercent("0.5"), 50)
  assert.equal(normalizeMatchPercent(null), null)
  assert.equal(normalizeMatchPercent(undefined), null)
  assert.equal(normalizeMatchPercent("nope"), null)
  assert.equal(normalizeMatchPercent(-5), 0)
  assert.equal(normalizeMatchPercent(250), 100)
})

test("resolveAutoNudgeMinScore defaults to 80 and honours env + explicit overrides", () => {
  assert.equal(resolveAutoNudgeMinScore(null, {}), 80)
  assert.equal(resolveAutoNudgeMinScore(undefined, { JOB_AUTO_NUDGE_MIN_SCORE: "72" }), 72)
  assert.equal(resolveAutoNudgeMinScore(65, { JOB_AUTO_NUDGE_MIN_SCORE: "72" }), 65)
  assert.equal(resolveAutoNudgeMinScore(150, {}), 100)
  assert.equal(resolveAutoNudgeMinScore(-10, {}), 0)
  assert.equal(resolveAutoNudgeMinScore(null, { JOB_AUTO_NUDGE_MIN_SCORE: "nope" }), 80)
})

test("autoNudgeConfig has safe defaults and clamps env values", () => {
  const defaults = autoNudgeConfig({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.batchSize, 5)
  assert.equal(defaults.maxRecipients, 50)
  assert.equal(defaults.maxRuns, 10)

  const tuned = autoNudgeConfig({
    JOB_AUTO_NUDGE_ENABLED: "false",
    JOB_AUTO_NUDGE_BATCH_SIZE: "999",
    JOB_AUTO_NUDGE_MAX_RECIPIENTS: "0",
    JOB_AUTO_NUDGE_MAX_RUNS: "3",
  })
  assert.equal(tuned.enabled, false)
  assert.equal(tuned.batchSize, 50)
  assert.equal(tuned.maxRecipients, 1)
  assert.equal(tuned.maxRuns, 3)
})

test("selectAutoNudgeRecipients applies the threshold across both scales", () => {
  const recipients = selectAutoNudgeRecipients({
    matches: [
      { candidate_id: "a", relevance_score: 0.91 }, // 91%
      { candidate_id: "b", relevance_score: 92 }, // 92%
      { candidate_id: "c", relevance_score: 0.79 }, // 79%
      { candidate_id: "d", relevance_score: null },
    ],
    minScore: 80,
  })

  assert.deepEqual(
    recipients.map((r) => [r.candidateId, Math.round(r.matchPercent)]),
    [
      ["b", 92],
      ["a", 91],
    ]
  )
})

test("selectAutoNudgeRecipients unions inbound applications and honours exclusions", () => {
  const recipients = selectAutoNudgeRecipients({
    matches: [
      { candidate_id: "match-1", relevance_score: 0.85 },
      { candidate_id: "already-contacted", relevance_score: 0.99 },
    ],
    applications: [
      { candidate_id: "applicant-1", match_score: 0.8, status: "applied", origin: "inbound" },
      { candidate_id: "applicant-low", match_score: 0.4, status: "applied", origin: "inbound" },
      { candidate_id: "applicant-rejected", match_score: 0.95, status: "rejected", origin: "inbound" },
      { candidate_id: "sourced-app", match_score: 0.9, status: "applied", origin: "outbound" },
    ],
    excludedCandidateIds: ["already-contacted"],
    minScore: 80,
  })

  const byId = new Map(recipients.map((r) => [r.candidateId, r]))
  assert.equal(byId.size, 3)
  assert.equal(byId.get("applicant-1")?.inbound, true)
  assert.equal(byId.get("sourced-app")?.inbound, false)
  assert.equal(byId.get("match-1")?.inbound, false)
  assert.equal(byId.has("applicant-low"), false)
  assert.equal(byId.has("applicant-rejected"), false)
  assert.equal(byId.has("already-contacted"), false)
  assert.equal(byId.get("applicant-1")?.matchPercent, 80)
})

test("selectAutoNudgeRecipients promotes a strong match to inbound when the candidate applied", () => {
  const recipients = selectAutoNudgeRecipients({
    matches: [{ candidate_id: "cand", relevance_score: 1 }],
    applications: [{ candidate_id: "cand", match_score: 0.82, status: "ai_screen", origin: "inbound" }],
    minScore: 80,
  })
  assert.equal(recipients.length, 1)
  assert.equal(recipients[0].inbound, true)
  assert.equal(recipients[0].matchPercent, 100)
})
