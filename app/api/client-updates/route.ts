import { NextRequest, NextResponse } from "next/server"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { loadClientUpdates } from "@/lib/client-updates"
import { sweepPendingInvites } from "@/lib/interview-invite"
import { meetConfig } from "@/lib/google-calendar"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** ?countsOnly=1 for the sidebar badge. */
export async function GET(request: NextRequest) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!["applications.view", "applications.manage", "jobs.view"].some((p) => hasPermission(ctx, p))) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  // Opening the page also pushes any pending calendar cancels/restores to Google.
  if (request.nextUrl.searchParams.get("countsOnly") !== "1") await sweepPendingInvites(10).catch(() => null)
  const data = await loadClientUpdates()
  if (request.nextUrl.searchParams.get("countsOnly") === "1") return NextResponse.json({ counts: data.counts }, { headers: { "Cache-Control": "private, max-age=30" } })
  const mc = meetConfig()
  return NextResponse.json({ ...data, me: ctx.authUser.email, meet: { on: mc.ready, organizer: mc.organizer || null } }, { headers: { "Cache-Control": "no-store" } })
}
