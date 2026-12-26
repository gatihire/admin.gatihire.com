/**
 * Read-only: what the unhappy-flow rules would have decided on past calls.
 *   npx tsx --env-file=.env.local scripts/audit-call-signals.ts [days=60]
 */
import { supabaseAdmin } from "../lib/supabase"
import { readCallSignals } from "../lib/call-signals"
import { classifyEnding, decideNextStep } from "../lib/call-next-step"

async function main() {
  const since = new Date(Date.now() - Number(process.argv[2] || 60) * 86400_000).toISOString()
  const rows: any[] = []
  for (let from = 0; ; from += 500) {
    const { data, error } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("id, call_ended_at, call_duration_seconds, hangup_by, call_hangup_reason, call_attempts, transcript_raw, cls:verdict_json->>_classification_outcome")
      .not("transcript_raw", "is", null).gte("call_ended_at", since).order("id").range(from, from + 499)
    if (error) throw error
    rows.push(...(data || []))
    if ((data || []).length < 500) break
  }
  const tally: Record<string, number> = {}
  for (const r of rows) {
    const signals = readCallSignals({ transcript: r.transcript_raw, hangupBy: r.hangup_by, hangupReason: r.call_hangup_reason })
    const ending = classifyEnding({ classification: r.cls || "screened", durationSec: r.call_duration_seconds || 0, signals })
    const s = decideNextStep({ ending, signals, callsPlaced: Math.max(1, r.call_attempts || 1), now: new Date(r.call_ended_at) })
    tally[ending] = (tally[ending] || 0) + 1
    if (["opted_out", "wrong_person", "not_interested", "callback", "not_now", "already_spoke"].includes(ending)) {
      const said = String(r.transcript_raw).split("\n").filter((l) => /^user:/i.test(l.trim())).map((l) => l.trim().slice(5).trim()).slice(0, 6).join(" | ").slice(0, 260)
      console.log(`${ending}  ${r.id.slice(0, 8)} ${r.call_duration_seconds}s ${r.cls || "-"} -> ${s.callAt?.toISOString().slice(0, 16) || "-"} :: ${said}`)
    }
  }
  console.log({ calls: rows.length, ...tally })
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })
