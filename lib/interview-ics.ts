/** Calendar invite (.ics). Same output as employer.gatihire.com lib/interview.ts buildIcs. */
export function buildIcs(i: { uid: string; start: string; durationMin: number; title: string; description: string; location: string | null; organizerEmail: string }) {
  const stamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")
  const end = new Date(Date.parse(i.start) + i.durationMin * 60_000).toISOString()
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/[,;]/g, (c) => `\\${c}`)
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//GatiHire//Admin//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${i.uid}@employer.gatihire.com`,
    `DTSTAMP:${stamp(new Date().toISOString())}`,
    `DTSTART:${stamp(i.start)}`,
    `DTEND:${stamp(end)}`,
    `SUMMARY:${esc(i.title)}`,
    `DESCRIPTION:${esc(i.description)}`,
    i.location ? `LOCATION:${esc(i.location)}` : null,
    `ORGANIZER;CN=GatiHire:mailto:${i.organizerEmail}`,
    "BEGIN:VALARM", "TRIGGER:-PT30M", "ACTION:DISPLAY", "DESCRIPTION:Interview in 30 minutes", "END:VALARM",
    "END:VEVENT", "END:VCALENDAR",
  ].filter(Boolean).join("\r\n") + "\r\n"
}

/** "Mon, 8 Dec, 11:00 am – 11:45 am" (IST): interview times with their end (7 Dec). */
export function fmtRange(iso: string, minutes?: number | null) {
  const end = new Date(Date.parse(iso) + Number(minutes || 45) * 60_000)
  return `${fmtIst(iso)} – ${end.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}`
}

export const fmtIst = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })

/** IST working hours, ≥1 h ahead (HR confirms closer to the time than clients may request). */
export function hrSlotProblem(iso: string, now = Date.now()): string | null {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return "Pick a date and time."
  if (t < now + 60 * 60_000) return "That time is less than an hour away."
  const d = new Date(t + 330 * 60_000)
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes()
  if (mins < 8 * 60 || mins > 21 * 60) return "Choose a time between 8 am and 9 pm IST."
  return null
}
