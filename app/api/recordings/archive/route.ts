import { NextRequest, NextResponse } from "next/server"
import { verifySignatureAppRouter } from "@upstash/qstash/nextjs"
import { archiveRecording } from "@/lib/recording-archive"
import { logger } from "@/lib/logger"

export const runtime = "nodejs"
export const maxDuration = 60

// Fired by QStash after a screening call ends. Signature-verified, so it cannot
// be triggered from the public internet. A non-2xx response makes QStash retry
// (Bolna sometimes needs a minute before the file is downloadable).
async function handler(request: NextRequest) {
  const body = await request.json().catch(() => ({}))
  const participantId = String(body?.participantId || "")
  if (!participantId) return NextResponse.json({ error: "participantId required" }, { status: 400 })

  const result = await archiveRecording(participantId)
  if (result.ok || result.status === "no_recording" || result.status === "not_found") {
    return NextResponse.json(result)
  }
  logger.warn("Recording archive attempt failed", { participantId, ...result })
  return NextResponse.json(result, { status: 503 })
}

export const POST = verifySignatureAppRouter(handler)
