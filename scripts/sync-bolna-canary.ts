/**
 * Create or update the CANARY agent (conversation v2). Never touches the live
 * agent: it refuses to run if both ids are the same.
 *
 *   npx tsx --env-file=.env.local scripts/sync-bolna-canary.ts --check    build and check only, nothing sent
 *   npx tsx --env-file=.env.local scripts/sync-bolna-canary.ts --create   make the agent, prints its id
 *   npx tsx --env-file=.env.local scripts/sync-bolna-canary.ts            update BOLNA_AGENT_ID_CANARY
 */
import { buildBolnaAgentPayload, createBolnaAgent, updateBolnaAgent } from "../lib/bolna"

type Check = [string, boolean, string]

function checks(config: any, prompt: string): Check[] {
  const task = (config?.tasks || [])[0] || {}
  const tc = task.task_config || {}
  const stt = task.tools_config?.transcriber || {}
  return [
    ["prompt under 8k chars", prompt.length < 8000, `${prompt.length}`],
    ["opener is written per call", config?.agent_welcome_message === "{opening_line}", String(config?.agent_welcome_message)],
    ["10-minute cap", Number(tc.call_terminate) === 600, `${tc.call_terminate}`],
    ["'this is your interview' line kept", prompt.includes("This is your interview, and the client will read these answers"), "prompt"],
    ["client named only when asked", prompt.includes("{client_answer}") && prompt.includes("Name the client unless asked"), "prompt"],
    ["AI disclosed when asked", prompt.includes("Yes, I'm an AI assistant"), "prompt"],
    ["hello is never a reason to hang up", String(tc.call_cancellation_prompt || "").includes("are never a reason to end"), "hangup prompt"],
    ["voicemail detection on", tc.voicemail === true, "voicemail"],
    ["temperature 1", Number(task.tools_config?.llm_agent?.llm_config?.temperature) === 1, "llm"],
    ["Flux multilingual", stt.model === "flux-general-multi", `${stt.model}`],
    ["no provider calling window", config?.calling_guardrails == null, "guardrails"],
  ]
}

function report(list: Check[]): boolean {
  for (const [name, ok, where] of list) console.log(`${ok ? "OK  " : "FAIL"} ${name} (${where})`)
  return list.every(([, ok]) => ok)
}

async function main() {
  const base = process.env.PHONE_SCREENING_WEBHOOK_BASE
  if (!base) throw new Error("PHONE_SCREENING_WEBHOOK_BASE is not set")
  const payload = buildBolnaAgentPayload(base, { version: "v2" })
  if (!report(checks(payload.agent_config, payload.agent_prompts.task_1.system_prompt))) process.exit(1)
  if (process.argv.includes("--check")) return

  const body = { agent_config: payload.agent_config, agent_prompts: payload.agent_prompts }
  let id = process.env.BOLNA_AGENT_ID_CANARY
  if (process.argv.includes("--create")) {
    if (id) throw new Error("BOLNA_AGENT_ID_CANARY is already set; run without --create")
    const made: any = await createBolnaAgent(body)
    id = made.data?.agent_id
    if (!made.success || !id) throw new Error(`Create failed: ${JSON.stringify(made).slice(0, 300)}`)
    console.log(`Created. Set BOLNA_AGENT_ID_CANARY=${id}`)
  } else {
    if (!id) throw new Error("BOLNA_AGENT_ID_CANARY is not set; run with --create first")
    if (id === process.env.BOLNA_AGENT_ID) throw new Error("The canary id is the live agent. Stopping.")
    const done = await updateBolnaAgent(id, body)
    if (!done.success) throw new Error(`Update failed: ${JSON.stringify(done).slice(0, 300)}`)
  }
  // Bolna can accept a field and ignore it, so read the agent back.
  const live: any = await (await fetch(`https://api.bolna.ai/v2/agent/${id}`, { headers: { Authorization: `Bearer ${process.env.BOLNA_API_KEY}` } })).json()
  const config = live?.agent_config || live
  const prompt = live?.agent_prompts?.task_1?.system_prompt || config?.agent_prompts?.task_1?.system_prompt || ""
  console.log("\nRead back from Bolna:")
  if (!report(checks(config, prompt))) process.exit(1)
}
main().catch((e) => { console.error(e.message || e); process.exit(1) })
