-- ⑤ 入金確認 → 未入金一覧の最初の版（設計書 11-2）。判定はプログラム（AI なし）、freee への書込なし。
--
-- 表（すべて RLS、担当顧客だけ）:
--   receivables              請求の写し（③ができるまでは freee の未決済の収入取引。同期は次の区切り）
--   payer_aliases            名義の対応表（追記専用。無効化は disables_alias_id を持つ新しい行）
--   payment_match_decisions  判定のログ（追記専用。1請求1行。入力の指紋つき）
--   payment_match_reviews    人の確認のログ（追記専用）
--   payment_matches          確定した対応の今の状態（active / cancelled。active の行で請求 ID・入金 ID が一意）
--   payment_match_events     確定と取消の履歴（追記専用）
--
-- 順序の保証: 確定・取消・判定の記録と、指紋の入力を変える書込（入金明細・請求・名義の対応表・顧客の設定・口座の種類）は、
-- すべて明細の取込と同じ顧客単位のロック（statement_import:<顧客>）を取る。書込側はトリガーで取るので、
-- 既存の関数（取込・重複の解決）は作り直さない。ロックはトランザクションの終わりで外れる（同じセッションでは重ねて取れる）。

-- 顧客ごとの設定（既定 0円・30日。Ken確認待ち）
alter table public.customers
  add column payment_fee_tolerance bigint not null default 0 check (payment_fee_tolerance >= 0),
  add column payment_grace_days integer not null default 30 check (payment_grace_days between 0 and 365);

create function public.lock_customer_for_payments(p_customer_id uuid)
returns void
language sql
as $$
  select pg_advisory_xact_lock(hashtextextended('statement_import:' || p_customer_id::text, 0));
$$;
revoke all on function public.lock_customer_for_payments(uuid) from public, anon, authenticated;

-- 請求の写し
create table public.receivables (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete cascade,
  source text not null check (source in ('freee_deal')),
  source_id bigint not null,
  partner_id bigint,
  partner_name text,
  issue_date date not null,
  due_date date,
  amount bigint not null check (amount > 0),
  open_amount bigint not null check (open_amount >= 0),
  -- 指紋に入る版。内容が変わるたびにトリガーで1増やす
  version integer not null default 1,
  synced_at timestamptz not null default now(),
  unique (customer_id, source, source_id),
  unique (id, customer_id)
);

create table public.payer_aliases (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete cascade,
  -- 追加の行: payer_key と partner_id を持つ。無効化の行: disables_alias_id だけを持つ
  payer_key text,
  partner_id bigint,
  disables_alias_id uuid references public.payer_aliases (id),
  created_by uuid not null references public.staff_members (user_id),
  created_at timestamptz not null default now(),
  check ((disables_alias_id is null) = (payer_key is not null and partner_id is not null)),
  check (payer_key is null or length(payer_key) between 1 and 200)
);
create unique index payer_aliases_one_disable on public.payer_aliases (disables_alias_id) where disables_alias_id is not null;

create table public.payment_match_decisions (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete restrict,
  receivable_id uuid not null,
  run_id uuid not null,
  verdict text not null check (verdict in ('paid_candidate', 'amount_mismatch', 'name_mismatch', 'needs_review', 'unpaid', 'awaiting')),
  -- どの条件に当たったか（固定の説明）
  reason text not null,
  -- 候補の入金 [{ "bank_transaction_id": "...", "amount": 220000, "name_match": true, "amount_diff": 0 }]
  candidates jsonb not null default '[]'::jsonb,
  matched_bank_transaction_id uuid,
  alias_ids uuid[] not null default '{}',
  fingerprint text not null,
  judged_on date not null,
  created_at timestamptz not null default now(),
  foreign key (receivable_id, customer_id) references public.receivables (id, customer_id) on delete restrict,
  check ((verdict = 'paid_candidate') = (matched_bank_transaction_id is not null))
);
create index payment_match_decisions_receivable_idx on public.payment_match_decisions (receivable_id, created_at desc, id desc);

create table public.payment_matches (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete restrict,
  receivable_id uuid not null,
  bank_transaction_id uuid not null,
  decision_id uuid not null references public.payment_match_decisions (id) on delete restrict,
  status text not null default 'active' check (status in ('active', 'cancelled')),
  confirmed_by uuid not null references public.staff_members (user_id),
  confirmed_at timestamptz not null default now(),
  cancelled_by uuid references public.staff_members (user_id),
  cancelled_at timestamptz,
  foreign key (receivable_id, customer_id) references public.receivables (id, customer_id) on delete restrict,
  foreign key (bank_transaction_id, customer_id) references public.bank_transactions (id, customer_id) on delete restrict,
  check ((status = 'cancelled') = (cancelled_at is not null and cancelled_by is not null))
);
create unique index payment_matches_active_receivable on public.payment_matches (receivable_id) where status = 'active';
create unique index payment_matches_active_txn on public.payment_matches (bank_transaction_id) where status = 'active';

create table public.payment_match_events (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete restrict,
  match_id uuid not null references public.payment_matches (id) on delete restrict,
  kind text not null check (kind in ('confirm', 'cancel')),
  receivable_id uuid not null,
  bank_transaction_id uuid not null,
  decision_id uuid not null,
  fingerprint text,
  actor_id uuid not null references public.staff_members (user_id),
  reason text,
  created_at timestamptz not null default now()
);

create table public.payment_match_reviews (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete restrict,
  decision_id uuid not null references public.payment_match_decisions (id) on delete restrict,
  action text not null check (action in ('confirm', 'confirm_other', 'cancel')),
  bank_transaction_id uuid,
  match_id uuid references public.payment_matches (id) on delete restrict,
  reason text,
  reviewer_id uuid not null references public.staff_members (user_id),
  review_seconds integer check (review_seconds >= 0),
  bulk boolean not null default false,
  created_at timestamptz not null default now()
);

-- 追記専用（UPDATE・DELETE・TRUNCATE を拒否。既存の reject_update_delete を使う）
create trigger payer_aliases_append_only before update or delete on public.payer_aliases
  for each row execute function public.reject_update_delete();
create trigger payment_match_decisions_append_only before update or delete on public.payment_match_decisions
  for each row execute function public.reject_update_delete();
create trigger payment_match_reviews_append_only before update or delete on public.payment_match_reviews
  for each row execute function public.reject_update_delete();
create trigger payment_match_events_append_only before update or delete on public.payment_match_events
  for each row execute function public.reject_update_delete();
create trigger payer_aliases_no_truncate before truncate on public.payer_aliases
  for each statement execute function public.reject_update_delete();
create trigger payment_match_decisions_no_truncate before truncate on public.payment_match_decisions
  for each statement execute function public.reject_update_delete();
create trigger payment_match_reviews_no_truncate before truncate on public.payment_match_reviews
  for each statement execute function public.reject_update_delete();
create trigger payment_match_events_no_truncate before truncate on public.payment_match_events
  for each statement execute function public.reject_update_delete();
create trigger payment_matches_no_truncate before truncate on public.payment_matches
  for each statement execute function public.reject_update_delete();

-- payment_matches: active → cancelled だけを許す（ほかの列は変えない）。削除は拒否
create function public.guard_payment_match_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'payment_matches は削除できません';
  end if;
  if not (old.status = 'active' and new.status = 'cancelled'
          and new.customer_id = old.customer_id and new.receivable_id = old.receivable_id
          and new.bank_transaction_id = old.bank_transaction_id and new.decision_id = old.decision_id
          and new.confirmed_by = old.confirmed_by and new.confirmed_at = old.confirmed_at) then
    raise exception 'payment_matches は有効な対応の取消（active → cancelled）だけ変更できます';
  end if;
  return new;
end;
$$;
create trigger payment_matches_guard before update or delete on public.payment_matches
  for each row execute function public.guard_payment_match_update();

-- 請求の版: 内容が変わるたびに1増やす
create function public.bump_receivable_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (new.partner_id, new.partner_name, new.issue_date, new.due_date, new.amount, new.open_amount)
     is distinct from (old.partner_id, old.partner_name, old.issue_date, old.due_date, old.amount, old.open_amount) then
    new.version := old.version + 1;
  else
    new.version := old.version;
  end if;
  return new;
end;
$$;
create trigger receivables_bump_version before update on public.receivables
  for each row execute function public.bump_receivable_version();

-- 指紋の入力を変える書込は、顧客単位のロックを取る（確定と順序を決めるため）。
-- 条件はトリガーの WHEN ではなく関数の中で判定する（WHEN の式はダンプ・復元で表記が変わり、復元の照合テストと合わなくなるため）
create function public.lock_customer_on_payment_input()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'customers' then
    -- 顧客の設定（手数料の許容幅・猶予日数）が変わるときだけ
    if (new.payment_fee_tolerance, new.payment_grace_days) is distinct from (old.payment_fee_tolerance, old.payment_grace_days) then
      perform public.lock_customer_for_payments(new.id);
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    perform public.lock_customer_for_payments(old.customer_id);
    return old;
  end if;
  if tg_table_name = 'wallets' then
    -- 口座の種類（銀行口座かどうかで判定の期間の入金が変わる）が変わるときだけ
    if new.kind is distinct from old.kind or new.customer_id is distinct from old.customer_id then
      perform public.lock_customer_for_payments(old.customer_id);
      perform public.lock_customer_for_payments(new.customer_id);
    end if;
    return new;
  end if;
  if tg_table_name = 'bank_transactions' and tg_op = 'UPDATE' then
    -- 明細の更新は、指紋に入る列か、重複の状態が変わるときだけ（承認などの状態の変更ではロックしない）
    if (new.txn_date, new.amount, new.direction, new.description, new.wallet_id)
         is not distinct from (old.txn_date, old.amount, old.direction, old.description, old.wallet_id)
       and (new.status in ('duplicate_suspected', 'duplicate')) is not distinct from (old.status in ('duplicate_suspected', 'duplicate')) then
      return new;
    end if;
  end if;
  perform public.lock_customer_for_payments(new.customer_id);
  return new;
end;
$$;
revoke all on function public.lock_customer_on_payment_input() from public, anon, authenticated;
create trigger bank_transactions_payment_lock before insert or update on public.bank_transactions
  for each row execute function public.lock_customer_on_payment_input();
create trigger receivables_payment_lock before insert or update or delete on public.receivables
  for each row execute function public.lock_customer_on_payment_input();
create trigger payer_aliases_payment_lock before insert on public.payer_aliases
  for each row execute function public.lock_customer_on_payment_input();
create trigger customers_payment_settings_lock before update on public.customers
  for each row execute function public.lock_customer_on_payment_input();
create trigger wallets_payment_kind_lock before update on public.wallets
  for each row execute function public.lock_customer_on_payment_input();

-- ---- 入力と指紋 ----

-- 請求の判定の期間に入る入金（銀行口座の入金で、重複の疑い・重複として除外したものを除く）
create function public.payment_window_deposits(p_receivable_id uuid)
returns table (id uuid, txn_date date, amount bigint, description text)
language sql
stable
security definer
set search_path = ''
as $$
  select t.id, t.txn_date, t.amount, t.description
  from public.receivables r
  join public.customers c on c.id = r.customer_id
  join public.bank_transactions t on t.customer_id = r.customer_id
  join public.wallets w on w.id = t.wallet_id and w.customer_id = t.customer_id
  where r.id = p_receivable_id
    and w.kind = 'bank_account'
    and t.direction = 'income'
    and t.status not in ('duplicate_suspected', 'duplicate')
    and t.txn_date between r.issue_date and coalesce(r.due_date, r.issue_date) + c.payment_grace_days
  order by t.id;
$$;
revoke all on function public.payment_window_deposits(uuid) from public, anon, authenticated;

-- 入力の指紋（設計書 11-2）。判定の記録と確定で同じ関数を使う。画面から送られた値は使わない
create function public.payment_match_fingerprint(p_receivable_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  with r as (select * from public.receivables where id = p_receivable_id),
  c as (select cu.* from public.customers cu join r on r.customer_id = cu.id),
  d as (select * from public.payment_window_deposits(p_receivable_id)),
  a as (
    select pa.id from public.payer_aliases pa join r on r.customer_id = pa.customer_id
    where pa.disables_alias_id is null
      and not exists (select 1 from public.payer_aliases x where x.disables_alias_id = pa.id)
  ),
  m as (
    select pm.id from public.payment_matches pm
    where pm.status = 'active'
      and (pm.receivable_id = p_receivable_id or pm.bank_transaction_id in (select id from d))
  ),
  -- 同じ顧客のほかの請求（判定は「同じ入金がほかの請求の候補にもなるか」を見るため、ほかの請求の追加・変更でも指紋を変える）。
  -- ほかの請求の有効な確定（判定は確定済みの請求を候補の競合から外すので、その確定・取消でも指紋を変える）
  o as (
    select ro.id, ro.version,
      (select pm.id from public.payment_matches pm where pm.receivable_id = ro.id and pm.status = 'active') as active_match
    from public.receivables ro join r on ro.customer_id = r.customer_id where ro.id <> r.id
  )
  select encode(sha256(convert_to(
    (select format('r|%s|%s|%s|%s|%s|%s|%s', r.id, r.version, r.open_amount, coalesce(r.due_date::text, ''),
                   coalesce(r.partner_id::text, ''), coalesce(r.partner_name, ''), r.issue_date) from r)
    || E'\n' || coalesce((select string_agg(format('d|%s|%s|%s|%s', d.id, d.txn_date, d.amount, d.description), E'\n' order by d.id) from d), '')
    || E'\n' || coalesce((select string_agg('a|' || a.id::text, E'\n' order by a.id) from a), '')
    || E'\n' || coalesce((select string_agg('m|' || m.id::text, E'\n' order by m.id) from m), '')
    || E'\n' || coalesce((select string_agg(format('o|%s|%s|%s', o.id, o.version, coalesce(o.active_match::text, '')), E'\n' order by o.id) from o), '')
    || E'\n' || (select format('s|%s|%s', c.payment_fee_tolerance, c.payment_grace_days) from c),
    'UTF8')), 'hex');
$$;
revoke all on function public.payment_match_fingerprint(uuid) from public, anon, authenticated;

-- 判定に使う入力を、1つのスナップショットでまとめて返す（サーバーの判定処理だけ）。
-- 請求ごとの指紋もこの時点の値で返し、記録のときに同じ指紋かを確かめる
create function public.load_payment_match_inputs(p_customer_id uuid)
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
      from public.receivables r where r.customer_id = p_customer_id and r.open_amount > 0), '[]'::jsonb),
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

-- 判定を記録する（サーバーの判定処理だけ）。ロックを取ってから指紋を計算し直し、読んだときと違う請求は記録しない（古い入力の判定）。
-- p_decisions: [{ "receivable_id", "verdict", "reason", "candidates", "matched_bank_transaction_id", "alias_ids", "fingerprint" }]
create function public.record_payment_match_decisions(p_customer_id uuid, p_run_id uuid, p_judged_on date, p_decisions jsonb)
returns table (recorded integer, stale integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_recorded integer := 0;
  v_stale integer := 0;
  d record;
  v_fp text;
begin
  if jsonb_typeof(p_decisions) <> 'array' then
    raise exception 'p_decisions must be an array';
  end if;
  perform public.lock_customer_for_payments(p_customer_id);
  for d in
    select * from jsonb_to_recordset(p_decisions) as x(
      receivable_id uuid, verdict text, reason text, candidates jsonb, matched_bank_transaction_id uuid, alias_ids uuid[], fingerprint text)
  loop
    if not exists (select 1 from public.receivables where id = d.receivable_id and customer_id = p_customer_id) then
      raise exception '請求が見つかりません';
    end if;
    v_fp := public.payment_match_fingerprint(d.receivable_id);
    if v_fp is distinct from d.fingerprint then
      v_stale := v_stale + 1;
      continue;
    end if;
    -- 「入金済（候補）」は、候補の中で名義が一致し金額が同じ入金を指していること
    if d.verdict = 'paid_candidate' and not exists (
      select 1 from jsonb_to_recordset(coalesce(d.candidates, '[]'::jsonb)) as cnd(bank_transaction_id uuid, name_match boolean, amount_diff bigint)
      where cnd.bank_transaction_id = d.matched_bank_transaction_id and cnd.name_match and cnd.amount_diff = 0
    ) then
      raise exception '入金済（候補）の判定の形が正しくありません';
    end if;
    insert into public.payment_match_decisions
      (customer_id, receivable_id, run_id, verdict, reason, candidates, matched_bank_transaction_id, alias_ids, fingerprint, judged_on)
    values
      (p_customer_id, d.receivable_id, p_run_id, d.verdict, d.reason, coalesce(d.candidates, '[]'::jsonb),
       d.matched_bank_transaction_id, coalesce(d.alias_ids, '{}'), v_fp, p_judged_on);
    v_recorded := v_recorded + 1;
  end loop;
  return query select v_recorded, v_stale;
end;
$$;
revoke all on function public.record_payment_match_decisions(uuid, uuid, date, jsonb) from public, anon, authenticated;
grant execute on function public.record_payment_match_decisions(uuid, uuid, date, jsonb) to service_role;

-- ---- 確定と取消（担当者の認証で呼ぶ） ----

-- 確定の条件に外れたときの例外コード（まとめての承認で、これだけを「確定しなかった請求」として返す）
-- PM001: 確定できない（理由は文言）

-- 1件の確定（関数の外からは confirm_payment_match / confirm_payment_matches_bulk だけを呼ぶ）
create function public.confirm_payment_match_inner(p_decision_id uuid, p_bank_transaction_id uuid, p_review_seconds integer, p_bulk boolean)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dec public.payment_match_decisions%rowtype;
  v_latest uuid;
  v_txn uuid;
  v_cand record;
  v_t record;
  v_match uuid;
  v_fp text;
begin
  select * into v_dec from public.payment_match_decisions where id = p_decision_id;
  if not found then
    raise exception '判定が見つかりません' using errcode = 'PM001';
  end if;
  if auth.uid() is null or not exists (select 1 from public.staff_members where user_id = auth.uid())
     or not public.can_access_customer(v_dec.customer_id) then
    raise exception '担当外の顧客の入金は確定できません' using errcode = 'insufficient_privilege';
  end if;
  perform public.lock_customer_for_payments(v_dec.customer_id);

  -- 1. 最新の判定で、入力が今も同じ
  select id into v_latest from public.payment_match_decisions
  where receivable_id = v_dec.receivable_id order by created_at desc, id desc limit 1;
  if v_latest is distinct from v_dec.id then
    raise exception 'この判定は古くなりました。画面を読み直してください' using errcode = 'PM001';
  end if;
  v_fp := public.payment_match_fingerprint(v_dec.receivable_id);
  if v_fp is distinct from v_dec.fingerprint then
    raise exception '判定の後に請求・入金・名義の対応表・設定が変わりました。画面を読み直してください' using errcode = 'PM001';
  end if;

  -- 使う入金。指定がなければ「入金済（候補）」の入金。指定があれば、判定の候補の中で名義が一致し金額が同じもの
  if p_bank_transaction_id is null then
    if v_dec.verdict <> 'paid_candidate' then
      raise exception '入金済（候補）ではない判定は、入金を選んで確定してください' using errcode = 'PM001';
    end if;
    v_txn := v_dec.matched_bank_transaction_id;
  else
    select * into v_cand from jsonb_to_recordset(v_dec.candidates) as cnd(bank_transaction_id uuid, name_match boolean, amount_diff bigint)
    where cnd.bank_transaction_id = p_bank_transaction_id;
    if not found then
      raise exception '選んだ入金は、この請求の候補にありません' using errcode = 'PM001';
    end if;
    if not v_cand.name_match or v_cand.amount_diff <> 0 then
      raise exception '選んだ入金は名義か金額が一致しないため、確定できません（確認必要）' using errcode = 'PM001';
    end if;
    v_txn := p_bank_transaction_id;
  end if;

  -- 4. 入金が同じ顧客の銀行口座の入金で、重複でない（指紋で守られているが、ここでも確かめる）
  select t.customer_id, t.direction, t.status, w.kind into v_t
  from public.bank_transactions t join public.wallets w on w.id = t.wallet_id and w.customer_id = t.customer_id
  where t.id = v_txn;
  if not found or v_t.customer_id <> v_dec.customer_id or v_t.direction <> 'income' or v_t.kind <> 'bank_account'
     or v_t.status in ('duplicate_suspected', 'duplicate') then
    raise exception 'この入金は確定に使えません' using errcode = 'PM001';
  end if;
  -- 2・3. 入金と請求がまだ使われていない（一意のインデックスが最後の守り）
  if exists (select 1 from public.payment_matches where status = 'active' and (bank_transaction_id = v_txn or receivable_id = v_dec.receivable_id)) then
    raise exception 'この請求か入金は、すでに確定に使われています' using errcode = 'PM001';
  end if;

  insert into public.payment_matches (customer_id, receivable_id, bank_transaction_id, decision_id, confirmed_by)
  values (v_dec.customer_id, v_dec.receivable_id, v_txn, v_dec.id, auth.uid())
  returning id into v_match;
  insert into public.payment_match_events (customer_id, match_id, kind, receivable_id, bank_transaction_id, decision_id, fingerprint, actor_id)
  values (v_dec.customer_id, v_match, 'confirm', v_dec.receivable_id, v_txn, v_dec.id, v_fp, auth.uid());
  insert into public.payment_match_reviews (customer_id, decision_id, action, bank_transaction_id, match_id, reviewer_id, review_seconds, bulk)
  values (v_dec.customer_id, v_dec.id, case when p_bank_transaction_id is null then 'confirm' else 'confirm_other' end,
          v_txn, v_match, auth.uid(), p_review_seconds, p_bulk);
  return v_match;
end;
$$;
revoke all on function public.confirm_payment_match_inner(uuid, uuid, integer, boolean) from public, anon, authenticated;

create function public.confirm_payment_match(p_decision_id uuid, p_bank_transaction_id uuid, p_review_seconds integer)
returns uuid
language sql
security definer
set search_path = ''
as $$
  select public.confirm_payment_match_inner(p_decision_id, p_bank_transaction_id, p_review_seconds, false);
$$;

-- まとめての承認。「入金済（候補）」だけ。条件に外れた請求（PM001）は確定せずに理由を返し、ほかは確定する。
-- それ以外のエラー（DB の失敗）は全体を取り消す
create function public.confirm_payment_matches_bulk(p_decision_ids uuid[], p_review_seconds integer)
returns table (decision_id uuid, match_id uuid, error text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_match uuid;
begin
  if p_decision_ids is null or cardinality(p_decision_ids) = 0 or cardinality(p_decision_ids) > 500 then
    raise exception 'まとめて承認する判定を1〜500件で指定してください';
  end if;
  foreach v_id in array p_decision_ids loop
    begin
      if not exists (select 1 from public.payment_match_decisions where id = v_id and verdict = 'paid_candidate') then
        raise exception 'まとめて承認できるのは入金済（候補）だけです' using errcode = 'PM001';
      end if;
      v_match := public.confirm_payment_match_inner(v_id, null, p_review_seconds, true);
      decision_id := v_id; match_id := v_match; error := null;
      return next;
    exception when sqlstate 'PM001' then
      decision_id := v_id; match_id := null; error := sqlerrm;
      return next;
    end;
  end loop;
end;
$$;

-- 取消（管理者だけ。Ken確認待ち）
create function public.cancel_payment_match(p_match_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_m public.payment_matches%rowtype;
  v_customer uuid;
begin
  if not public.is_admin() then
    raise exception '確定の取消は管理者だけが行えます' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(btrim(p_reason), '') = '' then
    raise exception '取消の理由を入力してください';
  end if;
  select customer_id into v_customer from public.payment_matches where id = p_match_id;
  if not found then
    raise exception '確定した対応が見つかりません';
  end if;
  perform public.lock_customer_for_payments(v_customer);
  select * into v_m from public.payment_matches where id = p_match_id for update;
  if v_m.status <> 'active' then
    raise exception 'この対応はすでに取り消されています';
  end if;
  update public.payment_matches set status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid() where id = p_match_id;
  insert into public.payment_match_events (customer_id, match_id, kind, receivable_id, bank_transaction_id, decision_id, actor_id, reason)
  values (v_m.customer_id, v_m.id, 'cancel', v_m.receivable_id, v_m.bank_transaction_id, v_m.decision_id, auth.uid(), p_reason);
  insert into public.payment_match_reviews (customer_id, decision_id, action, bank_transaction_id, match_id, reason, reviewer_id)
  values (v_m.customer_id, v_m.decision_id, 'cancel', v_m.bank_transaction_id, v_m.id, p_reason, auth.uid());
end;
$$;

-- 名義の対応表の追加・無効化（担当者・管理者。担当顧客だけ）
create function public.add_payer_alias(p_customer_id uuid, p_payer_key text, p_partner_id bigint)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if auth.uid() is null or not exists (select 1 from public.staff_members where user_id = auth.uid())
     or not public.can_access_customer(p_customer_id) then
    raise exception '担当外の顧客の名義は登録できません' using errcode = 'insufficient_privilege';
  end if;
  insert into public.payer_aliases (customer_id, payer_key, partner_id, created_by)
  values (p_customer_id, p_payer_key, p_partner_id, auth.uid()) returning id into v_id;
  return v_id;
end;
$$;

create function public.disable_payer_alias(p_alias_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_customer uuid;
  v_id uuid;
begin
  select customer_id into v_customer from public.payer_aliases where id = p_alias_id and disables_alias_id is null;
  if not found then
    raise exception '名義の対応が見つかりません';
  end if;
  if auth.uid() is null or not exists (select 1 from public.staff_members where user_id = auth.uid())
     or not public.can_access_customer(v_customer) then
    raise exception '担当外の顧客の名義は変更できません' using errcode = 'insufficient_privilege';
  end if;
  insert into public.payer_aliases (customer_id, disables_alias_id, created_by)
  values (v_customer, p_alias_id, auth.uid()) returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.confirm_payment_match(uuid, uuid, integer) from public, anon;
revoke all on function public.confirm_payment_matches_bulk(uuid[], integer) from public, anon;
revoke all on function public.cancel_payment_match(uuid, text) from public, anon;
revoke all on function public.add_payer_alias(uuid, text, bigint) from public, anon;
revoke all on function public.disable_payer_alias(uuid) from public, anon;
grant execute on function public.confirm_payment_match(uuid, uuid, integer) to authenticated;
grant execute on function public.confirm_payment_matches_bulk(uuid[], integer) to authenticated;
grant execute on function public.cancel_payment_match(uuid, text) to authenticated;
grant execute on function public.add_payer_alias(uuid, text, bigint) to authenticated;
grant execute on function public.disable_payer_alias(uuid) to authenticated;

-- ---- RLS と権限 ----
alter table public.receivables enable row level security;
alter table public.payer_aliases enable row level security;
alter table public.payment_match_decisions enable row level security;
alter table public.payment_matches enable row level security;
alter table public.payment_match_events enable row level security;
alter table public.payment_match_reviews enable row level security;

revoke all on public.receivables, public.payer_aliases, public.payment_match_decisions, public.payment_matches,
  public.payment_match_events, public.payment_match_reviews from public, anon, authenticated, service_role;
grant select on public.receivables, public.payer_aliases, public.payment_match_decisions, public.payment_matches,
  public.payment_match_events, public.payment_match_reviews to authenticated, service_role;
-- 請求の写しはサーバーの同期だけが書く（同期は次の区切り）
grant insert, update on public.receivables to service_role;

create policy receivables_select on public.receivables for select to authenticated using (public.can_access_customer(customer_id));
create policy payer_aliases_select on public.payer_aliases for select to authenticated using (public.can_access_customer(customer_id));
create policy payment_match_decisions_select on public.payment_match_decisions for select to authenticated using (public.can_access_customer(customer_id));
create policy payment_matches_select on public.payment_matches for select to authenticated using (public.can_access_customer(customer_id));
create policy payment_match_events_select on public.payment_match_events for select to authenticated using (public.can_access_customer(customer_id));
create policy payment_match_reviews_select on public.payment_match_reviews for select to authenticated using (public.can_access_customer(customer_id));
