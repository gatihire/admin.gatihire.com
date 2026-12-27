import { AI_CALLER_NUMBER, getWhatsAppService } from "@/lib/whatsapp"

/**
 * WhatsApp templates for the after-call journey. Free text only works for 24
 * hours after a candidate last wrote to us; after that Meta needs an approved
 * template. Submitted with scripts/submit-cx-templates.ts and used only when
 * CX_TEMPLATES=on, i.e. after Meta has approved them.
 */
export const CX_TEMPLATES = {
  call_cut_off: {
    body: "Hi {{1}}, sorry, our call about the {{2}} role at {{3}} got cut off. Please choose a time and we will call you again from {{4}}. Thank you.",
    example: ["Ravi", "Fleet Manager", "ABC Logistics", "+91 80 0000 0000"],
    buttons: ["Call Now", "In 1 hour", "Tomorrow Morning"],
  },
  call_choose_time: {
    body: "Hi {{1}}, you asked us to call at another time about the {{2}} role at {{3}}. Please choose a time and we will call you from {{4}}. Thank you.",
    example: ["Ravi", "Fleet Manager", "ABC Logistics", "+91 80 0000 0000"],
    buttons: ["Call Now", "In 1 hour", "Tomorrow Morning"],
  },
  call_back_confirmed: {
    body: "Hi {{1}}, your call about the {{2}} role at {{3}} is booked for {{4}}. We will call from {{5}}. It takes about five minutes.",
    example: ["Ravi", "Fleet Manager", "ABC Logistics", "today, 6:00 pm", "+91 80 0000 0000"],
    buttons: [],
  },
  call_reminder: {
    body: "Hi {{1}}, a reminder: your call about the {{2}} role at {{3}} is {{4}}. We will call from {{5}}. If the time does not suit you, choose another below.",
    example: ["Ravi", "Fleet Manager", "ABC Logistics", "today, 6:00 pm", "+91 80 0000 0000"],
    buttons: ["In 1 hour", "Today Evening", "Tomorrow Morning"],
  },
  call_rating: {
    body: "Hi {{1}}, thank you for completing your call about the {{2}} role at {{3}}. How was the call? Your answer does not affect your application.",
    example: ["Ravi", "Fleet Manager", "ABC Logistics"],
    buttons: ["Good", "Okay", "Not good"],
  },
  role_closed: {
    body: "Hi {{1}}, the {{2}} role at {{3}} has closed, so we will not call at the time you booked. We will message you if another role fits.",
    example: ["Ravi", "Fleet Manager", "ABC Logistics"],
    buttons: [],
  },
} as const satisfies Record<string, { body: string; example: string[]; buttons: string[] }>

export type CxTemplate = keyof typeof CX_TEMPLATES

export function cxTemplatesReady(): boolean {
  return String(process.env.CX_TEMPLATES || "").trim().toLowerCase() === "on"
}

export async function sendCxTemplate(
  name: CxTemplate,
  v: { phone: string; candidateName?: string | null; role?: string | null; company?: string | null; when?: string | null }
) {
  if (!cxTemplatesReady()) return { success: false as const, error: "outside the 24-hour window" }
  const clean = (s: string | null | undefined, fallback: string) => String(s || "").replace(/\s+/g, " ").trim() || fallback
  const values = [clean(clean(v.candidateName, "").split(" ")[0], "there"), clean(v.role, "open"), clean(v.company, "our client")]
  if (name === "call_back_confirmed" || name === "call_reminder") values.push(clean(v.when, "soon"))
  if (name !== "role_closed" && name !== "call_rating") values.push(AI_CALLER_NUMBER)
  return getWhatsAppService().sendTemplateMessage({
    to: v.phone,
    templateName: name,
    components: [
      { type: "body", parameters: values.map((text) => ({ type: "text" as const, text })) },
      // A template button sends back only its label unless we give it an id.
      ...(name === "call_rating"
        ? ["cxrate_5", "cxrate_3", "cxrate_1"].map((payload, i) => ({ type: "button" as const, sub_type: "quick_reply" as const, index: String(i), parameters: [{ type: "payload" as const, payload }] }))
        : []),
    ] as any,
  })
}
