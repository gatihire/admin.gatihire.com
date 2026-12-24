/**
 * Archive recordings for calls that finished before archiving existed, or
 * whose archive attempts all failed. Safe to re-run (already-archived calls
 * are skipped).
 *
 *   npx tsx --env-file=.env.local scripts/backfill-call-recordings.ts [days=30]
 */
import { supabaseAdmin } from "../lib/supabase"
import { archiveRecording } from "../lib/recording-archive"

async function main() {
  const days = Number(process.argv[2] || 30)
  const since = new Date(Date.now() - days * 86400_000).toISOString()
  const { data: rows, error } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("id")
    .not("recording_url", "is", null)
    .gte("updated_at", since)
    .limit(2000)
  if (error) throw error
  const { data: done } = await supabaseAdmin.from("call_recordings").select("participant_id")
  const archived = new Set((done || []).map((r: any) => r.participant_id))
  const todo = (rows || []).filter((r: any) => !archived.has(r.id))
  console.log(`${todo.length} recordings to archive (last ${days} days)`)
  const tally: Record<string, number> = {}
  for (let i = 0; i < todo.length; i += 6) {
    await Promise.all(todo.slice(i, i + 6).map(async (r: any) => {
      const res = await archiveRecording(r.id)
      tally[res.status] = (tally[res.status] || 0) + 1
      if (!res.ok) console.log(r.id, res.status, res.error)
    }))
  }
  console.log(tally)
}
main().catch((e) => { console.error(e); process.exit(1) })
