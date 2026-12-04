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

// ── Shortlist labels (admin pipeline) ───────────────────────────────────────

export interface ClientShareInfo {
  shareCandidateId: string
  shareId: string
  status: string
  sharedAt: string
  viewedAt: string | null
  decidedAt: string | null
  decidedBy: string | null
  note: string | null
  reason: string | null
  updatedAt: string | null
  withdrawnAt: string | null
  /** Delivery of the share email: sent | partial | failed | pending | skipped. */
  emailStatus: string | null
}

export interface ClientShareLabel {
  id: string
  label: string
  tone: "neutral" | "info" | "good" | "warn" | "bad"
  /** The moment the label is about, for the right-hand date. */
  at: string | null
  /** Longer explanation for a tooltip. */
  detail: string
}

const REASON_LABEL: Record<string, string> = {
  salary_expectation: "salary",
  experience_gap: "experience",
  skill_gap: "skills",
  location: "location",
  notice_period: "notice period",
  culture_fit: "culture fit",
  position_filled: "position filled",
  other: "other",
}

/** One label per Shortlist / Client review card. `null` share = never shared. */
export function clientShareLabel(s: ClientShareInfo | null | undefined): ClientShareLabel {
  if (!s) return { id: "not_shared", label: "Not shared", tone: "neutral", at: null, detail: "Not sent to the client yet. Select and use Share with client." }
  const by = s.decidedBy ? ` by ${s.decidedBy}` : ""
  switch (s.status) {
    case "withdrawn":
      return { id: "withdrawn", label: "Pulled back", tone: "neutral", at: s.withdrawnAt, detail: "The client sees “No longer available”." }
    case "interview_r1":
      return { id: "r1", label: "Client: first interview", tone: "good", at: s.decidedAt, detail: `Moved to interview${by}. Schedule it.` }
    case "interview_r2":
      return { id: "r2", label: "Client: second interview", tone: "good", at: s.decidedAt, detail: `Moved to round 2${by}.` }
    case "offer":
      return { id: "offer", label: "Client: Offer", tone: "good", at: s.decidedAt, detail: `Moved to offer${by}.` }
    case "on_hold":
      return { id: "hold", label: "Client: On hold", tone: "warn", at: s.decidedAt, detail: `Put on hold${by}.${s.note ? ` “${s.note}”` : ""}` }
    case "rejected":
      return { id: "rejected", label: `Client: not a fit${s.reason ? ` · ${REASON_LABEL[s.reason] || s.reason}` : ""}`, tone: "bad", at: s.decidedAt, detail: `Rejected${by}.${s.note ? ` “${s.note}”` : ""}` }
  }
  if (s.emailStatus === "failed") return { id: "email_failed", label: "Shared · email not sent", tone: "bad", at: s.sharedAt, detail: "In the portal, but the client wasn't emailed. Open Share with client → Retry, or send the sign-in link." }
  if (s.updatedAt) return { id: "updated", label: "Updated · waiting", tone: "info", at: s.updatedAt, detail: "You sent an update; waiting for the client." }
  if (s.viewedAt) return { id: "viewed", label: "Viewed by client", tone: "info", at: s.viewedAt, detail: "The client opened the profile but hasn't decided." }
  return { id: "waiting", label: "Shared · waiting", tone: "info", at: s.sharedAt, detail: "In the client's portal; not opened yet." }
}

/** Counts toward "N shortlisted, not yet shared". */
export function isNotYetShared(stage: string, s: ClientShareInfo | null | undefined) {
  return stage === "shortlist" && (!s || s.status === "withdrawn")
}
