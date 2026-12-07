/** Database side of sharing with the employer portal (see lib/portal-share.ts). */
import { supabaseAdmin } from "@/lib/supabase"
import { redis } from "@/lib/redis"

/** The employer portal caches per client; one bump shows new shares at once. */
export async function bumpEmployerCache(clientId: string, shareCandidateIds: string[] = []) {
  if (!redis) return
  try {
    await redis.incr(`emp:${clientId}:ver`)
    for (const id of shareCandidateIds) await redis.del(`emp:card:${id}`)
  } catch {}
}

export const SHAREABLE_STATUSES = ["shortlist", "client_review"]

export interface ShareCandidateInput {
  applicationId: string
  candidateId: string
  name: string
  currentRole: string | null
  currentCompany: string | null
  location: string | null
  status: string
  matchScore: number | null
  screeningScore: number | null
  screeningVerdict: string | null
}

export async function loadApplications(jobId: string, applicationIds: string[]): Promise<ShareCandidateInput[]> {
  if (!applicationIds.length) return []
  const { data: apps, error } = (await supabaseAdmin
    .from("applications")
    .select("id, candidate_id, status, match_score, candidates:candidate_id (name, current_role, current_company, location)")
    .eq("job_id", jobId)
    .in("id", applicationIds)) as any
  if (error) throw new Error(error.message)
  const rows = (apps || []).filter((a: any) => a.candidate_id)
  const ids = rows.map((a: any) => String(a.candidate_id))
  const best: Record<string, { score: number; rec: string | null }> = {}
  if (ids.length) {
    const { data: parts } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("candidate_id, ai_score, ai_recommendation")
      .in("candidate_id", ids)
      .eq("job_id", jobId)
    for (const p of parts || []) {
      const s = Number(p?.ai_score ?? 0)
      const k = String(p.candidate_id)
      if (!best[k] || s > best[k].score) best[k] = { score: s, rec: p?.ai_recommendation ?? null }
    }
  }
  return rows.map((a: any) => {
    const c = Array.isArray(a.candidates) ? a.candidates[0] : a.candidates
    const k = String(a.candidate_id)
    return {
      applicationId: String(a.id),
      candidateId: k,
      name: c?.name || "Candidate",
      currentRole: c?.current_role ?? null,
      currentCompany: c?.current_company ?? null,
      location: c?.location ?? null,
      status: String(a.status || ""),
      matchScore: a.match_score ?? null,
      screeningScore: best[k]?.score ?? null,
      screeningVerdict: best[k]?.rec ?? null,
    }
  })
}

/** Candidates whose latest share for this job is still with the client. */
export async function alreadyShared(jobId: string, candidateIds: string[]) {
  const out = new Map<string, { sharedAt: string; status: string }>()
  if (!candidateIds.length) return out
  const { data } = await supabaseAdmin
    .from("shortlist_share_candidates")
    .select("candidate_id, status, created_at, shortlist_shares!inner(job_id)")
    .eq("shortlist_shares.job_id", jobId)
    .in("candidate_id", candidateIds)
    .order("created_at", { ascending: false })
  for (const r of (data || []) as any[]) {
    const k = String(r.candidate_id)
    if (out.has(k)) continue
    out.set(k, { sharedAt: r.created_at, status: r.status || "pending" })
  }
  for (const [k, v] of out) if (v.status === "withdrawn") out.delete(k)
  return out
}

/** A share row, only if it belongs to this job. */
export async function shareRowForJob(jobId: string, shareCandidateId: string) {
  const { data } = await supabaseAdmin
    .from("shortlist_share_candidates")
    .select("id, share_id, application_id, candidate_id, name, current_role, current_company, status, hr_note, shortlist_shares!inner(id, job_id, client_id)")
    .eq("id", shareCandidateId)
    .eq("shortlist_shares.job_id", jobId)
    .maybeSingle()
  if (!data) return null
  const share: any = Array.isArray((data as any).shortlist_shares) ? (data as any).shortlist_shares[0] : (data as any).shortlist_shares
  return { row: data as any, clientId: String(share.client_id || ""), shareId: String(share.id) }
}

/**
 * Client contacts with portal access. Pass a topic for optional emails
 * (new candidates, reminders): contacts who switched it off in the employer
 * portal are left out. Interview emails omit the topic and always go.
 */
export async function portalContacts(clientId: string, topic?: "new_candidates" | "reminders") {
  const { data } = await supabaseAdmin
    .from("client_contacts")
    .select("id, name, email, notify_prefs")
    .eq("client_id", clientId)
    .eq("portal_access", true)
    .is("revoked_at", null)
  return ((data || []) as any[])
    .filter((c) => !topic || c.notify_prefs?.[topic] !== false)
    .map((c) => ({ id: c.id, name: c.name, email: c.email })) as Array<{ id: string; name: string; email: string }>
}
