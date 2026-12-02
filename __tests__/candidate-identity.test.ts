import assert from "node:assert/strict"
import { test } from "node:test"
import {
  emailForInsert,
  isPlaceholderEmail,
  shareStrongLocationToken,
  strongLocationTokens,
} from "../lib/candidate-identity"

test("emailForInsert normalises a real email", () => {
  assert.equal(emailForInsert("  Foo.Bar@Example.COM "), "foo.bar@example.com")
})

test("emailForInsert gives every contact-less resume a unique placeholder", () => {
  const a = emailForInsert("")
  const b = emailForInsert(null)
  assert.match(a, /@unknown\.invalid$/)
  assert.match(b, /@unknown\.invalid$/)
  assert.notEqual(a, b, "two blank-email resumes must not collide on the unique index")
  assert.ok(isPlaceholderEmail(a))
  assert.ok(!isPlaceholderEmail("real@example.com"))
})

test("strongLocationTokens drops generic words", () => {
  assert.deepEqual(strongLocationTokens("Limpopo, South Africa"), ["limpopo"])
  assert.deepEqual(strongLocationTokens("Delhi, India"), ["delhi"])
})

test("shareStrongLocationToken matches when the place differs but overlaps", () => {
  assert.equal(
    shareStrongLocationToken("Limpopo, South Africa", "Marble Hall, Limpopo"),
    true,
  )
})

test("shareStrongLocationToken does not match on country/direction alone", () => {
  assert.equal(shareStrongLocationToken("Delhi, India", "Mumbai, India"), false)
  assert.equal(shareStrongLocationToken("South India", "South Africa"), false)
  assert.equal(shareStrongLocationToken("", "Limpopo"), false)
})
