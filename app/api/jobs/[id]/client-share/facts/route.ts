import { NextRequest, NextResponse } from "next/server"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { supabaseAdmin } from "@/lib/supabase"
import { REQUIRED_FACTS } from "@/lib/portal-share"

export const runtime = "nodejs"

/** Fill details the client needs (salary, notice, location, experience) from the Share window. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const { id: jobId } = await params
  const body: any = await request.json().catch(() => ({}))
  const candidateId = String(body?.candidateId || "")
  if (!/^[0-9a-f-]{36}$/i.test(candidateId)) return NextResponse.json({ error: "Candidate missing." }, { status: 400 })
  const { data: app } = await supabaseAdmin.from("applications").select("id").eq("job_id", jobId).eq("candidate_id", candidateId).limit(1).maybeSingle()
  if (!app) return NextResponse.json({ error: "This candidate isn't on this job." }, { status: 404 })

  const updates: Record<string, string | number> = {}
  for (const f of REQUIRED_FACTS) {
    const raw = body?.values?.[f.key]
    if (raw == null || String(raw).trim() === "") continue
    const v = String(raw).trim().slice(0, 80)
    if (f.key === "total_experience_years") {
      const n = Number(v.replace(/[^\d.]/g, ""))
      if (!Number.isFinite(n) || n < 0 || n > 60) return NextResponse.json({ error: "Experience should be a number of years, 0 to 60." }, { status: 400 })
      updates.total_experience_years = n
    } else updates[f.key] = v
  }
  if (!Object.keys(updates).length) return NextResponse.json({ error: "Fill at least one field." }, { status: 400 })
  const { error } = await supabaseAdmin.from("candidates").update({ ...updates, updated_at: new Date().toISOString() }).eq("id", candidateId)
  if (error) return NextResponse.json({ error: "Couldn't save. Try again." }, { status: 500 })
  supabaseAdmin.from("analytics_events").insert({ actor_auth_user_id: ctx.authUser.id, event_name: "candidate.share_facts_filled", entity_type: "candidates", entity_id: candidateId, metadata: { jobId, fields: Object.keys(updates) } }).then(() => {})
  return NextResponse.json({ ok: true, saved: Object.keys(updates) })
}
