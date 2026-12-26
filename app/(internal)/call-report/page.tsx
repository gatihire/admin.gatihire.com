import Link from "next/link"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { requireAnyInternalPermission } from "@/lib/server-internal-permissions"
import { BAND_LABEL, ENDING_LABEL, RATING_LABEL, ratingLine, buildCallReport, headline, istDay, istToday, mmss, shiftDay, type ReportCall } from "@/lib/call-report"
import { loadReportCalls } from "@/lib/call-report-data"

export const dynamic = "force-dynamic"

function CallList({ title, empty, calls }: { title: string; empty: string; calls: ReportCall[] }) {
  return (
    <section>
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      {calls.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y rounded-md border text-sm">
          {calls.slice(0, 20).map((c) => (
            <li key={c.participantId} className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 py-2">
              <span className="min-w-0 truncate">{c.name} <span className="text-muted-foreground">{c.role}</span></span>
              <span className="tabular-nums">{mmss(c.durationSec)}{c.score != null ? `, ${c.score}/10` : ""}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export default async function CallReportPage({ searchParams }: { searchParams: Promise<{ day?: string; days?: string }> }) {
  await requireAnyInternalPermission(["analytics.view"])
  const q = await searchParams
  const today = istToday()
  const day = /^\d{4}-\d{2}-\d{2}$/.test(q.day || "") ? q.day! : today
  const days = q.days === "7" ? 7 : 1
  const report = buildCallReport(
    await loadReportCalls(istDay(shiftDay(day, 1 - days)).from, istDay(day).to),
    process.env.BOLNA_AGENT_ID_CANARY || process.env.BOLNA_AGENT_ID
  )
  const tab = (active: boolean) => `rounded-md border px-3 py-1.5 text-sm ${active ? "bg-foreground text-background" : ""}`

  return (
    <Card className="w-full">
      <CardHeader>
        <CardTitle>Call report</CardTitle>
        <CardDescription>{headline(report)}</CardDescription>
        <nav className="flex flex-wrap items-center gap-2 pt-2" aria-label="Report period">
          <Link className={tab(false)} href={`/call-report?day=${shiftDay(day, -1)}`}>Previous day</Link>
          <Link className={tab(days === 1)} href={`/call-report?day=${day}`}>{day === today ? "Today" : day}</Link>
          <Link className={tab(days === 7)} href={`/call-report?day=${day}&days=7`}>Last 7 days</Link>
        </nav>
      </CardHeader>
      <CardContent className="space-y-8">
        <section className="overflow-x-auto">
          <h3 className="mb-2 text-sm font-semibold">Call length by candidate</h3>
          <table className="w-full min-w-[520px] text-left text-sm">
            <thead className="text-muted-foreground">
              <tr>{["Candidate", "Calls", "Average", "Longest", "Minutes", "Hit the limit"].map((h) => <th key={h} className="py-2 pr-4 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody className="tabular-nums">
              {report.bands.map((b) => (
                <tr key={b.band} className="border-t">
                  <td className="py-2 pr-4">{BAND_LABEL[b.band]}</td>
                  <td className="py-2 pr-4">{b.calls}</td>
                  <td className="py-2 pr-4">{b.calls ? mmss(b.avgSec) : "-"}</td>
                  <td className="py-2 pr-4">{b.calls ? mmss(b.longestSec) : "-"}</td>
                  <td className="py-2 pr-4">{b.minutes}</td>
                  <td className="py-2 pr-4">{b.atCap}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <CallList title="Weak candidates kept over 4 minutes" empty="None." calls={report.weakTooLong} />
        <CallList title="Strong candidates without enough time" empty="None." calls={report.strongCutShort} />
        <section>
          <h3 className="mb-2 text-sm font-semibold">How calls ended</h3>
          {Object.keys(report.endings).length === 0 ? (
            <p className="text-sm text-muted-foreground">Recorded once the new call flow is switched on.</p>
          ) : (
            <ul className="grid gap-x-8 text-sm sm:grid-cols-2">
              {Object.entries(report.endings).sort((a, b) => b[1] - a[1]).map(([k, n]) => (
                <li key={k} className="flex justify-between border-b py-1.5"><span>{ENDING_LABEL[k] || k}</span><span className="tabular-nums">{n}</span></li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-sm text-muted-foreground">
            Agent hung up too early: {report.agentHungUp}. Could not hear us: {report.helloLoops}. Outside calling hours: {report.outsideHours}.
          </p>
        </section>
        <section>
          <h3 className="mb-2 text-sm font-semibold">What candidates said</h3>
          <p className="text-sm text-muted-foreground">{report.ratings ? ratingLine(report) : "No ratings yet."}</p>
          {report.reviews.length > 0 && (
            <ul className="mt-2 divide-y rounded-md border text-sm">
              {report.reviews.slice(0, 50).map((c) => (
                <li key={c.participantId} className="px-3 py-2">
                  <p className="break-words">{c.review}</p>
                  <p className="text-muted-foreground">{c.name}, {c.role}{c.rating != null ? `, ${RATING_LABEL[c.rating] || c.rating}` : ""}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </CardContent>
    </Card>
  )
}
