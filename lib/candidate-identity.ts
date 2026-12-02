import { randomUUID } from "node:crypto"

/**
 * Candidates.email is NOT NULL with a unique index, so an insert must carry a
 * value. Resumes frequently have no email at all; storing "" made the second
 * such resume collide with the first one on `candidates_email_key`
 * (`Key (email)=() already exists`). A unique placeholder keeps the row
 * insertable without pretending two different people share an address.
 *
 * The `@unknown.invalid` domain is already used by the portal/apply/resume
 * routes for the same case; `.invalid` is reserved by RFC 2606 so it can never
 * be a real mailbox.
 */
const PLACEHOLDER_EMAIL_DOMAIN = "unknown.invalid"

export function emailForInsert(email?: string | null): string {
  const normalised = String(email ?? "").trim().toLowerCase()
  if (normalised) return normalised
  return `${randomUUID()}@${PLACEHOLDER_EMAIL_DOMAIN}`
}

export function isPlaceholderEmail(email?: string | null): boolean {
  return String(email ?? "").trim().toLowerCase().endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`)
}

/**
 * Location words too generic to prove that two records are the same person.
 * They are excluded so "South Africa" does not match "South Delhi".
 */
const WEAK_LOCATION_TOKENS = new Set([
  "india",
  "south",
  "north",
  "east",
  "west",
  "central",
  "state",
  "province",
  "region",
  "city",
  "district",
  "country",
  "africa",
  "asia",
  "europe",
  "america",
  "united",
  "republic",
  "area",
  "zone",
  "near",
  "road",
  "street",
])

export function strongLocationTokens(location?: string | null): string[] {
  return String(location ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4 && !WEAK_LOCATION_TOKENS.has(token))
}

/**
 * True when two free-text locations share a meaningful place name. Used as a
 * tie-breaker when a resume has no usable email/phone and the stored location
 * is worded differently (e.g. "Limpopo, South Africa" vs "Marble Hall,
 * Limpopo").
 */
export function shareStrongLocationToken(
  a?: string | null,
  b?: string | null,
): boolean {
  const left = new Set(strongLocationTokens(a))
  if (left.size === 0) return false
  return strongLocationTokens(b).some((token) => left.has(token))
}
