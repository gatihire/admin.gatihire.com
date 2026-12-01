# LLM Pipeline Audit — JD × CV Fit, Question Generation, and JD-CV vs Interview Analysis

**Status:** research + design, no code changes yet
**Scope:** `admin.gatihire.com` LLM surfaces — fit scoring, interview-plan/question generation, post-call enrichment, learning loop
**Evidence date:** 1 Dec 2026, production Supabase
**Audience:** engineering + product + HR ops

---

## 0. Executive summary

The pipeline is not failing because Gemini is weak. It is failing because the LLM is fed
the wrong inputs, asked for free-form prose where a decision is needed, and then its
output is silently replaced or contradicted by deterministic fallbacks. Measured on
production data:

| # | Finding | Evidence |
|---|---|---|
| 1 | **The fit prompt never sees the JD.** It sends title, industry, city, 10 skills and no `jobs.description`. `key_responsibilities` and `daily_work_summary` do not exist as columns. | `lib/candidate-fit.ts` L84–96; `jobs` schema |
| 2 | **The fit prompt sees 400 characters of a 4,349-character resume.** | `lib/candidate-fit.ts` L81 |
| 3 | **Location is read from the wrong column.** `jobs.city` is null for 222/229 jobs; `jobs.location` is filled for 228/229. Every prompt says "City: Not specified". | `lib/candidate-fit.ts` L87; `lib/interview-plan.ts` ~L932 |
| 4 | **The LLM fit score and the deterministic engine score disagree.** On the 55 pairs where both exist: correlation **0.25**, mean absolute difference **32.5 points**, and **27/55 (49%)** disagree on the 70-point line. Two unrelated numbers are shown to recruiters. | `candidate_job_fit` × `job_matches.score_breakdown` |
| 5 | **Scores are quantised, not graded.** 4,185 fit rows contain only 27 distinct scores; 4,036 (96%) are multiples of 5; 846 rows sit at exactly 85; 295 sit at 0. | `candidate_job_fit` |
| 6 | **Unknown experience is treated as zero.** 1,411/9,030 candidates (16%) have `total_experience = "0"`, which drives `fit_score = 0` and "early career" question mode. | `candidates` |
| 7 | **Resume parsing leaks raw Word XML into prompts.** 700/9,030 resumes (7.7%) still contain `<w:...>` markup. | `candidates.resume_text` |
| 8 | **Question generation is template-first in practice.** 823/832 stored plans are v1; 618/832 start with `Core skill: …`; only 9/832 first topics carry the v2 `ask_en` field. | `call_payload_json._interview_plan` |
| 9 | **Stale plans are replaced by a template, not regenerated.** `scheduled-call.ts` calls `buildTemplatePlan` when `version < PLAN_VERSION`. That is the main source of the 618 template plans. | `lib/scheduled-call.ts` L651–681 |
| 10 | **The same three questions repeat across candidates.** The identical Accounts-Payable question set appears on 36 participants; Warehouse on 33; GST/TDS on 29. 1,119/1,310 question sets still contain "kaise"; 411 contain "join"; only 54 contain "experience". | `phone_screening_participants.generated_questions` |
| 11 | **Post-call analysis is not grounded in the plan or the pre-call fit.** `enrichTranscript` receives transcript + candidate + job + Bolna verdict — no interview plan, no `candidate_job_fit`, no coverage block. | `lib/transcript-enrichment.ts` L70–150 |
| 12 | **Boilerplate masquerades as Gemini output.** 123 verdicts carry heuristic summaries ("None established on this call", "Challenges faced discussed") in `comprehensive_summary`; 61 of those are labelled `_summary_source: "gemini"`. | `verdict_json`; `lib/fallback-summary.ts` L58, L162 |
| 13 | **Short calls are still scored.** 83 scored calls are under 2 minutes, 14 under 1 minute, minimum 5 seconds. 258 verdicts are flagged `_insufficient_evidence`, yet a numeric score and a fit band still exist. | `phone_screening_participants` |
| 14 | **The verdict taxonomy has drifted.** The prompt allows 4 labels; production contains 7: `strong_fit`, `good_fit`, `possible_fit`, `not_fit`, plus `fail` (84), `review` (64), `pass` (5). | `verdict_json.overall_verdict` |
| 15 | **The learning loop is dead.** `ai_playbook_versions` has 0 rows. Of 753 `missing_answer` events, **727 are `current_salary`** — a question the call is explicitly forbidden to ask. `REQUIRED_ANSWER_KEYS` still includes salary and notice period. | `lib/ai-learning.ts` L8–16; `ai_learning_events` |
| 16 | **The missing feature is the linkage.** Pre-call fit and post-call evidence are stored in different tables and never compared. Among 325 candidate/job pairs with both, 69/192 (36%) of CV-strong candidates were judged `not_fit` on the call, versus 6/60 (10%) of CV-weak candidates judged good. | `candidate_job_fit` × `verdict_json` |

**The two requested features map cleanly onto two fixes:**

1. **JD vs CV scoring** — replace the 400-character, JD-blind, band-quantised prompt with a
   per-must-have evidence matrix, a confidence number, and reconciliation with the
   deterministic engine.
2. **JD-CV vs Interview analysis** — add a grounded post-call stage that takes the same
   must-have matrix, marks each item `verified / partial / contradicted / not_asked`, attaches
   verbatim quotes and timestamps, computes the delta, and only then recommends.

Everything else in this document is the supporting work: input contracts, question
generation, post-call grounding, LLM platform hygiene, and an eval harness.

---

## 1. Method

- Read every LLM call site under `lib/`, `app/api/`, `components/`, `scripts/`.
- Read the design docs: `docs/ai-call-quality-plan.md`, `docs/job-intake-and-screening-criteria.md`,
  `docs/ai-screener-prompt.md`, `docs/screener-prompt.md`, `docs/ai call analysis till 26th oct.md`.
- Queried production Supabase for distributions, prompt inputs, stored plans, generated
  questions, verdicts, enrichment, learning events, and cross-table joins.
- Re-ran the key aggregates on 1 Dec 2026; numbers below are from that run.

**Caveat on joins:** fit and verdict tables do not share a participant key. The clean join is
`phone_screening_participants (job_id, candidate_id) → candidate_job_fit (job_id, candidate_id)`,
which yields 325 pairs. Wider joins (candidate only) yield 429. This report uses the stricter
325-pair join unless stated.

---

## 2. System map — where LLMs actually run

| Stage | File | Model | Output contract | Stored in |
|---|---|---|---|---|
| Resume parsing | `lib/resume-parser.ts` | Gemini (OCR model env) | free text → parsed fields | `candidates` |
| JD × CV fit | `lib/candidate-fit.ts` | `gemini-3.1-flash-lite-preview` | free-form JSON in text | `candidate_job_fit` |
| Screening / interview plan | `lib/interview-plan.ts` | same | free-form JSON in text | `call_payload_json._interview_plan` |
| Legacy questions | `lib/jd-questions.ts` | none (template / plan render) | text | `generated_questions` |
| Pre-call intent / info collection | `lib/ai-intent-classifier.ts`, `lib/info-collector-v2/extractor.ts` | Gemini | **JSON mode** | `info_data` |
| Call-time agent | Bolna + prompt built in `lib/call-orchestrator.ts` | external | prose | provider |
| Post-call enrichment | `lib/transcript-enrichment.ts` | `gemini-3.1-flash-lite-preview` | free-form JSON in text | `enriched_summary`, `verdict_json` |
| Post-call scoring | `lib/call-scoring.ts`, `lib/bolna-execution.ts` | rules + LLM | band constants | `verdict_json`, `ai_score` |
| Coverage audit | `lib/call-coverage.ts` | deterministic | `_call_coverage` | `verdict_json` |
| Learning loop | `lib/ai-learning.ts`, `lib/ai-playbook.ts` | deterministic + LLM lessons | events | `ai_learning_events` |

Only **3** call sites use Gemini's structured-output mode (`responseMimeType: application/json`):
`lib/info-collector-v2/extractor.ts` (×2) and `lib/ai-intent-classifier.ts`. The three
highest-stakes calls — fit, plan, post-call analysis — all parse JSON out of free text and
silently fall back on failure.

**Model choice:** every call defaults to `gemini-3.1-flash-lite-preview`. That is a reasonable
extraction model. It is the wrong default for question design and final synthesis, which need
reasoning over a full JD and a full transcript. There is no routing, no A/B, no per-task model
config.

---

## 3. Evidence — what production actually looks like

### 3.1 JD × CV fit (`candidate_job_fit`)

| Metric | Value |
|---|---|
| Rows | 4,185 |
| Distinct jobs / candidates | 69 / 3,643 |
| Average score | 54.0 |
| Median | 65 |
| Distinct scores | 27 |
| Multiples of 5 | 4,036 (96%) |
| Score = 85 | 846 |
| Score = 65 | 583 |
| Score = 75 | 493 |
| Score = 45 | 443 |
| Score = 0 | 295 |
| Fallback summary ("Roughly …") | 237 |
| Only one pro | 273 |
| First analysed | 2026-09-06 |
| Last analysed | 2026-12-01 |

**Inputs the prompt actually sends** (`lib/candidate-fit.ts`):

```
Candidate: role, company, experience, location, ≤20 skills, first 400 chars of resume
Job:       title, industry/client, city (null 222/229), exp range,
           ≤10 must-have skills, ≤10 good-to-have, responsibilities (empty — columns absent)
```

**Inputs it does not send:** `jobs.description` (present for all 229 jobs), full resume,
work history, certifications, `jobs.location`, salary band, licence, role category.

**Why the distribution is spiky.** The prompt asks for an integer 0–100 with no rubric. A
flash-lite model answers with round anchors (85, 65, 45) and the code rounds again. The
fallback path is worse: when the model fails, `fallbackFit` computes
`round(matched/total × 90) + 5`, which produces 0 when must-haves are missing and 95 when
they all match.

**Why 295 rows are zero.** `total_experience = "0"` is common (1,411 candidates). The prompt
prints `Experience: 0`, the model reads "fresher", and either scores 0 or switches to
early-career language. There is no distinction between "0 years" and "unknown".

**Two scores, no reconciliation.** `job_matches.score_breakdown` stores the deterministic
engine (Role 35 / Skills 30 / Experience 20 / Location 15). Joining on `(job_id, candidate_id)`
gives 55 complete pairs:

| Metric | Value |
|---|---|
| Pairs | 55 |
| Correlation (LLM fit vs engine total) | **0.25** |
| Mean absolute difference | **32.5 points** |
| Disagree on ≥70 line | **27/55 (49%)** |
| Disagree on ≥50 line | 29/55 (53%) |

The engine total is capped at 100 by construction; the LLM score is free. Neither is
calibrated against a human label. Recruiters see both.

**`job_matches` has its own scale bug.** `relevance_score` contains 16,433 rows on a 0–1
scale and 2,198 rows on a 40–100 scale. The reported "average 8.01" is an artefact of mixing
them. `match_score` is null on all 18,654 rows.

### 3.2 Interview plans and question generation

Plans live inside `phone_screening_participants.call_payload_json._interview_plan`
(832 rows with a plan).

| Metric | Value |
|---|---|
| Stored plans | 832 |
| v1 | **823** (generated 18–26 Nov 2026) |
| v2 | **9** (27–28 Nov 2026) |
| First topic label is `Core skill: …` | **618 (74%)** |
| First topic has `ask_en` | 9 (only the v2 plans) |
| Plan text contains "kaise" | 803 (97%) |
| Plans with a job id | 832 |

**The stale-plan bug is the root cause of the template share.** `lib/scheduled-call.ts`
around L651:

```ts
const stalePlan = !!storedPlan && Number(storedPlan.version || 0) < PLAN_VERSION
...
const plan = stalePlan
  ? buildTemplatePlan(jobContextFromRow(...), {...})
  : ...
```

A queued v1 plan is replaced with a generic template at dial time instead of being regenerated
by Gemini. Result: `Core skill: <first must-have>` becomes topic 1 for three quarters of calls.

**Generated questions are still joining/process questions.**

| Metric | Value |
|---|---|
| Question sets (participants with `generated_questions`) | 1,310 |
| Contains "kaise" | **1,119 (85%)** |
| Contains "join" | **411 (31%)** |
| Contains "kya aap" | 329 (25%) |
| Contains "experience" | 54 (4%) |
| November sets | 733 |
| November containing "join" | 240 (33%) |
| November containing "kaise" | 601 (82%) |

**The same set is reused verbatim.** Top duplicates:

| Question set | Repeats |
|---|---|
| "Accounts Payable Management ka ek real example bataiye — aapne kaise kiya? …" | 36 |
| "Warehouse operations ka ek real example bataiye …" | 33 |
| "GST ka ek real example bataiye … TDS …" | 29 |
| "Truck Spare Parts Knowledge …" | 28 |
| "Warehouse operations …" (variant) | 25 |

These are not per-candidate questions. They are per-job templates rendered repeatedly, and
they still contain "kaise" despite the v2 validator banning it — because they are v1 plans.

**What the prompt does well.** The v2 prompt in `lib/interview-plan.ts` (L960–1060) is
genuinely good: 3 topics, instance anchors, no process questions, no salary/notice, no client
names, bilingual `ask`/`ask_en`, max 2 digs, strong/weak signals, early-career bridge. The
validator enforces most of it. The problem is that the prompt is rarely the thing that runs,
and when it does run it has the wrong job inputs (`city`, missing `description`, non-existent
`key_responsibilities` / `daily_work_summary`).

### 3.3 Post-call analysis

| Metric | Value |
|---|---|
| Participants | 1,361 |
| With `ai_score` | 359 |
| With `verdict_json` | 539 |
| With `enriched_summary` column | 587 |
| With `ai_summary` column | 637 |
| `_insufficient_evidence` | 258 |
| `_fallback_summary_used` | 153 |
| `comprehensive_summary` is heuristic boilerplate | 123 |
| …of which labelled `_summary_source: "gemini"` | 61 |
| `key_findings` contains "Challenges faced discussed" | 30 |
| `_call_coverage` present | **7** |
| Calls under 2 min (all) | 329 |
| Calls under 2 min (scored) | **83** |
| Calls under 1 min (scored) | 14 |
| Shortest scored call | **5 seconds** |

**Score values are bands, not grades:**

| `ai_score` | Rows |
|---|---|
| 0 | 36 |
| 2 | 74 |
| 5 | 68 |
| 6 | 83 |
| 7 | 58 |
| 8 | 35 |
| 9 | 5 |

The prompt says `strong_fit 9, good_fit 7, possible_fit 5, not_fit 2`. Production also contains
`fail`, `review`, `pass` — labels the prompt never defines. `ai_score` therefore encodes a
label, not evidence strength.

**Observed output defects (real rows):**

- `comprehensive_summary`: "Challenges faced discussed" / "None established on this call",
  while the real Gemini text sits in `enriched_summary` / `ai_summary`.
- `_summary_source: "gemini"` on 61 rows whose comprehensive summary is fallback boilerplate.
- `overall_verdict: strong_fit`, score 9, confidence 90, alongside
  "Overall Assessment: REVIEW (confidence: 80%)".
- Invented facts: "based in Vashi" (never said), "declined to share" salary (salary was never
  asked).
- `key_findings: ["Challenges faced discussed"]`.

**The enrichment prompt has no plan and no pre-call fit.** It receives job title, company,
location, exp range, salary, must-haves, good-to-haves, 600 chars of description; candidate
name, role, company, experience, location, skills, 800 chars of resume; the transcript; and
Bolna's verdict. It does not receive the 3 planned topics, the `strong`/`weak` signals, the
`candidate_job_fit` probes, the deterministic score, or the coverage block. It cannot answer
"did the call verify the CV claims?" because it was never told what the claims were.

### 3.4 Pre-call vs post-call, joined

325 pairs with both an `overall_verdict` and a fit score:

| CV fit band | Call good | Call mid | Call not_fit | Total |
|---|---|---|---|---|
| CV ≥ 70 | 47 | 76 | **69** | 192 |
| CV 50–69 | 8 | 29 | 36 | 73 |
| CV < 50 | 6 | 27 | 27 | 60 |

- **36% of CV-strong candidates are rejected on the call.**
- Only 10% of CV-weak candidates are rated good.
- The CV score is systematically over-optimistic — consistent with a prompt that sees 400
  characters, no JD, and no location.

This is the gap the "JD-CV vs Interview analysis" feature exists to close.

### 3.5 Learning loop

| Metric | Value |
|---|---|
| `ai_learning_events` | 4,376 |
| `quality_issue` | 3,154 |
| `positive_pattern` | 1,222 |
| `missing_answer` | 753 |
| …of which `current_salary` | **727 (97%)** |
| `aborted_call` | 592 |
| `ai_playbook_versions` | **0** |
| `call_quality_metrics` | 599 |
| `call_transcripts` | 10,926 |

`REQUIRED_ANSWER_KEYS` in `lib/ai-learning.ts` L8–16 includes `current_salary`, `notice_period`,
and `expected_salary`, but the call prompt explicitly forbids asking them. The system therefore
generates a lesson ("Ensure the current salary question is asked clearly…") for a question it
told the agent never to ask. Because no playbook version exists, none of these lessons is ever
applied.

---

## 4. Diagnosis — ranked root causes

1. **Input contracts are wrong.** Fit and plan prompts read `city` instead of `location`,
   omit `description`, reference columns that do not exist, and truncate the resume to 400 /
   2,500 characters. No prompt-quality work can compensate for missing evidence.
2. **Silent fallbacks erase the LLM.** Template plans, heuristic fit, and fallback summaries
   are written as if they were model output. The UI cannot distinguish them. This destroys
   trust and makes evaluation impossible.
3. **Free-form JSON instead of schemas.** Fit, plan, and enrichment parse JSON from prose.
   Failures degrade silently; no parse-error telemetry exists.
4. **No rubric, only bands.** Fit asks for 0–100 with no anchors; post-call maps labels to
   9/7/5/2; `ai_score` has 7 values. The numbers cannot be calibrated or compared.
5. **The two halves never meet.** Pre-call claims and post-call evidence are separate tables
   with separate prompts. There is no per-requirement comparison, so the most useful recruiter
   question — "the CV said X, did the call confirm it?" — cannot be answered.
6. **No evaluation.** No golden set, no human labels, no regression gate, no prompt registry,
   no model/latency/cost logging. Changes cannot be measured.
7. **Coverage is measured but not enforced.** `_call_coverage` exists on 7 rows. 83 scored
   calls are under 2 minutes. The agent is allowed to close before topics are covered.
8. **The learning loop writes to a dead table.** 4,376 events, zero playbooks applied.

---

## 5. Design — JD × CV scoring v2

### 5.1 Goals

- Every score is explainable per must-have.
- Every score has a confidence and an explicit "unknown" count.
- The same must-have objects feed the call plan and the post-call analysis.
- The LLM score and the deterministic engine are either reconciled or clearly labelled as
  different things.

### 5.2 Step 1 — Normalise the JD into 5–8 atomic must-haves

Do this **once per job**, not per candidate, at job approval (or when the JD changes). Store it
in the Screening Brief.

```json
{
  "job_id": "…",
  "version": 1,
  "generated_at": "…",
  "prompt_version": "jd-musthaves-v1",
  "role_context": "3PL warehouse; 2 supervisors; client reports on OTIF and cost per shipment.",
  "must_haves": [
    {
      "id": "mh_fleet_scale",
      "label": "Ran a fleet of 50+ trucks day to day",
      "weight": 3,
      "hard_requirement": false,
      "evidence_hint": "CV should show fleet size, routes, or daily dispatch ownership",
      "source": "description",
      "client_words": "needs to run 50+ trucks without me chasing"
    },
    {
      "id": "mh_hmv_licence",
      "label": "Valid HMV licence",
      "weight": 3,
      "hard_requirement": true,
      "evidence_hint": "Licence number or explicit licence line",
      "source": "license_type"
    }
  ],
  "good_to_haves": ["MIS in Excel", "Fleetx / GPS reporting"],
  "dealbreakers": [
    { "id": "db_location", "label": "Based in or willing to move to Delhi NCR", "check": "location" }
  ],
  "never_ask": ["current salary", "expected salary", "notice period", "joining date"]
}
```

Rules for the extraction prompt:

- Max 8 must-haves. Merge synonyms. Drop vague items ("good communication").
- Every must-have must be checkable from a CV **or** from a 5-minute call.
- `hard_requirement` only for licence/certification/location, never for "attitude".
- Keep `client_words` if the job has client-provided priorities.
- Reject must-haves that are already collected on WhatsApp (salary, notice, location).

### 5.3 Step 2 — Score the CV per must-have

Prompt inputs:

- Full job: title, **description**, **location**, must-have objects, good-to-haves, exp range,
  salary band, licence, role category.
- Full candidate: name (optional), current role, current company, **resume text up to 8,000
  chars with smart truncation**, parsed skills, work history, certifications, location,
  `total_experience_years` **as nullable**.

Smart truncation: first 2,000 chars + last 2,000 chars + every paragraph containing a
must-have keyword, capped at 8,000. Never send raw XML; strip tags at parse time and again
before prompting (defence in depth).

Output schema (Gemini `responseSchema`):

```json
{
  "candidate_id": "…",
  "job_id": "…",
  "must_haves": [
    {
      "id": "mh_fleet_scale",
      "status": "met",
      "confidence": 0.82,
      "evidence_quote": "Managed 64 trucks across Jaipur and Ahmedabad lanes",
      "evidence_location": "Experience — Shift Incharge, 2021–2024",
      "years_evidence": 3,
      "rationale": "Fleet size and routes match the must-have."
    },
    {
      "id": "mh_hmv_licence",
      "status": "unknown",
      "confidence": 0.1,
      "evidence_quote": null,
      "evidence_location": null,
      "years_evidence": null,
      "rationale": "No licence line found in the CV."
    }
  ],
  "overall": {
    "cv_evidence_score": 71,
    "cv_confidence": 78,
    "unknown_must_haves": 1,
    "summary": "Strong fleet-scale evidence; licence not stated.",
    "interview_probes": [
      "Aapke paas HMV licence hai na?",
      "64 gaadiyan kaise plan karte the — ek normal din?"
    ]
  }
}
```

`status` values: `met`, `partial`, `not_met`, `unknown`.
Status values used in scoring: `met = 1.0`, `partial = 0.5`, `not_met = 0`, `unknown = 0.5`
but **excluded from confidence** and listed in `unknown_must_haves`.

```
cv_evidence_score = 100 × Σ(weight × status_value) / Σ(weight)
cv_confidence     = 100 × Σ(weight where status != unknown) / Σ(weight)
```

A hard requirement that is `not_met` caps the score at 25 and sets
`recommendation = "no"`.

### 5.4 Step 3 — Reconcile with the deterministic engine

Two options; pick one per surface, never show both as "fit".

**Option A (recommended): one score, engine as a component.**
- Engine produces a `keyword_match` sub-score (0–100) from Role/Skills/Experience/Location.
- LLM produces `cv_evidence_score` and `cv_confidence`.
- Final pre-call score = `0.75 × cv_evidence_score + 0.25 × keyword_match`, then shrink toward
  50 by confidence: `final = 50 + (score − 50) × (cv_confidence/100)`.
- UI shows: "CV fit 71 (confidence 78%) — 1 must-have unknown".
- The engine is never shown as a separate 0–100 number.

**Option B: two labelled numbers.**
- "CV evidence fit" (LLM) and "Keyword match" (engine), each with a one-line explanation.
- Use this only if sourcing/ranking needs the cheap engine number independently.

**Do not** keep the current behaviour where `candidate_job_fit.fit_score` and
`match_score`/`relevance_score` are both presented as fit.

### 5.5 Step 4 — Cache and invalidation

Current code caches forever unless `force=true`. Replace with a content-addressed key:

```
cache_key = sha256(job_context_hash + resume_hash + prompt_version + model)
```

- Regenerate when the JD, must-haves, resume, or prompt version changes.
- `job_context_hash` = hash of title + description + location + must-haves + exp range.
- `resume_hash` = hash of cleaned resume text.
- Keep the old row for audit; write a new `fit_version`.
- If the model fails twice: write `analysis_status = 'failed'`, `fit_score = null`,
  `cv_confidence = 0`, and surface "Needs review" — never write a fake 0 or 60.

### 5.6 Step 5 — Calibrate

- Label 40 job/candidate pairs by a human recruiter on a 4-point scale
  (`strong / yes / hold / no`) plus per-must-have status.
- Measure MAE against the human score, Spearman correlation, and calibration error.
- Adjust the rubric anchors until MAE ≤ 12 points and Spearman ≥ 0.7.
- Re-run on every prompt/model change (see §9).

---

## 6. Design — Question generation v3

### 6.1 Principles

1. **Per job, not per candidate.** Every candidate for a job gets the same 3 core topics, so
   answers are comparable.
2. **Per candidate, only one hook.** Add one resume-specific phrase inside topic 3; never
   regenerate the whole plan.
3. **Generated at job approval**, reviewed by admin, versioned. Not at dial time.
4. **No silent template.** A failed generation blocks auto-dial and creates an admin task.
5. **The plan is the scoring rubric.** The post-call analysis uses the same topic ids and
   strong/weak signals.

### 6.2 Where to generate

| Event | Action |
|---|---|
| Job approved / goes live | Generate Screening Brief + 3-topic plan with Gemini; store as v3 |
| Job description or must-haves edited | Mark plan stale; regenerate |
| Candidate added to a job | Generate only `resume_hook` for topic 3 (or use deterministic claim extraction) |
| Dial time | Read stored plan. If missing/stale → **regenerate with Gemini**, then block dial if still invalid. Never `buildTemplatePlan` |
| Admin edits plan | Store `set_by = "admin"`, bump `plan_version`, keep audit |

### 6.3 Fix the stale-plan branch

In `lib/scheduled-call.ts`, replace:

```ts
const plan = stalePlan ? buildTemplatePlan(...) : ...
```

with:

```ts
const plan = stalePlan
  ? await generateInterviewPlan(jobContext, candidateContext, collected)  // Gemini, validated
  : storedPlan
if (!plan || plan.source === "template") {
  // do not dial; create admin task
  return { success: false, skipped: true, reason: "plan_not_ready" }
}
```

`generateInterviewPlan` already retries once and validates. Change its final fallback from
`buildTemplatePlan` to `source: "failed"` with `errors`, and let the caller decide.

### 6.4 Fix the plan prompt inputs

`buildPlanPrompt` currently builds `jd` from `title`, `city`, exp, must-haves,
`key_responsibilities`, `daily_work_summary`, `license_type`, `role_category`. Change to:

```ts
const jd = [
  job.title ? `Role: ${job.title}` : "",
  (job.location || job.city) ? `Location: ${job.location || job.city}` : "",
  job.experience_min_years != null || job.experience_max_years != null
    ? `Experience: ${job.experience_min_years ?? 0}-${job.experience_max_years ?? "any"} years`
    : "",
  job.description ? `Job description:\n${String(job.description).slice(0, 4000)}` : "",
  job.skills_must_have?.length ? `Must-have skills: ${job.skills_must_have.join(", ")}` : "",
  job.skills_good_to_have?.length ? `Good-to-have: ${job.skills_good_to_have.join(", ")}` : "",
  job.license_type ? `Licence required: ${job.license_type}` : "",
  job.role_category ? `Category: ${job.role_category}` : "",
  brief?.priorities?.length ? `CLIENT PRIORITIES (ranked):\n${...}` : "",
].filter(Boolean).join("\n")
```

Remove `key_responsibilities` / `daily_work_summary` until those columns exist, or add them
to `jobs` and backfill from `description`.

### 6.5 Plan schema v3

```json
{
  "version": 3,
  "job_id": "…",
  "prompt_version": "interview-plan-v3",
  "model": "gemini-…",
  "generated_at": "…",
  "source": "gemini | admin | failed",
  "job_context_hash": "…",
  "call_shape": {
    "target_seconds": 360,
    "hard_cap_seconds": 480,
    "topics": 3,
    "max_digs_per_topic": 2
  },
  "topics": [
    {
      "id": "mh_fleet_scale",
      "label": "Fleet scale and daily dispatch",
      "priority_rank": 1,
      "source": "jd_must_have",
      "must_have": true,
      "ask": "Abhi aapke under kitni gaadiyan chalti hain — ek normal din kaise plan karte hain?",
      "ask_en": "How many trucks do you handle today, and how do you plan a normal day?",
      "digs": [
        { "key": "scale", "prompt": "Kitne trucks, kaunse routes?", "prompt_en": "How many trucks, which routes?" },
        { "key": "own_role", "prompt": "Usme aapne khud kya decide kiya?", "prompt_en": "What did you decide yourself?" }
      ],
      "strong": "Names fleet size, routes, and one daily decision they personally made.",
      "weak": "Only says 'team handled it' or gives no number.",
      "resume_hook": null,
      "if_no_experience": "Fleet nahi ki to sabse bada operation kya handle kiya?",
      "if_no_experience_en": "If not fleet, what was the largest operation you handled?"
    }
  ],
  "dealbreakers": [
    {
      "id": "db_hmv",
      "label": "HMV licence",
      "type": "confirm",
      "confirm": "Aapke paas HMV licence hai na?",
      "if_missing": "close_politely",
      "mandatory": true
    }
  ]
}
```

Add `priority_rank` so the post-call matrix can order by client priority, not array order.

### 6.6 Prompt changes (v3)

Keep the v2 rules; add:

- **Specificity rule:** every topic must contain a noun from the JD description/must-haves.
  Reject generic "Pichle role mein sabse mushkil kaam kya tha?" as topic 1.
- **No repeated stem across jobs:** pass a list of recently used opening stems for this role
  category; reject if cosine/string similarity > 0.8.
- **One resume hook only:** topic 3's `resume_hook` must be a verbatim phrase from the resume;
  topics 1–2 must be job-level.
- **Coverage contract:** the plan must be answerable in 6 minutes; 3 topics × (1 ask + 2 digs).
- **English is a translation, not a transliteration:** validator checks `ask_en` is not just
  the Hinglish string; add a language check.
- **No acronyms** unless present in JD/resume (already in v2).
- **Dealbreakers:** only licence/certification/location; never salary/notice/joining.

### 6.7 Question quality judge (second pass)

After generation and rule validation, run a cheap judge prompt over the 3 topics:

```
Score each topic 1–5 on:
1. Specificity — names a real object/instance from this job.
2. Answerability — a candidate can answer in 20–40 seconds with a real example.
3. Non-leading — does not put the answer in the question.
4. Job relevance — maps to a must-have.
5. Freshness — not a generic stem reused across jobs.
Return JSON; reject the plan if any topic < 3.5 or the mean < 4.
```

This is the cheapest way to kill the "same 3 questions" failure. Store the judge scores with
the plan; surface them in admin.

### 6.8 Call-time enforcement

- `renderInterviewPlan` must include an explicit line: "Do not close before all 3 topics are
  asked unless the candidate declines or the hard cap is reached."
- `call-coverage.ts` already computes `topics_asked`, `topics_with_evidence`, `digs_asked`,
  `closed_before_coverage`. Persist it on **every** call, not 7.
- If coverage is false, the post-call analysis must be marked `provisional` and must not emit
  a final numeric score.

---

## 7. Design — JD-CV vs Interview analysis (the missing feature)

### 7.1 What it answers

For each must-have:

1. What did the CV claim? (from `candidate_job_fit.must_haves`)
2. What did the call establish? (verbatim quote + timestamp)
3. Is the call consistent with the CV, better, worse, or silent?
4. What is the final recommendation, given coverage and dealbreakers?

It is **not** a second free-text summary. It is a per-requirement evidence table plus a
calibrated delta.

### 7.2 Architecture

```
                 ┌─────────────────────────────┐
                 │ Screening Brief (job-level) │
                 │ must_haves + weights        │
                 └──────────────┬──────────────┘
                                │
       ┌────────────────────────┴────────────────────────┐
       ▼                                                 ▼
┌──────────────┐                                 ┌──────────────────┐
│ CV scoring   │                                 │ Interview plan   │
│ per must-have│                                 │ 3 topics + digs  │
└──────┬───────┘                                 └────────┬─────────┘
       │                                                  │
       │              ┌──────────────────┐                │
       └─────────────►│  CALL (Bolna)    │◄───────────────┘
                      │  transcript +    │
                      │  timestamps      │
                      └────────┬─────────┘
                               ▼
                 ┌──────────────────────────────┐
                 │ Stage A: evidence extraction │  grounded, per topic
                 │ quotes + timestamps + status │
                 └──────────────┬───────────────┘
                                ▼
                 ┌──────────────────────────────┐
                 │ Deterministic verifier       │  quote must be substring
                 │ coverage + duration gate     │
                 └──────────────┬───────────────┘
                                ▼
                 ┌──────────────────────────────┐
                 │ Stage B: synthesis           │  no new facts, cite evidence ids
                 │ delta + recommendation       │
                 └──────────────┬───────────────┘
                                ▼
                 ┌──────────────────────────────┐
                 │ candidate_interview_analysis │
                 │ + UI card                    │
                 └──────────────────────────────┘
```

### 7.3 Stage A — evidence extraction schema

Input to the model:

- The plan snapshot used at call time (`topics`, `strong`, `weak`, `digs`).
- The CV must-have matrix (`status`, `evidence_quote`).
- The transcript with speaker + timestamps.
- Coverage block (topics planned/asked, digs asked, duration).
- Explicit instruction: "If a topic was not asked, status = not_asked. If asked but the
  candidate gave no answer, status = not_answered. If the candidate explicitly refused,
  status = declined. Never infer."

Output:

```json
{
  "participant_id": "…",
  "plan_version": 3,
  "evidence": [
    {
      "must_have_id": "mh_fleet_scale",
      "topic_id": "mh_fleet_scale",
      "asked": true,
      "question_quote": "Abhi aapke under kitni gaadiyan chalti hain?",
      "question_timestamp": "01:12",
      "answer_quote": "Abhi 64 gaadiyan hain, Jaipur aur Ahmedabad lane.",
      "answer_timestamp": "01:26",
      "status": "verified",
      "strength": 4,
      "rationale": "Names fleet size and lanes, matching the must-have.",
      "red_flags": [],
      "follow_up_used": "Kitne trucks, kaunse routes?",
      "cv_claim": "Managed 64 trucks across Jaipur and Ahmedabad lanes",
      "cv_vs_call": "consistent"
    },
    {
      "must_have_id": "mh_gps_reporting",
      "topic_id": null,
      "asked": false,
      "question_quote": null,
      "question_timestamp": null,
      "answer_quote": null,
      "answer_timestamp": null,
      "status": "not_asked",
      "strength": null,
      "rationale": "The call closed after topic 2; GPS reporting was never asked.",
      "red_flags": [],
      "follow_up_used": null,
      "cv_claim": "Used Fleetx for location",
      "cv_vs_call": "unresolved"
    }
  ],
  "unplanned_evidence": [
    {
      "quote": "Salary expectation 35k hai",
      "timestamp": "04:10",
      "note": "Candidate volunteered salary; not requested by the agent."
    }
  ],
  "coverage": {
    "topics_planned": 3,
    "topics_asked": 2,
    "topics_with_evidence": 2,
    "digs_asked": 2,
    "duration_seconds": 212,
    "coverage_ok": false
  }
}
```

Status semantics:

| Status | Meaning | Score contribution |
|---|---|---|
| `verified` | Clear, specific evidence matching the must-have | 1.0 |
| `partial` | Some evidence, missing scale/ownership/result | 0.5 |
| `contradicted` | Evidence directly conflicts with the CV or requirement | 0 |
| `not_answered` | Asked, candidate dodged or gave no example | 0.25 |
| `declined` | Explicit refusal | 0.25 |
| `not_asked` | Plan topic never asked | excluded from score; counts against coverage |

**Grounding verifier (deterministic, mandatory):**

- Normalise whitespace/case/Devanagari-Latin variants.
- Check `answer_quote` is a substring of the transcript. If not, try fuzzy match ≥ 0.9;
  otherwise drop the evidence item and log `ungrounded_quote`.
- Check `question_quote` similarly.
- Reject `verified` items with no quote.
- This single check would have caught "based in Vashi" and "declined to share salary".

### 7.4 Stage B — delta and recommendation

Do this in code, not prose, so it is auditable.

```
evidence_score = 100 × Σ(weight × status_value) / Σ(weight for status != not_asked & not null)
coverage_ratio = topics_with_evidence / topics_planned
confidence     = coverage_ratio × (answered_items / planned_items) × duration_factor
```

`duration_factor`: 1.0 for ≥180s, 0.7 for 90–180s, 0.3 for <90s.

Delta per must-have:

| CV status | Call status | Pattern |
|---|---|---|
| met | verified | `confirmed_strength` |
| met | partial | `cv_overclaim` |
| met | contradicted | `contradiction` |
| met | not_asked | `unresolved` |
| unknown / not_met | verified | `hidden_strength` |
| not_met | partial/verified | `cv_underclaim` |
| not_met | not_met/contradicted | `confirmed_gap` |

Overall `cv_vs_call_delta = evidence_score − cv_evidence_score`.

Recommendation rules (evaluated in order):

1. Any mandatory dealbreaker failed → `no`.
2. Any `contradiction` on a weight-3 must-have → `no`.
3. `coverage_ratio < 0.67` or `duration < 90s` → `hold_insufficient_evidence`
   (no numeric final score; show evidence score as provisional).
4. `evidence_score ≥ 75` and no contradictions → `strong_yes`.
5. `evidence_score ≥ 60` → `yes`.
6. `evidence_score ≥ 45` → `hold`.
7. Otherwise → `no`.

Confidence is **derived**, not model-reported. Discard `confidence_score` from the LLM unless
it is calibrated against human labels.

### 7.5 Storage

New table `candidate_interview_analysis`:

```sql
create table candidate_interview_analysis (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references phone_screening_participants(id) on delete cascade,
  job_id uuid not null,
  candidate_id uuid not null,
  plan_version int not null,
  fit_version int,
  cv_evidence_score int,
  interview_evidence_score int,
  cv_vs_call_delta int,
  recommendation text not null check (recommendation in
    ('strong_yes','yes','hold','hold_insufficient_evidence','no')),
  confidence numeric(4,3) not null,
  coverage jsonb not null,
  evidence jsonb not null,
  delta jsonb not null,
  model text not null,
  prompt_version text not null,
  analysis_status text not null check (analysis_status in
    ('complete','provisional','failed')),
  created_at timestamptz not null default now(),
  unique (participant_id)
);
```

Keep the existing `verdict_json` for backward compatibility, but make it a projection of this
table, not an independent source of truth.

### 7.6 UI

Participant detail page, above the transcript:

```
┌─ CV vs Interview · Fleet Supervisor · Acme Logistics ────────────────┐
│ CV fit 78 (conf 82%)  →  Call evidence 54 (conf 61%)   Δ −24        │
│ Pattern: 2 overclaims · 1 confirmed strength · 1 not asked          │
│ Coverage: 2/3 topics · 2 digs · 3:32   [Provisional]                │
├──────────────────────────────────────────────────────────────────────┤
│ 1. Runs 50+ trucks            CV: met     Call: partial   ⚠         │
│    "64 gaadiyan, Jaipur aur Ahmedabad lane…"              ▶ 01:26   │
│    CV says 64 trucks; call gives lanes but no daily decisions.       │
│                                                                      │
│ 2. Handles drivers directly   CV: met     Call: contradicted ✖      │
│    "Driver hiring contractor karta hai, main sirf discipline…" ▶ 03:10│
│                                                                      │
│ 3. GPS data for downtime      CV: met     Call: not asked   ○       │
│    Not covered — call closed after 2 topics.                         │
├──────────────────────────────────────────────────────────────────────┤
│ Recommendation: HOLD — insufficient coverage on priority 3.         │
│ [Listen 01:26] [Open transcript] [Override]                          │
└──────────────────────────────────────────────────────────────────────┘
```

Rules:

- Every rating has a quote and a timestamp.
- `not_asked` is visually distinct from `weak`. Never score silence as a gap.
- `provisional` is a first-class state, not a footnote.
- Override requires a reason and is logged.

### 7.7 Backfill

- Run Stage A on the 587 calls with `enriched_summary` and a stored plan.
- For v1/template plans, mark `plan_version = 1`, `analysis_status = 'provisional'`, and do not
  compare to CV claims (the plan did not test them).
- For calls under 90s or with no transcript, write `analysis_status = 'failed'` with
  `reason = 'insufficient_call'`.

---

## 8. Design — post-call analysis v2 (supporting the matrix)

The existing `enrichTranscript` can stay for narrative summary, but it must stop being the
source of truth for scores.

Changes:

1. **Feed it the plan and the CV matrix.** Add `plan`, `cv_must_haves`, and `coverage` to the
   prompt. Without them it cannot assess fit against priorities.
2. **Two outputs, not one blob:**
   - `evidence` (Stage A, grounded, structured).
   - `narrative` (short summary, strengths, concerns, not_confirmed) — every sentence must
     cite an evidence id or be dropped.
3. **No fallback masquerade.** If Gemini fails, set `analysis_status = 'failed'` and show
   "Analysis unavailable — transcript attached". Do not write heuristic prose into
   `comprehensive_summary`.
4. **Salary/relocation honesty.** Only populate when asked and answered; otherwise `null` and
   `not_asked`. "Declined to share" requires an explicit refusal quote.
5. **Verdict taxonomy.** Four labels + `insufficient_evidence`; DB check constraint; remove
   `fail`, `review`, `pass`. Migrate existing rows.
6. **Score.** `ai_score` becomes a projection of `interview_evidence_score` (0–100) or is
   deprecated. If a 0–10 is needed for legacy UI, derive it from the recommendation band, not
   from the LLM.
7. **Confidence.** Derived from coverage and quote count, not self-reported.
8. **Length guard.** Do not run Stage B on transcripts < 400 chars or < 60s; mark insufficient.

---

## 9. LLM platform hygiene (cross-cutting)

### 9.1 Prompt registry

Create `lib/prompts/<task>/vN.ts`:

```ts
export const fitPromptV2 = {
  id: "jd-cv-fit",
  version: 2,
  model: "gemini-…",
  temperature: 0.1,
  schema: fitResponseSchema,
  build(input: FitInput): string { ... },
  validate(output: unknown): FitOutput { ... },
}
```

Every call logs: `prompt_id`, `prompt_version`, `model`, `temperature`, `latency_ms`,
`input_tokens`, `output_tokens`, `cost_usd`, `job_id`, `candidate_id`, `participant_id`,
`status` (`ok | parse_error | validation_error | api_error | fallback`), `raw_response`
(redacted), `error`.

### 9.2 Structured output

Use `responseMimeType: "application/json"` + `responseSchema` for fit, plan, Stage A, Stage B,
and the question judge. Validate with zod after parse. On failure, retry once with the schema
error appended; then mark failed — do not fall back silently.

### 9.3 Model routing

| Task | Model class | Why |
|---|---|---|
| Resume parse / OCR | lite / OCR model | volume, extraction |
| Info extraction / intent | lite | classification |
| JD → must-haves | flash (mid) | reasoning over JD |
| Plan generation | flash/pro | creativity + constraint following |
| CV scoring | flash | reasoning over resume |
| Stage A evidence extraction | flash | grounded extraction |
| Stage B synthesis | flash/pro | judgment |
| Question judge | lite | cheap scoring |

Make the model per task configurable via env; do not hardcode one model everywhere.

### 9.4 Caching and cost

- Content-hash caches for must-haves, fit, plan, and analysis.
- Do not cache analysis across plan versions.
- Budget per call: fit ≤ 2 calls, plan ≤ 2, Stage A ≤ 1, Stage B ≤ 1.
- Log cost per participant; current `call_quality_metrics` has 599 rows but no LLM cost.

### 9.5 PII

- Redact phone/email before logging raw prompts/responses.
- Resume text is PII; set a retention window (e.g. 90 days) for raw prompt logs.
- Do not send candidate name to the plan prompt unless needed; use "the candidate".

---

## 10. Evaluation harness

### 10.1 Golden sets

| Set | Size | Labels |
|---|---|---|
| CV fit | 40 job/candidate pairs | human 4-point fit + per-must-have status + evidence quote |
| Plan quality | 30 jobs | human-approved plan, 5-point quality per topic |
| Post-call evidence | 30 transcripts | human per-topic status + quote + timestamp |
| End-to-end | 20 completed calls | recruiter decision + reason |

Build from production, stratified by role family (logistics, accounts, HR, warehouse),
experience band, and call outcome.

### 10.2 Metrics and gates

| Area | Metric | Gate |
|---|---|---|
| Fit | MAE vs human score | ≤ 12 points |
| Fit | Spearman correlation | ≥ 0.70 |
| Fit | Unknown rate (must-haves with no evidence) | report, target < 20% |
| Fit | Hallucinated evidence (quote not in CV) | 0 |
| Plan | First-attempt validator pass | ≥ 90% |
| Plan | Human approval rate | ≥ 80% |
| Plan | Duplicate-stem rate across jobs | < 10% |
| Plan | Topics with "kaise" | 0 |
| Plan | Joining/salary questions | 0 |
| Post-call | Quote grounding rate | ≥ 99% |
| Post-call | Topic status accuracy vs human | ≥ 85% |
| Post-call | Recommendation agreement (Cohen's κ) | ≥ 0.60 |
| Post-call | Scored calls < 90s with < 2 topics | 0 |
| Ops | Parse/validation failure rate | < 2% |
| Ops | Fallback rate | < 5%, and always labelled |

### 10.3 CI

- Run the eval harness on every prompt change and model change.
- Block merge if any gate regresses by more than 5%.
- Store results in `ai_eval_runs` with prompt version and commit SHA.

### 10.4 Inter-model agreement

Before trusting a single model, run fit and Stage A with two models on the golden set and
measure agreement. Low agreement means the rubric is ambiguous, not that one model is wrong.
Use disagreement cases to rewrite anchors.

---

## 11. Roadmap

### P0 — correctness and trust (1–2 weeks)

| # | Change | Files | Acceptance |
|---|---|---|---|
| 1 | Send `jobs.description`, `jobs.location`; remove non-existent columns | `lib/candidate-fit.ts`, `lib/interview-plan.ts` | Prompts contain description + location for 100% of jobs |
| 2 | Full resume with smart truncation; strip Word XML at parse and before prompt | `lib/resume-parser.ts`, `lib/candidate-fit.ts`, `lib/interview-plan.ts`, `lib/transcript-enrichment.ts` | 0 prompts contain `<w:`; avg input ≥ 4,000 chars |
| 3 | Treat unknown experience as null, not 0 | `lib/candidate-fit.ts`, `lib/scoring.ts`, `lib/interview-plan.ts` | No `fit_score = 0` from unknown experience |
| 4 | Structured output + zod for fit, plan, enrichment | all three files | Parse failure rate < 2%; no silent fallback |
| 5 | Regenerate stale plans with Gemini; block dial if plan invalid | `lib/scheduled-call.ts`, `lib/interview-plan.ts` | 0 `buildTemplatePlan` calls in dial path |
| 6 | Honest fallbacks: `analysis_status`, no boilerplate in `comprehensive_summary` | `lib/fallback-summary.ts`, `lib/bolna-execution.ts` | 0 rows with `_summary_source=gemini` + boilerplate |
| 7 | Evidence gate: no score under 90s / < 2 topics | `lib/bolna-execution.ts`, `lib/call-scoring.ts` | 0 scored calls under 90s |
| 8 | Fix learning loop keys; disable salary/notice requirements; seed or disable playbook | `lib/ai-learning.ts`, `lib/ai-playbook.ts` | 0 `missing_answer` for salary; playbook either active or off |
| 9 | Normalise verdict taxonomy + DB constraint | `lib/transcript-enrichment.ts`, migration | Only 4 labels + `insufficient_evidence` |
| 10 | Cache invalidation by content hash + prompt version | `lib/candidate-fit.ts` | Regenerates on JD/resume change |

### P1 — the two features (2–4 weeks)

| # | Change | Depends on | Acceptance |
|---|---|---|---|
| 11 | JD → 5–8 atomic must-haves (Screening Brief) | P0 #1, #4 | 100% of live jobs have a brief |
| 12 | Per-must-have CV scoring + confidence | #11 | MAE ≤ 15, quote grounding 100% |
| 13 | Per-job plan generation at approval + admin review | #11, P0 #5 | 80% human approval; 0 joining questions |
| 14 | Stage A evidence extraction + verifier | #12, #13 | Quote grounding ≥ 99%; status accuracy ≥ 85% |
| 15 | Delta + recommendation + `candidate_interview_analysis` | #14 | Recommendation κ ≥ 0.6 |
| 16 | CV vs Interview UI card | #15 | Every rating has quote + timestamp; `not_asked` distinct |
| 17 | Persist `_call_coverage` on every call + enforce coverage in agent prompt | P0 #7 | Coverage block on 100% of calls; coverage_ok ≥ 80% |
| 18 | Question quality judge + duplicate detector | #13 | 0 topics < 3.5; duplicate rate < 10% |

### P2 — quality and scale (4–8 weeks)

| # | Change | Acceptance |
|---|---|---|
| 19 | Eval harness + CI gates | All §10.2 gates green |
| 20 | Calibration + model routing A/B | Fit MAE ≤ 12; cost per call reduced |
| 21 | Learning loop applied with eval gate | Playbook version active; no regression |
| 22 | Client rejection feedback loop | Reject reasons mapped to priorities; brief updated |
| 23 | Backfill 587 historical analyses | `analysis_status` populated; provisional labelled |
| 24 | Cost/latency dashboard | Per-task cost, p95 latency, fallback rate |

---

## 12. Prompt drafts

### 12.1 Must-have extraction (job-level)

```
You are a hiring analyst turning a job description into a screening rubric.

Return JSON:
{
  "role_context": "2-3 sentences",
  "must_haves": [{
    "id": "snake_case",
    "label": "one checkable requirement",
    "weight": 1|2|3,
    "hard_requirement": true|false,
    "evidence_hint": "what a CV must show",
    "source": "description|skills|licence|client"
  }],
  "good_to_haves": ["..."],
  "dealbreakers": [{"id":"...","label":"...","check":"licence|location|certification"}],
  "never_ask": ["current salary","expected salary","notice period","joining date"]
}

RULES
- 5 to 8 must-haves. Merge synonyms. Drop soft/vague traits.
- Each must-have must be checkable from a CV or a 5-minute call.
- weight 3 = decisive, 2 = important, 1 = nice.
- hard_requirement only for licence/certification/location.
- Do not include anything already collected on WhatsApp.
- Use the client's words when priorities are provided.

JOB:
{title, description, location, experience range, skills, licence, client priorities}
```

### 12.2 CV scoring (per candidate)

```
You are a recruiter scoring a CV against a fixed rubric. Judge evidence, not impression.

For EACH must-have return:
- status: met | partial | not_met | unknown
- confidence: 0-1
- evidence_quote: verbatim CV text, or null
- evidence_location: section/role, or null
- years_evidence: number or null
- rationale: one sentence

RULES
- Use only the CV. Do not infer from the job title.
- "unknown" when the CV is silent; never treat silence as "not_met".
- "met" requires a quote that names scale, ownership, or a concrete result.
- If total experience is missing, do not assume 0.
- Ignore formatting artefacts and raw XML.
- interview_probes must be answerable in one voice-call turn, in plain language.

JOB RUBRIC: {must_haves}
CV: {cleaned_resume}
```

### 12.3 Interview plan (v3)

Use the v2 prompt in `lib/interview-plan.ts` as the base, with these replacements:

```
JOB:
{title, location, experience, FULL description, must-haves, good-to-haves,
 licence, category, client priorities}

CANDIDATE:
{current role, current company, total experience (nullable), cleaned resume}

ADDITIONAL HARD RULES
- Topic 1 and 2 must each name a specific object from the JOB (fleet, route, ledger,
  ticket, machine, client, shipment). A generic "tell me about your work" is rejected.
- Topic 3 must verify one verbatim resume claim; put it in resume_hook.
- Do not reuse an opening stem from this list of recent questions: {recent_stems}
- ask_en must be a natural English question, not a transliteration.
- The plan must be finishable in 6 minutes: 3 asks + max 2 digs each.
- If the job has client priorities, topic order = priority order.
```

### 12.4 Stage A — grounded evidence extraction

```
You are auditing a screening call. Extract evidence only; do not judge the candidate.

For each planned topic and each CV must-have, return:
{
  "must_have_id": "...",
  "asked": true|false,
  "question_quote": "verbatim or null",
  "question_timestamp": "mm:ss or null",
  "answer_quote": "verbatim or null",
  "answer_timestamp": "mm:ss or null",
  "status": "verified|partial|contradicted|not_answered|declined|not_asked",
  "strength": 0-4|null,
  "rationale": "one sentence",
  "red_flags": ["..."],
  "follow_up_used": "verbatim or null",
  "cv_claim": "verbatim CV quote or null",
  "cv_vs_call": "consistent|overclaim|underclaim|unresolved"
}

RULES
- Quotes must be exact substrings of the transcript. Never paraphrase.
- If the topic was not asked, status = not_asked. Do not infer an answer.
- If asked but the candidate gave no example, status = not_answered.
- If the candidate explicitly refused, status = declined.
- Do not use "declined" unless there is an explicit refusal quote.
- Do not mention salary or relocation unless the agent asked and the candidate answered.
- Ignore anything outside the transcript. No outside knowledge.

PLAN: {topics, strong, weak, digs}
CV MATRIX: {must_haves with status + quote}
TRANSCRIPT: {speaker + timestamp + text}
```

### 12.5 Question judge

```
Score each interview topic 1-5 on:
specificity, answerability, non_leading, job_relevance, freshness.

Return JSON:
{"topics":[{"id":"...","scores":{...},"mean":4.2,"verdict":"pass|revise","note":"..."}]}

Reject if any score < 3 or mean < 4. Give one concrete rewrite for a rejected topic.
```

---

## 13. What is already good (keep it)

- `lib/interview-plan.ts` v2 rules and validator are strong: instance anchors, no "kaise", no
  salary/notice, bilingual asks, max digs. Keep and extend.
- `lib/call-coverage.ts` is the right idea: deterministic coverage beats LLM self-report.
  Persist it everywhere.
- `lib/scoring.ts` is deterministic, explainable, and cheap. Keep it for sourcing; relabel it.
- The fallback safety instinct is right; the bug is that fallbacks are disguised as model
  output. Keep the safety, make the provenance honest.
- `docs/job-intake-and-screening-criteria.md` already specifies the Screening Brief and the
  per-priority report with quotes and timestamps. This audit's design is consistent with it;
  the work is to build it, not redesign it.

---

## 14. Appendix — code map

| Concern | Location |
|---|---|
| Fit prompt + fallback + cache | `lib/candidate-fit.ts` L31–207 |
| Plan prompt + validator + template | `lib/interview-plan.ts` L1–1324; prompt L929–1060; template L606–760; generation L1155–1215 |
| Legacy question surface | `lib/jd-questions.ts` |
| Stale-plan replacement | `lib/scheduled-call.ts` ~L655–690 |
| Call payload / plan rendering | `lib/call-orchestrator.ts` ~L613; `renderInterviewPlan` in `lib/interview-plan.ts` L1222 |
| Post-call enrichment prompt | `lib/transcript-enrichment.ts` L70–150 |
| Enrichment application / scoring | `lib/bolna-execution.ts` ~L1272, ~L1900 |
| Coverage | `lib/call-coverage.ts` |
| Deterministic score | `lib/scoring.ts` L415–485 |
| Post-call band scoring | `lib/call-scoring.ts` |
| Fallback summary | `lib/fallback-summary.ts` L58, L162, L296 |
| Learning events | `lib/ai-learning.ts` L8–16, L111–124 |
| Playbook | `lib/ai-playbook.ts` |
| Existing brief design | `docs/job-intake-and-screening-criteria.md` §Step 7–8 |
| Call-quality history | `docs/ai-call-quality-plan.md` |

### Production queries used

```sql
-- fit distribution
select fit_score, count(*) from candidate_job_fit group by 1 order by 2 desc;

-- fit vs engine
with x as (
  select c.fit_score f,
         (m.score_breakdown->'role'->>'earned')::numeric
       + (m.score_breakdown->'skills'->>'earned')::numeric
       + (m.score_breakdown->'experience'->>'earned')::numeric
       + (m.score_breakdown->'location'->>'earned')::numeric d
  from candidate_job_fit c
  join job_matches m on m.job_id = c.job_id and m.candidate_id = c.candidate_id
  where m.score_breakdown ? 'role'
)
select count(*), corr(f,d), avg(abs(f-d)),
       count(*) filter (where (f>=70) <> (d>=70))
from x;

-- plan version / template share
select (call_payload_json->'_interview_plan'->>'version') v,
       count(*),
       count(*) filter (where call_payload_json->'_interview_plan'->'topics'->0->>'label' like 'Core skill:%')
from phone_screening_participants
where call_payload_json ? '_interview_plan'
group by 1;

-- pre vs post
with x as (
  select case when c.fit_score>=70 then 'cv>=70'
              when c.fit_score>=50 then 'cv50-69' else 'cv<50' end cv,
         case when p.verdict_json->>'overall_verdict' in ('not_fit','fail') then 'call_notfit'
              when p.verdict_json->>'overall_verdict' in ('strong_fit','good_fit','pass') then 'call_good'
              else 'call_mid' end call
  from phone_screening_participants p
  join candidate_job_fit c on c.job_id=p.job_id and c.candidate_id=p.candidate_id
  where p.verdict_json->>'overall_verdict' is not null
)
select cv, call, count(*) from x group by 1,2 order by 1,2;
```

---

## 15. Bottom line

The LLM is producing plausible prose but unusable decisions because the pipeline asks it to
guess from partial inputs, then overrides it silently. The highest-leverage work is not a
better model or a longer prompt. It is:

1. **Give the model the real JD and the real CV** (description, location, full resume, clean
   text, null-safe experience).
2. **Ask for per-requirement evidence, not a vibe score** (must-have matrix, confidence,
   unknown count).
3. **Generate questions once per job, from the JD, with admin review** — and never replace a
   stale plan with a template.
4. **Ground post-call analysis in the same matrix**, with verbatim quotes, timestamps,
   coverage gating, and `not_asked` as a first-class state.
5. **Compare the two matrices** and show the delta. That is the missing feature.
6. **Measure it** with a golden set and CI gates before trusting any of the above.

Do P0 first: it removes the silent failures that make every downstream number untrustworthy.
Then build the two matrices on top of a clean input contract.
