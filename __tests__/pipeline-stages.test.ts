import assert from "node:assert/strict"
import { test } from "node:test"
import {
  PIPELINE_COLUMNS,
  STAGE_SELECT_OPTIONS,
  nextStage,
  resolveStage,
  resolveStageValue,
  stageLabelSafe,
  stageNeedsConfirmation,
} from "../components/job-pipeline-stages"

test("the board and the List's status controls share one stage model", () => {
  const ids = STAGE_SELECT_OPTIONS.map((option) => option.id)

  for (const column of PIPELINE_COLUMNS) {
    assert.ok(ids.includes(column.id), `${column.id} must be selectable from the List`)
  }

  // The two stages that used to be missing from the List's local 7-stage list.
  assert.ok(ids.includes("hr_review"))
  assert.ok(ids.includes("client_review"))

  // Rejected is a destination from a List card even though it is not a column.
  assert.ok(ids.includes("rejected"))
})

test("every stage appears exactly once", () => {
  const ids = STAGE_SELECT_OPTIONS.map((option) => option.id)
  assert.equal(new Set(ids).size, ids.length)
})

test("legacy application statuses resolve instead of rendering a blank field", () => {
  assert.equal(resolveStage("screening"), "hr_review")
  assert.equal(resolveStage("human_review"), "hr_review")
  assert.equal(resolveStage("hold"), "hr_review")
  assert.equal(resolveStage("phone_call"), "ai_screen")
  assert.equal(resolveStage("in_pipeline"), "applied")

  assert.equal(resolveStageValue("screening"), "hr_review")
  assert.equal(resolveStageValue("rejected"), "rejected")
  assert.equal(stageLabelSafe("hr_review"), "HR Review")
  assert.equal(stageLabelSafe("client_review"), "Client Review")
  assert.equal(stageLabelSafe("rejected"), "Rejected")
})

test("forward movement from HR Review lands on Shortlist", () => {
  assert.equal(nextStage("hr_review"), "shortlist")
  assert.equal(nextStage("client_review"), "interview")
  assert.equal(nextStage("hired"), null)
})

test("stage changes that go in front of a client or end the pipeline still confirm", () => {
  for (const stage of ["shortlist", "client_review", "interview", "offer", "hired", "rejected"]) {
    assert.equal(stageNeedsConfirmation(stage), true, `${stage} must confirm`)
  }
  assert.equal(stageNeedsConfirmation("hr_review"), false)
  assert.equal(stageNeedsConfirmation("ai_screen"), false)
})
