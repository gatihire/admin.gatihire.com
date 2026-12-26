/**
 * WhatsApp templates for the after-call journey (lib/cx-templates.ts).
 *
 *   npx tsx --env-file=.env.local scripts/submit-cx-templates.ts            show wording and approval status, nothing sent
 *   npx tsx --env-file=.env.local scripts/submit-cx-templates.ts --submit   send the missing ones to Meta for approval
 */
import { CX_TEMPLATES } from "../lib/cx-templates"

const base = `https://graph.facebook.com/${process.env.WHATSAPP_API_VERSION || "v21.0"}/${process.env.WHATSAPP_BUSINESS_ACCOUNT_ID}/message_templates`
const headers = { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, "Content-Type": "application/json" }

async function main() {
  const submit = process.argv.includes("--submit")
  for (const [name, t] of Object.entries(CX_TEMPLATES)) {
    const found: any = await (await fetch(`${base}?name=${name}&fields=name,status,category,rejected_reason`, { headers })).json()
    if (found.error) throw new Error(found.error.message)
    const live = (found.data || []).find((d: any) => d.name === name)
    console.log(`${name}: ${live ? `${live.status} ${live.category}` : "not submitted"}`)
    if (live || !submit) continue
    const components: any[] = [{ type: "BODY", text: t.body, example: { body_text: [t.example] } }]
    if (t.buttons.length) components.push({ type: "BUTTONS", buttons: t.buttons.map((text) => ({ type: "QUICK_REPLY", text })) })
    const res: any = await (await fetch(base, { method: "POST", headers, body: JSON.stringify({ name, language: "en", category: "UTILITY", components }) })).json()
    console.log(res.error ? `  not accepted: ${res.error.error_user_msg || res.error.message}` : `  submitted: ${res.status}`)
  }
}
main().catch((e) => { console.error(e.message); process.exit(1) })
