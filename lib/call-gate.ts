import { supabaseAdmin } from "@/lib/supabase"
import { logger } from "@/lib/logger"
import {
  DIAL_POLICY,
  decideDial,
  dedupeDials,
  type DialActor,
  type DialDecision,
  type DialRecord,
} from "@/lib/call-gate-policy"

export * from "@/lib/call-gate-policy"

/**
 * One gate in front of every outbound call, keyed by the PHONE NUMBER.
 *
 * Why it exists (3 Dec 2026): one candidate had 9 screening rows for the same
 * job (one per "Call" click since 16 Nov). Each row ran its own retry ladder,
 * and the only cross-row guard refused a dial when a sibling was live *right
 * now*. A rejected call ends as "busy" in ~15 s, so nothing was ever live and
 * he was dialled 9 times in 60 minutes. Every per-row budget was respected.
 *
 * The person is the unit that must be protected, and the phone number is the
 * person. So the policy below reads every dial to the number, whichever row,
 * campaign, job or code path placed it.
 */

const MIN = 60 * 1000
const DAY = 24 * 60 * MIN

const LIVE_STATUSES = ["queued", "initiated", "ringing", "in-progress", "in_progress", "inprogress"]

/** Every dial to this number in the last 24 h, from all sources we have. */
export async function loadDialHistory(phoneE164: string, now: Date = new Date()): Promise<DialRecord[]> {
  const since = new Date(now.getTime() - DAY).toISOString()
  const records: DialRecord[] = []

  // 1. The claims ledger (exact, includes the actor). Absent until the
  //    migration is applied; then the other sources still cover us.
  const claims = await supabaseAdmin
    .from("call_dial_claims")
    .select("created_at, actor, participant_id")
    .eq("phone_e164", phoneE164)
    .gte("created_at", since)
    .limit(50)
  if (!claims.error) {
    for (const c of (claims.data || []) as any[]) {
      records.push({ at: new Date(c.created_at), actor: c.actor, participantId: c.participant_id })
    }
  }

  // 2. Screening rows of every candidate record that shares the number.
  const { data: cands } = await supabaseAdmin.from("candidates").select("id").eq("phone_e164", phoneE164).limit(20)
  const candidateIds = ((cands || []) as Array<{ id: string }>).map((c) => c.id)
  if (candidateIds.length > 0) {
    const { data: rows } = await supabaseAdmin
      .from("phone_screening_participants")
      .select("id, last_attempt_at, bolna_status")
      .in("candidate_id", candidateIds)
      .gte("last_attempt_at", since)
      .limit(100)
    for (const r of (rows || []) as any[]) {
      records.push({
        at: new Date(r.last_attempt_at),
        participantId: r.id,
        live: LIVE_STATUSES.includes(String(r.bolna_status || "").toLowerCase()),
      })
    }

    // 3. Activity log: one "initiated" event per dial, so it sees every
    //    attempt, not only each row's latest.
    const { data: events } = await supabaseAdmin
      .from("candidate_activity")
      .select("created_at, participant_id")
      .in("candidate_id", candidateIds)
      .eq("event_type", "call_attempted")
      .eq("event_data->>bolna_status", "initiated")
      .gte("created_at", since)
      .limit(100)
    for (const e of (events || []) as any[]) {
      records.push({ at: new Date(e.created_at), participantId: e.participant_id })
    }
  }

  return dedupeDials(records)
}

/**
 * Atomic claim. The primary key (phone, 3-minute window) makes two placements
 * racing for the same number in the same moment impossible: the second insert
 * fails. Returns false only on a real conflict; a missing table is "true" so
 * the gate keeps working before the migration is applied.
 */
async function claimSlot(phoneE164: string, actor: DialActor, participantId?: string | null, now: Date = new Date()): Promise<boolean> {
  const windowMs = DIAL_POLICY.collisionMinutes * MIN
  const windowStart = new Date(Math.floor(now.getTime() / windowMs) * windowMs).toISOString()
  const { error } = await supabaseAdmin.from("call_dial_claims").insert({
    phone_e164: phoneE164,
    window_start: windowStart,
    actor,
    participant_id: participantId || null,
  })
  if (!error) return true
  if ((error as any).code === "23505") return false
  logger.warn("call_dial_claims unavailable; gate running on history only", { code: (error as any).code, message: error.message })
  return true
}

export interface GateInput {
  phoneE164: string
  actor: DialActor
  participantId?: string | null
}

/** Decide, and when allowed, claim the slot. Fails OPEN only on our own read errors. */
export async function checkAndClaimDial(input: GateInput, now: Date = new Date()): Promise<DialDecision> {
  let history: DialRecord[] = []
  try {
    history = await loadDialHistory(input.phoneE164, now)
  } catch (err: any) {
    logger.error("Dial history unavailable; allowing call", { phone: input.phoneE164, error: err?.message })
  }

  const decision = decideDial(input.actor, history, now)
  if (!decision.allow) {
    logger.warn("Call blocked by phone gate", {
      phone: input.phoneE164,
      actor: input.actor,
      participantId: input.participantId,
      reason: decision.reason,
      dialsLast24h: history.length,
    })
    return decision
  }

  const claimed = await claimSlot(input.phoneE164, input.actor, input.participantId, now)
  if (!claimed) {
    return {
      allow: false,
      reason: "collision",
      retryAfter: new Date(now.getTime() + DIAL_POLICY.collisionMinutes * MIN),
      message: "Another call to this number was placed at the same moment.",
    }
  }
  return { allow: true }
}
