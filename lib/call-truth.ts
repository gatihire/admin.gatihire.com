// Single source of truth for "what actually happened on this call?".
//
// The pipeline card, the AI Screen filters, the candidate timeline, the root
// cause analytics and the results sheet all used to derive call state
// independently — and two of them guessed from elapsed wall-clock time (a call
// sitting 3+ minutes was reported as "failed", and a missing provider status was
// printed as "no answer"). HR was shown states the telephony provider had never
// confirmed.
//
// This module derives a state ONLY from data we actually hold:
//   - a Bolna execution id proves we placed the call and the provider accepted it
//   - a provider status (bolna_status) proves what happened on the call
// No state is ever inferred from how long a row has been sitting in a status.

export type CallTruthState =
  | "not_placed"        // nothing placed from our side, and we know why
  | "awaiting_provider" // call accepted by Bolna, provider has not reported yet
  | "ringing"           // provider says the call is being placed
  | "answered"          // provider says someone picked up and is talking
  | "completed"         // conversation finished normally
  | "voicemail"         // answered by a voicemail/IVR, not a human
  | "no_answer"         // provider rang out with nobody picking up
  | "busy"              // line was busy
  | "partial"           // hung up mid-conversation, no full result
  | "our_side_failed"   // failed before/at the carrier — our/provider fault
  | "rejected"          // Bolna rejected the call (credits, invalid number…)
  | "scheduled"         // a call is booked but its time hasn't arrived
  | "retry_pending"     // call failed, a retry is booked
  | "needs_review"      // finished but the AI/HR must look at it

export interface CallTruth {
  state: CallTruthState
  /** Short label for cards/filters. */
  label: string
  /** One line a human can act on, e.g. "Rang out · attempt 1 of 10 · retry 4:30pm". */
  detail: string
  /** Bucket used by the existing AI Screen sub-section filters. */
  bucket: "pending" | "waiting" | "engaged" | "calling" | "done" | "failed" | "review"
  /** Terminal = no further call will happen on its own. */
  terminal: boolean
  /** True only when Bolna has confirmed this state. */
  providerConfirmed: boolean
  tone: "neutral" | "info" | "progress" | "success" | "warning" | "danger"
  /** Icons/colors keyed by state so every surface renders identically. */
  toneClasses: string
  dotClasses: string
}

const TONE: Record<
  CallTruth["tone"],
  { toneClasses: string; dotClasses: string }
> = {
  neutral: { toneClasses: "text-zinc-600", dotClasses: "bg-zinc-400" },
  info: { toneClasses: "text-blue-700", dotClasses: "bg-blue-500" },
  progress: { toneClasses: "text-indigo-700", dotClasses: "bg-indigo-500 animate-pulse" },
  success: { toneClasses: "text-emerald-700", dotClasses: "bg-emerald-500" },
  warning: { toneClasses: "text-amber-700", dotClasses: "bg-amber-500" },
  danger: { toneClasses: "text-red-700", dotClasses: "bg-red-500" },
}

function fmtTime(iso?: string | null): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ""
  return d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })
}

function fmtDuration(seconds?: number | null): string {
  const s = Number(seconds)
  if (!Number.isFinite(s) || s <= 0) return ""
  const m = Math.floor(s / 60)
  const r = Math.round(s % 60)
  return m > 0 ? `${m}m ${r}s` : `${r}s`
}

function getClassificationOutcome(p: any): string | null {
  // Prefer explicit field if present (future-proof), else verdict_json metadata
  if (p?.classification_outcome) return String(p.classification_outcome)
  const obj = parseVerdict(p)
  return obj?._classification_outcome || obj?.classification_outcome || null
}

function parseVerdict(p: any): any {
  const vj = p?.verdict_json
  if (!vj) return null
  if (typeof vj === "object") return vj
  try {
    return JSON.parse(vj)
  } catch {
    return null
  }
}

function parseScreeningContext(p: any): any {
  const ctx = p?.screening_context
  if (!ctx) return null
  if (typeof ctx === "object") return ctx
  try {
    return JSON.parse(ctx)
  } catch {
    return null
  }
}

function getTranscriptText(p: any): string {
  return String(p?.transcript_raw || p?.transcript || "").trim()
}

/** True only when the candidate actually spoke, not just the AI greeting. */
function hasCandidateTurn(p: any): boolean {
  return /(^|\n)\s*(user|candidate)\s*:/i.test(getTranscriptText(p))
}

/**
 * Evidence strong enough to call a screening "completed", not just "a call
 * happened". Legacy rows often have only a fallback `ai_score` with no
 * transcript, recording or duration — those must not be reported as a finished
 * screening when the carrier never connected the call.
 */
function hasScreenedCallEvidence(p: any): boolean {
  const dur = Number(p?.call_duration_seconds ?? p?.conversation_duration ?? 0)
  if (Number.isFinite(dur) && dur > 0) return true
  if (p?.recording_url) return true
  if (getTranscriptText(p)) return true
  const vj = parseVerdict(p)
  return Boolean(vj && (vj.score != null || vj._classification_outcome))
}

/**
 * Proof that a call produced an outcome we can describe.
 *
 * Deliberately excludes `bolna_execution_id` (only proves placement) and
 * `call_ended_at` (written even for carrier rejections that never connected).
 * Anything here means the provider got far enough to leave a record.
 */
function hasCallOutcomeEvidence(p: any): boolean {
  const dur = Number(p?.call_duration_seconds ?? p?.conversation_duration ?? 0)
  if (Number.isFinite(dur) && dur > 0) return true
  if (p?.recording_url) return true
  if (getTranscriptText(p)) return true
  const vj = parseVerdict(p)
  if (vj && (vj.score != null || vj._classification_outcome || vj._insufficient_evidence)) return true
  if (p?.ai_score != null) return true
  return false
}

export function describeCallEnd(p: any): { who: string; reason: string; short: string } {
  const hangupBy = String(p?.hangup_by || "").toLowerCase()
  const reason = String(p?.call_hangup_reason || p?.call_disconnect_reason || "").toLowerCase()
  const cls = getClassificationOutcome(p)
  let who = "Unknown"
  if (hangupBy === "user" || hangupBy === "candidate" || hangupBy === "customer" || hangupBy === "callee") who = "Candidate"
  else if (hangupBy === "agent" || hangupBy === "assistant" || hangupBy === "bot") who = "AI agent"
  else if (hangupBy === "system" || hangupBy === "provider" || hangupBy === "platform") who = "System"
  if (!p?.hangup_by && /synthesizer|timeout|network|provider|balance|system|error/i.test(reason)) who = "System/auto"
  const reasonText =
    /cannot hear|can't hear|not able to listen|inaudible|no audio|audio/i.test(reason) ? "Audio issue / couldn’t hear" :
    /synthesizer/.test(reason) ? "AI voice/system error" :
    /voicemail/.test(reason) ? "Voicemail" :
    /busy/.test(reason) ? "Line busy" :
    /no-answer|no_answer|unanswered/.test(reason) ? "No answer" :
    /rejected|declined/.test(reason) ? "Call rejected by carrier" :
    /hangup|disconnect/.test(reason) ? "Call disconnected" :
    reason ? reason.replace(/[_-]+/g, " ") : (cls === "not_screened" || cls === "incomplete" ? "Incomplete screening" : "Call ended")
  const short = reasonText === "Call ended" ? "Call ended" :
    who === "Candidate" ? `Candidate ended call · ${reasonText}` :
    who === "AI agent" ? `AI agent ended call · ${reasonText}` :
    who === "System/auto" || who === "System" ? `Auto-cut/system ended call · ${reasonText}` :
    `Call ended · ${reasonText}`
  return { who, reason: reasonText, short }
}

/**
 * Describe a call that has already ended, using the data we hold rather than a
 * provider status string.
 *
 * This exists for rows whose stored `bolna_status` is not a real Bolna state —
 * notably our internal `max_retries` marker — but which clearly carry call
 * evidence. Before this, such a row fell through to the "execution id exists"
 * branch and rendered as "Call placed — awaiting outcome" forever, even after a
 * recording and a finished transcript were on disk (Raghul Kumar, 26 Nov: a
 * 13-second call that ended with `hangup_by = Callee` still showed "awaiting
 * call" and had no reachable result).
 */
function describeEndedCall(
  p: any,
  opts: { statusNote: string }
): CallTruth {
  const duration = p?.call_duration_seconds ?? p?.conversation_duration ?? null
  const dur = fmtDuration(duration)
  const endInfo = describeCallEnd(p)
  const vj = parseVerdict(p)
  const cls = getClassificationOutcome(p)

  if (p?.call_voicemail === true) {
    return truth(
      "voicemail",
      "Went to voicemail",
      `Call placed · answered by voicemail, not a person${dur ? ` · ${dur}` : ""}`,
      { tone: "warning", bucket: "failed", terminal: true, providerConfirmed: true }
    )
  }

  // Nothing suggests the call ever connected. Name the carrier outcome when the
  // hangup reason tells us, otherwise say plainly that the budget ran out.
  const attempts = Number(p?.call_attempts || 0)
  if (!hasCallOutcomeEvidence(p)) {
    const reason = String(p?.call_hangup_reason || p?.call_disconnect_reason || "")
    if (/busy/i.test(reason)) {
      return truth(
        "busy",
        "Line busy",
        `Number was busy · attempt ${attempts} of ${MAX_TOTAL_CALL_ATTEMPTS} · ${opts.statusNote}`,
        { tone: "warning", bucket: "failed", terminal: true }
      )
    }
    if (/unanswered|no[\s-]?answer/i.test(reason)) {
      return truth(
        "no_answer",
        "Didn’t pick up",
        `Rang out, nobody answered · attempt ${attempts} of ${MAX_TOTAL_CALL_ATTEMPTS} · ${opts.statusNote}`,
        { tone: "warning", bucket: "failed", terminal: true }
      )
    }
    return truth(
      "not_placed",
      "Attempt limit reached — no screening result",
      `${reason ? `${reason.replace(/[_-]+/g, " ")} · ` : ""}attempt ${attempts} · ${opts.statusNote}. Send the call again if they should be screened.`,
      { tone: "danger", bucket: "failed", terminal: true }
    )
  }

  const incomplete =
    !hasScreenedCallEvidence(p) ||
    p?.call_is_partial === true ||
    cls === "not_screened" ||
    cls === "incomplete" ||
    cls === "interrupted" ||
    vj?._insufficient_evidence === true ||
    vj?.callback_requested === true ||
    vj?._call_coverage?.closed_before_coverage === true ||
    (!hasCandidateTurn(p) && vj?.score == null && p?.ai_score == null)

  if (incomplete) {
    return truth(
      "partial",
      "1st screening incomplete",
      `${endInfo.short}${dur ? ` · ${dur}` : ""} · attempt ${attempts} of ${MAX_TOTAL_CALL_ATTEMPTS} · review transcript and retry call`,
      { tone: "warning", bucket: "review", terminal: true, providerConfirmed: true }
    )
  }

  return truth(
    "completed",
    "Call completed",
    `Picked up and screened${dur ? ` · ${dur}` : ""}`,
    { tone: "success", bucket: "done", terminal: true, providerConfirmed: true }
  )
}

function truth(
  state: CallTruthState,
  label: string,
  detail: string,
  opts: Partial<Omit<CallTruth, "state" | "label" | "detail">> = {}
): CallTruth {
  const tone = opts.tone ?? "neutral"
  return {
    state,
    label,
    detail,
    bucket: opts.bucket ?? "pending",
    terminal: opts.terminal ?? false,
    providerConfirmed: opts.providerConfirmed ?? false,
    tone,
    toneClasses: TONE[tone].toneClasses,
    dotClasses: TONE[tone].dotClasses,
  }
}

/**
 * Hard ceiling on total placements per participant, across every path
 * (automatic ladder, WhatsApp reply, pipeline "Call Now", manual retry).
 * Lives here so both the truth derivation and the card actions can read it
 * without importing the server-only scheduler.
 */
export const MAX_TOTAL_CALL_ATTEMPTS = 10

const MAX_ATTEMPTS_DEFAULT = MAX_TOTAL_CALL_ATTEMPTS

export function getMaxAttempts(p?: { max_call_attempts?: number | null } | null): number {
  const n = Number(p?.max_call_attempts)
  return Number.isFinite(n) && n >= 1
    ? Math.min(MAX_TOTAL_CALL_ATTEMPTS, Math.round(n))
    : MAX_ATTEMPTS_DEFAULT
}

/**
 * Bolna spells some statuses with hyphens and (depending on the surface) some
 * with underscores, plus a couple of aliases. Normalise once so no surface has
 * to know about the variants — otherwise "in_progress" would silently render as
 * "awaiting outcome".
 */
function normalizeStatus(raw: unknown): string {
  const s = String(raw || "").trim().toLowerCase()
  if (!s) return ""
  switch (s) {
    case "in_progress": return "in-progress"
    case "inprogress": return "in-progress"
    case "no_answer": return "no-answer"
    case "noanswer": return "no-answer"
    case "balance_low": return "balance-low"
    case "cancel": return "canceled"
    case "cancelled": return "canceled"
    case "hangup": return "stopped"
    case "cancel_by_agent": return "canceled"
    case "queued":
    case "initiated":
    case "ringing":
    case "completed":
    case "busy":
    case "stopped":
    case "failed":
    case "error":
      return s
    default: return s
  }
}

/**
 * Derive the real call state. `p` is a `phone_screening_participants` row
 * (joined candidate data optional). Pure — safe to call from render.
 */
/**
 * Why is there no call?
 *
 * The generic "Screening was flagged for a human — no call placed yet" was
 * printed on 295 different candidates, so reading any one of them taught a
 * recruiter nothing. Every stuck row looked identical even though the actual
 * causes were completely different: a call was booked and never placed, a
 * WhatsApp went out and was ignored, a retry never fired.
 *
 * This names the real reason, so the board can be triaged by reading it.
 */
function describeWhyNoCall(p: any): { label: string; detail: string } {
  const attempts = Number(p?.call_attempts || 0)
  const sentAt = p?.whatsapp_sent_at ? new Date(p.whatsapp_sent_at).getTime() : null
  const scheduledAt = p?.scheduled_call_at ? new Date(p.scheduled_call_at).getTime() : null
  const now = Date.now()

  // A call was booked for a time that has passed, and no call happened.
  if (attempts === 0 && scheduledAt && scheduledAt <= now) {
    return {
      label: "Call never placed",
      detail: `A call was booked for ${fmtTime(p.scheduled_call_at)} but it was never placed. Send the call again.`,
    }
  }

  // A retry was booked and never fired.
  if (attempts > 0 && p?.next_retry_at && new Date(p.next_retry_at).getTime() <= now) {
    return {
      label: "Retry never fired",
      detail: `Attempt ${attempts} failed and the retry was never placed. Send the call again.`,
    }
  }

  // We asked on WhatsApp and they never answered — and no call was ever made.
  if (attempts === 0 && sentAt) {
    const hours = Math.max(0, Math.floor((now - sentAt) / 3600000))
    if (hours >= 48) {
      return {
        label: "Gone cold",
        detail: `WhatsApp sent ${hours}h ago, no reply, and no screening call was ever placed. Too late to call cold — close this out or try once.`,
      }
    }
    return {
      label: "No reply yet",
      detail: `WhatsApp sent ${hours}h ago with no reply, and no screening call has been placed yet.`,
    }
  }

  if (attempts === 0) {
    return {
      label: "No call placed",
      detail: "No screening call has been placed for this candidate yet.",
    }
  }

  return {
    label: "Flagged for a human",
    detail: `The AI screening was flagged for a human after ${attempts} attempt${attempts > 1 ? "s" : ""}.`,
  }
}

/**
 * True when the provider call ended but a proper screening did not happen.
 *
 * The useful distinction for retry buttons: `bolna_status="completed"` only
 * means the phone call finished. A row can carry that status and still be a
 * partial screening (agent closed early, coverage gap, candidate cut off).
 * Those rows must be re-diallable; genuinely completed screenings are not.
 */
export function isIncompleteScreening(p: any): boolean {
  return getCallTruth(p).state === "partial"
}

export function getCallTruth(p: any): CallTruth {
  if (!p) {
    return truth("not_placed", "No call placed", "Not started yet", { tone: "neutral", bucket: "pending" })
  }

  const status = String(p.status || "")
  const bolnaStatus = normalizeStatus(p.bolna_status)
  const executionId = p.bolna_execution_id || null
  const attempts = Number(p.call_attempts || 0)
  const maxAttempts = getMaxAttempts(p)
  const retryAt = p.next_retry_at as string | null
  const scheduledAt = p.scheduled_call_at as string | null
  const duration = p.call_duration_seconds ?? p.conversation_duration ?? null
  const voicemail = p.call_voicemail === true
  const hangupReason = p.call_hangup_reason || p.call_disconnect_reason || ""
  const carrier = p.carrier || ""

  // ── 1. Provider-confirmed outcomes. Highest priority: these are facts. ──
  if (bolnaStatus === "completed") {
    const dur = fmtDuration(duration)
    const cls = getClassificationOutcome(p)
    const endInfo = describeCallEnd(p)
    if (voicemail) {
      return truth(
        "voicemail",
        "Went to voicemail",
        `Call placed · answered by voicemail, not a person${dur ? ` · ${dur}` : ""}`,
        { tone: "warning", bucket: "failed", terminal: true, providerConfirmed: true }
      )
    }
    // Technically completed on provider side, but screening was not completed
    // properly (couldn't hear, hung up early, auto-cut, too short, etc.)
    if (cls === "not_screened" || cls === "incomplete" || cls === "interrupted" || status === "failed_partial" || p.call_is_partial === true) {
      return truth(
        "partial",
        "1st screening incomplete",
        `${endInfo.short}${dur ? ` · ${dur}` : ""} · attempt ${attempts} of ${MAX_TOTAL_CALL_ATTEMPTS} · review transcript and retry call`,
        { tone: "warning", bucket: "review", terminal: true, providerConfirmed: true }
      )
    }
    return truth(
      "completed",
      "Call completed",
      `Picked up and screened${dur ? ` · ${dur}` : ""}${carrier ? ` · ${carrier}` : ""}`,
      { tone: "success", bucket: "done", terminal: true, providerConfirmed: true }
    )
  }

  if (bolnaStatus === "in-progress") {
    return truth(
      "answered",
      "On the call now",
      "Picked up — conversation in progress",
      { tone: "progress", bucket: "calling", providerConfirmed: true }
    )
  }

  if (bolnaStatus === "no-answer") {
    const retry = retryAt ? ` · retry ${fmtTime(retryAt)}` : ""
    return truth(
      "no_answer",
      "Didn’t pick up",
      `Rang out, nobody answered · attempt ${attempts} of ${maxAttempts}${retry}`,
      { tone: "warning", bucket: attempts >= maxAttempts ? "failed" : "calling", terminal: attempts >= maxAttempts, providerConfirmed: true }
    )
  }

  if (bolnaStatus === "busy") {
    const retry = retryAt ? ` · retry ${fmtTime(retryAt)}` : ""
    return truth(
      "busy",
      "Line busy",
      `Number was busy · attempt ${attempts} of ${maxAttempts}${retry}`,
      { tone: "warning", bucket: attempts >= maxAttempts ? "failed" : "calling", terminal: attempts >= maxAttempts, providerConfirmed: true }
    )
  }

  // ── 2. Failed / partial. Distinguish our fault from theirs. ──
  if (bolnaStatus === "stopped" || bolnaStatus === "canceled") {
    const endInfo = describeCallEnd(p)
    return truth(
      "partial",
      "1st screening incomplete",
      `${endInfo.short}${fmtDuration(duration) ? ` · ${fmtDuration(duration)}` : ""} · review transcript and retry if needed`,
      { tone: "warning", bucket: "review", providerConfirmed: true }
    )
  }

  if (bolnaStatus === "failed" || bolnaStatus === "error") {
    const detail =
      p.provider_error
        ? String(p.provider_error)
        : p.callback_preference?.startsWith("Bolna error")
          ? p.callback_preference.replace("Bolna error: ", "")
          : hangupReason || "Failed before the candidate was reached"
    return truth(
      "our_side_failed",
      "Failed on our side",
      `${detail} — the candidate was never reached`,
      { tone: "danger", bucket: "failed", providerConfirmed: true }
    )
  }

  if (bolnaStatus === "balance-low") {
    return truth(
      "our_side_failed",
      "No call credit",
      "Bolna account has insufficient balance — no call was made",
      { tone: "danger", bucket: "failed", providerConfirmed: true }
    )
  }

  // ── 2b. Our own terminal markers, and any status we do not recognise. ──
  //
  // `max_retries` is NOT a Bolna status. lib/scheduled-call.ts writes it when
  // the attempt ceiling is hit, so it must be interpreted from the call data we
  // hold — never handed to the "execution id exists" branch below, which would
  // call it "awaiting outcome" forever.
  if (bolnaStatus === "max_retries") {
    return describeEndedCall(p, { statusNote: "attempt limit reached" })
  }

  // The same rule for any status this module does not know: if the row carries
  // a finished call (duration, recording, transcript, verdict), report what
  // happened instead of claiming the provider has not replied.
  const KNOWN_PROVIDER_STATUSES = new Set([
    "completed",
    "in-progress",
    "no-answer",
    "busy",
    "stopped",
    "canceled",
    "failed",
    "error",
    "balance-low",
    "queued",
    "initiated",
    "ringing",
  ])
  if (bolnaStatus && !KNOWN_PROVIDER_STATUSES.has(bolnaStatus) && hasCallOutcomeEvidence(p)) {
    return describeEndedCall(p, { statusNote: `provider status “${p.bolna_status}”` })
  }

  if (status === "failed_partial" || p.call_is_partial === true) {
    const endInfo = describeCallEnd(p)
    return truth(
      "partial",
      "1st screening incomplete",
      `${endInfo.short}${fmtDuration(duration) ? ` · ${fmtDuration(duration)}` : ""} · transcript may be partial`,
      { tone: "warning", bucket: "review", providerConfirmed: true }
    )
  }

  // ── 3. Call accepted by Bolna but no outcome reported yet. ──
  // We KNOW the call was placed (execution id exists). We do NOT know if the
  // candidate picked up — so say exactly that, never more.
  if (executionId) {
    if (bolnaStatus === "ringing" || bolnaStatus === "initiated") {
      return truth(
        "ringing",
        "Calling now",
        `Placed at ${fmtTime(p.last_attempt_at) || "—"} — provider is connecting`,
        { tone: "progress", bucket: "calling", providerConfirmed: true }
      )
    }
    if (bolnaStatus === "queued") {
      return truth(
        "awaiting_provider",
        "Call placed — awaiting outcome",
        `Placed at ${fmtTime(p.last_attempt_at) || "—"} · the provider hasn’t reported back yet`,
        { tone: "info", bucket: "calling" }
      )
    }
    return truth(
      "awaiting_provider",
      "Call placed — awaiting outcome",
      `Placed at ${fmtTime(p.last_attempt_at) || "—"} · the provider hasn’t reported back yet`,
      { tone: "info", bucket: "calling" }
    )
  }

  // ── 3b. The provider refused to CREATE the call, and we wrote down why. ──
  // Before this existed the row just said "failed", which is indistinguishable
  // from a candidate who ignored us. It is what let a 40-hour balance outage
  // look like 24 unresponsive candidates.
  const placementError = typeof p.last_placement_error === "string" ? p.last_placement_error : null
  if (placementError) {
    const credit = /balance|credit|quota|payment|recharge|top[\s-]?up|exhaust|fund/i.test(placementError)
    return truth(
      "not_placed",
      credit ? "No call credit — calling paused" : "Call rejected by provider",
      credit
        ? "The voice provider account has no balance, so no call was created. Top up the account, then retry — the candidate was not marked unreachable."
        : `${placementError} — no call was created`,
      { tone: "danger", bucket: "failed" }
    )
  }

  // ── 4. No execution id: we never got a call accepted by the provider. ──
  // Be explicit about why, because "waiting" vs "broken" is exactly what HR
  // could not tell apart before.
  if (status === "call_scheduled" || status === "scheduled") {
    const due = scheduledAt
    const hrSlot =
      p.booking_source === "hr_exact_time" ? parseScreeningContext(p)?.hrScheduledSlot : null
    const bookedBy = hrSlot
      ? "HR-booked exact slot"
      : p.booking_source === "candidate_requested"
        ? "Booked by the candidate"
        : p.booking_source === "auto_retry"
          ? "Auto-retry booked"
          : p.booking_source === "recruiter"
            ? "Booked by a recruiter"
            : "Call booked"

    if (!due) {
      // No due time means nothing will ever fire it. Saying "Call booked" here
      // is how a row sat in that column for weeks.
      return truth(
        "not_placed",
        "Booked with no time — will not fire",
        "This booking has no due time, so no call will ever be placed. Call now or rebook.",
        { tone: "danger", bucket: "failed" }
      )
    }
    if (new Date(due).getTime() <= Date.now()) {
      return truth(
        "not_placed",
        "Call missed — not placed",
        `Was due ${fmtTime(due) || "earlier"} but no call was placed. Retry or call now.`,
        { tone: "danger", bucket: "failed" }
      )
    }
    return truth(
      "scheduled",
      bookedBy,
      hrSlot?.bookedBy
        ? `Call at ${fmtTime(due) || "the chosen time"} IST · booked by ${hrSlot.bookedBy}`
        : `Call scheduled for ${fmtTime(due) || "a chosen slot"}`,
      { tone: "info", bucket: "engaged" }
    )
  }

  if (status === "failed" && retryAt) {
    // "Retry booked" and "schedule callback" used to be the same label, so a
    // recruiter could not tell a candidate-requested callback from our own
    // retry after a missed call. callback_preference is 0 across 14 days of
    // data — every one of these was an internal retry.
    const label = p.booking_source === "candidate_requested" ? "Callback booked" : "Auto-retry booked"
    return truth(
      "retry_pending",
      label,
      `Attempt ${attempts} of ${maxAttempts} failed · retry ${fmtTime(retryAt)}`,
      { tone: "info", bucket: "calling" }
    )
  }

  if (status === "failed" || status === "unreachable") {
    // attempts > 0 without an execution id is legacy/ambiguous data: we know
    // something was tried, but the provider never confirmed a call was placed.
    // Say "not confirmed" rather than claiming either way.
    return truth(
      "not_placed",
      attempts > 0 ? "Call not confirmed" : "No call placed",
      attempts > 0
        ? `An attempt was logged but the provider never confirmed a call was placed, and no retry is scheduled`
        : `No call was placed for this candidate`,
      { tone: "danger", bucket: "failed", terminal: true }
    )
  }

  if (status === "needs_review" || status === "needs_manual_followup" || p.needs_manual_followup) {
    const why = describeWhyNoCall(p)
    return truth(
      "not_placed",
      why.label,
      why.detail,
      { tone: "warning", bucket: "review" }
    )
  }

  // ── 5. Still waiting on the candidate. No call is due yet — that is correct,
  // not broken, and the UI must not imply a call is imminent. ──
  if (status === "whatsapp_sent" || status === "whatsapp_delivered" || status === "whatsapp_read") {
    const hours = p?.whatsapp_sent_at
      ? Math.max(0, Math.floor((Date.now() - new Date(p.whatsapp_sent_at).getTime()) / 3600000))
      : null
    const age = hours === null ? "" : ` · ${hours}h ago`
    return truth(
      "not_placed",
      hours !== null && hours >= 48 ? "Gone cold" : "Waiting for reply",
      `WhatsApp sent${age} · no reply yet, so no call`.trim(),
      { tone: hours !== null && hours >= 48 ? "danger" : "neutral", bucket: "waiting" }
    )
  }

  if (status === "info_requested") {
    const hours = p?.whatsapp_sent_at
      ? Math.max(0, Math.floor((Date.now() - new Date(p.whatsapp_sent_at).getTime()) / 3600000))
      : null
    return truth(
      "not_placed",
      hours !== null && hours >= 48 ? "Gone cold" : "Waiting for details",
      `Sent a details request on WhatsApp${hours !== null ? ` · ${hours}h ago` : ""} · no call until they respond`,
      { tone: hours !== null && hours >= 48 ? "danger" : "neutral", bucket: "waiting" }
    )
  }

  if (status === "interested" || status === "info_received") {
    return truth(
      "not_placed",
      "Ready — call not yet placed",
      "Candidate is ready to be called, but no call has been placed yet",
      { tone: "warning", bucket: "engaged" }
    )
  }

  if (status === "pending") {
    return truth("not_placed", "No call placed", "Not started yet", { tone: "neutral", bucket: "pending" })
  }

  if (status === "not_interested") {
    return truth("not_placed", "Not interested", "Candidate declined — no call made", { tone: "neutral", bucket: "failed", terminal: true })
  }

  // Completed rows whose provider status we never captured (legacy data).
  if (status === "completed") {
    const dur = fmtDuration(duration)
    return truth(
      "completed",
      "Call completed",
      `Screening completed${dur ? ` · ${dur}` : ""} · provider status not recorded`,
      { tone: "success", bucket: "done", terminal: true }
    )
  }

  return truth(
    "not_placed",
    "No call placed",
    `No call placed yet · status “${status}”`,
    { tone: "neutral", bucket: "pending" }
  )
}

/**
 * Filter chips for the AI Screen stage, in the order a recruiter reads them.
 *
 * ── These must be a true PARTITION ───────────────────────────────────────
 * Every state produced by getCallTruth() must match EXACTLY ONE chip, so the
 * per-chip counts always sum to the "All" count. They previously were not:
 *
 *   - "No call" tested `state === "not_placed" && bucket !== "waiting" &&
 *     bucket !== "pending"`, which matched almost nothing, and "Needs review"
 *     tested `bucket === "review"` which matched a slice of it — so a screen
 *     full of no-call candidates showed 8 cards and a row of zeros, and HR
 *     could not tell whether the filters or the data were broken.
 *   - "scheduled" and "retry_pending" appeared in no chip at all.
 *   - "rejected" was dead: getCallTruth() has never returned it.
 *
 * Order matters — the first matching chip wins (see `partitionId`) — so the more
 * specific buckets are tested before the catch-all.
 */
export const CALL_TRUTH_FILTERS: Array<{
  id: string
  label: string
  hint: string
  match: (t: CallTruth) => boolean
}> = [
  {
    id: "all",
    label: "All",
    hint: "Every candidate in AI Screen",
    match: () => true,
  },
  {
    id: "review",
    label: "Needs a decision",
    hint: "A human has to decide — the AI has an opinion, and nothing has been sent",
    // Ahead of "no_call" on purpose. Rows waiting on an HR decision are also
    // technically not_placed, so testing not_placed first would hide every
    // pending decision in the no-call bucket — exactly the rows that get lost.
    // `partial` is excluded because it has its own chip and is a call outcome,
    // not a pending decision.
    match: (t) => t.bucket === "review" && t.state !== "partial",
  },
  {
    id: "partial",
    label: "Partial",
    hint: "Cut off mid-call — transcript is incomplete",
    match: (t) => t.state === "partial",
  },
  {
    id: "no_call",
    label: "No call placed",
    hint: "Nothing has been placed — no call made, and none is due yet",
    // `bucket !== "review"` keeps this disjoint from "Needs a decision": rows
    // waiting on an HR decision are also technically not_placed, and counting
    // them twice would break the invariant that the chips sum to "All".
    match: (t) => t.state === "not_placed" && t.bucket !== "review",
  },
  {
    id: "booked",
    label: "Call booked",
    hint: "A call time is booked and has not arrived yet",
    match: (t) => t.state === "scheduled" || t.state === "retry_pending",
  },
  {
    id: "awaiting",
    label: "Awaiting outcome",
    hint: "Call placed with the provider, but they have not reported back yet",
    match: (t) => t.state === "awaiting_provider",
  },
  {
    id: "on_call",
    label: "On call",
    hint: "The provider is connecting, or someone has picked up",
    match: (t) => t.state === "ringing" || t.state === "answered",
  },
  {
    id: "completed",
    label: "Completed",
    hint: "Call picked up and finished",
    match: (t) => t.state === "completed",
  },
  {
    id: "no_answer",
    label: "No answer",
    hint: "Rang out with nobody picking up, or the line was busy",
    match: (t) => t.state === "no_answer" || t.state === "busy",
  },
  {
    id: "voicemail",
    label: "Voicemail",
    hint: "Answered by a voicemail or IVR, not a person",
    match: (t) => t.state === "voicemail",
  },
  {
    id: "failed",
    label: "Failed on us",
    hint: "Failed at the provider or carrier — the candidate was never reached",
    match: (t) => t.state === "our_side_failed" || t.state === "rejected",
  },
]

/** The single chip a truth belongs to, for counting and highlighting. */
export function callTruthFilterId(t: CallTruth): string {
  for (const f of CALL_TRUTH_FILTERS) {
    if (f.id === "all") continue
    if (f.match(t)) return f.id
  }
  return "all"
}

/**
 * Bucket mapping for the pre-existing sub-section model (pending / waiting /
 * engaged / calling / done / failed / review) so the legacy filter chips and
 * analytics keep working without guessing.
 */
export function callTruthBucket(p: any): CallTruth["bucket"] {
  return getCallTruth(p).bucket
}

/**
 * True when a screening row has something HR can open in the results sheet.
 *
 * This is deliberately broader than `state === "completed"`. A call that was
 * cut off mid-screening, rang out, or hit the attempt cap still leaves a
 * recording/transcript/verdict/end marker, and the List card already lets HR
 * open it. Both views must use this same predicate or the kanban hides a
 * result the List exposes.
 */
export function hasViewableCallResult(
  p: any,
  truth: CallTruth = getCallTruth(p),
): boolean {
  if (!p) return false
  return Boolean(
    p.bolna_execution_id ||
      p.recording_url ||
      getTranscriptText(p) ||
      p.ai_summary ||
      p.verdict_json ||
      p.call_ended_at ||
      p.call_started_at ||
      (Number(p.call_attempts) > 0) ||
      (Number(p.retry_count) > 0) ||
      p.last_attempt_at ||
      truth.terminal ||
      // Any participant that actually went through a call attempt (placed,
      // failed, partial, no-answer, voicemail) carries a result to review.
      ["failed", "failed_partial", "completed", "no_answer", "busy", "voicemail", "partial"].includes(String(p.status || "").toLowerCase()),
  )
}
