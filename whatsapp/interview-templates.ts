/**
 * WhatsApp templates for client interviews (candidates only, English, Utility).
 * Single source for: the Meta submission (scripts/create-whatsapp-templates.ts),
 * the docs sheet, and the send code (lib/interview-whatsapp.ts).
 *
 * Body variables: {{1}} first name, {{2}} company, {{3}} role, {{4}} time (where used).
 */
export type WaTemplate = {
  key: "pick" | "pick_reminder" | "new_times" | "confirmed" | "confirmed_offline" | "tomorrow" | "cancelled" | "missed"
  name: string
  env: string
  body: string
  samples: string[]
  button?: { type: "FLOW"; text: string } | { type: "URL"; text: string; url: string; sample: string } | { type: "QUICK_REPLY"; texts: string[] }
  when: string
}

export const INTERVIEW_TEMPLATES: WaTemplate[] = [
  {
    key: "pick", name: "interview_pick_time", env: "WA_TPL_INTERVIEW_PICK",
    body: "Hi {{1}}, {{2}} would like to interview you for the {{3}} role. Please choose a time that suits you.",
    samples: ["Ravi", "OSL Logistics", "Fleet Manager"],
    button: { type: "FLOW", text: "Choose a time" },
    when: "Client asks for an interview",
  },
  {
    key: "pick_reminder", name: "interview_pick_reminder", env: "WA_TPL_INTERVIEW_PICK_REMINDER",
    body: "Hi {{1}}, a reminder to choose your interview time with {{2}} for the {{3}} role.",
    samples: ["Ravi", "OSL Logistics", "Fleet Manager"],
    button: { type: "FLOW", text: "Choose a time" },
    when: "No pick after 6 h and 20 h",
  },
  {
    key: "new_times", name: "interview_new_times", env: "WA_TPL_INTERVIEW_NEW_TIMES",
    body: "Hi {{1}}, {{2}} needs to move your interview for the {{3}} role. Please choose a new time.",
    samples: ["Ravi", "OSL Logistics", "Fleet Manager"],
    button: { type: "FLOW", text: "Choose a time" },
    when: "Client reschedules, declines the invite or missed the interview",
  },
  {
    key: "confirmed", name: "interview_confirmed", env: "WA_TPL_INTERVIEW_CONFIRMED",
    body: "Hi {{1}}, your interview with {{2}} for the {{3}} role is confirmed for {{4}}. You will also get a Google Calendar invite by email.",
    samples: ["Ravi", "OSL Logistics", "Fleet Manager", "Mon 7 Dec, 11:00 am IST"],
    button: { type: "URL", text: "Join Google Meet", url: "https://meet.google.com/{{1}}", sample: "https://meet.google.com/abc-defg-hij" },
    when: "A time is confirmed (Google Meet)",
  },
  {
    key: "confirmed_offline", name: "interview_confirmed_offline", env: "WA_TPL_INTERVIEW_CONFIRMED_OFFLINE",
    body: "Hi {{1}}, your interview with {{2}} for the {{3}} role is confirmed for {{4}}. You will also get the details by email.",
    samples: ["Ravi", "OSL Logistics", "Fleet Manager", "Mon 7 Dec, 11:00 am IST (phone call)"],
    when: "A time is confirmed (phone or in person)",
  },
  {
    key: "tomorrow", name: "interview_tomorrow", env: "WA_TPL_INTERVIEW_TOMORROW",
    body: "Hi {{1}}, a reminder that your interview with {{2}} for the {{3}} role is tomorrow at {{4}}. Please join a few minutes early.",
    samples: ["Ravi", "OSL Logistics", "Fleet Manager", "11:00 am IST"],
    button: { type: "URL", text: "Join Google Meet", url: "https://meet.google.com/{{1}}", sample: "https://meet.google.com/abc-defg-hij" },
    when: "Day before (Google Meet)",
  },
  {
    key: "cancelled", name: "interview_cancelled", env: "WA_TPL_INTERVIEW_CANCELLED",
    body: "Hi {{1}}, {{2}} has cancelled the interview for the {{3}} role. We will be in touch about other opportunities.",
    samples: ["Ravi", "OSL Logistics", "Fleet Manager"],
    when: "Client cancels",
  },
  {
    key: "missed", name: "interview_missed", env: "WA_TPL_INTERVIEW_MISSED",
    body: "Hi {{1}}, we missed you at your interview with {{2}} today. Are you still interested in the {{3}} role?",
    samples: ["Ravi", "OSL Logistics", "Fleet Manager"],
    button: { type: "QUICK_REPLY", texts: ["Yes, still interested", "Not interested"] },
    when: "Candidate didn't join",
  },
]

/** Meta "create template" payload (Flow buttons need the published Flow ID). */
export function metaPayload(t: WaTemplate, flowId: string | null) {
  const components: any[] = [{ type: "BODY", text: t.body, example: { body_text: [t.samples] } }]
  if (t.button?.type === "FLOW") {
    if (!flowId) throw new Error(`${t.name} needs the Flow ID (WA_FLOW_INTERVIEW_PICK)`)
    components.push({ type: "BUTTONS", buttons: [{ type: "FLOW", text: t.button.text, flow_id: flowId, flow_action: "navigate", navigate_screen: "PICK_TIME" }] })
  } else if (t.button?.type === "URL") {
    components.push({ type: "BUTTONS", buttons: [{ type: "URL", text: t.button.text, url: t.button.url, example: [t.button.sample] }] })
  } else if (t.button?.type === "QUICK_REPLY") {
    components.push({ type: "BUTTONS", buttons: t.button.texts.map((text) => ({ type: "QUICK_REPLY", text })) })
  }
  return { name: t.name, language: "en", category: "UTILITY", components }
}
