import { NextRequest, NextResponse } from "next/server"
import { onCalendarPush } from "@/lib/calendar-rsvp"

export const runtime = "nodejs"
export const maxDuration = 60

/** Google Calendar push: "events on the hr@ calendar changed" (RSVPs). Authenticated by the channel token. */
export async function POST(request: NextRequest) {
  const id = request.headers.get("x-goog-channel-id") || ""
  const token = request.headers.get("x-goog-channel-token") || ""
  const state = request.headers.get("x-goog-resource-state") || ""
  if (!id || !token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (state === "sync") return NextResponse.json({ ok: true })
  const r = await onCalendarPush(id, token).catch((e) => ({ ok: false, reason: String(e?.message || e) }))
  // Always 200 for a known channel so Google keeps sending; unknown → 401 so it stops.
  return NextResponse.json(r, { status: r.ok || (r as any).reason !== "unknown channel" ? 200 : 401 })
}
