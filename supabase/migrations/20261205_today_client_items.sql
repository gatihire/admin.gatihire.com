-- Today queue: client items match the employer portal (engine.ts deriveKind).
--  * Pending shares are no longer shown as "Client approved".
--  * A share is "overdue" (call the client) after 4 days; days 1-2 get emails.
--  * Pulled-back candidates in Shortlist are "Ready to send" again.
-- Only today_work_item_kind changes; signature unchanged.
create or replace function public.today_work_item_kind(
  app_status text,
  app_updated_at timestamptz,
  app_applied_at timestamptz,
  p_status text,
  p_review_status text,
  p_whatsapp_response text,
  p_whatsapp_reply_text text,
  p_whatsapp_reply_at timestamptz,
  p_whatsapp_sent_at timestamptz,
  p_updated_at timestamptz,
  p_outreach_nudge_count int,
  p_needs_manual_followup boolean,
  p_ai_suggests_rejection boolean,
  sl_created_at timestamptz,
  sl_status text,
  iv_status text,
  iv_scheduled_at timestamptz,
  now_t timestamptz default now()
) returns text
language sql
stable
as $$
with base as (
  select
    lower(coalesce(app_status,'')) as s,
    public.whatsapp_candidate_reply_text(p_whatsapp_reply_text, p_whatsapp_response) as reply_text,
    public.whatsapp_thread_unread(p_whatsapp_response, p_whatsapp_reply_text, p_whatsapp_reply_at, p_whatsapp_sent_at) as has_unanswered,
    lower(coalesce(p_status,'')) as ps,
    (lower(coalesce(p_whatsapp_response,'')) in ('call_me_now','schedule','call','callback')) as wants_human,
    (lower(coalesce(p_status,''))='not_interested' or lower(coalesce(p_whatsapp_response,''))='not_interested') as declined,
    (lower(coalesce(p_status,'')) in ('calling','call_in_progress','dialing')) as live_call,
    (lower(coalesce(p_status,'')) in ('completed','done','call_completed')) as completed_screen
  from (values(1)) as x
)
select case
  when (select (not live_call) and declined from base) then 'declined'
  when (select (not live_call) and has_unanswered from base) then 'reply'
  -- 'applied' shares the ai_screen branch: the AI screen never advances anyone
  -- on its own, so candidates parked in applied must surface replies/flags.
  when (select s from base) in ('ai_screen','applied') then
    case
      when (select (not live_call) and (not declined) and wants_human from base) then 'human'
      when ((select ps from base) in ('needs_review','needs_manual_followup','unreachable','failed') or coalesce(p_needs_manual_followup,false) or coalesce(p_ai_suggests_rejection,false)) and (not (select live_call from base)) then 'human'
      when ((select (not declined) and (reply_text is null) from base)) and ((select ps from base) in ('whatsapp_sent','whatsapp_delivered','whatsapp_read','info_requested')) and p_whatsapp_sent_at is not null then
        case
          when coalesce(p_outreach_nudge_count,0)>=2 then 'ghosted'
          when public.hours_between(coalesce(p_whatsapp_sent_at,p_updated_at,app_updated_at,app_applied_at), now_t)>=12 then 'ghosted'
          else null
        end
      when ((select completed_screen from base) or ((select ps from base)='completed')) then 'call'
      else null
    end
  when (select s from base)='hr_review' then
    case when ((select completed_screen from base)) and (not coalesce(p_ai_suggests_rejection,false)) then 'call' else 'hold' end
  when (select s from base)='shortlist' then
    -- Never shared, or pulled back: HR still has to send it.
    case when (sl_created_at is null and sl_status is null) or lower(coalesce(sl_status,''))='withdrawn' then 'shortlist' else null end
  when (select s from base)='client_review' then
    case
      when sl_created_at is null then 'shortlist'
      -- Waiting on the client: reminders go out on days 1 and 2 automatically;
      -- only after 4 days is it a person's job (call them). Never "approved".
      when lower(coalesce(sl_status,''))='pending' then
        case when public.hours_between(sl_created_at, now_t)>=96 then 'overdue' else null end
      else null
    end
  when (select s from base) in ('interview','resched') then
    case
      when iv_status is null or lower(coalesce(iv_status,''))='' then 'client'
      when lower(coalesce(iv_status,'')) in ('rescheduled','cancelled') then 'resched'
      when iv_scheduled_at is not null and iv_scheduled_at < now_t and lower(coalesce(iv_status,''))<>'completed' then 'resched'
      else null
    end
  when (select s from base)='offer' then
    case when public.hours_between(coalesce(app_updated_at,app_applied_at), now_t)>=48 then 'offer' else null end
  else null
end;
$$;

