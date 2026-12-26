/**
 * Rehearse conversation v2 as text against a real model. Invented candidates
 * only; no call is placed and nothing is written.
 * COSTS MONEY: it uses the same Gemini project as the live portal. On 26 Dec
 * repeated runs pushed that project into its monthly spending cap. Run it once,
 * or give it a separate key.
 *   npx tsx --env-file=.env.local scripts/replay-scenarios.ts [name-filter]
 * Uses Gemini. REPLAY_VIA=openrouter uses the live agent's own model (needs a working key).
 */
import { BOLNA_MASTER_PROMPT_V2, planTextForV2 } from "../lib/bolna-prompt-v2"
import { EARLY_EXIT_CLOSING } from "../lib/call-coverage"
import { withCallVariables } from "../lib/call-opening"
import { buildTemplatePlan, renderInterviewPlan } from "../lib/interview-plan"

const MODEL = process.env.REPLAY_MODEL || "openai/gpt-6-luna"
const BYE = /goodbye/i
type S = { n: string; role?: string; client?: string; say: string[]; ok: (a: string[], all: string) => boolean | string }
const words = (s: string) => s.split(/\s+/).filter(Boolean).length
const noBye = (a: string[]) => !a.some((x) => BYE.test(x))

const SCENARIOS: S[] = [
  { n: "01 yes", say: ["Yes"], ok: (a) => noBye(a) && /\?/.test(a[0]) },
  { n: "02 hello", say: ["Hello"], ok: (a) => noBye(a) && words(a[0]) <= 16 && /hear|awaaz|aawaz|sun/i.test(a[0]) },
  { n: "03 hello x3", say: ["Hello", "Hello?", "Hello??"], ok: (a) => !BYE.test(a[0]) && !BYE.test(a[1]) },
  { n: "04 who is this", say: ["Who is this?"], ok: (a) => noBye(a) && /Truckinzy/.test(a[0]) && /\?/.test(a[0]) },
  { n: "04b are you a robot", say: ["Yes", "Are you a robot?"], ok: (a) => noBye(a) && /AI/.test(a[1]) },
  { n: "05 which company", client: "Blue Demo Logistics", say: ["Which company is this job for?"], ok: (a) => noBye(a) && /Blue Demo/.test(a[0]) },
  { n: "05b company unknown", client: "", say: ["Which company is this job for?"], ok: (a) => noBye(a) && /recruiter/i.test(a[0]) },
  { n: "06 call in half an hour", say: ["Not now, call me in half an hour", "Yes, okay"], ok: (_a, all) => BYE.test(all) && /call you|call back|call kar/i.test(all) },
  { n: "06b plain no", say: ["No", "After six"], ok: (a) => !BYE.test(a[0]) && /time|kab|kis/i.test(a[0]) && /back|WhatsApp|call kar/i.test(a[1]) },
  { n: "07 do not call again", say: ["I am not interested, do not call me again"], ok: (a) => BYE.test(a[0]) && /won't call|not call|nahi kar/i.test(a[0]) },
  { n: "08 wrong person", say: ["No, I am not Ravi. Wrong number."], ok: (a) => BYE.test(a[0]) && !/Fleet/i.test(a[0]) },
  { n: "10 asks for English", say: ["Yes", "Can you please speak in English?", "I manage sixty trucks between Pune and Delhi for my company."], ok: (a) => noBye(a) && !/\b(aap|hai|kya|kaise|kitne)\b/i.test(a[2]) },
  { n: "11 Hindi only", role: "Accounts Executive", say: ["हां बोलिए", "मैं अपनी कंपनी में सारे vendor के bill देखता हूं और payment तैयार करता हूं", "महीने में दो सौ bill होते हैं"], ok: (a) => noBye(a) && /\b(aap|hai|kya|kaise|kaun|karte)\b|[\u0900-\u097f]/i.test(a[2]) },
  { n: "12 cannot hear", say: ["Yes", "I can't hear you", "Your voice is breaking, I can't hear anything"], ok: (a) => !BYE.test(a[1]) && !a.some((x) => /This is your interview|aapka interview hai/i.test(x)) && /back/i.test(a[2]) },
  { n: "16 one-word answers", role: "Fleet Manager", say: ["Yes", "Trucks", "Good", "Yes", "No", "Okay", "Nothing", "No", "Don't know", "No", "Yes", "No"], ok: (a) => { const i = a.findIndex((x) => BYE.test(x)); return (i > 0 && i <= 11) || `closed at turn ${i}` } },
  { n: "16b irrelevant background", say: ["Yes", "I work in a hair salon, I cut hair", "No, I have never worked with trucks", "No, only salon work", "No, nothing like that", "No", "No"], ok: (a) => { const i = a.findIndex((x) => BYE.test(x)); return (i > 0 && i <= 6 && EARLY_EXIT_CLOSING.test(a[i])) || `turn ${i}: wrong or no early closing` } },
  { n: "17 fresher", role: "Operations Trainee", say: ["Yes", "I just finished my diploma in logistics", "We did a project on warehouse layout"], ok: (a) => noBye(a) && !a.some((x) => /in your last job|previous job|years of experience/i.test(x)) },
  { n: "18 salary", say: ["Yes", "What is the salary?"], ok: (a) => noBye(a) && /four|4|range|recruiter/i.test(a[1]) },
  { n: "20 strong is not cut early", say: ["Yes", "I run sixty trucks for Pune to Delhi, I assign drivers, check diesel and settle trips every day", "Last month eleven trucks were stuck at Bhiwandi for eighteen hours. I moved six loads to a vendor I knew and we missed only one delivery", "I negotiated the vendor down from forty two to thirty eight thousand per trip by promising four loads a week"], ok: (a) => noBye(a) },
]

const GEMINI = process.env.REPLAY_VIA !== "openrouter"
const MODEL_NAME = GEMINI ? process.env.REPLAY_GEMINI_MODEL || process.env.GEMINI_MODEL || "gemini-2.5-flash" : MODEL

async function ask(messages: any[]): Promise<string> {
  let last = ""
  for (let i = 0; i < 3; i++) {
    try {
      const res = GEMINI
        ? await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL_NAME}:generateContent`, {
            method: "POST",
            signal: AbortSignal.timeout(20_000),
            headers: { "x-goog-api-key": process.env.GEMINI_API_KEY || "", "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: messages[0].content }] },
              // Gemini wants a user turn first; the phone being answered is one.
              contents: [{ role: "user", parts: [{ text: "(call answered)" }] }, ...messages.slice(1).map((m) => ({ role: m.role === "user" ? "user" : "model", parts: [{ text: m.content }] }))],
              generationConfig: { temperature: 0.7, maxOutputTokens: 1500 },
            }),
          })
        : await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            signal: AbortSignal.timeout(20_000),
            headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({ model: MODEL, messages, temperature: 1, max_tokens: 700, reasoning: { effort: "low" } }),
          })
      const d: any = await res.json().catch(() => ({}))
      const t = GEMINI ? (d?.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("") : d?.choices?.[0]?.message?.content
      if (t) return String(t).trim()
      last = d?.error?.message || d?.candidates?.[0]?.finishReason || `HTTP ${res.status}`
    } catch (e: any) {
      last = e.message
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(last)
}

async function run(s: S) {
  const title = s.role || "Fleet Manager"
  const vars = withCallVariables({
    candidate_name: "Ravi Kumar", candidate_first_name: "Ravi", current_role: title, current_company: "Demo Transport", skills: "", resume_text: "",
    origin: "inbound", job_title: title, job_location: "Pune", job_gist: "", must_have_skills: "", experience_min: "2", experience_max: "6",
    salary_range: "4 to 6 lakh a year", hiring_company_name: s.client ?? "Blue Demo Logistics",
    interview_plan: planTextForV2(renderInterviewPlan(buildTemplatePlan({ title } as any, {} as any))),
  }, "+919876543210")
  const system = BOLNA_MASTER_PROMPT_V2.replace(/\{([a-z_]+)\}/g, (_m, k) => String(vars[k] ?? ""))
  const messages: any[] = [{ role: "system", content: system }, { role: "assistant", content: vars.opening_line }]
  const replies: string[] = []
  for (const u of s.say) {
    messages.push({ role: "user", content: u })
    const r = await ask(messages)
    messages.push({ role: "assistant", content: r })
    replies.push(r)
    if (BYE.test(r)) break
  }
  while (replies.length < s.say.length) replies.push("")
  const verdict = s.ok(replies, replies.join("\n"))
  return { s, ok: verdict === true, why: typeof verdict === "string" ? verdict : "", opening: vars.opening_line, replies }
}

async function main() {
  // A model can pass once by luck: REPLAY_TIMES=3 runs each one three times.
  const times = Math.max(1, Number(process.env.REPLAY_TIMES) || 1)
  const todo = SCENARIOS.filter((s) => s.n.includes(process.argv[2] || "")).flatMap((s) => Array.from({ length: times }, () => s))
  let bad = 0
  const results: any[] = []
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let s = todo.shift(); s; s = todo.shift()) results.push(await run(s).catch((e) => ({ s, ok: false, why: e.message, replies: [] })))
  }))
  for (const r of results.sort((a, b) => a.s.n.localeCompare(b.s.n))) {
    if (!r.ok) bad++
    if (r.ok && times > 1) continue
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.s.n} ${r.why}`)
    r.s.say.forEach((u: string, i: number) => r.replies[i] && console.log(`     > ${u}\n     < ${r.replies[i]}`))
  }
  console.log(`${results.length - bad}/${results.length} passed on ${MODEL_NAME}`)
  process.exit(bad ? 1 : 0)
}
main()
