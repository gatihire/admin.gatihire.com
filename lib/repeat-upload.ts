import { logger } from "./logger"

export type FileOwner = {
  id: string
  name: string
  fileUrl: string
  uploadedAt: string
  /** The resume text is already on the profile, so reading the file again adds nothing. */
  alreadyRead: boolean
}

/**
 * Who already has this exact file (same bytes, whatever its name)?
 *
 * `db` must be the service-role client. `candidates` has row level security, so
 * the public client gets zero rows and no error: every repeat then looks new,
 * is sent to Gemini again, and may fail on the unique file_hash index.
 */
export async function findFileOwner(db: any, fileHash: string): Promise<FileOwner | null> {
  const hash = (fileHash || "").trim()
  if (!hash) return null

  const { data, error } = await db
    .from("candidates")
    .select("id,name,file_url,uploaded_at,resume_text,resume_parse_state")
    .eq("file_hash", hash)
    .limit(1)

  if (error) {
    // The upload still goes ahead, but a broken check must be visible.
    logger.error("Repeat-file check failed", { error: error.message })
    return null
  }

  const row = (data || [])[0]
  if (!row) return null
  return {
    id: row.id,
    name: row.name || "",
    fileUrl: row.file_url || "",
    uploadedAt: row.uploaded_at || "",
    alreadyRead: row.resume_parse_state !== "needs_review" && String(row.resume_text || "").trim().length >= 100,
  }
}
