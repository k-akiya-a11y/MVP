-- ⑤ 入金確認の2つ目の区切り: freee の未決済の収入取引を請求の写し（receivables）へ同期する（読み取りだけ。設計書 11-2「入力」）。
-- - 同期の実行記録の種類に receivables を加える
-- - sync_receivables（service_role だけ）: freee の取引 ID で上書きし、今回の応答になかった未決済の写しは「決済済み」（未決済額 0）にする
--   （freee で入金が登録された・取引が削除された。消さずに残す。判定は未決済額 > 0 の請求だけを見る）
-- - 書込は receivables のトリガーで顧客単位のロックを取る（20261225000100）。ここでは関数の最初にも取る
-- freee への書込はしない。

alter table public.freee_sync_runs drop constraint freee_sync_runs_kind_check;
alter table public.freee_sync_runs
  add constraint freee_sync_runs_kind_check check (kind in ('masters', 'wallet_txns', 'receivables', 'past_entries'));

-- p_rows: [{ "source_id": 1, "partner_id": 313 | null, "partner_name": "ｹﾝｼｮｳｺｷｬｸ" | null, "issue_date": "2026-11-30",
--            "due_date": "2026-12-31" | null, "amount": 220000, "open_amount": 220000 }]
create function public.sync_receivables(p_customer_id uuid, p_rows jsonb)
returns table (upserted integer, settled integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_upserted integer;
  v_settled integer;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'p_rows must be a JSON array';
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
  perform public.lock_customer_for_payments(p_customer_id);

  with src as (
    select * from jsonb_to_recordset(p_rows) as r(
      source_id bigint, partner_id bigint, partner_name text, issue_date date, due_date date, amount bigint, open_amount bigint)
  ), up as (
    insert into public.receivables as t (customer_id, source, source_id, partner_id, partner_name, issue_date, due_date, amount, open_amount)
    select p_customer_id, 'freee_deal', source_id, partner_id, partner_name, issue_date, due_date, amount, open_amount from src
    on conflict (customer_id, source, source_id) do update
      set partner_id = excluded.partner_id, partner_name = excluded.partner_name, issue_date = excluded.issue_date,
          due_date = excluded.due_date, amount = excluded.amount, open_amount = excluded.open_amount, synced_at = now()
    returning 1
  )
  select count(*) into v_upserted from up;

  with gone as (
    update public.receivables t set open_amount = 0, synced_at = now()
    where t.customer_id = p_customer_id and t.source = 'freee_deal' and t.open_amount > 0
      and not exists (select 1 from jsonb_to_recordset(p_rows) as r(source_id bigint) where r.source_id = t.source_id)
    returning 1
  )
  select count(*) into v_settled from gone;
  return query select v_upserted, v_settled;
end;
$$;
revoke all on function public.sync_receivables(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.sync_receivables(uuid, jsonb) to service_role;
