/**
 * Client decision stages on shortlist_share_candidates.status (Partners Portal):
 *   pending → interview_r1 → interview_r2 → offer, or rejected / on_hold / withdrawn.
 * Admin screens built before the portal speak "approved"; this maps the new
 * stages onto that word so they keep working unchanged.
 */
export const CLIENT_APPROVED_STAGES = ["interview_r1", "interview_r2", "offer"] as const

export function isClientApproved(status: string | null | undefined): boolean {
  return !!status && (CLIENT_APPROVED_STAGES as readonly string[]).includes(status)
}

/** "approved" for any interview/offer stage; otherwise the status as stored. */
export function legacyClientDecision(status: string | null | undefined): string | null {
  if (!status) return null
  return isClientApproved(status) ? "approved" : status
}
