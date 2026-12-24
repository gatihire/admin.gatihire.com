import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { playableRecordingUrl } from "@/lib/recording-archive"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Redirects to a short-lived playable link for a screening call, for
 * <audio src> and download links. Bolna's own links need our API key, so the
 * browser can't open them directly.
 * ?execution_id=… picks an earlier attempt; default is the latest call.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.view")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const { id } = await params
  const { data: p } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("id, recording_url, bolna_execution_id, screening_context")
    .eq("id", id)
    .maybeSingle()
  if (!p) return NextResponse.json({ error: "Participant not found" }, { status: 404 })

  const executionId = request.nextUrl.searchParams.get("execution_id")
  let recordingUrl = p.recording_url as string | null
  if (executionId && executionId !== p.bolna_execution_id) {
    const history = (p.screening_context as any)?.call_attempt_history
    const attempt = Array.isArray(history)
      ? history.find((h: any) => String(h?.bolna_execution_id || "") === executionId)
      : null
    recordingUrl = attempt?.recording_url || null
  }
  if (!recordingUrl) return NextResponse.json({ error: "This call has no recording" }, { status: 404 })

  const url = await playableRecordingUrl(id, String(recordingUrl))
  if (!url) return NextResponse.json({ error: "The recording could not be loaded. Try again." }, { status: 502 })
  return NextResponse.redirect(url, { status: 302, headers: { "Cache-Control": "no-store" } })
}
