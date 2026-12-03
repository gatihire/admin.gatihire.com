/**
 * Fetch everything buildClientCard needs for a set of shortlisted candidates
 * on one job, in a handful of queries (not one per candidate).
 */
import { supabaseAdmin } from "@/lib/supabase"
import { buildClientCard, type ClientCard } from "@/lib/client-card"

const PARTICIPANT_COLUMNS =
  "id, candidate_id, job_id, status, call_is_partial, call_duration_seconds, recording_url, transcript_raw, enriched_summary, verdict_json, info_data, info_sources, updated_at"

const CANDIDATE_COLUMNS =
  "id, name, email, phone, current_role, current_company, location, total_experience, total_experience_years, technical_skills, current_ctc, expected_ctc, notice_period, willing_to_relocate, reason_for_switching"

/** Best call for this job: a completed, non-partial call with a summary wins; then the latest. */
function pickParticipant(rows: any[]): any | null {
  if (!rows.length) return null
  const score = (p: any) =>
    (p.call_is_partial === true ? 0 : 4) +
    (p.enriched_summary ? 2 : 0) +
    (p.transcript_raw ? 1 : 0)
  return [...rows].sort(
    (a, b) => score(b) - score(a) || String(b.updated_at).localeCompare(String(a.updated_at))
  )[0]
}

export async function buildClientCardsForJob(
  jobId: string,
  candidateIds: string[],
  hrNotes: Record<string, string | null | undefined> = {}
): Promise<Map<string, { card: ClientCard; participantId: string | null }>> {
  const out = new Map<string, { card: ClientCard; participantId: string | null }>()
  const ids = Array.from(new Set(candidateIds.filter(Boolean)))
  if (!ids.length) return out

  const [{ data: cands, error: candErr }, { data: parts, error: partErr }, { data: fits, error: fitErr }] = await Promise.all([
    supabaseAdmin.from("candidates").select(CANDIDATE_COLUMNS).in("id", ids),
    supabaseAdmin.from("phone_screening_participants").select(PARTICIPANT_COLUMNS).in("candidate_id", ids).eq("job_id", jobId),
    supabaseAdmin.from("candidate_job_fit").select("candidate_id, fit_score, fit_json, summary").in("candidate_id", ids).eq("job_id", jobId),
  ])

  // A failed query must fail the share, not produce empty cards.
  const queryError = candErr || partErr || fitErr
  if (queryError) throw new Error(`client card data: ${queryError.message}`)

  const participantIds = (parts || []).map((p: any) => p.id)
  const { data: recs } = participantIds.length
    ? await supabaseAdmin.from("call_recordings").select("participant_id").in("participant_id", participantIds)
    : { data: [] as any[] }
  const archived = new Set((recs || []).map((r: any) => r.participant_id))

  for (const candidate of cands || []) {
    const cid = String((candidate as any).id)
    const participant = pickParticipant((parts || []).filter((p: any) => String(p.candidate_id) === cid))
    const fit = (fits || []).find((f: any) => String(f.candidate_id) === cid) || null
    const card = buildClientCard({
      candidate,
      participant,
      fit,
      hrNote: hrNotes[cid] ?? null,
      recordingArchived: participant ? archived.has(participant.id) : false,
    })
    out.set(cid, { card, participantId: participant?.id ?? null })
  }
  return out
}
