-- freee の口座明細（wallet_txns）を明細テーブルに取り込む（読み取りだけ。設計書3章「wallet_txnsの自動取得は後から同じ明細テーブルに追加」）。
--
-- - 口座ごとに取込元を「CSV」か「freee」のどちらか一方にする（wallets.freee_sync_enabled）。両方から同じ取引が入ると、
--   重複キーの作り方が違うため二重に登録されうる。オンの口座には CSV を取り込めない（statement_imports の挿入時に拒否）
-- - オン・オフと freee の口座との対応付けは、管理者だけが set_wallet_freee_sync で行う（担当者は表を直接書けても、この2つは変えられない）
-- - 取り込むのは freee でまだ登録されていない明細（アプリが due_amount で選ぶ）。同じ freee の明細（freee_wallet_txn_id）は読み飛ばす。
--   CSV で取込済みの、同じ口座・日付・入出金・金額の明細があれば「重複の疑い」にし、人が判断する
-- - 件数・金額は CSV と同じ取込記録（statement_imports）に残し、既存の照合の制約で確かめる
-- - 取込元の切替（set_wallet_freee_sync）と、CSV・freee の取込は、同じ顧客単位のロック（statement_import:<顧客>）で直列にする
-- - freee から CSV に戻した口座で CSV を取り込むと、freee から取り込んだ明細とキーが重ならないため、CSV の取込関数を作り直し、
--   同じ口座・日付・入出金・金額の freee の明細があれば「重複の疑い」にする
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
  select * into v_wallet from public.wallets where id = p_wallet_id;
  if not found then
    raise exception '口座が見つかりません';
  end if;
  -- 取込（CSV・freee）と同じロック。切替の途中で取込が進まず、取込の途中で切り替わらない
  perform pg_advisory_xact_lock(hashtextextended('statement_import:' || v_wallet.customer_id::text, 0));
  select * into v_wallet from public.wallets where id = p_wallet_id for update;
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
-- p_freee_walletable_id: アプリが明細を読んだ freee の口座。ロックを取った後の設定と一致しなければ拒否する（読んでいる間に対応付けが変わった）
create function public.import_freee_wallet_txns(
  p_customer_id uuid,
  p_wallet_id uuid,
  p_freee_walletable_id bigint,
  p_rows jsonb,
  p_synced_until date
)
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
  -- 設定はロックを取った後に確かめる（切替と同じロックなので、ここから終わりまで変わらない）
  select * into v_wallet from public.wallets where id = p_wallet_id and customer_id = p_customer_id;
  if not found or not v_wallet.freee_sync_enabled or v_wallet.freee_walletable_id is null then
    raise exception 'この口座は freee から明細を取り込む設定になっていません';
  end if;
  if v_wallet.freee_walletable_id is distinct from p_freee_walletable_id then
    raise exception '明細を読んでいる間に、口座と freee の口座の対応付けが変わりました。もう一度同期してください';
  end if;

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
revoke all on function public.import_freee_wallet_txns(uuid, uuid, bigint, jsonb, date) from public, anon, authenticated;
grant execute on function public.save_freee_walletables(uuid, jsonb) to service_role;
grant execute on function public.set_wallet_freee_sync(uuid, bigint, boolean) to authenticated;
grant execute on function public.import_freee_wallet_txns(uuid, uuid, bigint, jsonb, date) to service_role;

-- CSV の取込関数を作り直す（20261023000100 の本体と同じで、変更は分類に「freee から取り込んだ同じ明細」を加えた1か所だけ。
-- 署名・権限・所有者は変えない。freee の明細と重なる行は、取込済みの明細と重なる行と同じく「重複の疑い」として数え、照合の制約を通る）
create or replace function public.import_bank_statement(
  p_customer_id uuid,
  p_wallet_id uuid,
  p_source text,
  p_file_name text,
  p_csv_format text,
  -- [{ "txn_date": "2026-10-01", "amount": 1000, "direction": "expense",
  --    "description": "...", "balance": 12345 | null, "dedupe_key": "..." }]
  p_rows jsonb,
  p_source_row_count integer,
  -- [{ "line": 12, "reason": "金額が0" }]
  p_ignored_rows jsonb
)
returns table (
  import_id uuid,
  inserted_count integer,
  skipped_duplicate_count integer,
  suspected_duplicate_count integer,
  income_total bigint,
  expense_total bigint,
  inserted_amount_total bigint,
  skipped_amount_total bigint,
  suspected_amount_total bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_import_id uuid;
  v_wallet_kind text;
  v_format_kind text;
  v_total integer;
  v_batch_hash text;
  v_replay boolean;
  v_classified jsonb;
  v_income bigint;
  v_expense bigint;
  v_skipped integer;
  v_skipped_amount bigint;
  v_suspected integer;
  v_suspected_amount bigint;
  v_inserted integer;
  v_inserted_amount bigint;
  v_registered integer;
begin
  perform public.assert_can_import(p_customer_id);

  -- 口座はその顧客のものであること、CSV の形式が口座の種類に合うこと（明細を1件も登録する前に確かめる）
  select w.kind into v_wallet_kind from public.wallets w where w.id = p_wallet_id and w.customer_id = p_customer_id;
  if v_wallet_kind is null then
    raise exception '口座が見つかりません' using errcode = 'no_data_found';
  end if;
  v_format_kind := public.statement_csv_format_wallet_kind(p_csv_format);
  if v_format_kind is null then
    raise exception '未対応の CSV 形式です: %', coalesce(p_csv_format, '(なし)');
  end if;
  if v_format_kind <> v_wallet_kind then
    raise exception '選んだ口座と CSV の形式が合っていません（% の形式は % の口座にだけ取り込めます）', p_csv_format, v_format_kind;
  end if;

  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_typeof(p_ignored_rows) is distinct from 'array' then
    raise exception 'p_rows and p_ignored_rows must be JSON arrays';
  end if;
  v_total := jsonb_array_length(p_rows);
  if (select count(distinct r ->> 'dedupe_key') from jsonb_array_elements(p_rows) as r) <> v_total then
    raise exception '同じファイルの中で重複キーが重なっています';
  end if;

  -- 同じ顧客の取込を直列にする（キーの重なりの判定が、同時に進む別の取込の結果を見落とさないように）。
  -- 顧客単位なのは、重複キーの一意性が顧客単位だから。トランザクションの終わりで自動的に解放される
  perform pg_advisory_xact_lock(hashtextextended('statement_import:' || p_customer_id::text, 0));

  select coalesce(sum(r.amount) filter (where r.direction = 'income'), 0),
         coalesce(sum(r.amount) filter (where r.direction = 'expense'), 0)
  into v_income, v_expense
  from jsonb_to_recordset(p_rows) as r(amount bigint, direction text);

  v_batch_hash := public.statement_batch_hash(p_customer_id, p_wallet_id, p_rows);

  -- 各行を判定する。
  --   existing_id  : 同じキーの取込済みの明細
  --   has_evidence : 同じ内容・同じ口座の完了済みの取込が、この行と同じ内容の明細を登録している
  --                  （キーそのもの、またはその取込で重複の疑いとして登録した控え）
  with incoming as (
    select r.*, existing.id as existing_id,
      exists (
        select 1
        from public.bank_transactions e
        join public.statement_imports si on si.id = e.import_id and si.customer_id = e.customer_id
        where e.customer_id = p_customer_id
          and si.wallet_id = p_wallet_id
          and si.status = 'completed'
          and si.batch_hash = v_batch_hash
          and e.wallet_id = p_wallet_id
          and e.dedupe_key in (r.dedupe_key, r.dedupe_key || ':suspected:' || e.import_id)
          and e.txn_date = r.txn_date
          and e.amount = r.amount
          and e.direction = r.direction
          and e.description = r.description
          and e.balance is not distinct from r.balance
      ) as has_evidence
    from jsonb_to_recordset(p_rows) as r(
      txn_date date, amount bigint, direction text, description text, balance bigint, dedupe_key text
    )
    left join public.bank_transactions existing
      on existing.customer_id = p_customer_id and existing.dedupe_key = r.dedupe_key
  )
  select coalesce(bool_and(i.has_evidence), false) into v_replay from incoming i;

  -- 取込全体の再実行（全行に証拠がある）のときだけ、残高のある行を読み飛ばす。それ以外の重なりはすべて重複の疑い
  select coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb)
  into v_classified
  from (
    select r.*, coalesce(existing.id, freee_twin.id) as existing_id,
      case
        when existing.id is null and freee_twin.id is null then 'new'
        when existing.id is not null and v_replay and r.balance is not null then 'skipped'
        else 'suspected'
      end as kind
    from jsonb_to_recordset(p_rows) as r(
      txn_date date, amount bigint, direction text, description text, balance bigint, dedupe_key text
    )
    left join public.bank_transactions existing
      on existing.customer_id = p_customer_id and existing.dedupe_key = r.dedupe_key
    -- freee から取り込んだ明細（キーの作り方が違うので dedupe_key では重ならない）と、同じ口座・日付・入出金・金額なら重複の疑い
    -- （freee からの取込を CSV に戻した口座で、同じ期間の CSV を取り込んだとき。20261130000100）
    left join lateral (
      select f.id from public.bank_transactions f
      where f.customer_id = p_customer_id and f.wallet_id = p_wallet_id and f.freee_wallet_txn_id is not null
        and f.txn_date = r.txn_date and f.direction = r.direction and f.amount = r.amount and f.status <> 'duplicate'
      order by f.created_at, f.id
      limit 1
    ) freee_twin on true
  ) c;

  select count(*) filter (where c.kind = 'skipped'), coalesce(sum(c.amount) filter (where c.kind = 'skipped'), 0),
         count(*) filter (where c.kind = 'suspected'), coalesce(sum(c.amount) filter (where c.kind = 'suspected'), 0)
  into v_skipped, v_skipped_amount, v_suspected, v_suspected_amount
  from jsonb_to_recordset(v_classified) as c(amount bigint, kind text);

  v_inserted := v_total - v_skipped - v_suspected;
  v_inserted_amount := v_income + v_expense - v_skipped_amount - v_suspected_amount;

  -- 件数・金額を先に数えて取込記録に残す（取込記録は後から更新しない）
  insert into public.statement_imports
    (customer_id, wallet_id, source, file_name, csv_format, imported_by, status,
     source_row_count, row_count, inserted_count, skipped_duplicate_count, suspected_duplicate_count, ignored_rows,
     income_total, expense_total, inserted_amount_total, skipped_amount_total, suspected_amount_total, batch_hash)
  values
    (p_customer_id, p_wallet_id, p_source, p_file_name, p_csv_format, auth.uid(), 'completed',
     p_source_row_count, v_total, v_inserted, v_skipped, v_suspected, p_ignored_rows,
     v_income, v_expense, v_inserted_amount, v_skipped_amount, v_suspected_amount, v_batch_hash)
  returning id into v_import_id;

  with c as (
    select * from jsonb_to_recordset(v_classified) as c(
      txn_date date, amount bigint, direction text, description text, balance bigint, dedupe_key text,
      existing_id uuid, kind text
    )
  ),
  new_rows as (
    insert into public.bank_transactions
      (customer_id, wallet_id, import_id, txn_date, amount, direction, description, balance, dedupe_key)
    select p_customer_id, p_wallet_id, v_import_id, txn_date, amount, direction, description, balance, dedupe_key
    from c
    where kind = 'new'
    returning 1
  ),
  -- 重複の疑い: キーは取込ごとに変えて一意にし、元の明細を指しておく
  suspected_rows as (
    insert into public.bank_transactions
      (customer_id, wallet_id, import_id, txn_date, amount, direction, description, balance, dedupe_key,
       status, duplicate_of_id)
    select p_customer_id, p_wallet_id, v_import_id, txn_date, amount, direction, description, balance,
           dedupe_key || ':suspected:' || v_import_id, 'duplicate_suspected', existing_id
    from c
    where kind = 'suspected'
    returning 1
  )
  select (select count(*) from new_rows) + (select count(*) from suspected_rows) into v_registered;

  -- 先に数えた件数と実際に登録した件数が違えば、全体を取り消す
  if v_registered <> v_inserted + v_suspected then
    raise exception '取込中に明細が変わりました。もう一度取り込んでください（想定 %、登録 %）', v_inserted + v_suspected, v_registered;
  end if;

  return query select v_import_id, v_inserted, v_skipped, v_suspected,
    v_income, v_expense, v_inserted_amount, v_skipped_amount, v_suspected_amount;
end;
$$;

