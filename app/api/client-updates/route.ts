import { NextRequest, NextResponse } from "next/server"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { loadClientUpdates } from "@/lib/client-updates"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** ?countsOnly=1 for the sidebar badge. */
export async function GET(request: NextRequest) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!["applications.view", "applications.manage", "jobs.view"].some((p) => hasPermission(ctx, p))) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const data = await loadClientUpdates()
  if (request.nextUrl.searchParams.get("countsOnly") === "1") return NextResponse.json({ counts: data.counts }, { headers: { "Cache-Control": "private, max-age=30" } })
  return NextResponse.json({ ...data, me: ctx.authUser.email }, { headers: { "Cache-Control": "no-store" } })
}
