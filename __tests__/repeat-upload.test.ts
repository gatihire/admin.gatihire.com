import assert from "node:assert/strict"
import { test } from "node:test"
import { findFileOwner } from "../lib/repeat-upload"

function db(rows: any[], error: any = null) {
  const asked: any[] = []
  const q: any = {
    select: () => q,
    eq: (col: string, val: string) => { asked.push([col, val]); return q },
    limit: async () => ({ data: error ? null : rows, error }),
  }
  return { from: () => q, asked }
}
const row = { id: "c1", name: "A", file_url: "u", uploaded_at: "t", resume_text: "x".repeat(300), resume_parse_state: "parsed" }

test("a file we have already read is recognised by its bytes", async () => {
  const d = db([row])
  const owner = await findFileOwner(d, "abc")
  assert.equal(owner?.id, "c1")
  assert.equal(owner?.alreadyRead, true)
  assert.deepEqual(d.asked, [["file_hash", "abc"]])
})

test("a new file has no owner", async () => {
  assert.equal(await findFileOwner(db([]), "abc"), null)
})

test("a saved file that could not be read is read again", async () => {
  assert.equal((await findFileOwner(db([{ ...row, resume_parse_state: "needs_review" }]), "abc"))?.alreadyRead, false)
  assert.equal((await findFileOwner(db([{ ...row, resume_text: null }]), "abc"))?.alreadyRead, false)
})

test("a failed check does not stop the upload", async () => {
  assert.equal(await findFileOwner(db([], { message: "down" }), "abc"), null)
})

test("no hash, no lookup", async () => {
  const d = db([row])
  assert.equal(await findFileOwner(d, " "), null)
  assert.equal(d.asked.length, 0)
})
