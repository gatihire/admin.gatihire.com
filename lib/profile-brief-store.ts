/**
 * Write profile summaries onto shared candidates' cards, after the share
 * response has gone out (next/server `after`), so sharing stays instant.
 * Saved in shortlist_share_candidates.client_card.brief.
 */
import { supabaseAdmin } from "@/lib/supabase"
import { bumpEmployerCache } from "@/lib/portal-share-data"
import { generateBrief } from "@/lib/profile-brief"

export async function fillBriefs(shareCandidateIds: string[], opts: { force?: boolean } = {}) {
  const ids = [...new Set(shareCandidateIds.filter(Boolean))]
  if (!ids.length || !process.env.GEMINI_API_KEY) return { done: 0 }
  const { data } = await supabaseAdmin
    .from("shortlist_share_candidates")
    .select("id, client_card, shortlist_shares!inner(client_id, jobs:job_id (title))")
    .in("id", ids)
  const rows = ((data || []) as any[]).filter((r) => r.client_card && (opts.force || !r.client_card.brief))
  const clients = new Set<string>()
  let done = 0
  const queue = [...rows]
  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      const share = Array.isArray(r.shortlist_shares) ? r.shortlist_shares[0] : r.shortlist_shares
      const title = (Array.isArray(share?.jobs) ? share.jobs[0] : share?.jobs)?.title || "this role"
      const brief = await generateBrief(r.client_card, title)
      if (!brief) continue
      // Re-read so a card rebuilt meanwhile isn't overwritten; add only the brief.
      const { data: fresh } = await supabaseAdmin.from("shortlist_share_candidates").select("client_card").eq("id", r.id).maybeSingle()
      const card = (fresh as any)?.client_card
      if (!card) continue
      await supabaseAdmin.from("shortlist_share_candidates").update({ client_card: { ...card, brief } }).eq("id", r.id)
      clients.add(share.client_id)
      done++
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
  for (const c of clients) await bumpEmployerCache(c, []).catch(() => {})
  return { done }
}
