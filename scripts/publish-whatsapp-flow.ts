/**
 * Create / update and publish the interview time-picker WhatsApp Flow.
 *
 *   npx tsx --env-file=.env.local scripts/publish-whatsapp-flow.ts            # create draft + upload + show validation (no publish)
 *   npx tsx --env-file=.env.local scripts/publish-whatsapp-flow.ts --publish  # …and publish
 *   WA_FLOW_INTERVIEW_PICK=<id> … --publish                                   # update an existing draft flow
 *
 * Prints the Flow ID: set it as WA_FLOW_INTERVIEW_PICK in admin (.env.local + Vercel).
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

const V = process.env.WHATSAPP_API_VERSION || "v21.0"
const WABA = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || ""
const TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || ""
const G = `https://graph.facebook.com/${V}`

async function call(path: string, init: RequestInit = {}) {
  const r = await fetch(`${G}${path}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...(init.headers || {}) } })
  const j: any = await r.json().catch(() => ({}))
  if (!r.ok || j.error) throw new Error(`${path}: ${j.error?.message || r.status}${j.error?.error_user_msg ? ` (${j.error.error_user_msg})` : ""}`)
  return j
}

async function main() {
  if (!WABA || !TOKEN) throw new Error("WHATSAPP_BUSINESS_ACCOUNT_ID / WHATSAPP_ACCESS_TOKEN missing")
  const publish = process.argv.includes("--publish")
  const json = readFileSync(join(__dirname, "../whatsapp/flows/interview_pick_time.json"), "utf8")

  let id = process.env.WA_FLOW_INTERVIEW_PICK || ""
  if (!id) {
    const created = await call(`/${WABA}/flows`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "GatiHire interview time", categories: ["APPOINTMENT_BOOKING"] }) })
    id = created.id
    console.log(`• Created draft flow ${id}`)
  }

  const form = new FormData()
  form.append("file", new Blob([json], { type: "application/json" }), "flow.json")
  form.append("name", "flow.json")
  form.append("asset_type", "FLOW_JSON")
  const up = await call(`/${id}/assets`, { method: "POST", body: form })
  const errs = up.validation_errors || []
  if (errs.length) {
    console.log("✗ Meta validation errors:")
    for (const e of errs) console.log(`  - ${e.error}: ${e.message}${e.line_start ? ` (line ${e.line_start})` : ""}`)
    process.exit(1)
  }
  console.log("✓ Flow JSON uploaded and valid")

  if (publish) {
    await call(`/${id}/publish`, { method: "POST" })
    console.log("✓ Published")
  } else {
    console.log("(draft only; run with --publish to make it live)")
  }
  const info = await call(`/${id}?fields=id,name,status,validation_errors,preview.invalidate(false)`)
  console.log(`\nWA_FLOW_INTERVIEW_PICK=${info.id}   status=${info.status}`)
  if (info.preview?.preview_url) console.log(`Preview: ${info.preview.preview_url}`)
}

main().catch((e) => { console.error("✗", e.message); process.exit(1) })
