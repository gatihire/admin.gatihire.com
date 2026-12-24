/**
 * Copy each screening call's recording from Bolna into our own private
 * storage. Bolna's recording links are signed S3 URLs that expire, so a client
 * opening a shortlist a week later would otherwise get a dead player.
 *
 * Flow: call completes → enqueueRecordingArchive (QStash, retried) →
 * /api/recordings/archive worker → archiveRecording. The portal then serves the
 * file through a short-lived signed URL (signedRecordingUrl).
 */
import { Client } from "@upstash/qstash"
import { supabaseAdmin } from "@/lib/supabase"
import { getBolnaExecution } from "@/lib/bolna"
import { logger } from "@/lib/logger"

export const RECORDING_BUCKET = "call-recordings"
const MAX_BYTES = 60 * 1024 * 1024

export type ArchiveResult =
  | { ok: true; status: "archived" | "already_archived"; path: string; bytes?: number }
  | { ok: false; status: "no_recording" | "not_found" | "download_failed" | "upload_failed"; error: string }

/**
 * Since 22 Dec 2026 Bolna's /recordings/call/{id} links answer 401 without our
 * API key; with it they 307 to a short-lived signed S3 URL. Resolve that hop
 * here so the key only ever goes to Bolna, never to S3 or a browser.
 */
export async function resolveRecordingUrl(url: string): Promise<{ url: string } | { error: string }> {
  try {
    const parsed = new URL(url)
    if (parsed.origin !== "https://api.bolna.ai") return { url }
    const res = await fetch(url, {
      redirect: "manual",
      headers: { Authorization: `Bearer ${process.env.BOLNA_API_KEY || ""}` },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    })
    const location = res.headers.get("location")
    if (res.status >= 300 && res.status < 400 && location) return { url: new URL(location, url).toString() }
    return { error: `Bolna recording link: HTTP ${res.status}` }
  } catch (err: any) {
    return { error: err?.message || "could not resolve recording link" }
  }
}

async function download(url: string): Promise<{ buf: Buffer; type: string } | { error: string }> {
  try {
    const resolved = await resolveRecordingUrl(url)
    if ("error" in resolved) return resolved
    const res = await fetch(resolved.url, { redirect: "follow" })
    if (!res.ok) return { error: `HTTP ${res.status}` }
    const type = res.headers.get("content-type") || "audio/mpeg"
    if (/text\/html|application\/(json|xml)/i.test(type)) return { error: `unexpected content-type ${type}` }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length < 1024) return { error: "file too small to be a recording" }
    if (buf.length > MAX_BYTES) return { error: "file too large" }
    return { buf, type: /audio|octet-stream/i.test(type) ? type : "audio/mpeg" }
  } catch (err: any) {
    return { error: err?.message || "download failed" }
  }
}

export async function archiveRecording(participantId: string): Promise<ArchiveResult> {
  const { data: existing } = await supabaseAdmin
    .from("call_recordings")
    .select("storage_path")
    .eq("participant_id", participantId)
    .maybeSingle()
  if (existing?.storage_path) return { ok: true, status: "already_archived", path: existing.storage_path }

  const { data: p } = await supabaseAdmin
    .from("phone_screening_participants")
    .select("id, recording_url, bolna_execution_id, call_duration_seconds")
    .eq("id", participantId)
    .maybeSingle()
  if (!p) return { ok: false, status: "not_found", error: "participant not found" }

  // Stored URL first; if it has expired, ask Bolna for a fresh signed one.
  let sourceUrl = String(p.recording_url || "")
  let file = sourceUrl ? await download(sourceUrl) : { error: "no stored url" }
  if ("error" in file && p.bolna_execution_id) {
    const execution = await getBolnaExecution(String(p.bolna_execution_id))
    const fresh = execution?.telephony_data?.recording_url || ""
    if (fresh) {
      sourceUrl = fresh
      file = await download(fresh)
    }
  }
  if (!sourceUrl) return { ok: false, status: "no_recording", error: "call has no recording" }
  if ("error" in file) return { ok: false, status: "download_failed", error: file.error }

  const path = `${participantId}.mp3`
  const { error: upErr } = await supabaseAdmin.storage
    .from(RECORDING_BUCKET)
    .upload(path, file.buf, { contentType: file.type, upsert: true })
  if (upErr) return { ok: false, status: "upload_failed", error: upErr.message }

  const { error: rowErr } = await supabaseAdmin.from("call_recordings").upsert({
    participant_id: participantId,
    storage_path: path,
    bytes: file.buf.length,
    duration_sec: p.call_duration_seconds != null ? Math.round(Number(p.call_duration_seconds)) : null,
    // Query string dropped: it carries a short-lived signature, not a location.
    source_url: sourceUrl.split("?")[0],
  })
  if (rowErr) logger.warn("Recording archived but row not saved", { participantId, error: rowErr.message })

  return { ok: true, status: "archived", path, bytes: file.buf.length }
}

/** 10-minute signed URL for an archived recording, or null when none exists. */
export async function signedRecordingUrl(participantId: string, ttlSeconds = 600): Promise<string | null> {
  const { data: row } = await supabaseAdmin
    .from("call_recordings")
    .select("storage_path")
    .eq("participant_id", participantId)
    .maybeSingle()
  if (!row?.storage_path) return null
  const { data, error } = await supabaseAdmin.storage
    .from(RECORDING_BUCKET)
    .createSignedUrl(row.storage_path, ttlSeconds)
  if (error) {
    logger.warn("Could not sign recording URL", { participantId, error: error.message })
    return null
  }
  return data?.signedUrl || null
}

/**
 * Playable link for one specific call. Bolna first; our own copy only when it
 * is of that same call (one copy is kept per participant, and it can be of an
 * earlier attempt).
 */
export async function playableRecordingUrl(participantId: string, recordingUrl: string): Promise<string | null> {
  const resolved = await resolveRecordingUrl(recordingUrl)
  if ("url" in resolved) return resolved.url
  logger.warn("Recording not available from Bolna, trying our copy", { participantId, error: resolved.error })
  const { data: row } = await supabaseAdmin
    .from("call_recordings")
    .select("source_url")
    .eq("participant_id", participantId)
    .maybeSingle()
  if (!row || row.source_url !== recordingUrl.split("?")[0]) return null
  return signedRecordingUrl(participantId)
}

function workerUrl(): string {
  const base = process.env.PHONE_SCREENING_WEBHOOK_BASE || ""
  return `${base.replace(/\/$/, "")}/api/recordings/archive`
}

/**
 * Queue an archive. QStash retries failures (Bolna can take a minute to make
 * the file available). Without QStash, archive inline and never throw — the
 * daily backfill picks up anything that still failed.
 */
export async function enqueueRecordingArchive(participantId: string, delaySeconds = 60): Promise<void> {
  const token = process.env.QSTASH_TOKEN || ""
  const url = workerUrl()
  if (token && url.startsWith("http")) {
    try {
      await new Client({ token }).publishJSON({
        url,
        body: { participantId },
        delay: delaySeconds,
        retries: 5,
      })
      return
    } catch (err: any) {
      logger.warn("Recording archive: QStash publish failed, archiving inline", { participantId, error: err?.message })
    }
  }
  const result = await archiveRecording(participantId).catch((err: any) => ({ ok: false, error: err?.message }) as any)
  if (!result?.ok) logger.warn("Recording archive failed", { participantId, error: result?.error })
}
