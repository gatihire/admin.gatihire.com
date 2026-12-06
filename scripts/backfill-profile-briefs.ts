/**
 * One-off: add a profile summary (card.brief) to candidates already shared
 * with clients. Only adds the `brief` key to client_card; nothing else changes.
 *
 *   npx tsx --env-file=.env.local scripts/backfill-profile-briefs.ts          # dry run (prints)
 *   npx tsx --env-file=.env.local scripts/backfill-profile-briefs.ts --write  # saves
 */
import { supabaseAdmin } from "../lib/supabase"
import { generateBrief } from "../lib/profile-brief"
import { bumpEmployerCache } from "../lib/portal-share-data"

async function main() {
  const write = process.argv.includes("--write")
  const { data, error } = await supabaseAdmin
    .from("shortlist_share_candidates")
    .select("id, status, client_card, shortlist_shares!inner(client_id, jobs:job_id (title))")
    .not("client_card", "is", null)
    .neq("status", "withdrawn")
  if (error) throw error
  const todo = ((data || []) as any[]).filter((r) => !r.client_card?.brief)
  console.log(`${todo.length} card(s) without a summary${write ? "" : " (dry run)"}`)
  const clients = new Set<string>()
  let ok = 0, fail = 0
  for (const r of todo) {
    const share = Array.isArray(r.shortlist_shares) ? r.shortlist_shares[0] : r.shortlist_shares
    const title = (Array.isArray(share?.jobs) ? share.jobs[0] : share?.jobs)?.title || "this role"
    const brief = await generateBrief(r.client_card, title)
    if (!brief) { fail++; console.log(`✗ ${r.id}`); continue }
    ok++
    if (!write) { console.log(`• ${r.id}: ${brief.text.slice(0, 90)}…`); continue }
    // Re-read and add only the brief, so a concurrent card update isn't overwritten.
    const { data: fresh } = await supabaseAdmin.from("shortlist_share_candidates").select("client_card").eq("id", r.id).maybeSingle()
    const card = (fresh as any)?.client_card
    if (!card || card.brief) continue
    await supabaseAdmin.from("shortlist_share_candidates").update({ client_card: { ...card, brief } }).eq("id", r.id)
    clients.add(share.client_id)
  }
  // Employer portal caches by client version: bump so the summaries show at once.
  if (write) for (const c of clients) await bumpEmployerCache(c, []).catch(() => {})
  console.log(`done: ${ok} summarised, ${fail} skipped`)
}
main()
