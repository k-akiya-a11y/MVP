-- ⑤ 入金確認の2つ目の区切り: freee の未決済の収入取引を請求の写し（receivables）へ同期する（読み取りだけ。設計書 11-2「入力」）。
-- - 同期の実行記録の種類に receivables を加える
-- - sync_receivables（service_role だけ）:
--   * p_rows（今回取得できた未決済の取引）を freee の取引 ID で上書きする。形の正しくない行が1つでもあれば全体を拒否する
--   * 決済済みにするのは p_settled_source_ids（アプリが1件ずつ取得して、決済済み・削除済みと確かめた取引）だけ。
--     一覧に出てこなかったことだけでは決済済みにしない（一覧の取得が不完全だったときに、未決済の請求を消さないため）
--   * freee で見つからない（404）・収入でなくなった取引は、入金や決済の証拠ではないので決済済みにせず、
--     「freee から消えた」（removed_at）として判定から外す（未決済額は変えない。一覧に戻ってくれば元に戻す）
--   * 一覧に出てこなかった写しの確認は、1回に上限件数まで。確かめた写しに確認日時（missing_checked_at）を付け、
--     次回は確認日時の古いものから進める（件数が多くても、毎回同じものだけが残り続けない）
--   * 同期の開始時刻（p_fetch_started_at）を顧客ごとに記録し、それ以前に始まった同期は保存しない（並行する同期で、古い取得結果が
--     後から保存されて新しい結果を上書きしないため）
-- - 書込は顧客単位のロック（20261225000100）を取ってから行う
-- freee への書込はしない。

alter table public.freee_sync_runs drop constraint freee_sync_runs_kind_check;
alter table public.freee_sync_runs
  add constraint freee_sync_runs_kind_check check (kind in ('masters', 'wallet_txns', 'receivables', 'past_entries'));

alter table public.freee_sync_state
  add column receivables_fetch_started_at timestamptz;

alter table public.receivables
  add column removed_at timestamptz,
  add column missing_checked_at timestamptz;

-- 請求の版: removed_at の変化でも増やす（20261225000100 の関数を置き換える。ほかの扱いは同じ）
create or replace function public.bump_receivable_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (new.partner_id, new.partner_name, new.issue_date, new.due_date, new.amount, new.open_amount, new.removed_at)
     is distinct from (old.partner_id, old.partner_name, old.issue_date, old.due_date, old.amount, old.open_amount, old.removed_at) then
    new.version := old.version + 1;
  else
    new.version := old.version;
  end if;
  return new;
end;
$$;

-- 判定の入力から、freee から消えた請求を外す（20261225000100 の関数を置き換える。ほかは同じ）
create or replace function public.load_payment_match_inputs(p_customer_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'settings', (select jsonb_build_object('fee_tolerance', c.payment_fee_tolerance, 'grace_days', c.payment_grace_days)
                 from public.customers c where c.id = p_customer_id),
    'receivables', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id, 'partner_id', r.partner_id, 'partner_name', r.partner_name, 'issue_date', r.issue_date,
        'due_date', r.due_date, 'open_amount', r.open_amount,
        'matched', exists (select 1 from public.payment_matches pm where pm.receivable_id = r.id and pm.status = 'active'),
        'fingerprint', public.payment_match_fingerprint(r.id),
        'deposits', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'txn_date', d.txn_date, 'amount', d.amount, 'description', d.description) order by d.id)
                              from public.payment_window_deposits(r.id) d), '[]'::jsonb)
      ) order by r.issue_date, r.id)
      from public.receivables r where r.customer_id = p_customer_id and r.open_amount > 0 and r.removed_at is null), '[]'::jsonb),
    'aliases', coalesce((
      select jsonb_agg(jsonb_build_object('id', pa.id, 'payer_key', pa.payer_key, 'partner_id', pa.partner_id) order by pa.id)
      from public.payer_aliases pa
      where pa.customer_id = p_customer_id and pa.disables_alias_id is null
        and not exists (select 1 from public.payer_aliases x where x.disables_alias_id = pa.id)), '[]'::jsonb),
    'used_deposits', coalesce((
      select jsonb_agg(pm.bank_transaction_id order by pm.bank_transaction_id)
      from public.payment_matches pm where pm.customer_id = p_customer_id and pm.status = 'active'), '[]'::jsonb)
  );
$$;
revoke all on function public.load_payment_match_inputs(uuid) from public, anon, authenticated;
grant execute on function public.load_payment_match_inputs(uuid) to service_role;

-- p_rows: [{ "source_id": 1, "partner_id": 313 | null, "partner_name": "ｹﾝｼｮｳｺｷｬｸ" | null, "issue_date": "2026-11-30",
--            "due_date": "2026-12-31" | null, "amount": 220000, "open_amount": 220000 }]
-- p_settled_source_ids: 1件ずつ取得して決済済み（未決済額0）と確かめた取引 / p_removed_source_ids: 404・収入でなくなった取引 /
-- p_checked_source_ids: 今回1件ずつ確かめた取引（未決済のまま・決済済み・消えた、のどれでも）。確認日時を付ける
create function public.sync_receivables(
  p_customer_id uuid,
  p_rows jsonb,
  p_settled_source_ids bigint[],
  p_removed_source_ids bigint[],
  p_checked_source_ids bigint[],
  p_fetch_started_at timestamptz
)
returns table (upserted integer, settled integer, removed integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_upserted integer;
  v_settled integer;
  v_removed integer;
  v_last timestamptz;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'p_rows must be a JSON array';
  end if;
  if p_fetch_started_at is null then
    raise exception '同期の開始時刻が必要です';
  end if;
  if not exists (select 1 from public.freee_connections where customer_id = p_customer_id) then
    raise exception 'freee と接続していない顧客の請求は同期できません';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_rows) as r(source_id bigint, issue_date date, amount bigint, open_amount bigint)
    where r.source_id is null or r.issue_date is null or r.amount is null or r.amount <= 0
       or r.open_amount is null or r.open_amount <= 0 or r.open_amount > r.amount
  ) then
    raise exception '請求の形が正しくありません';
  end if;
  if (select count(distinct (r ->> 'source_id')) from jsonb_array_elements(p_rows) r) <> jsonb_array_length(p_rows) then
    raise exception '同じ取引が2回含まれています';
  end if;
  if exists (
    select 1 from unnest(coalesce(p_settled_source_ids, '{}') || coalesce(p_removed_source_ids, '{}')) s(id)
    join jsonb_to_recordset(p_rows) as r(source_id bigint) on r.source_id = s.id
  ) or exists (
    select 1 from unnest(coalesce(p_settled_source_ids, '{}')) s(id) where s.id = any (coalesce(p_removed_source_ids, '{}'))
  ) then
    raise exception '同じ取引が未決済・決済済み・消えたのうち2つ以上に含まれています';
  end if;
  perform public.lock_customer_for_payments(p_customer_id);

  select receivables_fetch_started_at into v_last from public.freee_sync_state where customer_id = p_customer_id;
  if v_last is not null and p_fetch_started_at <= v_last then
    raise exception 'より新しい請求の同期がすでに保存されています。この同期の結果は保存しません';
  end if;

  with src as (
    select * from jsonb_to_recordset(p_rows) as r(
      source_id bigint, partner_id bigint, partner_name text, issue_date date, due_date date, amount bigint, open_amount bigint)
  ), up as (
    insert into public.receivables as t (customer_id, source, source_id, partner_id, partner_name, issue_date, due_date, amount, open_amount)
    select p_customer_id, 'freee_deal', source_id, partner_id, partner_name, issue_date, due_date, amount, open_amount from src
    on conflict (customer_id, source, source_id) do update
      set partner_id = excluded.partner_id, partner_name = excluded.partner_name, issue_date = excluded.issue_date,
          due_date = excluded.due_date, amount = excluded.amount, open_amount = excluded.open_amount, synced_at = now(),
          removed_at = null
    returning 1
  )
  select count(*) into v_upserted from up;

  with gone as (
    update public.receivables t set open_amount = 0, synced_at = now()
    where t.customer_id = p_customer_id and t.source = 'freee_deal' and t.open_amount > 0
      and t.source_id = any (coalesce(p_settled_source_ids, '{}'))
    returning 1
  )
  select count(*) into v_settled from gone;

  with rm as (
    update public.receivables t set removed_at = now(), synced_at = now()
    where t.customer_id = p_customer_id and t.source = 'freee_deal' and t.removed_at is null
      and t.source_id = any (coalesce(p_removed_source_ids, '{}'))
    returning 1
  )
  select count(*) into v_removed from rm;

  update public.receivables t set missing_checked_at = now()
  where t.customer_id = p_customer_id and t.source = 'freee_deal' and t.source_id = any (coalesce(p_checked_source_ids, '{}'));

  insert into public.freee_sync_state (customer_id, receivables_fetch_started_at) values (p_customer_id, p_fetch_started_at)
  on conflict (customer_id) do update set receivables_fetch_started_at = excluded.receivables_fetch_started_at, updated_at = now();

  return query select v_upserted, v_settled, v_removed;
end;
$$;
revoke all on function public.sync_receivables(uuid, jsonb, bigint[], bigint[], bigint[], timestamptz) from public, anon, authenticated;
grant execute on function public.sync_receivables(uuid, jsonb, bigint[], bigint[], bigint[], timestamptz) to service_role;
