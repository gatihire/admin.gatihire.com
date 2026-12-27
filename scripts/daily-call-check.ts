/**
 * The daily check, read-only: every number with its target.
 *   npx tsx --env-file=.env.local scripts/daily-call-check.ts [2026-12-27] [days]
 */
import { supabaseAdmin } from "../lib/supabase"
import { loadReportCalls } from "../lib/call-report-data"
import { buildCallReport, headline, istDay, istToday, mmss, shiftDay, ENDING_LABEL, RATING_LABEL } from "../lib/call-report"

const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}% (${a} of ${b})` : "no data")
const line = (name: string, value: string | number, target: string, ok: boolean | null) =>
  console.log(`${ok == null ? "  -  " : ok ? " OK  " : "CHECK"} ${name}: ${value}   [target: ${target}]`)

async function all(build: (from: number, to: number) => any): Promise<any[]> {
  const out: any[] = []
  for (let i = 0; ; i += 1000) {
    const { data, error } = await build(i, i + 999)
    if (error) throw new Error(error.message)
    out.push(...(data || []))
    if ((data || []).length < 1000) return out
  }
}

async function main() {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(process.argv[2] || "") ? process.argv[2] : shiftDay(istToday(), -1)
  const days = Math.max(1, Number(process.argv[3]) || 1)
  const from = istDay(shiftDay(day, 1 - days)).from
  const to = istDay(day).to
  const [a, b] = [from.toISOString(), to.toISOString()]
  const [calls, dials, rows, stops] = await Promise.all([
    loadReportCalls(from, to),
    all((i, j) => supabaseAdmin.from("candidate_activity").select("candidate_id, created_at").eq("event_type", "call_attempted").eq("event_data->>bolna_status", "initiated").gte("created_at", a).lt("created_at", b).order("id").range(i, j)),
    all((i, j) => supabaseAdmin.from("phone_screening_participants").select("id, status, needs_manual_followup, scheduled_call_at, next_retry_at, last_placement_error, whatsapp_history, screening_context, verdict_json, call_ended_at").gte("updated_at", a).order("id").range(i, j)),
    supabaseAdmin.from("contact_suppressions").select("reason", { count: "exact" }).gte("created_at", a).lt("created_at", b),
  ])
  const r = buildCallReport(calls, process.env.BOLNA_AGENT_ID_CANARY || process.env.BOLNA_AGENT_ID)
  const inDay = (t: any) => t >= a && t < b
  const thread = rows.flatMap((x) => (Array.isArray(x.whatsapp_history) ? x.whatsapp_history : []).filter((h: any) => inDay(new Date(h?.at || 0).toISOString())).map((h: any) => ({ ...h, id: x.id })))
  const kind = (k: string) => thread.filter((h) => h.kind === k)

  console.log(`\n${day}${days > 1 ? ` (last ${days} days)` : ""}: ${headline(r)}\n\nCANDIDATE EXPERIENCE`)
  const perDay: Record<string, number> = {}
  for (const d of dials) { const k = `${d.candidate_id}|${istToday(new Date(d.created_at))}`; perDay[k] = (perDay[k] || 0) + 1 }
  const most = Math.max(0, ...Object.values(perDay))
  line("Most calls to one person in a day", most, "3 or fewer", most <= 3)
  line("Calls outside 8 am - 9 pm", r.outsideHours, "0, unless the candidate tapped Call Now", r.outsideHours === 0)
  const finished = calls.filter((c) => c.classification === "screened")
  const thanked = new Set(kind("post_call_message").filter((h) => h.status === "sent").map((h) => h.id))
  const got = finished.filter((c) => thanked.has(c.participantId)).length
  line("Finished and thanked", pct(got, finished.length), "100%", finished.length ? got === finished.length : null)
  const taps = kind("call_booked").length + kind("call_booking_failed").length
  line("Time buttons that worked", pct(kind("call_booked").length, taps), "over 90%", taps ? kind("call_booked").length / taps > 0.9 : null)
  line("Asked for a call back", r.endings.callback || 0, "each one has a next call or an interview", null)
  const lost = rows.filter((x) => inDay(new Date(x.screening_context?.afterCall?.at || 0).toISOString()) && ["callback", "cut_off", "missed"].includes(x.screening_context.afterCall.ending) && !/Waiting for them/.test(x.screening_context.afterCall.note || "") && !x.needs_manual_followup && x.status === "failed" && !x.next_retry_at && !x.scheduled_call_at).length
  line("Left with no next step", lost, "0", lost === 0)
  // Bugs fixed on 27 Dec: these must stay at zero.
  const outToday = (id: string, k: string) => thread.some((h) => h.id === id && h.kind === k)
  const contradicted = finished.filter((c) => outToday(c.participantId, "after_call_cut_off")).length
  line("Finished, but told the call was cut off", contradicted, "0 (an earlier call that day can also count)", contradicted === 0)
  const redial = rows.filter((x) => x.status === "completed" && x.next_retry_at && inDay(new Date(x.call_ended_at || 0).toISOString())).length
  line("Finished, but another call is booked", redial, "0", redial === 0)
  const skipped = kind("rating_request_skipped").length
  line("Asked to rate the call", `${kind("rating_request").length} asked, ${skipped} skipped`, "every finished call", null)
  line("Ratings", r.ratings ? `Good ${r.ratingCounts.good}, Okay ${r.ratingCounts.okay}, Not good ${r.ratingCounts.notGood}` : "none yet", "over 80% Good", r.ratings ? r.ratingCounts.good / r.ratings > 0.8 : null)
  line("Asked us to stop, or wrong number", stops.count ?? "not readable", "read each one", null)

  console.log("\nAI QUALITY")
  line("Talked, then finished the interview", pct(finished.length, r.talked), "over 75%", r.talked ? finished.length / r.talked >= 0.75 : null)
  const answered = calls.filter((c) => c.durationSec > 0)
  const short = answered.filter((c) => c.durationSec < 45 && !["missed"].includes(String(c.signals?.ending))).length
  line("Picked up but under 45 seconds", pct(short, answered.length), "under 30%", answered.length ? short / answered.length < 0.3 : null)
  line("Agent hung up too early", r.agentHungUp, "0", r.agentHungUp === 0)
  line("Candidate could not hear us", r.helloLoops, "0", r.helloLoops === 0)
  line("Weak candidates over 4 minutes", r.weakTooLong.length, "0", r.weakTooLong.length === 0)
  line("Strong candidates without enough time", r.strongCutShort.length, "0", r.strongCutShort.length === 0)
  const unscored = finished.filter((c) => c.score == null).length
  line("Finished but no score", pct(unscored, finished.length), "under 5%", finished.length ? unscored / finished.length < 0.05 : null)
  const tech = calls.filter((c) => /synthesizer|llm_error|carrier internal/i.test(c.hangupReason || "")).length
  line("Calls lost to a system failure", tech, "0", tech === 0)
  const cost = calls.reduce((n, c) => n + c.costUnits, 0)
  line("Recorded call cost per finished interview", finished.length ? (cost / finished.length).toFixed(2) : "no data", "compare week to week", null)

  console.log("\nHOW CALLS ENDED")
  for (const [k, n] of Object.entries(r.endings).sort((x, y) => y[1] - x[1])) console.log(`      ${ENDING_LABEL[k] || k}: ${n}`)
  if (!Object.keys(r.endings).length) console.log("      none recorded")
  console.log("\nLISTEN TO THESE")
  const listen = calls.filter((c) => c.rating === 1 || c.signals?.agentEndedEarly || (c.signals?.helloTurns || 0) >= 2 || (c.durationSec >= 45 && c.classification !== "screened") || r.weakTooLong.includes(c) || r.strongCutShort.includes(c))
  for (const c of listen.slice(0, 12)) console.log(`      ${c.participantId.slice(0, 8)} ${c.name}, ${c.role}: ${mmss(c.durationSec)}, ${ENDING_LABEL[String(c.signals?.ending)] || c.classification || "-"}${c.score != null ? `, score ${c.score}` : ""}${c.rating ? `, ${RATING_LABEL[c.rating]}` : ""}`)
  if (!listen.length) console.log("      none")
  for (const c of r.reviews) console.log(`  review (${RATING_LABEL[c.rating ?? 0] || "-"}): ${c.review}`)
}
main().then(() => process.exit(0), (e) => { console.error(e.message || e); process.exit(1) })
