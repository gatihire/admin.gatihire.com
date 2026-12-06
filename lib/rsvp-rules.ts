/** Pure: what guests said on a Google Calendar event (unit-tested). */
type Status = "needsAction" | "accepted" | "declined" | "tentative"

/** What the guests said, from a Google event. Pure, for tests. */
export function readAttendees(event: any, candidateEmail: string | null, clientEmails: string[]) {
  const list: any[] = Array.isArray(event?.attendees) ? event.attendees : []
  const by = (e: string) => list.find((a) => String(a.email || "").toLowerCase() === e.toLowerCase())
  const cand = candidateEmail ? by(candidateEmail) : null
  const clients = clientEmails.map(by).filter(Boolean) as any[]
  const clientStatus: Status | null = !clients.length ? null
    : clients.every((a) => a.responseStatus === "declined") ? "declined"
    : clients.some((a) => a.responseStatus === "accepted") ? "accepted"
    : clients.some((a) => a.responseStatus === "tentative") ? "tentative" : "needsAction"
  return {
    candidate: (cand?.responseStatus as Status) || null,
    candidateNote: cand?.comment ? String(cand.comment).slice(0, 300) : null,
    client: clientStatus,
    clientNote: (clients.find((a) => a.responseStatus === "declined" && a.comment)?.comment as string | undefined)?.slice(0, 300) || null,
  }
}

