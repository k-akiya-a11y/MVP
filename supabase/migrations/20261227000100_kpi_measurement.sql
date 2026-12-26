-- 導入前後の計測とKPI（設計書 8-2）。AI・外部サービスは使わない。
--   work_time_logs   作業時間の記録（追記専用。取り消しは corrects_id を持つ新しい行）
--   monthly_closes   月次決算の完了日（追記専用。取り消しは corrects_id を持つ新しい行）
--   customers.go_live_on  導入日（管理者が入れる。記録の既定の「導入前・導入後」に使う）
--   kpi_monthly      顧客×月のKPI（読み取りだけ。呼んだ人の権限＝RLS で読む）

alter table public.customers add column go_live_on date;

create table public.work_time_logs (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete restrict,
  staff_id uuid not null references public.staff_members (user_id) on delete restrict,
  category text check (category in ('statement_entry', 'receipt_entry', 'invoice', 'invoice_mail', 'payment_check', 'month_close', 'other')),
  phase text check (phase in ('before', 'after')),
  -- 対象の月（1日で持つ）と作業した日
  target_month date check (target_month = date_trunc('month', target_month)::date),
  worked_on date,
  minutes integer check (minutes between 1 and 1440),
  item_count integer check (item_count >= 0),
  note text check (length(note) <= 500),
  -- 取り消しの行: corrects_id だけを持ち、ほかの項目は空
  corrects_id uuid references public.work_time_logs (id),
  created_at timestamptz not null default now(),
  check ((corrects_id is null) = (category is not null and phase is not null and target_month is not null and worked_on is not null and minutes is not null)),
  check (corrects_id is null or (category is null and phase is null and target_month is null and worked_on is null and minutes is null and item_count is null))
);
create unique index work_time_logs_one_correction on public.work_time_logs (corrects_id) where corrects_id is not null;
create index work_time_logs_customer_idx on public.work_time_logs (customer_id, target_month);

create table public.monthly_closes (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete restrict,
  target_month date check (target_month = date_trunc('month', target_month)::date),
  closed_on date,
  recorded_by uuid not null references public.staff_members (user_id) on delete restrict,
  corrects_id uuid references public.monthly_closes (id),
  created_at timestamptz not null default now(),
  check ((corrects_id is null) = (target_month is not null and closed_on is not null)),
  check (closed_on is null or closed_on >= target_month)
);
create unique index monthly_closes_one_correction on public.monthly_closes (corrects_id) where corrects_id is not null;

-- 追記専用
create trigger work_time_logs_append_only before update or delete on public.work_time_logs
  for each row execute function public.reject_update_delete();
create trigger monthly_closes_append_only before update or delete on public.monthly_closes
  for each row execute function public.reject_update_delete();
create trigger work_time_logs_no_truncate before truncate on public.work_time_logs
  for each statement execute function public.reject_update_delete();
create trigger monthly_closes_no_truncate before truncate on public.monthly_closes
  for each statement execute function public.reject_update_delete();

alter table public.work_time_logs enable row level security;
alter table public.monthly_closes enable row level security;
revoke all on public.work_time_logs, public.monthly_closes from public, anon, authenticated, service_role;
grant select on public.work_time_logs, public.monthly_closes to authenticated, service_role;
create policy work_time_logs_select on public.work_time_logs for select to authenticated using (public.can_access_customer(customer_id));
create policy monthly_closes_select on public.monthly_closes for select to authenticated using (public.can_access_customer(customer_id));

-- 作業時間を記録する（自分の分だけ、担当顧客だけ）。p_phase が null なら導入日から決める
create function public.record_work_time(
  p_customer_id uuid,
  p_category text,
  p_phase text,
  p_worked_on date,
  p_minutes integer,
  p_item_count integer,
  p_note text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_go_live date;
  v_phase text := p_phase;
begin
  if auth.uid() is null or not exists (select 1 from public.staff_members where user_id = auth.uid())
     or not public.can_access_customer(p_customer_id) then
    raise exception '担当外の顧客の作業時間は記録できません' using errcode = 'insufficient_privilege';
  end if;
  if p_worked_on is null or p_worked_on > (now() at time zone 'Asia/Tokyo')::date then
    raise exception '作業した日を正しく入れてください（未来の日付は入れられません）';
  end if;
  -- メモの NUL は PostgreSQL の text に入らない（受け取る時点で拒否される）。アプリでも事前に断る
  if v_phase is null then
    select go_live_on into v_go_live from public.customers where id = p_customer_id;
    v_phase := case when v_go_live is not null and p_worked_on >= v_go_live then 'after' else 'before' end;
  end if;
  insert into public.work_time_logs (customer_id, staff_id, category, phase, target_month, worked_on, minutes, item_count, note)
  values (p_customer_id, auth.uid(), p_category, v_phase, date_trunc('month', p_worked_on)::date, p_worked_on, p_minutes,
          p_item_count, nullif(btrim(coalesce(p_note, '')), ''))
  returning id into v_id;
  return v_id;
end;
$$;

-- 作業時間の記録を取り消す（記録した本人か管理者）
create function public.cancel_work_time(p_log_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_log public.work_time_logs%rowtype;
  v_id uuid;
begin
  -- 担当範囲を先に確かめる。担当外の記録と存在しない記録は、同じ応答にする（存在や状態を漏らさない）
  if auth.uid() is null or not exists (select 1 from public.staff_members where user_id = auth.uid()) then
    raise exception '作業時間の記録が見つかりません';
  end if;
  select * into v_log from public.work_time_logs w
  where w.id = p_log_id and w.corrects_id is null and public.can_access_customer(w.customer_id);
  if not found then
    raise exception '作業時間の記録が見つかりません';
  end if;
  if v_log.staff_id <> auth.uid() and not public.is_admin() then
    raise exception '自分の記録だけを取り消せます（管理者はすべて）' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from public.work_time_logs where corrects_id = p_log_id) then
    raise exception 'この記録はすでに取り消されています';
  end if;
  insert into public.work_time_logs (customer_id, staff_id, corrects_id) values (v_log.customer_id, auth.uid(), p_log_id)
  returning id into v_id;
  return v_id;
end;
$$;

-- 月次決算の完了日を記録する（管理者だけ）。同じ月の有効な記録があれば先に取り消してもらう
create function public.record_monthly_close(p_customer_id uuid, p_target_month date, p_closed_on date)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_month date := date_trunc('month', p_target_month)::date;
begin
  if not public.is_admin() then
    raise exception '月次決算の完了日は管理者だけが記録できます' using errcode = 'insufficient_privilege';
  end if;
  if p_closed_on is null or p_closed_on < v_month or p_closed_on > (now() at time zone 'Asia/Tokyo')::date then
    raise exception '完了日を正しく入れてください（対象の月の初日以降、今日まで）';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('monthly_close:' || p_customer_id::text, 0));
  if exists (
    select 1 from public.monthly_closes m
    where m.customer_id = p_customer_id and m.target_month = v_month and m.corrects_id is null
      and not exists (select 1 from public.monthly_closes x where x.corrects_id = m.id)
  ) then
    raise exception 'この月の完了日はすでに記録されています（直すときは先に取り消してください）';
  end if;
  insert into public.monthly_closes (customer_id, target_month, closed_on, recorded_by) values (p_customer_id, v_month, p_closed_on, auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

create function public.cancel_monthly_close(p_close_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_customer uuid;
  v_id uuid;
begin
  if not public.is_admin() then
    raise exception '月次決算の完了日は管理者だけが取り消せます' using errcode = 'insufficient_privilege';
  end if;
  select customer_id into v_customer from public.monthly_closes where id = p_close_id and corrects_id is null;
  if not found then
    raise exception '完了日の記録が見つかりません';
  end if;
  if exists (select 1 from public.monthly_closes where corrects_id = p_close_id) then
    raise exception 'この記録はすでに取り消されています';
  end if;
  insert into public.monthly_closes (customer_id, recorded_by, corrects_id) values (v_customer, auth.uid(), p_close_id)
  returning id into v_id;
  return v_id;
end;
$$;

-- 顧客×月のKPI（設計書 8-2）。呼んだ人の権限（RLS）で読む。割合は千分率の整数、分母0は null
create function public.kpi_monthly(p_customer_id uuid, p_from_month date, p_to_month date)
returns table (
  month date,
  minutes_before bigint,
  minutes_after bigint,
  items_before bigint,
  items_after bigint,
  judged integer,
  finalized integer,
  approved_as_is integer,
  corrected integer,
  rejected integer,
  reviewed_individually integer,
  review_seconds bigint,
  auto_rate_permille integer,
  accuracy_permille integer,
  human_check_rate_permille integer,
  correction_rate_permille integer,
  close_days integer
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
begin
  if not public.can_access_customer(p_customer_id) then
    raise exception '担当外の顧客のKPIは見られません' using errcode = 'insufficient_privilege';
  end if;
  if p_from_month is null or p_to_month is null or p_to_month < p_from_month or p_to_month > p_from_month + interval '36 months' then
    raise exception '期間を正しく入れてください（36か月まで）';
  end if;
  return query
  with months as (
    select generate_series(date_trunc('month', p_from_month), date_trunc('month', p_to_month), interval '1 month')::date as m
  ),
  logs as (
    select w.target_month, w.phase, w.minutes, w.item_count from public.work_time_logs w
    where w.customer_id = p_customer_id and w.corrects_id is null
      and not exists (select 1 from public.work_time_logs x where x.corrects_id = w.id)
  ),
  dec as (
    -- 判定した月（日本時間）: 明細ごとの最初の判定
    select d.bank_transaction_id, date_trunc('month', min(d.created_at) at time zone 'Asia/Tokyo')::date as m
    from public.ai_decisions d where d.customer_id = p_customer_id group by d.bank_transaction_id
  ),
  rev as (
    select d.bank_transaction_id, r.action, r.bulk, r.review_seconds, r.created_at,
           date_trunc('month', r.created_at at time zone 'Asia/Tokyo')::date as m
    from public.human_reviews r join public.ai_decisions d on d.id = r.ai_decision_id
    where r.customer_id = p_customer_id
  ),
  final as (
    -- 明細ごとの最後の確定（承認・修正・却下）
    select distinct on (bank_transaction_id) bank_transaction_id, action, m
    from rev where action in ('approve', 'correct', 'reject')
    order by bank_transaction_id, created_at desc
  ),
  closes as (
    select c.target_month, c.closed_on from public.monthly_closes c
    where c.customer_id = p_customer_id and c.corrects_id is null
      and not exists (select 1 from public.monthly_closes x where x.corrects_id = c.id)
  ),
  agg as (
    select mo.m,
      coalesce((select sum(l.minutes) from logs l where l.target_month = mo.m and l.phase = 'before'), 0)::bigint as minutes_before,
      coalesce((select sum(l.minutes) from logs l where l.target_month = mo.m and l.phase = 'after'), 0)::bigint as minutes_after,
      coalesce((select sum(l.item_count) from logs l where l.target_month = mo.m and l.phase = 'before'), 0)::bigint as items_before,
      coalesce((select sum(l.item_count) from logs l where l.target_month = mo.m and l.phase = 'after'), 0)::bigint as items_after,
      (select count(*) from dec where dec.m = mo.m)::integer as judged,
      (select count(*) from final f where f.m = mo.m)::integer as finalized,
      (select count(*) from final f where f.m = mo.m and f.action = 'approve')::integer as approved_as_is,
      (select count(*) from final f where f.m = mo.m and f.action = 'correct')::integer as corrected,
      (select count(*) from final f where f.m = mo.m and f.action = 'reject')::integer as rejected,
      (select count(distinct rv.bank_transaction_id) from rev rv join dec on dec.bank_transaction_id = rv.bank_transaction_id
        where dec.m = mo.m and not rv.bulk)::integer as reviewed_individually,
      (select count(*) from dec join final f on f.bank_transaction_id = dec.bank_transaction_id
        where dec.m = mo.m and f.action = 'approve')::integer as judged_approved,
      coalesce((select sum(rv.review_seconds) from rev rv where rv.m = mo.m), 0)::bigint as review_seconds,
      (select (c.closed_on - ((mo.m + interval '1 month')::date - 1)) from closes c where c.target_month = mo.m)::integer as close_days
    from months mo
  )
  select a.m, a.minutes_before, a.minutes_after, a.items_before, a.items_after, a.judged, a.finalized, a.approved_as_is,
         a.corrected, a.rejected, a.reviewed_individually, a.review_seconds,
         case when a.judged = 0 then null else (a.judged_approved * 1000 / a.judged) end,
         case when a.finalized = 0 then null else (a.approved_as_is * 1000 / a.finalized) end,
         case when a.judged = 0 then null else (a.reviewed_individually * 1000 / a.judged) end,
         case when a.finalized = 0 then null else (a.corrected * 1000 / a.finalized) end,
         a.close_days
  from agg a order by a.m;
end;
$$;

revoke all on function public.record_work_time(uuid, text, text, date, integer, integer, text) from public, anon;
revoke all on function public.cancel_work_time(uuid) from public, anon;
revoke all on function public.record_monthly_close(uuid, date, date) from public, anon;
revoke all on function public.cancel_monthly_close(uuid) from public, anon;
revoke all on function public.kpi_monthly(uuid, date, date) from public, anon;
grant execute on function public.record_work_time(uuid, text, text, date, integer, integer, text) to authenticated;
grant execute on function public.cancel_work_time(uuid) to authenticated;
grant execute on function public.record_monthly_close(uuid, date, date) to authenticated;
grant execute on function public.cancel_monthly_close(uuid) to authenticated;
grant execute on function public.kpi_monthly(uuid, date, date) to authenticated;
