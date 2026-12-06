/** Pure helpers for interview WhatsApp messages (tested; no database). */
import { fmtIst } from "@/lib/interview-ics"
import { INTERVIEW_TEMPLATES, type WaTemplate } from "@/whatsapp/interview-templates"

type WaKind = WaTemplate["key"]
const nonEmpty = (s: unknown, fallback: string) => String(s ?? "").trim() || fallback

export const flowToken = (interviewId: string, round: number) => `iv:${interviewId}:${round}`
export function parseFlowToken(t: unknown): { interviewId: string; round: number } | null {
  const m = String(t || "").match(/^iv:([0-9a-f-]{36}):(\d+)$/i)
  return m ? { interviewId: m[1], round: Number(m[2]) } : null
}

/** Meet code from a Meet URL ("https://meet.google.com/abc-defg-hij" → "abc-defg-hij"). */
export const meetCode = (link: string | null | undefined) => String(link || "").match(/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i)?.[1] || null


/** The Flow's screen data: heading, subheading and the selectable times. */
export function flowData(i: { clientName: string; jobTitle: string; how: string; slots: { start: string }[]; all?: { start: string }[] }) {
  // Ids are the position in the client's ORIGINAL list, so leaving out a booked time never shifts the others.
  const idOf = (start: string, n: number) => { const k = (i.all || i.slots).findIndex((x) => x.start === start); return `s${k >= 0 ? k : n}` }
  return {
    heading: `Interview with ${i.clientName}`.slice(0, 80),
    subheading: [i.jobTitle, i.how].filter(Boolean).join(" · ").slice(0, 120),
    slots: [
      ...i.slots.map((s, n) => ({ id: idOf(s.start, n), title: `${fmtIst(s.start)}` })),
      { id: "none", title: "None of these work" },
      { id: "no", title: "I'm no longer interested" },
    ],
  }
}

/** Body + button components for one template (pure; tested). */
export function components(kind: WaKind, p: { first: string; company: string; role: string; when?: string; meetLink?: string | null; token?: string; data?: any; interviewId?: string }) {
  const t = INTERVIEW_TEMPLATES.find((x) => x.key === kind)!
  const vars = [nonEmpty(p.first, "there"), nonEmpty(p.company, "the company"), nonEmpty(p.role, "the role")]
  if (/\{\{4\}\}/.test(t.body)) vars.push(nonEmpty(p.when, "the agreed time"))
  const out: any[] = [{ type: "body", parameters: vars.map((text) => ({ type: "text", text })) }]
  if (t.button?.type === "FLOW") out.push({ type: "button", sub_type: "flow", index: "0", parameters: [{ type: "action", action: { flow_token: p.token, flow_action_data: p.data } }] })
  if (t.button?.type === "URL") {
    const code = meetCode(p.meetLink)
    if (!code) return null // no Meet link → caller uses the offline template
    out.push({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] })
  }
  if (t.button?.type === "QUICK_REPLY") t.button.texts.forEach((_, n) => out.push({ type: "button", sub_type: "quick_reply", index: String(n), parameters: [{ type: "payload", payload: `iv:${p.interviewId}:${n === 0 ? "still_interested" : "not_interested"}` }] }))
  return { template: process.env[t.env] || t.name, components: out }
}


/** Meta puts flow_token inside nfm_reply.response_json (older payloads also on nfm_reply). */
export function nfmFlowToken(nfm: any): string | null {
  if (!nfm) return null
  if (typeof nfm.flow_token === "string" && nfm.flow_token) return nfm.flow_token
  try { const j = JSON.parse(nfm.response_json || "{}"); return typeof j.flow_token === "string" ? j.flow_token : null } catch { return null }
}
