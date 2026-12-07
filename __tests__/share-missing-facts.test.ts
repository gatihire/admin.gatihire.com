import { test } from "node:test"
import assert from "node:assert/strict"
import { missingFacts, proofOf } from "../lib/portal-share"

const card = (over: any = {}) => ({
  headline: { name: "A", current_role: null, current_company: null, experience_years: 5, location: "Gurugram", ...(over.headline || {}) },
  facts: over.facts ?? [
    { label: "Current CTC", value: "6 LPA", source: "resume" },
    { label: "Expected CTC", value: "8 LPA", source: "whatsapp" },
    { label: "Notice period", value: "30 days", source: "call" },
  ],
  resume_fit: { score: 70 }, call: { available: false }, contact: { phone: null, email: null },
}) as any

test("complete profile has nothing missing", () => {
  assert.deepEqual(missingFacts(card()), [])
})

test("flags salary, notice, location and experience gaps", () => {
  const m = missingFacts(card({ facts: [{ label: "Current CTC", value: "6 LPA", source: "resume" }], headline: { location: "", experience_years: null } }))
  assert.deepEqual(m.map((x) => x.key), ["expected_ctc", "notice_period", "location", "total_experience_years"])
})

test("blank values count as missing; no card means everything missing", () => {
  assert.deepEqual(missingFacts(card({ facts: [{ label: "Expected CTC", value: "  ", source: "resume" }] })).map((x) => x.key), ["current_ctc", "expected_ctc", "notice_period"])
  assert.equal(missingFacts(null).length, 5)
  assert.equal(proofOf(card()).missing.length, 0)
})
