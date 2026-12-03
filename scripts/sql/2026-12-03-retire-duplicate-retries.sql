-- One-off cleanup (3 Dec 2026): stop duplicate screening rows from dialling.
--
-- For every candidate+job with more than one row, keep exactly one "owner" row:
--   1. a row that was screened (status completed), else
--   2. the newest row.
-- Every other row in the group loses its automatic retry/callback clock.
-- Nothing is deleted; history, transcripts and scores stay where they are.
--
-- Run step 1, read the numbers, then run step 2.

-- STEP 1 — preview
with ranked as (
  select id, candidate_id, job_id, status, next_retry_at, scheduled_call_at,
         row_number() over (
           partition by candidate_id, job_id
           order by (status = 'completed') desc, created_at desc
         ) as rn,
         count(*) over (partition by candidate_id, job_id) as group_size
  from phone_screening_participants
)
select
  count(*) filter (where group_size > 1)                                    as rows_in_duplicate_groups,
  count(*) filter (where rn > 1)                                            as non_owner_rows,
  count(*) filter (where rn > 1 and (next_retry_at is not null
                                     or scheduled_call_at is not null))     as non_owner_rows_that_would_dial
from ranked;

-- STEP 2 — apply
-- with ranked as (
--   select id,
--          row_number() over (
--            partition by candidate_id, job_id
--            order by (status = 'completed') desc, created_at desc
--          ) as rn
--   from phone_screening_participants
-- )
-- update phone_screening_participants p
-- set next_retry_at = null,
--     scheduled_call_at = null,
--     updated_at = now()
-- from ranked r
-- where p.id = r.id
--   and r.rn > 1
--   and (p.next_retry_at is not null or p.scheduled_call_at is not null)
-- returning p.id, p.candidate_id, p.job_id, p.status;
