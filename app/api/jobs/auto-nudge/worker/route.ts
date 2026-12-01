import { NextRequest, NextResponse } from "next/server"
import { verifySignatureAppRouter } from "@upstash/qstash/nextjs"
import {
  continueJobAutoNudge,
  runJobAutoNudge,
  type RunJobAutoNudgeOptions,
} from "@/lib/job-auto-nudge"
import { logger } from "@/lib/logger"

export const runtime = "nodejs"
export const maxDuration = 60

// Fired by QStash when a job opens (and for each continuation batch).
// Request signature is verified by QStash, so this route cannot be triggered
// from the public internet without the signing keys.
async function handler(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}))
    const jobId = String(body?.jobId || "")
    if (!jobId) {
      return NextResponse.json({ error: "jobId required" }, { status: 400 })
    }

    const opts: RunJobAutoNudgeOptions = {
      jobId,
      minScore: body?.minScore === undefined || body?.minScore === null ? null : Number(body.minScore),
      reason: typeof body?.reason === "string" ? body.reason : "job_open",
      createdBy: typeof body?.createdBy === "string" ? body.createdBy : null,
      attempt: Number.isFinite(Number(body?.attempt)) ? Number(body.attempt) : 0,
      force: body?.force === true,
    }

    const result = await runJobAutoNudge(opts)

    let continuation: { queued: boolean; error?: string } = { queued: false }
    if (result.status === "sent" && result.remaining > 0) {
      continuation = await continueJobAutoNudge(opts, result)
    }

    return NextResponse.json({
      success: true,
      result,
      continuation,
    })
  } catch (error: any) {
    logger.error("Auto-nudge worker failed", { error: error?.message })
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 })
  }
}

export const POST = verifySignatureAppRouter(handler)
