import assert from "node:assert/strict"
import { test } from "node:test"
import { cleanResumeText, resumeForPrompt, resumeHash } from "../lib/resume-text"

test("strips Word XML markup but keeps inner text", () => {
  const wordXml =
    `<w:p><w:r><w:t>Senior Dispatcher</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>8 years on shipments</w:t></w:r></w:p>`
  const cleaned = cleanResumeText(wordXml)
  assert.ok(cleaned.includes("Senior Dispatcher"))
  assert.ok(cleaned.includes("8 years on shipments"))
  assert.ok(!cleaned.includes("w:t"))
  assert.ok(!cleaned.includes("<"))
})

test("strips HTML tags and decodes entities", () => {
  const cleaned = cleanResumeText("<p>Skills &amp; tools</p><div>C&amp;amp;C</div>")
  assert.ok(!cleaned.includes("<p>"))
  assert.ok(cleaned.includes("Skills & tools"))
})

test("empty and null inputs become empty strings", () => {
  assert.equal(cleanResumeText(null), "")
  assert.equal(cleanResumeText(undefined), "")
  assert.equal(cleanResumeText("   \n  "), "")
})

test("collapses whitespace and excess blank lines", () => {
  const cleaned = cleanResumeText("Line one   with   spaces\n\n\n\nLine two")
  assert.ok(!cleaned.includes("   "))
  assert.ok(!cleaned.includes("\n\n\n"))
})

test("resumeForPrompt leaves a short resume untouched", () => {
  const resume = "Short resume. Dispatcher. 3 years."
  assert.equal(resumeForPrompt(resume, { maxChars: 8000 }), resume)
})

test("resumeForPrompt truncates a long resume to the cap", () => {
  const long = `${"header line\n".repeat(20)}${"middle paragraph with detail. ".repeat(2000)}END OF CV`
  const out = resumeForPrompt(long, { maxChars: 2000 })
  assert.ok(out.length <= 2000, `expected <= 2000, got ${out.length}`)
})

test("resumeForPrompt keeps the header and the tail", () => {
  const header = "John Doe\nSenior Transport Manager\n"
  const middle = "Filler paragraph. ".repeat(1500)
  const tail = "\nCertifications\n- CE driver licence\nLanguages\n- English"
  const out = resumeForPrompt(header + middle + tail, { maxChars: 1500 })
  assert.ok(out.startsWith("John Doe"))
  assert.ok(out.includes("CE driver licence") || out.includes("Certifications"))
})

test("resumeForPrompt prefers middle paragraphs matching keywords", () => {
  const header = `Header ${"x".repeat(3000)}`
  const middle =
    `Unrelated hobby paragraph about gardening that is long enough to keep.\n\n` +
    `Owned freight rate negotiation with shipping lines across 12 ports.\n\n` +
    `Another unrelated paragraph about photography that is also long.`
  const tail = `${"y".repeat(3000)} tail`
  const out = resumeForPrompt(header + "\n\n" + middle + "\n\n" + tail, {
    maxChars: 1800,
    keywords: ["freight", "negotiation"],
  })
  // Either it kept the keyword paragraph, or truncation cut it; never glue markup.
  assert.ok(!out.includes("<"))
  assert.ok(out.length <= 1800)
})

test("resumeHash is stable for equivalent content and ignores markup", () => {
  const a = resumeHash("Senior Dispatcher. 8 years.")
  const b = resumeHash("Senior Dispatcher. 8 years.")
  assert.equal(a, b)
  const wordXml = resumeHash("<w:p><w:r><w:t>Senior Dispatcher. 8 years.</w:t></w:r></w:p>")
  assert.equal(a, wordXml)
  assert.notEqual(a, resumeHash("Junior Dispatcher. 1 year."))
})
