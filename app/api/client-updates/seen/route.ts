import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"

export const runtime = "nodejs"

/** Mark client events as seen by the team: { ids: number[] } or { all: true }. */
export async function POST(request: NextRequest) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const body: any = await request.json().catch(() => ({}))
  const patch = { seen_at: new Date().toISOString(), seen_by: ctx.authUser.email }
  let q = supabaseAdmin.from("client_events").update(patch).is("seen_at", null)
  if (body?.all !== true) {
    const ids = (Array.isArray(body?.ids) ? body.ids : []).map(Number).filter(Number.isFinite).slice(0, 500)
    if (!ids.length) return NextResponse.json({ error: "Nothing to mark." }, { status: 400 })
    q = q.in("id", ids)
  }
  const { error } = await q
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
