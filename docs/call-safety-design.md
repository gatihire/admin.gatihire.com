# Call safety: one person, one phone, one gate

**Incident (3 Dec 2026).** Daya Chand Yadav (+919711310042) was dialled 9 times between 18:49 and 19:49 IST. He had 9 screening rows for the same HR Manager job (one per "Call" click since 16 Nov). Each row ran its own retry ladder. Every per-row limit held, but the person got 9 calls. Each one ended "busy" after about 15 s: he was rejecting them.

**Root cause.** Our limits counted per *row*, but the thing to protect is the *person*. The only cross-row guard blocked a dial while a sibling call was live *at that second*. A rejected call is never live, so it never fired.

## The design

### 1. One gate, keyed by phone number (`lib/call-gate.ts`, `lib/call-gate-policy.ts`)
Every outbound dial goes through `placeBolnaCall`, and `placeBolnaCall` asks the gate first. The gate reads **every dial to that number in the last 24 h**, whichever row, campaign, job, candidate record or code path placed it. It reads from:
- the `call_dial_claims` ledger
- the screening rows of all candidates sharing the number
- the `call_attempted` events in `candidate_activity`

| Rule | system (retries, watchdog) | hr (a button) | candidate (asked for it) |
|---|---|---|---|
| A call to this number is live | block | block | block |
| Dialled < 3 min ago (double click, queue redelivery, race) | block | block | block |
| Dialled < 60 min ago | block, retry after the hour | allow | allow |
| ≥ 3 dials in 24 h | stop and hand to HR | allow | allow |
| ≥ 6 dials in 24 h | block | block | allow |

Each caller names its actor. HR routes (`call-now`, `trigger`, `retry`, bulk Call) send `hr`, WhatsApp "call me now" and inbound sends `candidate`, and everything else defaults to `system`, the strictest. A refusal returns `kind: "dial_blocked"`. Nothing was dialled, so it is never counted as a provider failure or an attempt.

**Atomicity.** `call_dial_claims` has the primary key `(phone_e164, 3-minute window)`. Two placements racing for the same number cannot both insert. Until the migration is applied, the gate still works from history, just without race protection.

**Failure mode.** If the gate cannot run at all (no database), the call proceeds and logs an error. A working gate's refusal is always honoured.

### 2. Only one row per candidate+job can dial automatically
- **Newest row wins.** When a new screening row is created (`orchestrateScreening`), older rows for the same candidate+job lose their retry and callback times.
- **Screened is final.** When a call is screened, every sibling row's retry is cancelled (`handleCompletedExecution`).

### 3. Retry rhythm that respects the person
- **Busy:** retry after 120 min, not 15. A busy result after a few seconds usually means the candidate rejected the call.
- **No answer:** retry after 60 min, which matches the gate's cooldown.
- **Stale retries:** the watchdog no longer wakes retries overdue by more than 24 h. Those go to a recruiter.

## Operating it
- **Apply** `supabase/migrations/20261203_call_dial_claims.sql`.
- **Clean up existing duplicates** with `scripts/sql/2026-12-03-retire-duplicate-retries.sql`: run the preview first, then the update.
- **Tune** the numbers in one place: `DIAL_POLICY` in `lib/call-gate-policy.ts`.
- **Watch** for `Call blocked by phone gate` in the logs. A spike means a code path is trying to over-dial.

## Next steps (not built yet)
- **Show the hold to HR:** "Held — dialled 12 min ago" on the candidate card instead of only the error text.
- **Stop creating duplicate rows:** reuse the existing row for candidate+job when HR clicks Call again. Today the old rows only lose their clocks.
- **Unique index:** add one on active rows per (candidate_id, job_id) once the duplicates are merged.
- **Rejection pattern:** after 2 quick "busy" results in a day, switch to a WhatsApp "When can we call you?" instead of another ring.
