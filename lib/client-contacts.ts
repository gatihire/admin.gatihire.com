/** Validation shared by the contacts API and the Share window. */
export function normaliseEmail(v: unknown): string | null {
  const e = String(v ?? "").trim().toLowerCase()
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : null
}

/** Indian 10-digit numbers get +91; anything else must already be +<country>. */
export function normaliseWhatsapp(v: unknown): string | null | "invalid" {
  const raw = String(v ?? "").trim()
  if (!raw) return null
  const digits = raw.replace(/\D/g, "")
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`
  if (/^91[6-9]\d{9}$/.test(digits)) return `+${digits}`
  if (raw.startsWith("+") && /^[1-9]\d{7,14}$/.test(digits)) return `+${digits}`
  return "invalid"
}

export const CONTACT_COLUMNS = "id, client_id, name, email, whatsapp, designation, is_primary, portal_access, last_login_at, created_at, revoked_at"
