import { NextRequest, NextResponse } from "next/server"
import { buildCallReport, headline, istDay, istToday, reportEmailHtml, shiftDay } from "@/lib/call-report"
import { loadReportCalls } from "@/lib/call-report-data"
import { sendHtmlEmail } from "@/lib/mailer"
import { PORTAL_FROM } from "@/lib/portal-share"

export const runtime = "nodejs"
export const maxDuration = 60

/**
 * Yesterday's call analysis, 8:00 IST (vercel.json). Emailed to CALL_REPORT_TO;
 * nothing is sent until that is set. ?dry=1 returns the numbers without mail,
 * ?day=2026-12-26 picks another day.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET || ""
  const auth = request.headers.get("authorization") || ""
  if (!secret || (auth !== `Bearer ${secret}` && request.headers.get("x-cron-secret") !== secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }
  const asked = request.nextUrl.searchParams.get("day") || ""
  const day = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : shiftDay(istToday(), -1)
  try {
    const { from, to } = istDay(day)
    const report = buildCallReport(await loadReportCalls(from, to), process.env.BOLNA_AGENT_ID_CANARY || process.env.BOLNA_AGENT_ID)
    const recipient = (process.env.CALL_REPORT_TO || "").trim()
    if (request.nextUrl.searchParams.get("dry") === "1" || !recipient || !report.dials) {
      return NextResponse.json({ day, sent: false, headline: headline(report), report })
    }
    const base = (process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin).replace(/\/$/, "")
    await sendHtmlEmail({
      from: PORTAL_FROM(),
      to: recipient,
      subject: `Calls on ${day}: ${headline(report)}`.slice(0, 180),
      html: reportEmailHtml(report, day, `${base}/call-report?day=${day}`),
    })
    return NextResponse.json({ day, sent: true, headline: headline(report) })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Report failed" }, { status: 500 })
  }
}
