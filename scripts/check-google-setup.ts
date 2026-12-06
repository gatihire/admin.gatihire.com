/**
 * Checks the hr@ Google setup without touching real data:
 *   1. service account can act as INTERVIEW_ORGANIZER (domain-wide delegation)
 *   2. create a private test event with a Meet link on that calendar (no guests), then delete it
 *   3. (optional) send one test email from SMTP_USER to the address given
 * Usage: npx tsx --env-file=.env.local scripts/check-google-setup.ts [test-email-to]
 */
import { CAL, gfetch, meetConfig, meetNotReadyReason, openMeetAccess } from "../lib/google-calendar"
import { sendHtmlEmail } from "../lib/mailer"

async function main() {
  process.env.MEET_ENABLED = "true" // check the setup even while the feature is off
  const c = meetConfig()
  const nr = meetNotReadyReason()
  if (nr) return console.log("✗ Config:", nr)
  console.log(`• Organiser: ${c.organizer}\n• Service account: ${c.email}`)

  const list = await gfetch(`${CAL(c.organizer)}?maxResults=1`)
  if (!list.ok) return console.log("✗ Google sign-in / Calendar access:", list.reason)
  console.log("✓ Can read the organiser's calendar (delegation works)")

  const start = new Date(Date.now() + 7 * 86400_000).toISOString()
  const end = new Date(Date.parse(start) + 15 * 60_000).toISOString()
  const ev = await gfetch(`${CAL(c.organizer)}?conferenceDataVersion=1&sendUpdates=none`, {
    method: "POST",
    body: JSON.stringify({ summary: "GatiHire setup check (auto-deleted)", start: { dateTime: start }, end: { dateTime: end }, visibility: "private", conferenceData: { createRequest: { requestId: `check-${Date.now()}`, conferenceSolutionKey: { type: "hangoutsMeet" } } } }),
  })
  if (!ev.ok) return console.log("✗ Create event with Meet:", ev.reason)
  console.log(`✓ Created a test event with Meet: ${ev.json.hangoutLink || "(no link — is Meet enabled for this mailbox?)"}`)
  if (ev.json.hangoutLink) {
    const open = await openMeetAccess(ev.json.hangoutLink)
    console.log(open.ok ? "✓ Opened the Meet link to everyone (no knocking)" : `✗ Open Meet access: ${open.reason}`)
  }
  const del = await gfetch(`${CAL(c.organizer)}/${ev.json.id}?sendUpdates=none`, { method: "DELETE" })
  console.log(del.ok ? "✓ Deleted the test event" : `! Couldn't delete the test event (${del.reason}) — delete "GatiHire setup check" by hand`)

  const to = process.argv[2]
  if (to) {
    try {
      await sendHtmlEmail({ to, from: process.env.PORTAL_EMAIL_FROM || `GatiHire <${process.env.SMTP_USER}>`, subject: "GatiHire setup check", html: "<p>Email from the GatiHire mailer works. ✓</p>" })
      console.log(`✓ Test email sent to ${to} from ${process.env.SMTP_USER}`)
    } catch (e: any) {
      console.log("✗ Email:", e?.message || e)
    }
  }
}
main()
