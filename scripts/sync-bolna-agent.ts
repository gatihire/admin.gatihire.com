/**
 * Push the live Bolna agent config from lib/bolna.ts.
 *
 * The admin route (/api/bolna/agent) does the same thing behind HR auth, but a
 * prompt fix must not wait on an admin password. This script is the direct
 * path: build the complete payload, PUT it, then read the agent back and assert
 * that the new rules actually landed.
 *
 *   npx tsx --env-file=.env.local scripts/sync-bolna-agent.ts
 */
import { buildBolnaAgentPayload, updateBolnaAgent, internationalAgentId } from "../lib/bolna"

const apiKey = process.env.BOLNA_API_KEY
// `international` syncs the English-only agent used for numbers outside India.
const international = process.argv[2] === "international"
const agentId = international ? internationalAgentId() : process.env.BOLNA_AGENT_ID
const webhookBase = process.env.PHONE_SCREENING_WEBHOOK_BASE

if (!apiKey) throw new Error("BOLNA_API_KEY is not set")
if (!agentId) throw new Error("BOLNA_AGENT_ID is not set")
if (!webhookBase) throw new Error("PHONE_SCREENING_WEBHOOK_BASE is not set")

// The India agent runs conversation v2 since 26 Dec; this script writes v1.
if (!international && process.argv[3] !== "v1") {
  throw new Error("Use scripts/sync-bolna-canary.ts --live. To roll back to the old conversation: sync-bolna-agent.ts hinglish v1")
}

const language = international
  ? "english"
  : (process.argv[2] as "hinglish" | "english" | undefined) || "hinglish"

async function main() {
  const payload = buildBolnaAgentPayload(webhookBase!, { language, international, version: "v1" })

  console.log(`Syncing agent ${agentId} (${language})…`)
  const result = await updateBolnaAgent(agentId!, {
    agent_config: payload.agent_config,
    agent_prompts: payload.agent_prompts,
  })
  if (!result.success) {
    console.error("Update failed", result)
    process.exit(1)
  }

  const res = await fetch(`https://api.bolna.ai/v2/agent/${agentId}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  const live: any = await res.json().catch(() => ({}))
  // GET returns the agent flat; PUT takes the { agent_config, agent_prompts }
  // envelope. Support both so this check keeps working if Bolna aligns them.
  const liveConfig = live?.agent_config || live
  const livePrompt: string =
    live?.agent_prompts?.task_1?.system_prompt ||
    liveConfig?.agent_prompts?.task_1?.system_prompt ||
    ""
  const task = (liveConfig?.tasks || [])[0] || {}
  const tools = task?.tools_config || {}
  const transcriber = tools.transcriber || {}
  const taskConfig = task?.task_config || {}
  const liveBlob = JSON.stringify(live)

  const checks = [
    ["prompt under 8k chars", livePrompt.length < 8000, `${livePrompt.length} chars`],
    ["never ask language preference", international || livePrompt.includes("Never ask which language they prefer"), "prompt"],
    ["closes on evidence, not counts", livePrompt.includes("EVIDENCE, NOT COUNTS") && !livePrompt.includes("at least 9 questions"), "prompt"],
    ["adaptive tracks", livePrompt.includes("ADAPT") && livePrompt.includes("STRETCH TOPIC"), "prompt"],
    ["every topic before depth", livePrompt.includes("Every topic before any extra depth") && livePrompt.includes("NEVER CLOSE WITH A TOPIC UNASKED"), "prompt"],
    international
      ? ["English only", livePrompt.includes("LANGUAGE — English only") && !livePrompt.includes("one switch at most"), "prompt"]
      : ["English default, one switch", livePrompt.includes("English by default, one switch at most"), "prompt"],
    ["early-exit closing", livePrompt.includes("Thank you for walking me through your work"), "prompt"],
    international
      ? ["Deepgram English transcriber", transcriber.provider === "deepgram" && transcriber.language === "en", `provider=${transcriber.provider}/${transcriber.language}`]
      : ["Deepgram Flux multilingual", (process.env.BOLNA_TRANSCRIBER || "flux") !== "flux" || transcriber.model === "flux-general-multi", `model=${transcriber.model}/${transcriber.language}`],
    ["Ayush, masculine Hinglish forms", international || livePrompt.includes("main Ayush bol raha hoon") && !livePrompt.includes("bol rahi hoon,"), "prompt"],
    ["closing waits for a finished answer", international || livePrompt.includes("BEFORE ANY CLOSING"), "prompt"],
    ["short dead air", international || Number(taskConfig.incremental_delay) <= 300, `incremental_delay=${taskConfig.incremental_delay}`],
    ["voice Ashutosh (bulbul:v3, 1.1)", tools.synthesizer?.provider_config?.voice_id === "ashutosh" && tools.synthesizer?.provider_config?.model === "bulbul:v3" && Number(tools.synthesizer?.provider_config?.speed) === 1.1, `voice=${tools.synthesizer?.provider_config?.voice_id}/${tools.synthesizer?.provider_config?.model}/${tools.synthesizer?.provider_config?.speed}`],
    ["warm-up asks about their current company", livePrompt.includes("what do you handle yourself?") && livePrompt.includes("Never ask what a normal day looks like"), "prompt"],
    ["strong calls close after question 13", livePrompt.includes("at most TWO follow-ups") && livePrompt.includes("after question 13 always close"), "prompt"],
    ["pace by answers (10 long / 13 short)", livePrompt.includes("PACE BY ANSWERS") && livePrompt.includes("close by question 10"), "prompt"],
    ["one 'explain properly' for one-word answers", livePrompt.includes("the client will read these answers") && livePrompt.includes("do not add questions"), "prompt"],
    ["fewer filler reactions", livePrompt.includes("Never open two turns in a row with a reaction"), "prompt"],
    ["silence check after 25 s", Number(taskConfig.trigger_user_online_message_after) === 25 && Number(taskConfig.hangup_after_silence) === 60, `online=${taskConfig.trigger_user_online_message_after}/hangup=${taskConfig.hangup_after_silence}`],
    ["unfinished-answer rule", livePrompt.includes("If the answer sounds unfinished"), "prompt"],
    ["strict hangup rule", String(taskConfig.call_cancellation_prompt || "").includes("Ending without first saying a closing line is never allowed"), "call_cancellation_prompt"],
    ["voicemail detection on", taskConfig.voicemail === true, "voicemail"],
    ["backchanneling off (no interruptions)", taskConfig.backchanneling !== true, "backchanneling"],
    ["no-repeat rule", livePrompt.includes("Never ask something they already answered"), "prompt"],
    ["no-experience bridge", livePrompt.includes("If they have not done it"), "prompt"],
    ["Bolna language switcher disabled", !tools.multilingual_config?.enabled, "multilingual_config"],
    ["no blank handoff line", !liveBlob.includes("Let me connect you with"), "live agent"],
    ["no platform goodbye", taskConfig.call_hangup_message == null, "call_hangup_message"],
    ["no calling-hour guardrails", liveConfig?.calling_guardrails == null, "calling_guardrails"],
    ["8-minute cap", Number(taskConfig.call_terminate) === 480, `call_terminate=${taskConfig.call_terminate}`],
    ["air cargo keyword", String(transcriber.keywords || "").includes("air cargo"), "keywords"],
    ["AWB keyword", String(transcriber.keywords || "").includes("AWB"), "keywords"],
    transcriber.model === "flux-general-multi"
      ? ["end-of-turn wait 3 s", Number(transcriber.eot_timeout_ms) === 3000, `eot_timeout_ms=${transcriber.eot_timeout_ms}`]
      : ["endpointing", Number(transcriber.endpointing) === 1400, `endpointing=${transcriber.endpointing}`],
  ]

  let failed = false
  for (const [name, ok, where] of checks as [string, boolean, string][]) {
    console.log(`${ok ? "OK  " : "FAIL"} ${name} (${where})`)
    if (!ok) failed = true
  }
  console.log(`Live prompt length: ${livePrompt.length} chars`)
  if (failed) process.exit(1)
  console.log("Agent sync verified.")
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
