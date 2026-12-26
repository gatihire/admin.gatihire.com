import { logger } from "@/lib/logger"

/** Problems worth an email the same minute. Off until CALL_ALERT_TO is set. */
export type CallAlertKind = "agent_hung_up" | "cannot_hear" | "opt_out_not_saved" | "after_call_failed" | "bad_rating"

const TITLE: Record<CallAlertKind, string> = {
  agent_hung_up: "The agent hung up on a candidate",
  cannot_hear: "A candidate could not hear the agent",
  opt_out_not_saved: "A do-not-call request was not saved",
  after_call_failed: "The follow-up after a call failed",
  bad_rating: "A candidate rated the call Not good",
}

export async function sendCallAlert(kind: CallAlertKind, info: { participantId: string; note: string }): Promise<void> {
  const to = (process.env.CALL_ALERT_TO || "").trim()
  logger.warn(`Call alert: ${TITLE[kind]}`, { kind, ...info })
  if (!to) return
  try {
    const [{ sendHtmlEmail }, { PORTAL_FROM }] = await Promise.all([import("@/lib/mailer"), import("@/lib/portal-share")])
    const safe = info.note.replace(/[<>&]/g, " ")
    await sendHtmlEmail({
      from: PORTAL_FROM(),
      to,
      subject: `Call alert: ${TITLE[kind]}`,
      html: `<p>${TITLE[kind]}.</p><p>${safe}</p><p>Screening row: ${info.participantId}</p>`,
    })
  } catch (e: any) {
    logger.error("Call alert email failed", { kind, error: e?.message })
  }
}
