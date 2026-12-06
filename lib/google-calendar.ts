/**
 * Google Calendar + Meet for GatiHire-hosted client interviews.
 *
 * A service account with domain-wide delegation acts as the organiser
 * mailbox (INTERVIEW_ORGANIZER, e.g. interviews@truckinzy.com). Events are
 * created on that calendar with a Meet attached and `sendUpdates=all`, so
 * Google itself emails every guest the invite, updates and cancellations.
 *
 * Plain fetch + node crypto (no googleapis import): small and server-only.
 * Every call returns { ok, reason } with a reason HR can act on.
 */
import { createSign, createHash } from "crypto"

export const CAL_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/meetings.space.settings",
]

export type GResult<T = {}> = ({ ok: true } & T) | { ok: false; reason: string; status?: number }

export function meetConfig() {
  const email = process.env.GOOGLE_CALENDAR_SA_EMAIL || process.env.GOOGLE_CLIENT_EMAIL || ""
  const key = (process.env.GOOGLE_CALENDAR_SA_KEY || process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n")
  const organizer = (process.env.INTERVIEW_ORGANIZER || "").trim().toLowerCase()
  const enabled = String(process.env.MEET_ENABLED || "").toLowerCase() === "true"
  return { email, key, organizer, enabled, ready: enabled && !!email && !!key && !!organizer }
}

/** Why Meet isn't running, in words (null when it is). */
export function meetNotReadyReason(): string | null {
  const c = meetConfig()
  if (!c.enabled) return "Google Meet is switched off (MEET_ENABLED)."
  if (!c.organizer) return "INTERVIEW_ORGANIZER (the mailbox that hosts meetings) isn't set."
  if (!c.email || !c.key) return "The Google service account key isn't set."
  return null
}

/**
 * Calendar event id from our interview id: base32hex chars only (a–v, 0–9),
 * 5–1024 long. Same interview → same event, so retries never duplicate.
 */
export function eventIdFor(interviewId: string): string {
  return "gh" + createHash("sha256").update(`client-interview:${interviewId}`).digest("hex").slice(0, 40)
}

let cached: { token: string; exp: number } | null = null

async function accessToken(): Promise<GResult<{ token: string }>> {
  const c = meetConfig()
  const notReady = meetNotReadyReason()
  if (notReady) return { ok: false, reason: notReady }
  if (cached && cached.exp > Date.now() + 60_000) return { ok: true, token: cached.token }
  const now = Math.floor(Date.now() / 1000)
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: c.email, sub: c.organizer, scope: CAL_SCOPES.join(" "), aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`
  let sig: string
  try {
    sig = createSign("RSA-SHA256").update(unsigned).sign(c.key, "base64url")
  } catch {
    return { ok: false, reason: "The Google service account key is not a valid private key." }
  }
  try {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
    })
    const j: any = await r.json().catch(() => ({}))
    if (!r.ok || !j.access_token) {
      const e = String(j.error || "")
      if (e === "unauthorized_client") return { ok: false, reason: "Google refused: domain-wide delegation isn't set up for this service account and these scopes (Workspace Admin → API controls)." }
      if (e === "invalid_grant") return { ok: false, reason: `Google refused the organiser ${c.organizer} — check the mailbox exists and the key is current.` }
      return { ok: false, reason: `Google sign-in failed (${e || r.status}).` }
    }
    cached = { token: j.access_token, exp: Date.now() + Number(j.expires_in || 3600) * 1000 }
    return { ok: true, token: j.access_token }
  } catch {
    return { ok: false, reason: "Couldn't reach Google (network)." }
  }
}

export async function gfetch(url: string, init: RequestInit = {}): Promise<GResult<{ json: any; status: number }>> {
  const t = await accessToken()
  if (!t.ok) return t
  try {
    const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json", ...(init.headers || {}) } })
    const json: any = r.status === 204 ? {} : await r.json().catch(() => ({}))
    if (!r.ok) {
      const msg = String(json?.error?.message || r.statusText || "error")
      return { ok: false, status: r.status, reason: r.status === 403 && /calendar/i.test(msg) ? `Google Calendar refused (${msg}). Is the Calendar API enabled?` : r.status === 429 ? "Google is rate-limiting us — retry in a minute." : `Google: ${msg}` }
    }
    return { ok: true, json, status: r.status }
  } catch {
    return { ok: false, reason: "Couldn't reach Google (network)." }
  }
}

export type InterviewEventInput = {
  interviewId: string
  start: string
  durationMin: number
  title: string
  description: string
  /** Meet is attached only when true (GatiHire-hosted video). */
  withMeet: boolean
  location: string | null
  attendees: { email: string; name?: string | null; optional?: boolean }[]
}

export const CAL = (organizer: string) => `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(organizer)}/events`

function body(i: InterviewEventInput) {
  const end = new Date(Date.parse(i.start) + i.durationMin * 60_000).toISOString()
  return {
    summary: i.title,
    description: i.description,
    location: i.location || undefined,
    start: { dateTime: new Date(i.start).toISOString(), timeZone: "Asia/Kolkata" },
    end: { dateTime: end, timeZone: "Asia/Kolkata" },
    attendees: i.attendees.map((a) => ({ email: a.email, displayName: a.name || undefined, optional: a.optional || undefined })),
    guestsCanSeeOtherGuests: true,
    guestsCanInviteOthers: false,
    guestsCanModify: false,
    reminders: { useDefault: false, overrides: [{ method: "email", minutes: 24 * 60 }, { method: "popup", minutes: 30 }] },
    status: "confirmed",
    ...(i.withMeet ? { conferenceData: { createRequest: { requestId: `${eventIdFor(i.interviewId)}-meet`, conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}),
  }
}

export type EventOut = { eventId: string; meetLink: string | null; htmlLink: string | null; meetWarning: string | null }

function out(json: any, id: string): EventOut {
  const video = (json?.conferenceData?.entryPoints || []).find((e: any) => e.entryPointType === "video")
  return { eventId: id, meetLink: json?.hangoutLink || video?.uri || null, htmlLink: json?.htmlLink || null, meetWarning: null }
}

/**
 * Create the event, or — if one already exists for this interview (retry,
 * reschedule, undo after cancel) — update it in place. Same Meet link.
 */
export async function upsertInterviewEvent(i: InterviewEventInput): Promise<GResult<EventOut>> {
  const { organizer } = meetConfig()
  const id = eventIdFor(i.interviewId)
  const q = "conferenceDataVersion=1&sendUpdates=all"
  const existing = await gfetch(`${CAL(organizer)}/${id}`)
  let res: GResult<{ json: any; status: number }>
  if (existing.ok) {
    const b: any = body(i)
    // Keep the Meet already on the event (same link after a reschedule);
    // only ask for one if it has none. A cancelled event comes back to life
    // via status: "confirmed" in the body.
    if (existing.json?.conferenceData) delete b.conferenceData
    res = await gfetch(`${CAL(organizer)}/${id}?${q}`, { method: "PATCH", body: JSON.stringify(b) })
  } else if (!existing.ok && existing.status === 404) {
    res = await gfetch(`${CAL(organizer)}?${q}`, { method: "POST", body: JSON.stringify({ id, ...body(i) }) })
  } else {
    return existing
  }
  if (!res.ok) return res
  const o = out(res.json, id)
  if (i.withMeet && !o.meetLink) {
    // Meet is created asynchronously on rare occasions: read it back once.
    const again = await gfetch(`${CAL(organizer)}/${id}`)
    if (again.ok) Object.assign(o, out(again.json, id))
    if (!o.meetLink) return { ok: false, reason: "Google created the event but no Meet link — is Google Meet turned on for the organiser mailbox?" }
  }
  if (i.withMeet && o.meetLink) {
    const open = await openMeetAccess(o.meetLink)
    if (!open.ok) o.meetWarning = `Meet link works, but couldn't open it to everyone (${open.reason}). Guests outside truckinzy.com may have to knock.`
  }
  return { ok: true, ...o }
}

/** Cancel: Google emails every guest "Cancelled". Already gone counts as done. */
export async function cancelInterviewEvent(interviewId: string): Promise<GResult> {
  const { organizer } = meetConfig()
  const r = await gfetch(`${CAL(organizer)}/${eventIdFor(interviewId)}?sendUpdates=all`, { method: "DELETE" })
  if (!r.ok && (r.status === 404 || r.status === 410)) return { ok: true }
  return r.ok ? { ok: true } : r
}

/** Let anyone with the link join without knocking (decided 4 Dec). */
export async function openMeetAccess(meetLink: string): Promise<GResult> {
  const code = meetLink.match(/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i)?.[1]
  if (!code) return { ok: false, reason: "unrecognised Meet link" }
  const space = await gfetch(`https://meet.googleapis.com/v2/spaces/${code}`)
  if (!space.ok) return space
  const name = space.json?.name
  if (!name) return { ok: false, reason: "Meet space not found" }
  const r = await gfetch(`https://meet.googleapis.com/v2/${name}?updateMask=config.accessType`, { method: "PATCH", body: JSON.stringify({ config: { accessType: "OPEN" } }) })
  return r.ok ? { ok: true } : r
}

/** Unique, valid guest emails; first occurrence wins (so required beats optional when listed first). */
export function guestList(list: { email?: string | null; name?: string | null; optional?: boolean }[]) {
  const seen = new Set<string>()
  const outList: { email: string; name: string | null; optional: boolean }[] = []
  for (const g of list) {
    const e = String(g.email || "").trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) || seen.has(e)) continue
    seen.add(e)
    outList.push({ email: e, name: g.name || null, optional: !!g.optional })
  }
  return outList
}
