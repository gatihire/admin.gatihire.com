import { test } from "node:test"
import assert from "node:assert/strict"
import { validateBrief } from "../lib/profile-brief"

const ok = { text: "They are a fleet supervisor with 6 years at a 3PL. Their route planning and team handling fit this role well.", highlights: ["Ran a 120-truck fleet", "Joins in 15 days"], watch: ["Confirm night-shift comfort"] }

test("accepts a grounded, well-formed brief", () => {
  const b = validateBrief(ok, "call")!
  assert.equal(b.highlights.length, 2)
  assert.equal(b.basis, "call")
})
test("rejects contact details and personal attributes", () => {
  assert.equal(validateBrief({ ...ok, text: ok.text + " Call +91 98765 43210." }, "call"), null)
  assert.equal(validateBrief({ ...ok, highlights: ["Email ravi@x.com"] }, "call"), null)
  assert.equal(validateBrief({ ...ok, watch: ["Married, may relocate"] }, "call"), null)
})
test("rejects empty or junk", () => {
  assert.equal(validateBrief(null, "cv"), null)
  assert.equal(validateBrief({ text: "Good." }, "cv"), null)
})
test("caps list lengths", () => {
  const b = validateBrief({ ...ok, highlights: ["aaaaaaa", "bbbbbbb", "ccccccc", "ddddddd"], watch: ["eeeeeee", "fffffff", "ggggggg"] }, "cv")!
  assert.equal(b.highlights.length, 3)
  assert.equal(b.watch.length, 2)
})

test("rejects rejection-sounding wording for the client", () => {
  assert.equal(validateBrief({ ...ok, watch: ["Potential retention risk as overqualified"] }, "call"), null)
  assert.equal(validateBrief({ ...ok, text: ok.text + " They lack B2C experience." }, "call"), null)
  assert.ok(validateBrief({ ...ok, watch: ["Experience with packers and movers clients"] }, "call"))
})
