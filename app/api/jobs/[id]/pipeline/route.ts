import { legacyClientDecision } from "@/lib/client-share-status"
import { NextRequest, NextResponse } from "next/server"
export const runtime = "nodejs"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.view") && !hasPermission(ctx, "applications.manage")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const { id: jobId } = await params
  try {
    // Explicit candidate columns on purpose. `candidates (*)` used to pull
    // resume_text, the 768-dim embedding and search_vector for every applicant
    // on the job — tens of KB per row. On a busy job that single query could
    // serialise hundreds of MB and pin Postgres CPU. The profile sidebar fetches
    // the full record from /api/candidates/[id] when opened, so the pipeline only
    // needs the card fields.
    const [applicationsRes, participantsRes, fitScoresRes, sharesRes, activityRes] = await Promise.all([
      supabaseAdmin
        .from("applications")
        .select(`
          *,
          candidates:candidate_id (
            id, name, email, phone, phone_e164, current_role, current_company,
            total_experience, location, preferred_location, technical_skills,
            current_salary, expected_salary, notice_period, highest_qualification,
            degree, specialization, summary, tags, status, source, file_url,
            file_name, linkedin_profile
          ),
          jobs:job_id (title, industry, sub_category)
        `)
        .eq("job_id", jobId)
        .order("applied_at", { ascending: false }),

      // NOTE: the participant projection below is EXPLICIT, not `select(*)`.
      // `select(*)` pulled `transcript_raw`, `call_payload_json` and
      // `cost_breakdown` for every participant on the job — tens of KB per
      // row of transcript text that the card never shows and the sidebar
      // sheet fetches separately anyway.
      //
      // It MUST match the `fields=pipeline` projection in
      // app/api/phone-screening/participants/route.ts. The pipeline page
      // loads the rich rows from this route, then polls THAT endpoint and
      // replaces them with whatever comes back here — so a column missing
      // from either list is a signal the page loses a few seconds after it
      // loads.
      //
      // IMPORTANT: do NOT add columns here without checking they exist on
      // the phone_screening_participants table. PostgREST rejects the WHOLE
      // request if one selected column does not exist, and the route cannot
      // surface that (see below) — the user sees an empty calls pane with
      // no error. `max_call_attempts` lives on phone_screening_campaigns
      // (read via campaignId -> campaigns), and `classification_outcome` is
      // persisted inside verdict_json (`_classification_outcome`) because
      // the column was never added to this table.
      supabaseAdmin
        .from("phone_screening_participants")
        .select(`
          id, campaign_id, job_id, candidate_id, status, origin, bolna_status,
          bolna_execution_id, retry_count, next_retry_at, scheduled_call_at,
          call_started_at, call_ended_at, call_attempts,
          call_duration_seconds, call_is_partial, call_voicemail,
          call_hangup_reason, call_disconnect_reason, hangup_by, last_attempt_at,
          carrier, ring_duration,
          recording_url, ai_score, ai_summary, ai_recommendation,
          ai_suggests_rejection, ai_suggests_rejection_at,
          clarification_asked_at, clarification_answered_at,
          clarification_question, generated_questions, info_data, info_sources,
          info_request_sent_at, info_received_at, review_status, review_note,
          needs_manual_followup, prescreen_decision, prescreen_reason,
          callback_preference,
          verdict_json, screening_context, whatsapp_history,
          whatsapp_delivery_status, whatsapp_reply_text, whatsapp_response, whatsapp_sent_at,
          whatsapp_reply_at, whatsapp_message_id, info_step, info_confirmed,
          created_at, updated_at,
          candidates: candidate_id (id, name, email, phone, current_role, current_company, total_experience, location, technical_skills),
          jobs: job_id (id, title, client_name, city, location, salary_min, salary_max, salary_type, experience_min_years, experience_max_years, skills_must_have)
        `)
        .eq("job_id", jobId)
        .order("created_at", { ascending: false }),

      supabaseAdmin
        .from("candidate_job_fit")
        .select("candidate_id, fit_score, fit_json, summary")
        .eq("job_id", jobId),

      // Every share of this job, newest first. This used to join a table named
      // `share_candidates` (it is `shortlist_share_candidates`) and read only
      // the latest share, so the board's client-decision labels were always
      // empty. Newest row per application wins below.
      supabaseAdmin
        .from("shortlist_share_candidates")
        .select("application_id, status, created_at, viewed_at, decided_at, decided_by, decision_note, pass_reason_code, card_built_at, withdrawn_at, shortlist_shares!inner(job_id)")
        .eq("shortlist_shares.job_id", jobId)
        .order("created_at", { ascending: false }),

      // When did each candidate ENTER their current stage? The pipeline card
      // shows "how long has this person been sitting here", and without this
      // the only timestamp available was applied_at — which for a candidate
      // who moved three stages ago says nothing about how long they have
      // been stuck in the current one.
      supabaseAdmin
        .from("candidate_activity")
        .select("application_id, event_type, event_data, created_at")
        .eq("job_id", jobId)
        .eq("event_type", "stage_changed")
        .order("created_at", { ascending: false }),
    ])

    if (applicationsRes.error) {
      return NextResponse.json({ error: applicationsRes.error.message }, { status: 500 })
    }

    // Before this existed, a failed participants query (e.g. one bad column in
    // the projection) returned `""` here, produced `participants: {}`, and the
    // pipeline rendered every candidate as "not yet contacted" with no error
    // anywhere — so HR saw a fully empty calls pane and couldn't tell whether
    // it was filters, data, or the route. Fail loudly instead; the page shows
    // a toast with the message.
    if (participantsRes.error) {
      console.error("[pipeline] participants query failed:", participantsRes.error.message)
      return NextResponse.json({ error: `Screening data failed: ${participantsRes.error.message}` }, { status: 500 })
    }

    const applications = applicationsRes.data || []

    const participants: Record<string, any> = {}
    for (const p of participantsRes.data || []) {
      if (p?.candidate_id && !participants[p.candidate_id]) {
        participants[p.candidate_id] = p
      }
    }

    const fitScores: Record<string, number | null> = {}
    for (const row of fitScoresRes.data || []) {
      const parsed = row.fit_json as any
      fitScores[row.candidate_id] = row.fit_score ?? parsed?.fit_score ?? null
    }

    if (sharesRes.error) console.error("[pipeline] client shares query failed:", sharesRes.error.message)
    const clientDecisions: Record<string, string | null> = {}
    // Detail for the Shortlist labels: Not shared / Shared · waiting / Viewed /
    // decided / Updated since shared / Withdrawn.
    const clientShares: Record<string, {
      status: string
      sharedAt: string
      viewedAt: string | null
      decidedAt: string | null
      decidedBy: string | null
      note: string | null
      reason: string | null
      updatedAt: string | null
      withdrawnAt: string | null
    }> = {}
    for (const c of (sharesRes.data || []) as any[]) {
      const appId = c?.application_id
      if (!appId || clientShares[appId]) continue
      clientDecisions[appId] = legacyClientDecision(c.status)
      clientShares[appId] = {
        status: c.status || "pending",
        sharedAt: c.created_at,
        viewedAt: c.viewed_at,
        decidedAt: c.decided_at,
        decidedBy: c.decided_by,
        note: c.decision_note,
        reason: c.pass_reason_code,
        // A card rebuilt after the share (Notify client of update).
        updatedAt: c.card_built_at && c.card_built_at > c.created_at ? c.card_built_at : null,
        withdrawnAt: c.withdrawn_at,
      }
    }

    applications.sort((a, b) => {
      const scoreA = fitScores[a.candidate_id] ?? -1
      const scoreB = fitScores[b.candidate_id] ?? -1
      return scoreB - scoreA
    })

    const missingFitCount = applications.filter(a => !(a.candidate_id in fitScores)).length

    // When each candidate entered their current stage.
    //
    // candidate_activity is ordered newest-first, so the first stage_changed
    // row for an application is the most recent one — which is when they
    // entered the stage they are in NOW. If we have no such event, fall
    // back to applied_at.
    const stageEnteredAt: Record<string, string> = {}
    // A Map, not applications.find() inside the loop. That was a nested
    // scan — O(applications x activity rows) on every pipeline load.
    const appById = new Map(applications.map((a) => [a.id as string, a]))
    for (const ev of activityRes.data || []) {
      const appId = (ev as any)?.application_id
      if (!appId) continue
      if (stageEnteredAt[appId]) continue
      // Ignore an event that moved them to a stage they are no longer in.
      const to = (ev as any)?.event_data?.to
      const app = appById.get(appId)
      if (to && app && app.status && to !== app.status) continue
      stageEnteredAt[appId] = (ev as any).created_at
    }

    return NextResponse.json({
      applications,
      participants,
      fitScores,
      clientDecisions,
      clientShares,
      missingFitCount,
      stageEnteredAt,
    })
  } catch (error: any) {
    return NextResponse.json({ error: error.message || "Internal Server Error" }, { status: 500 })
  }
}
