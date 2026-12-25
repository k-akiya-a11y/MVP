import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyShim, createDisposableDatabase, noop, openClient, validateBaseUrl, type DisposableDatabase } from "./disposable-db";
import { ADMIN_ID, CUSTOMER_A, CUSTOMER_B, STAFF_ID, WALLET_A, WALLET_A_CARD } from "./helpers";

/**
 * supabase/migrations/20261225000100_payment_matching.sql（⑤ 入金確認）のテスト。設計書 11-2 の受入条件 7 (a)〜(k)。
 * このファイル専用の使い捨て DB を作り、土台・マイグレーション・seed を適用する。確定・取消は追記専用の履歴を残すため、
 * テストごとに別の請求・入金を作って commit する（DB ごと最後に捨てる）。データはすべて架空。
 */

const DB_PREFIX = "mvp_payment_test_";
let disposable: DisposableDatabase | undefined;
let db: Client;

const connect = (label: string) => {
  if (!disposable) throw new Error("the disposable database is not ready");
  return openClient(disposable.url, label);
};

beforeAll(async () => {
  disposable = await createDisposableDatabase(validateBaseUrl(), DB_PREFIX);
  db = await connect("payment-matching-test");
  await applyShim(db, readFileSync(join(process.cwd(), "tests/db/supabase-shim.sql"), "utf8"));
  for (const dir of ["supabase/migrations", "supabase/seed"]) {
    for (const name of readdirSync(join(process.cwd(), dir)).filter((n) => n.endsWith(".sql")).sort()) {
      await db.query(readFileSync(join(process.cwd(), dir, name), "utf8"));
    }
  }
}, 120_000);

afterAll(async () => {
  await db?.end().catch(noop);
  await disposable?.drop();
});

let seq = 0;
/** 架空の入金を1件作る（postgres の権限で直接。commit 済み） */
async function deposit(c: Client, opts: { amount?: number; description?: string; date?: string; customer?: string; wallet?: string } = {}) {
  const customer = opts.customer ?? CUSTOMER_A;
  const wallet = opts.wallet ?? WALLET_A;
  const imp = await c.query<{ id: string }>(
    `insert into public.statement_imports (customer_id, wallet_id, source, row_count, inserted_count) values ($1, $2, 'csv', 1, 1) returning id`,
    [customer, wallet],
  );
  const t = await c.query<{ id: string }>(
    `insert into public.bank_transactions (customer_id, wallet_id, import_id, txn_date, amount, direction, description, dedupe_key)
     values ($1, $2, $3, $4, $5, 'income', $6, $7) returning id`,
    [customer, wallet, imp.rows[0]!.id, opts.date ?? "2026-12-28", opts.amount ?? 220000, opts.description ?? "ﾌﾘｺﾐ ｹﾝｼｮｳｺｷﾔｸ(ｶ", `pm-test-${randomUUID()}`],
  );
  return t.rows[0]!.id;
}

/** 架空の請求を1件作る */
async function receivable(c: Client, opts: { amount?: number; customer?: string; issue?: string; due?: string } = {}) {
  seq++;
  const r = await c.query<{ id: string }>(
    `insert into public.receivables (customer_id, source, source_id, partner_id, partner_name, issue_date, due_date, amount, open_amount)
     values ($1, 'freee_deal', $2, 313, 'ケンショウコキャク株式会社', $4, $5, $3, $3) returning id`,
    [opts.customer ?? CUSTOMER_A, 880000 + seq + Math.floor(Math.random() * 1e6), opts.amount ?? 220000, opts.issue ?? "2026-11-30", opts.due ?? "2026-12-31"],
  );
  return r.rows[0]!.id;
}

/** サーバーの判定処理と同じく、入力を読んでその指紋で判定を記録する（service_role）。記録された判定の ID を返す */
async function decide(
  c: Client,
  recvId: string,
  verdict: string,
  matched: string | null,
  candidates: { bank_transaction_id: string; amount: number; name_match: boolean; amount_diff: number }[],
  customer = CUSTOMER_A,
) {
  await c.query("set role service_role");
  try {
    const inputs = await c.query<{ j: { receivables: { id: string; fingerprint: string }[] } }>(
      "select public.load_payment_match_inputs($1) as j",
      [customer],
    );
    const fp = inputs.rows[0]!.j.receivables.find((r) => r.id === recvId)!.fingerprint;
    const r = await c.query<{ recorded: number; stale: number }>("select * from public.record_payment_match_decisions($1, $2, '2027-01-05', $3::jsonb)", [
      customer,
      randomUUID(),
      JSON.stringify([{ receivable_id: recvId, verdict, reason: "テスト", candidates, matched_bank_transaction_id: matched, alias_ids: [], fingerprint: fp }]),
    ]);
    expect(r.rows[0]).toEqual({ recorded: 1, stale: 0 });
  } finally {
    await c.query("reset role");
  }
  const d = await c.query<{ id: string }>("select id from public.payment_match_decisions where receivable_id = $1 order by created_at desc, id desc limit 1", [recvId]);
  return d.rows[0]!.id;
}
const exact = (id: string, amount = 220000) => ({ bank_transaction_id: id, amount, name_match: true, amount_diff: 0 });

/** 担当者・管理者として1文を実行する（トランザクションは呼出し側で持たない＝その文だけで commit） */
async function as<T extends Record<string, unknown>>(c: Client, userId: string, sql: string, params: unknown[] = []) {
  await c.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await c.query("set role authenticated");
  try {
    return await c.query<T>(sql, params);
  } finally {
    await c.query("reset role");
  }
}
async function asError(c: Client, userId: string, sql: string, params: unknown[] = []) {
  try {
    await as(c, userId, sql, params);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error(`expected to fail: ${sql}`);
}
const confirm = (c: Client, user: string, dec: string, txn: string | null = null) =>
  as<{ id: string }>(c, user, "select public.confirm_payment_match($1, $2, 3) as id", [dec, txn]);
const activeMatches = async (recvId: string) =>
  Number((await db.query("select count(*) as n from public.payment_matches where receivable_id = $1 and status = 'active'", [recvId])).rows[0].n);

describe("確定（1件）", () => {
  it("入金済（候補）を確定すると、対応・履歴・確認のログが1件ずつできる", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    const m = (await confirm(db, STAFF_ID, dec)).rows[0]!.id;
    expect(await activeMatches(r)).toBe(1);
    const ev = await db.query("select kind from public.payment_match_events where match_id = $1", [m]);
    expect(ev.rows).toEqual([{ kind: "confirm" }]);
    const rv = await db.query("select action, reviewer_id from public.payment_match_reviews where match_id = $1", [m]);
    expect(rv.rows).toEqual([{ action: "confirm", reviewer_id: STAFF_ID }]);
  });

  it("(a) 同じ入金を2つの請求に確定すると、2件目を拒否する", async () => {
    const d = await deposit(db);
    const r1 = await receivable(db);
    const r2 = await receivable(db);
    const dec1 = await decide(db, r1, "paid_candidate", d, [exact(d)]);
    const dec2 = await decide(db, r2, "paid_candidate", d, [exact(d)]);
    await confirm(db, STAFF_ID, dec1);
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, null, 1)", [dec2])).toMatch(/変わりました|すでに確定/);
    expect(await activeMatches(r2)).toBe(0);
  });

  it("(b) 最新でない判定での確定を拒否する", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const old = await decide(db, r, "paid_candidate", d, [exact(d)]);
    await decide(db, r, "paid_candidate", d, [exact(d)]);
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, null, 1)", [old])).toContain("古くなりました");
  });

  it("(c) 別の入金を選ぶ確定は、判定の候補で名義と金額が合うものだけ。候補にない・名義が合わない・重複の疑い・他顧客の入金を拒否", async () => {
    const good = await deposit(db);
    const nameless = await deposit(db, { description: "ﾍﾞﾂﾉﾋﾄ" });
    const other = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "needs_review", null, [exact(good), { bank_transaction_id: nameless, amount: 220000, name_match: false, amount_diff: 0 }]);
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, $2, 1)", [dec, other])).toContain("候補にありません");
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, $2, 1)", [dec, nameless])).toContain("確認必要");
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, null, 1)", [dec])).toContain("入金を選んで");
    // カードの入金は判定の期間の入金ではない（指紋は変わらず、候補にもない）
    const cardDep = await deposit(db, { wallet: WALLET_A_CARD });
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, $2, 1)", [dec, cardDep])).toContain("候補にありません");
    // 重複の疑いにされた入金は、指紋が変わるので確定できない
    await db.query("update public.bank_transactions set status = 'duplicate_suspected', duplicate_of_id = $2 where id = $1", [good, other]);
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, $2, 1)", [dec, good])).toContain("変わりました");
    expect(await activeMatches(r)).toBe(0);
  });

  it("(f) 担当外の顧客の請求は確定できない", async () => {
    const wb = await db.query<{ id: string }>(
      "insert into public.wallets (customer_id, kind, name) values ($1, 'bank_account', $2) returning id",
      [CUSTOMER_B, `架空銀行B-${randomUUID().slice(0, 8)}`],
    );
    const d = await deposit(db, { customer: CUSTOMER_B, wallet: wb.rows[0]!.id });
    const r = await receivable(db, { customer: CUSTOMER_B });
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)], CUSTOMER_B);
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, null, 1)", [dec])).toMatch(/担当外/);
    // 担当者からは判定も見えない
    const seen = await as(db, STAFF_ID, "select id from public.payment_match_decisions where id = $1", [dec]);
    expect(seen.rowCount).toBe(0);
  });

  it("(h) 判定の後に、期間内の新しい入金・請求の変更・名義の対応表の追加・許容幅の変更があれば確定を拒否する", async () => {
    const cases: ((r: string) => Promise<unknown>)[] = [
      () => deposit(db, { amount: 1000, description: "ﾍﾞﾂﾉﾋﾄ" }),
      (r) => db.query("update public.receivables set open_amount = open_amount - 1 where id = $1", [r]),
      () => as(db, STAFF_ID, "select public.add_payer_alias($1, $2, 313)", [CUSTOMER_A, `テスト${randomUUID().slice(0, 6)}`]),
      () => db.query("update public.customers set payment_fee_tolerance = payment_fee_tolerance + 1 where id = $1", [CUSTOMER_A]),
      // 同じ入金に当たりうる別の請求の追加・変更（判定は「ほかの請求の候補にもなるか」を見るので、古い入金済（候補）を確定させない）
      () => receivable(db),
      async () => {
        const other = await db.query<{ id: string }>("select id from public.receivables where customer_id = $1 order by synced_at limit 1", [CUSTOMER_A]);
        await db.query("update public.receivables set partner_name = partner_name || ' ' where id = $1", [other.rows[0]!.id]);
      },
    ];
    for (const change of cases) {
      const d = await deposit(db);
      const r = await receivable(db);
      const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
      await change(r);
      expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, null, 1)", [dec])).toContain("変わりました");
    }
  });
});

describe("ほかの請求の確定の状態", () => {
  it("(h) 期間外の入金で確定済みだったほかの請求の確定が取り消されたら、再判定前の古い入金済（候補）は確定できない", async () => {
    // ほかの請求: 対象の請求の期間外（2027年3月）の入金で確定済み
    const far = await deposit(db, { date: "2027-03-01" });
    const other = await receivable(db, { issue: "2027-02-15", due: "2027-02-28" });
    const otherDec = await decide(db, other, "paid_candidate", far, [exact(far)]);
    const otherMatch = (await confirm(db, STAFF_ID, otherDec)).rows[0]!.id;
    // 対象の請求の判定（ほかの請求は確定済みなので、候補の競合に入らない前提で入金済（候補））
    const d = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    // ほかの請求の確定を取り消すと、ほかの請求が候補の競合に戻りうるので、古い判定は確定させない
    await as(db, ADMIN_ID, "select public.cancel_payment_match($1, '誤り')", [otherMatch]);
    expect(await asError(db, STAFF_ID, "select public.confirm_payment_match($1, null, 1)", [dec])).toContain("変わりました");
    expect(await activeMatches(r)).toBe(0);
  });
});

describe("まとめての承認", () => {
  it("(e) 入金済（候補）以外・条件に外れたものは確定せず理由を返し、ほかは確定する", async () => {
    const d1 = await deposit(db);
    const d2 = await deposit(db);
    const r1 = await receivable(db);
    const r2 = await receivable(db);
    const r3 = await receivable(db);
    const ok = await decide(db, r1, "paid_candidate", d1, [exact(d1)]);
    const stale = await decide(db, r2, "paid_candidate", d2, [exact(d2)]);
    await decide(db, r2, "paid_candidate", d2, [exact(d2)]); // stale を古くする
    const notPaid = await decide(db, r3, "unpaid", null, []);
    const res = await as<{ decision_id: string; match_id: string | null; error: string | null }>(
      db,
      ADMIN_ID,
      "select * from public.confirm_payment_matches_bulk($1::uuid[], 2)",
      [[ok, stale, notPaid]],
    );
    const by = new Map(res.rows.map((x) => [x.decision_id, x]));
    expect(by.get(ok)!.match_id).not.toBeNull();
    expect(by.get(stale)!.error).toContain("古くなりました");
    expect(by.get(notPaid)!.error).toContain("入金済（候補）だけ");
    expect(await activeMatches(r1)).toBe(1);
    expect(await activeMatches(r2)).toBe(0);
  });

  it("(e) 途中で DB の失敗（担当外など、確定の条件以外）が起きたら全体を取り消す", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const ok = await decide(db, r, "paid_candidate", d, [exact(d)]);
    const wb = await db.query<{ id: string }>(
      "insert into public.wallets (customer_id, kind, name) values ($1, 'bank_account', $2) returning id",
      [CUSTOMER_B, `架空銀行B-${randomUUID().slice(0, 8)}`],
    );
    const db2 = await deposit(db, { customer: CUSTOMER_B, wallet: wb.rows[0]!.id });
    const rb = await receivable(db, { customer: CUSTOMER_B });
    const foreign = await decide(db, rb, "paid_candidate", db2, [exact(db2)], CUSTOMER_B);
    expect(await asError(db, STAFF_ID, "select * from public.confirm_payment_matches_bulk($1::uuid[], 2)", [[ok, foreign]])).toMatch(/担当外/);
    expect(await activeMatches(r)).toBe(0);
  });
});

describe("取消と追記専用", () => {
  it("(i) 取消は管理者だけ。取り消すと同じ請求・入金でもう一度確定でき、二重の取消は拒否する", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    const m = (await confirm(db, STAFF_ID, dec)).rows[0]!.id;
    expect(await asError(db, STAFF_ID, "select public.cancel_payment_match($1, '誤り')", [m])).toContain("管理者だけ");
    await as(db, ADMIN_ID, "select public.cancel_payment_match($1, '誤り')", [m]);
    expect(await asError(db, ADMIN_ID, "select public.cancel_payment_match($1, '誤り')", [m])).toContain("すでに取り消されています");
    await confirm(db, STAFF_ID, dec);
    expect(await activeMatches(r)).toBe(1);
    const all = await db.query("select status from public.payment_matches where receivable_id = $1 order by confirmed_at", [r]);
    expect(all.rows.map((x) => x.status)).toEqual(["cancelled", "active"]);
    const ev = await db.query("select kind from public.payment_match_events where receivable_id = $1 order by created_at, kind desc", [r]);
    expect(ev.rows.map((x) => x.kind)).toEqual(["confirm", "cancel", "confirm"]);
  });

  it("(g) ログ・履歴は更新・削除できず、確定した対応は active → cancelled 以外の更新と削除を拒否する（service_role・postgres でも）", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    const m = (await confirm(db, STAFF_ID, dec)).rows[0]!.id;
    for (const sql of [
      "update public.payment_match_decisions set reason = 'x' where id = $1",
      "delete from public.payment_match_decisions where id = $1",
    ]) {
      await expect(db.query(sql, [dec])).rejects.toThrow(/append-only/);
    }
    for (const sql of ["update public.payment_match_reviews set reason = 'x' where match_id = $1", "delete from public.payment_match_events where match_id = $1"]) {
      await expect(db.query(sql, [m])).rejects.toThrow(/append-only/);
    }
    await expect(db.query("update public.payment_matches set receivable_id = $2 where id = $1", [m, await receivable(db)])).rejects.toThrow(/取消/);
    await expect(db.query("delete from public.payment_matches where id = $1", [m])).rejects.toThrow(/削除できません/);
    // 担当者は表に直接書けない
    expect(await asError(db, ADMIN_ID, "update public.payment_matches set status = 'cancelled' where id = $1", [m])).toMatch(/permission denied/);
    expect(await asError(db, ADMIN_ID, "insert into public.payment_match_decisions (customer_id) values ($1)", [CUSTOMER_A])).toMatch(/permission denied/);
  });
});

// ---- 2つの接続 ----

/** 後のセッションが先のセッションのロックを待っていることを観測する（sleep に頼らない） */
async function waitUntilBlocked(monitor: Client, blocked: Client, blocker: Client) {
  const pid = (c: Client) => (c as unknown as { processID: number }).processID;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await monitor.query<{ wait_event_type: string | null; blockers: number[] }>(
      "select wait_event_type, pg_blocking_pids(pid) as blockers from pg_stat_activity where pid = $1",
      [pid(blocked)],
    );
    const row = res.rows[0];
    if (row && row.wait_event_type === "Lock" && row.blockers.includes(pid(blocker))) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("後のセッションが先のセッションを待つ状態を観測できなかった");
}
async function session(label: string, userId?: string) {
  const c = await connect(label);
  if (userId) {
    await c.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  }
  return c;
}
const settle = <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e: e instanceof Error ? e.message : String(e) }));

describe("2つの接続", () => {
  it("(d) 同じ請求・同じ入金を同時に確定しても、確定は1件だけ", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    const s1 = await session("pm-d1", STAFF_ID);
    const s2 = await session("pm-d2", ADMIN_ID);
    try {
      await s1.query("begin");
      await s1.query("set local role authenticated");
      await s1.query("select public.confirm_payment_match($1, null, 1)", [dec]);
      await s2.query("set role authenticated");
      const second = settle(s2.query("select public.confirm_payment_match($1, null, 1)", [dec]));
      await waitUntilBlocked(db, s2, s1);
      await s1.query("commit");
      const res = await second;
      expect(res.ok).toBe(false);
      expect(await activeMatches(r)).toBe(1);
      const rv = await db.query("select count(*) as n from public.payment_match_reviews where decision_id = $1", [dec]);
      expect(Number(rv.rows[0].n)).toBe(1);
    } finally {
      await s1.end().catch(noop);
      await s2.end().catch(noop);
    }
  });

  it("(k) 確定が指紋を照合した直後（未 commit）に入金の取込が来ると、取込は確定の commit を待つ", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    const s1 = await session("pm-k1", STAFF_ID);
    const s2 = await session("pm-k2");
    try {
      await s1.query("begin");
      await s1.query("set local role authenticated");
      await s1.query("select public.confirm_payment_match($1, null, 1)", [dec]);
      const ins = settle(deposit(s2, { amount: 1000, description: "ﾍﾞﾂﾉﾋﾄ" }));
      await waitUntilBlocked(db, s2, s1);
      await s1.query("commit");
      expect((await ins).ok).toBe(true);
      expect(await activeMatches(r)).toBe(1);
    } finally {
      await s1.end().catch(noop);
      await s2.end().catch(noop);
    }
  });

  it("(k) 入金の取込・名義の追加・請求の同期が先に（未 commit で）ロックを持てば、確定は待ち、その後に指紋の違いで拒否される", async () => {
    const changes: ((c: Client, r: string) => Promise<unknown>)[] = [
      (c) => deposit(c, { amount: 1000, description: "ﾍﾞﾂﾉﾋﾄ" }),
      async (c) => {
        await c.query("select set_config('request.jwt.claim.sub', $1, true)", [STAFF_ID]);
        await c.query("set local role authenticated");
        return c.query("select public.add_payer_alias($1, $2, 313)", [CUSTOMER_A, `テスト${randomUUID().slice(0, 6)}`]);
      },
      (c, r) => c.query("update public.receivables set due_date = due_date + 1 where id = $1", [r]),
    ];
    for (const change of changes) {
      const d = await deposit(db);
      const r = await receivable(db);
      const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
      const s1 = await session("pm-k3", STAFF_ID);
      const s2 = await session("pm-k4");
      try {
        await s2.query("begin");
        await change(s2, r);
        await s1.query("set role authenticated");
        const conf = settle(s1.query("select public.confirm_payment_match($1, null, 1)", [dec]));
        await waitUntilBlocked(db, s1, s2);
        await s2.query("commit");
        const res = await conf;
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.e).toContain("変わりました");
        expect(await activeMatches(r)).toBe(0);
      } finally {
        await s1.end().catch(noop);
        await s2.end().catch(noop);
      }
    }
  });

  it("(k) 口座の種類の変更が先に（未 commit で）ロックを持てば、確定は待ち、その後に指紋の違いで拒否される。逆順では変更が確定を待つ", async () => {
    const wallet = (await db.query<{ id: string }>(
      "insert into public.wallets (customer_id, kind, name) values ($1, 'bank_account', $2) returning id",
      [CUSTOMER_A, `架空銀行K-${randomUUID().slice(0, 8)}`],
    )).rows[0]!.id;
    const d = await deposit(db, { wallet });
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    // 変更が先
    let s1 = await session("pm-w1", STAFF_ID);
    let s2 = await session("pm-w2");
    try {
      await s2.query("begin");
      await s2.query("update public.wallets set kind = 'wallet' where id = $1", [wallet]);
      await s1.query("set role authenticated");
      const conf = settle(s1.query("select public.confirm_payment_match($1, null, 1)", [dec]));
      await waitUntilBlocked(db, s1, s2);
      await s2.query("commit");
      const res = await conf;
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.e).toContain("変わりました");
    } finally {
      await s1.end().catch(noop);
      await s2.end().catch(noop);
    }
    // 確定が先（種類を戻して判定し直す）
    await db.query("update public.wallets set kind = 'bank_account' where id = $1", [wallet]);
    const dec2 = await decide(db, r, "paid_candidate", d, [exact(d)]);
    s1 = await session("pm-w3", STAFF_ID);
    s2 = await session("pm-w4");
    try {
      await s1.query("begin");
      await s1.query("set local role authenticated");
      await s1.query("select public.confirm_payment_match($1, null, 1)", [dec2]);
      const upd = settle(s2.query("update public.wallets set kind = 'wallet' where id = $1", [wallet]));
      await waitUntilBlocked(db, s2, s1);
      await s1.query("commit");
      expect((await upd).ok).toBe(true);
      expect(await activeMatches(r)).toBe(1);
    } finally {
      await s1.end().catch(noop);
      await s2.end().catch(noop);
    }
  });

  it("(j) 同じ対応を同時に取り消しても、取消の記録は1件だけ", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    const m = (await confirm(db, STAFF_ID, dec)).rows[0]!.id;
    const s1 = await session("pm-j1", ADMIN_ID);
    const s2 = await session("pm-j2", ADMIN_ID);
    try {
      await s1.query("begin");
      await s1.query("set local role authenticated");
      await s1.query("select public.cancel_payment_match($1, '誤り')", [m]);
      await s2.query("set role authenticated");
      const second = settle(s2.query("select public.cancel_payment_match($1, '誤り')", [m]));
      await waitUntilBlocked(db, s2, s1);
      await s1.query("commit");
      const res = await second;
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.e).toContain("すでに取り消されています");
      const ev = await db.query("select count(*) as n from public.payment_match_events where match_id = $1 and kind = 'cancel'", [m]);
      expect(Number(ev.rows[0].n)).toBe(1);
    } finally {
      await s1.end().catch(noop);
      await s2.end().catch(noop);
    }
  });

  it("(i) 取消と、同じ請求・入金を使う新しい確定を同時に行っても、有効な対応は重ならない", async () => {
    const d = await deposit(db);
    const r = await receivable(db);
    const dec = await decide(db, r, "paid_candidate", d, [exact(d)]);
    const m = (await confirm(db, STAFF_ID, dec)).rows[0]!.id;
    const s1 = await session("pm-i1", ADMIN_ID);
    const s2 = await session("pm-i2", STAFF_ID);
    try {
      await s1.query("begin");
      await s1.query("set local role authenticated");
      await s1.query("select public.cancel_payment_match($1, '誤り')", [m]);
      await s2.query("set role authenticated");
      const reconfirm = settle(s2.query("select public.confirm_payment_match($1, null, 1)", [dec]));
      await waitUntilBlocked(db, s2, s1);
      await s1.query("commit");
      await reconfirm;
      expect(await activeMatches(r)).toBeLessThanOrEqual(1);
    } finally {
      await s1.end().catch(noop);
      await s2.end().catch(noop);
    }
  });
});
