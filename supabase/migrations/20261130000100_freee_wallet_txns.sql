-- freee の口座明細（wallet_txns）を明細テーブルに取り込む（読み取りだけ。設計書3章「wallet_txnsの自動取得は後から同じ明細テーブルに追加」）。
--
-- - 口座ごとに取込元を「CSV」か「freee」のどちらか一方にする（wallets.freee_sync_enabled）。両方から同じ取引が入ると、
--   重複キーの作り方が違うため二重に登録されうる。オンの口座には CSV を取り込めない（statement_imports の挿入時に拒否）
-- - オン・オフと freee の口座との対応付けは、管理者だけが set_wallet_freee_sync で行う（担当者は表を直接書けても、この2つは変えられない）
-- - 取り込むのは freee でまだ登録されていない明細（アプリが due_amount で選ぶ）。同じ freee の明細（freee_wallet_txn_id）は読み飛ばす。
--   CSV で取込済みの、同じ口座・日付・入出金・金額の明細があれば「重複の疑い」にし、人が判断する
-- - 件数・金額は CSV と同じ取込記録（statement_imports）に残し、既存の照合の制約で確かめる
-- freee への書込はしない。

alter table public.wallets
  add column freee_sync_enabled boolean not null default false,
  -- この日付までの freee の口座明細を取り込んだ（次回はこの日の14日前から読み直す）
  add column freee_synced_until date;

-- freee の口座の一覧の写し（マスタの同期のときに更新。対応付けの候補と、種類の照合に使う）
alter table public.freee_sync_state
  add column walletables jsonb not null default '[]'::jsonb;

alter table public.freee_sync_runs drop constraint freee_sync_runs_kind_check;
alter table public.freee_sync_runs
  add constraint freee_sync_runs_kind_check check (kind in ('masters', 'wallet_txns', 'past_entries'));

-- 取込元の設定（freee_sync_enabled）と、オンの口座の対応付け（freee_walletable_id・kind）は、set_wallet_freee_sync を通さないと変えられない
create function public.guard_wallet_freee_sync()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_setting('mvp.wallet_freee_sync_change', true) = 'on' then
    return new;
  end if;
  if tg_op = 'INSERT' and new.freee_sync_enabled then
    raise exception 'freee からの明細の取込は「freee 連携」画面で管理者だけが設定できます';
  end if;
  if tg_op = 'UPDATE' and (
    new.freee_sync_enabled is distinct from old.freee_sync_enabled
    or (old.freee_sync_enabled and (new.freee_walletable_id is distinct from old.freee_walletable_id or new.kind is distinct from old.kind))
  ) then
    raise exception 'freee からの明細の取込は「freee 連携」画面で管理者だけが設定できます';
  end if;
  return new;
end;
$$;
create trigger wallets_guard_freee_sync
  before insert or update on public.wallets
  for each row execute function public.guard_wallet_freee_sync();

-- freee から取り込む口座には CSV を取り込まない（二重計上を防ぐ）。CSV の取込関数は変えず、取込記録の挿入時に止める
create function public.reject_csv_into_freee_wallet()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.source = 'csv' and exists (select 1 from public.wallets w where w.id = new.wallet_id and w.freee_sync_enabled) then
    raise exception 'この口座は freee から明細を取り込む設定のため、CSV は取り込めません' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
create trigger statement_imports_reject_csv_into_freee_wallet
  before insert on public.statement_imports
  for each row execute function public.reject_csv_into_freee_wallet();

-- freee の口座の一覧の写しを保存する（マスタの同期から。service_role だけ）
-- p_rows: [{ "id": 7, "name": "検証銀行", "type": "bank_account" }]
create function public.save_freee_walletables(p_customer_id uuid, p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if jsonb_typeof(p_rows) <> 'array' then
    raise exception 'p_rows must be an array';
  end if;
  insert into public.freee_sync_state (customer_id, walletables) values (p_customer_id, p_rows)
  on conflict (customer_id) do update set walletables = excluded.walletables, updated_at = now();
end;
$$;

-- 口座を freee の口座に対応付けて、freee からの取込をオン・オフする（管理者だけ。画面から担当者の認証で呼ぶ）。
-- オンにするときは、freee と接続済みで、freee の口座が写しにあり、種類が口座と同じであること
create function public.set_wallet_freee_sync(p_wallet_id uuid, p_freee_walletable_id bigint, p_enabled boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_wallet public.wallets%rowtype;
  v_type text;
begin
  if not public.is_admin() then
    raise exception 'freee からの明細の取込は管理者だけが設定できます' using errcode = 'insufficient_privilege';
  end if;
  select * into v_wallet from public.wallets where id = p_wallet_id for update;
  if not found then
    raise exception '口座が見つかりません';
  end if;
  if p_enabled then
    if not exists (select 1 from public.freee_connections where customer_id = v_wallet.customer_id and status = 'active') then
      raise exception 'freee と接続していないため、取込をオンにできません';
    end if;
    select w ->> 'type' into v_type
    from public.freee_sync_state s, jsonb_array_elements(s.walletables) as w
    where s.customer_id = v_wallet.customer_id and (w ->> 'id')::bigint = p_freee_walletable_id;
    if v_type is null then
      raise exception 'freee の口座が見つかりません（先にマスタを同期してください）';
    end if;
    if v_type <> v_wallet.kind then
      raise exception 'freee の口座の種類（%）が、この口座の種類（%）と合いません', v_type, v_wallet.kind;
    end if;
  end if;
  perform set_config('mvp.wallet_freee_sync_change', 'on', true);
  update public.wallets
  set freee_sync_enabled = p_enabled,
      freee_walletable_id = case when p_enabled then p_freee_walletable_id else freee_walletable_id end
  where id = p_wallet_id;
  perform set_config('mvp.wallet_freee_sync_change', 'off', true);
end;
$$;

-- freee の口座明細を取り込む（service_role だけ）。CSV の取込と同じ顧客単位のロックで直列にする。
-- p_rows: [{ "freee_wallet_txn_id": 1, "txn_date": "2026-10-01", "amount": 165000, "direction": "expense",
--            "description": "...", "balance": 2835000 | null }]（freee で未登録のものだけ。金額は正の整数）
create function public.import_freee_wallet_txns(p_customer_id uuid, p_wallet_id uuid, p_rows jsonb, p_synced_until date)
returns table (
  import_id uuid,
  inserted_count integer,
  skipped_duplicate_count integer,
  suspected_duplicate_count integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_wallet public.wallets%rowtype;
  v_total integer;
  v_income bigint;
  v_expense bigint;
  v_classified jsonb;
  v_skipped integer;
  v_skipped_amount bigint;
  v_suspected integer;
  v_suspected_amount bigint;
  v_inserted integer;
  v_import_id uuid;
  v_registered integer;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'p_rows must be a JSON array';
  end if;
  if not exists (select 1 from public.freee_connections where customer_id = p_customer_id and status = 'active') then
    raise exception 'freee と接続していない顧客の明細は取り込めません';
  end if;
  select * into v_wallet from public.wallets where id = p_wallet_id and customer_id = p_customer_id;
  if not found or not v_wallet.freee_sync_enabled or v_wallet.freee_walletable_id is null then
    raise exception 'この口座は freee から明細を取り込む設定になっていません';
  end if;
  v_total := jsonb_array_length(p_rows);
  if (select count(distinct (r ->> 'freee_wallet_txn_id')) from jsonb_array_elements(p_rows) r) <> v_total then
    raise exception '同じ freee の明細が2回含まれています';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_rows) as r(freee_wallet_txn_id bigint, amount bigint, direction text, txn_date date)
    where r.freee_wallet_txn_id is null or r.amount is null or r.amount <= 0
       or r.direction not in ('income', 'expense') or r.txn_date is null
  ) then
    raise exception 'freee の明細の形が正しくありません';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('statement_import:' || p_customer_id::text, 0));

  if v_total > 0 then
    select coalesce(sum(r.amount) filter (where r.direction = 'income'), 0),
           coalesce(sum(r.amount) filter (where r.direction = 'expense'), 0)
    into v_income, v_expense
    from jsonb_to_recordset(p_rows) as r(amount bigint, direction text);

    -- skipped: 同じ freee の明細が取込済み / suspected: CSV で取込済みの同じ口座・日付・入出金・金額の明細がある / new: それ以外
    select coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) into v_classified
    from (
      select r.*,
        (select e.id from public.bank_transactions e
         where e.customer_id = p_customer_id and e.freee_wallet_txn_id = r.freee_wallet_txn_id) as same_freee_id,
        (select e.id from public.bank_transactions e
         where e.customer_id = p_customer_id and e.wallet_id = p_wallet_id and e.freee_wallet_txn_id is null
           and e.txn_date = r.txn_date and e.direction = r.direction and e.amount = r.amount and e.status <> 'duplicate'
         order by e.created_at, e.id limit 1) as csv_twin
      from jsonb_to_recordset(p_rows) as r(
        freee_wallet_txn_id bigint, txn_date date, amount bigint, direction text, description text, balance bigint
      )
    ) c;

    select count(*) filter (where same_freee_id is not null),
           coalesce(sum(amount) filter (where same_freee_id is not null), 0),
           count(*) filter (where same_freee_id is null and csv_twin is not null),
           coalesce(sum(amount) filter (where same_freee_id is null and csv_twin is not null), 0)
    into v_skipped, v_skipped_amount, v_suspected, v_suspected_amount
    from jsonb_to_recordset(v_classified) as c(amount bigint, same_freee_id uuid, csv_twin uuid);
    v_inserted := v_total - v_skipped - v_suspected;

    insert into public.statement_imports
      (customer_id, wallet_id, source, file_name, csv_format, imported_by, status,
       source_row_count, row_count, inserted_count, skipped_duplicate_count, suspected_duplicate_count, ignored_rows,
       income_total, expense_total, inserted_amount_total, skipped_amount_total, suspected_amount_total)
    values
      (p_customer_id, p_wallet_id, 'freee_wallet_txns', null, null, null, 'completed',
       v_total, v_total, v_inserted, v_skipped, v_suspected, '[]'::jsonb,
       v_income, v_expense, v_income + v_expense - v_skipped_amount - v_suspected_amount, v_skipped_amount, v_suspected_amount)
    returning id into v_import_id;

    with c as (
      select * from jsonb_to_recordset(v_classified) as c(
        freee_wallet_txn_id bigint, txn_date date, amount bigint, direction text, description text, balance bigint,
        same_freee_id uuid, csv_twin uuid
      )
    ), ins as (
      insert into public.bank_transactions
        (customer_id, wallet_id, import_id, txn_date, amount, direction, description, balance, freee_wallet_txn_id,
         dedupe_key, status, duplicate_of_id)
      select p_customer_id, p_wallet_id, v_import_id, txn_date, amount, direction, coalesce(description, ''), balance,
             freee_wallet_txn_id, 'freee:' || freee_wallet_txn_id::text,
             case when csv_twin is null then 'new' else 'duplicate_suspected' end, csv_twin
      from c
      where same_freee_id is null
      returning 1
    )
    select count(*) into v_registered from ins;
    if v_registered <> v_inserted + v_suspected then
      raise exception '取込中に明細が変わりました。もう一度同期してください（想定 %、登録 %）', v_inserted + v_suspected, v_registered;
    end if;
  else
    v_inserted := 0;
    v_skipped := 0;
    v_suspected := 0;
  end if;

  update public.wallets
  set freee_synced_until = greatest(coalesce(freee_synced_until, p_synced_until), p_synced_until)
  where id = p_wallet_id;

  return query select v_import_id, v_inserted, v_skipped, v_suspected;
end;
$$;

revoke all on function public.guard_wallet_freee_sync() from public, anon, authenticated;
revoke all on function public.reject_csv_into_freee_wallet() from public, anon, authenticated;
revoke all on function public.save_freee_walletables(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.set_wallet_freee_sync(uuid, bigint, boolean) from public, anon;
revoke all on function public.import_freee_wallet_txns(uuid, uuid, jsonb, date) from public, anon, authenticated;
grant execute on function public.save_freee_walletables(uuid, jsonb) to service_role;
grant execute on function public.set_wallet_freee_sync(uuid, bigint, boolean) to authenticated;
grant execute on function public.import_freee_wallet_txns(uuid, uuid, jsonb, date) to service_role;
