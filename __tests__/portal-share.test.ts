import { test } from "node:test"
import assert from "node:assert/strict"
process.env.NEXT_PUBLIC_SUPABASE_URL ||= "http://localhost:54321"
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test"

test("proof rule: a note is required only when nothing backs the candidate", async () => {
  const { proofOf } = await import("../lib/portal-share")
  const bare: any = { facts: [], call: { available: false, verdict: null }, resume_fit: { score: null } }
  assert.equal(proofOf(bare).needsNote, true)
  assert.equal(proofOf(null).needsNote, true)
  assert.equal(proofOf({ ...bare, resume_fit: { score: 72 } }).needsNote, false)
  assert.equal(proofOf({ ...bare, facts: [{ label: "Notice", value: "30 days", source: "whatsapp" }] }).whatsapp, true)
  assert.equal(proofOf({ ...bare, call: { available: true, verdict: "good_fit" } }).call, true)
})

test("mail failures read as plain instructions", async () => {
  const { explainMailError } = await import("../lib/portal-share")
  assert.match(explainMailError(new Error("Missing SMTP_USER/SMTP_PASS and POSTMARK_SERVER_TOKEN")), /isn't set up/)
  assert.match(explainMailError(new Error("Invalid login: 535-5.7.8")), /rejected our login/)
  assert.match(explainMailError(Object.assign(new Error("550 5.1.1 user unknown"), { responseCode: 550 })), /bounced/)
  assert.match(explainMailError(new Error("getaddrinfo ENOTFOUND smtp.x")), /Couldn't reach/)
})

test("share email: personal sign-in link, no phone or CV", async () => {
  const { shareEmailHtml, signInLink } = await import("../lib/portal-share")
  const html = shareEmailHtml({ contactName: "Sunil K", contactEmail: "sunil@acme.com", clientName: "Acme", jobId: "j1", jobTitle: "Fleet <Manager>", location: null, candidates: [{ name: "Ravi", role: "Driver", note: null }], senderName: null })
  assert.ok(html.includes(signInLink("sunil@acme.com", "j1").replace(/&/g, "&amp;")))
  assert.ok(html.includes("Fleet &lt;Manager&gt;"))
  assert.ok(!/\+91|\.pdf/.test(html))
})

test("contact numbers and emails are normalised", async () => {
  const { normaliseWhatsapp, normaliseEmail } = await import("../lib/client-contacts")
  assert.equal(normaliseWhatsapp("98765 43210"), "+919876543210")
  assert.equal(normaliseWhatsapp("+39 333 123 4567"), "+393331234567")
  assert.equal(normaliseWhatsapp(""), null)
  assert.equal(normaliseWhatsapp("12345"), "invalid")
  assert.equal(normaliseEmail(" Sunil@Acme.COM "), "sunil@acme.com")
  assert.equal(normaliseEmail("nope"), null)
})
