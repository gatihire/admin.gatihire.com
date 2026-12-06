/**
 * Submit the interview WhatsApp templates to Meta for approval.
 *
 *   npx tsx --env-file=.env.local scripts/create-whatsapp-templates.ts            # dry run: prints payloads
 *   npx tsx --env-file=.env.local scripts/create-whatsapp-templates.ts --submit   # submits (skips ones that already exist)
 *
 * Needs WA_FLOW_INTERVIEW_PICK (published Flow) for the three "Choose a time" templates.
 */
import { INTERVIEW_TEMPLATES, metaPayload } from "../whatsapp/interview-templates"

const V = process.env.WHATSAPP_API_VERSION || "v21.0"
const WABA = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || ""
const TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || ""

async function main() {
  const submit = process.argv.includes("--submit")
  const flowId = process.env.WA_FLOW_INTERVIEW_PICK || null
  const existing = new Set<string>()
  if (submit) {
    const r = await fetch(`https://graph.facebook.com/${V}/${WABA}/message_templates?fields=name&limit=200`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const j: any = await r.json()
    for (const t of j.data || []) existing.add(t.name)
  }
  for (const t of INTERVIEW_TEMPLATES) {
    let payload: any
    try { payload = metaPayload(t, flowId) } catch (e: any) { console.log(`! ${t.name}: ${e.message}`); continue }
    if (!submit) { console.log(`\n# ${t.name}  (${t.when})\n${JSON.stringify(payload, null, 2)}`); continue }
    if (existing.has(t.name)) { console.log(`= ${t.name} already exists`); continue }
    const r = await fetch(`https://graph.facebook.com/${V}/${WABA}/message_templates`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) })
    const j: any = await r.json().catch(() => ({}))
    console.log(r.ok ? `✓ ${t.name} submitted (status ${j.status || "PENDING"})` : `✗ ${t.name}: ${j.error?.error_user_msg || j.error?.message || r.status}`)
  }
}
main()
