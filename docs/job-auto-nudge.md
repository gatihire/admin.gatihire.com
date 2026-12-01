# Automatic WhatsApp nudge on job open

When a job is created with `status = open`, or an existing job moves from any
other status back to `open`, the admin app messages the strongest matches
automatically. This is the same first-touch path as the **WhatsApp Nudge First**
button — no new templates.

## Who gets messaged

A candidate is eligible when **any** of these is true and is at or above the
threshold:

- `job_matches.relevance_score` for the job (normalised: values above 1 are
  treated as 0–100, values 0–1 are multiplied by 100 — the same rule the Matches
  tab uses);
- `applications.match_score` for an application that is not rejected/hired/
  withdrawn. These candidates use the **portal** flow (shortlist + schedule).

Sourced database candidates use the **outbound** flow: `talent_outreach_v2`
with Interested / Not Interested. An `applications` row is created first so the
pipeline counts stay correct.

Anyone already messaged for that job is skipped:

- any `phone_screening_participants` row for the same job/candidate;
- any `outreach_messages` WhatsApp row with status sent/delivered/opened.

That makes the run idempotent: re-opening a job never messages the same person
twice.

## Threshold

`JOB_AUTO_NUDGE_MIN_SCORE` defaults to **80** (percent). It can be changed in
Vercel without a deploy. The manual endpoint accepts a per-run `minScore`.

## Batching and caps

A job can have hundreds of 80%+ matches, and one serverless invocation cannot
message them all. The QStash worker handles a small batch, then re-enqueues
itself while candidates remain.

| Env | Default | Meaning |
| --- | --- | --- |
| `JOB_AUTO_NUDGE_ENABLED` | `true` | Set to `false` to stop automatic sends (match generation still runs). |
| `JOB_AUTO_NUDGE_MIN_SCORE` | `80` | Percent threshold. |
| `JOB_AUTO_NUDGE_BATCH_SIZE` | `5` | Candidates per worker invocation. |
| `JOB_AUTO_NUDGE_MAX_RECIPIENTS` | `50` | Ceiling per job-open event. |
| `JOB_AUTO_NUDGE_MAX_RUNS` | `10` | Continuation batches per event. |

The batch is deliberately small: each outbound candidate also generates an
interview plan, which costs one model call, and the first batch of a brand-new
job also scores the whole candidate table (about 14 seconds for 9,000 profiles).

## Match generation

If a brand-new job has no `job_matches` rows, the worker scores every candidate
locally with the same formula as the Matches tab and stores the top
`INITIAL_MATCH_LIMIT` (default 300). This replaces the old inline
`getAllCandidates()` pass that hit the Postgres statement timeout and left new
jobs with no matches.

Existing matches are never overwritten by this pass.

## Endpoints

- `GET /api/jobs/[id]/auto-nudge?minScore=70` — dry run. Returns eligible count,
  no-phone count, already-contacted count, the top 20 names, `matchCount`
  (persisted match rows; 0 means matching never ran), and `bestPercent` (the
  job's highest score regardless of the threshold). Requires staff auth with
  `jobs.edit` or `jobs.post`.
- `POST /api/jobs/[id]/auto-nudge` — enqueue a run. Body:
  `{ "minScore"?: number, "inline"?: boolean, "force"?: boolean }`.
  `inline: true` runs one batch synchronously and returns the result.
- `POST /api/jobs/auto-nudge/worker` — QStash only (signature verified).

## Visibility

`jobs.auto_nudge_sent_at` is the last time a batch delivered at least one
message. `jobs.auto_nudge_summary` holds the last run:

```json
{
  "lastTrigger": "job_created",
  "minScore": 80,
  "runs": 3,
  "totalSent": 24,
  "lastSent": 8,
  "lastEligible": 31,
  "lastRemaining": 23,
  "lastSkippedNoPhone": 1,
  "lastErrors": [],
  "runClaimAt": null
}
```

`runClaimAt` is the in-progress lock. It expires after three minutes, so a
crashed run cannot block the job forever.

## Staff UI

The **Matches** tab shows an auto-nudge strip under the matching banner:
how many candidates are currently at the threshold and not yet messaged, how
many lack a phone or were already contacted, the job's best score, the last run
and any errors. The picker on the right changes the bar **for one manual run
only** (confirmed before sending); the automatic rule always uses
`JOB_AUTO_NUDGE_MIN_SCORE`. **Send now** re-runs the automatic job without
waiting for a job-open event.

The match formula is Role 35 + Skills 30 + Experience 20 + Location 15. Niche
logistics jobs often list very specific must-have skills that candidate skill
arrays do not contain literally, so the skills component stays low and the
overall score caps in the 60s–70s. For those jobs a strict 80% threshold finds
nobody.

Run the dry-run endpoint on a real job before deciding the threshold. If the job
tops out below 80, either:

1. lower `JOB_AUTO_NUDGE_MIN_SCORE` (the feature honours it immediately), or
2. leave 80 and use the manual endpoint with `minScore` for that job.

No messages are sent when nobody qualifies; the run records
`reason: "no_candidates_at_threshold"` in the summary.
