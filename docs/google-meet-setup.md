# Google Meet for client interviews — setup

GatiHire hosts every video interview on a Google Meet created from the
organiser mailbox. When HR confirms a time in **Client updates**, admin creates
a Google Calendar event with a Meet link; Google emails the invite to the
candidate, the client's portal contacts and the job's recruiter (optional).

Everything is off until `MEET_ENABLED=true`. With it off, behaviour is as before
(client gets an .ics file, nobody gets a Meet).

## 1. Organiser mailbox
Create (or pick) a Workspace user, **`hr@truckinzy.com`** (decided 4 Dec: hr@ is the communication layer), with
Calendar and Meet. Every interview lives on this calendar; RSVPs and replies
land in its inbox.

## 2. Google Cloud
1. console.cloud.google.com → project (the Sheets one is fine).
2. APIs & Services → Library → enable **Google Calendar API** and **Google Meet REST API**.
3. IAM & Admin → Service accounts → create `gatihire-interviews` → Keys → Add key → JSON.
4. Note the service account's **Unique ID** (numeric client ID).

## 3. Workspace Admin (admin.google.com)
1. Security → Access and data control → API controls → **Manage Domain Wide Delegation** → Add new.
2. Client ID: the numeric ID from step 2.4. Scopes (comma-separated):
   `https://www.googleapis.com/auth/calendar.events,https://www.googleapis.com/auth/meetings.space.settings`
3. Apps → Google Workspace → Google Meet → Meet safety settings: external participants allowed (default).

## 4. Environment
admin (Vercel + .env.local):
```
MEET_ENABLED=true
INTERVIEW_ORGANIZER=hr@truckinzy.com
GOOGLE_CALENDAR_SA_EMAIL=<client_email from the JSON>
GOOGLE_CALENDAR_SA_KEY=<private_key from the JSON, \n kept as literal \n>
EMPLOYER_SYNC_SECRET=<32+ random chars>
```
employer (Vercel + .env.local):
```
ADMIN_PORTAL_URL=https://admin.gatihire.com
EMPLOYER_SYNC_SECRET=<same value>
```

## How it behaves
| Event | Google |
|---|---|
| HR confirms a time | Event + Meet created, invites sent, link set to open (no knocking) |
| Client picks a time GatiHire offered | Same, via the employer → admin sync |
| Reschedule / candidate can't make it | Event cancelled; re-confirming revives the same event and link |
| Reject / hold / offer / pull back | Event cancelled, guests told |
| Undo within 10 min | Event restored |
| Google error | Interview still confirmed; client gets an .ics; red "Meet invite not sent" row in Client updates with Retry |

## Self-serve scheduling (client ↔ candidate, HR informed)
Switch: `SELF_SERVE_INTERVIEWS=true` (admin). Off = HR confirms every interview as before.

1. Client requests an interview → admin emails the candidate one button per time
   (one-tap page `talent.gatihire.com/interview/<token>`, POST to confirm).
2. Candidate confirms → Google event + Meet from hr@ to candidate, client contacts, recruiter.
3. Google Yes/No drives changes: candidate No = can't make it; all client contacts No = reschedule.
   Read via push (`/api/google/calendar-push`, channel renewed by the nudge job) + 30-min check.
4. HR gets `[GatiHire] …` emails at hr@ for every important step; urgent ones say "Action needed".

Extra env:
```
admin:    SELF_SERVE_INTERVIEWS=true  HR_INBOX=hr@truckinzy.com  INTERVIEW_LINK_SECRET=<32+ random>
          TALENT_URL=https://talent.gatihire.com  ADMIN_PORTAL_URL=https://admin.gatihire.com
          SMTP_USER=hr@truckinzy.com  SMTP_PASS=<app password>  PORTAL_EMAIL_FROM="GatiHire <hr@truckinzy.com>"
employer: HR_INBOX=hr@truckinzy.com  SMTP_* as above  EMPLOYER_SYNC_SECRET  ADMIN_PORTAL_URL
talent:   EMPLOYER_SYNC_SECRET  ADMIN_PORTAL_URL
```

QStash schedule (every 30 min): POST `https://admin.gatihire.com/api/cron/interview-nudges`
with header `Authorization: Bearer <CRON_SECRET>`. `?dry=1` shows what it would do.
