import { NextRequest, NextResponse } from "next/server"
import { timingSafeEqual } from "crypto"
import { supabaseAdmin } from "@/lib/supabase"
import { syncInterviewInvite } from "@/lib/interview-invite"
import { handleFlowEvent, type FlowEvent } from "@/lib/interview-flow"

export const runtime = "nodejs"
export const maxDuration = 60

/**
 * Called by employer.gatihire.com and talent.gatihire.com after an interview
 * changes (with an `event`), or after it cancels/restores an interview, so Google updates guests at once. The employer app holds no
 * Google credentials; it flags rows (invite_status *_pending) and pings here.
 * Only flagged rows are touched, so a leaked secret can't do more than
 * hurry along changes already in the database.
 */
export async function POST(request: NextRequest) {
  const secret = process.env.EMPLOYER_SYNC_SECRET || ""
  const got = request.headers.get("x-sync-secret") || ""
  const ok = secret.length >= 16 && got.length === secret.length && timingSafeEqual(Buffer.from(got), Buffer.from(secret))
  if (!ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const body: any = await request.json().catch(() => ({}))
  const ids = (Array.isArray(body?.ids) ? body.ids : []).map(String).filter((x: string) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 20)
  if (!ids.length) return NextResponse.json({ ok: true, results: [] })
  // A named event (from the employer app or the talent page) runs the flow: emails, Google, HR.
  const EVENTS: FlowEvent[] = ["requested", "client_new_times", "client_picked", "cancelled", "restored", "candidate_picked", "candidate_suggested", "candidate_cant", "candidate_not_interested"]
  const event = String(body?.event || "") as FlowEvent
  if (event) {
    if (!EVENTS.includes(event)) return NextResponse.json({ error: "Unknown event." }, { status: 400 })
    const out = []
    for (const id of ids) out.push({ id, ...(await handleFlowEvent(id, event).catch((e) => ({ ok: false, reason: String(e?.message || e) }))) })
    return NextResponse.json({ ok: true, results: out })
  }
  const { data } = await supabaseAdmin.from("client_interviews").select("id").in("id", ids).in("invite_status", ["cancel_pending", "restore_pending"])
  const results = []
  for (const r of (data || []) as any[]) results.push({ id: r.id, ...(await syncInterviewInvite(r.id)) })
  return NextResponse.json({ ok: true, results })
}
