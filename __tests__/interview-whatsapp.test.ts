import { test } from "node:test"
import assert from "node:assert/strict"
import { components, flowData, flowToken, meetCode, nfmFlowToken, parseFlowToken } from "../lib/interview-whatsapp-rules"
import { INTERVIEW_TEMPLATES, metaPayload } from "../whatsapp/interview-templates"

const ID = "510c6934-52a2-45a3-9f85-b6423222bd25"

test("flow token round-trips and rejects junk", () => {
  assert.deepEqual(parseFlowToken(flowToken(ID, 2)), { interviewId: ID, round: 2 })
  assert.equal(parseFlowToken("abc"), null)
  assert.equal(parseFlowToken(`iv:${ID}`), null)
})

test("pick message: body vars never empty, Flow button carries token + times", () => {
  const data = flowData({ clientName: "OSL Logistics", jobTitle: "Fleet Manager", how: "Google Meet video call", slots: [{ start: "2026-12-07T05:30:00.000Z" }] })
  assert.deepEqual(data.slots.map((s) => s.id), ["s0", "none", "no"])
  const c = components("pick", { first: "", company: "OSL Logistics", role: "", token: flowToken(ID, 0), data })!
  const body = c.components[0].parameters.map((p: any) => p.text)
  assert.deepEqual(body, ["there", "OSL Logistics", "the role"])
  assert.equal(c.components[1].sub_type, "flow")
  assert.equal(c.components[1].parameters[0].action.flow_token, `iv:${ID}:0`)
})

test("confirmed needs a Meet code; missed carries interview payloads", () => {
  assert.equal(meetCode("https://meet.google.com/cay-qbei-wrx"), "cay-qbei-wrx")
  assert.equal(components("confirmed", { first: "R", company: "C", role: "X", when: "Mon", meetLink: null }), null)
  const ok = components("confirmed", { first: "R", company: "C", role: "X", when: "Mon 11:00", meetLink: "https://meet.google.com/cay-qbei-wrx" })!
  assert.equal(ok.components[0].parameters.length, 4)
  assert.equal(ok.components[1].parameters[0].text, "cay-qbei-wrx")
  const missed = components("missed", { first: "R", company: "C", role: "X", interviewId: ID })!
  assert.equal(missed.components[1].parameters[0].payload, `iv:${ID}:still_interested`)
})

test("every template builds a valid Meta payload", () => {
  for (const t of INTERVIEW_TEMPLATES) {
    const p = metaPayload(t, "123")
    assert.equal(p.category, "UTILITY")
    assert.ok((t.body.match(/\{\{\d\}\}/g) || []).length === t.samples.length, t.name)
    assert.ok(p.components[0].text.length < 1024)
  }
})

test("flow token is read from response_json (Meta's real shape)", () => {
  const nfm = { name: "flow", body: "Sent", response_json: JSON.stringify({ flow_token: `iv:${ID}:0`, choice: "s0", note: "" }) }
  assert.equal(nfmFlowToken(nfm), `iv:${ID}:0`)
  assert.equal(nfmFlowToken({ flow_token: "x" }), "x")
  assert.equal(nfmFlowToken({ response_json: "nope" }), null)
})

test("slot ids stay tied to the client's original list when a time is left out", () => {
  const all = [{ start: "2026-12-07T05:30:00.000Z" }, { start: "2026-12-07T09:30:00.000Z" }, { start: "2026-12-08T06:30:00.000Z" }]
  const d = flowData({ clientName: "C", jobTitle: "J", how: "", slots: [all[0], all[2]], all })
  assert.deepEqual(d.slots.map((s) => s.id), ["s0", "s2", "none", "no"])
})
