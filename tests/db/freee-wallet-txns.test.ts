import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { ADMIN_ID, CUSTOMER_A, STAFF_ID, WALLET_A, connect, expectQueryError } from "./helpers";

// supabase/migrations/20261130000100_freee_wallet_txns.sql。データはすべて架空（seed の口座「サンプル銀行 本店 普通」は freee の口座 5001）
let client: Client;
beforeAll(async () => {
  client = await connect();
});
afterAll(async () => {
  await client.end();
});

const as = async (role: "service_role" | "postgres") => {
  await client.query(role === "postgres" ? "reset role" : "set local role service_role");
};
const asUser = async (userId: string) => {
  await client.query("reset role");
  await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
  await client.query("set local role authenticated");
};

/** 1つのトランザクションの中で、接続 → 口座の写し → 管理者が取込をオン、までを用意する（最後に rollback） */
async function withFreeeWallet(fn: () => Promise<void>) {
  await client.query("begin");
  try {
    await as("service_role");
    await client.query("select public.save_freee_connection($1, 900001, 'fake-a', 'fake-r', now() + interval '6 hours', $2)", [
      CUSTOMER_A,
      ADMIN_ID,
    ]);
    await client.query(`select public.save_freee_walletables($1, '[{"id": 5001, "name": "架空銀行", "type": "bank_account"}]'::jsonb)`, [
      CUSTOMER_A,
    ]);
    await asUser(ADMIN_ID);
    await client.query("select public.set_wallet_freee_sync($1, 5001, true)", [WALLET_A]);
    await fn();
  } finally {
    await client.query("rollback");
  }
}

const row = (id: number, over: Record<string, unknown> = {}) => ({
  freee_wallet_txn_id: id,
  txn_date: "2026-11-02",
  amount: 9020,
  direction: "expense",
  description: "ｹﾝｼｮｳﾂｳｼﾝ(ｶ",
  balance: 2803030,
  ...over,
});
const importRows = (rows: unknown[], until = "2026-11-30", walletableId = 5001) =>
  client.query("select * from public.import_freee_wallet_txns($1, $2, $3, $4::jsonb, $5)", [
    CUSTOMER_A,
    WALLET_A,
    walletableId,
    JSON.stringify(rows),
    until,
  ]);

describe("freee からの取込の設定（管理者だけ）", () => {
  it("担当者は set_wallet_freee_sync も、表の直接の更新でも、取込をオンにできない", async () => {
    await client.query("begin");
    try {
      await asUser(STAFF_ID);
      expect(await expectQueryError(client, "select public.set_wallet_freee_sync($1, 5001, true)", [WALLET_A])).toContain("管理者だけ");
      expect(await expectQueryError(client, "update public.wallets set freee_sync_enabled = true where id = $1", [WALLET_A])).toContain(
        "管理者だけ",
      );
    } finally {
      await client.query("rollback");
    }
  });

  it("オンの口座は、対応付けた freee の口座・種類を表の直接の更新で変えられない", async () => {
    await withFreeeWallet(async () => {
      await asUser(STAFF_ID);
      expect(await expectQueryError(client, "update public.wallets set freee_walletable_id = 9999 where id = $1", [WALLET_A])).toContain(
        "管理者だけ",
      );
    });
  });

  it("写しにない freee の口座・種類の違う口座ではオンにできない", async () => {
    await withFreeeWallet(async () => {
      await asUser(ADMIN_ID);
      expect(await expectQueryError(client, "select public.set_wallet_freee_sync($1, 9999, true)", [WALLET_A])).toContain(
        "freee の口座が見つかりません",
      );
      await as("postgres");
      await client.query(
        `update public.freee_sync_state set walletables = '[{"id": 5001, "name": "架空カード", "type": "credit_card"}]'::jsonb where customer_id = $1`,
        [CUSTOMER_A],
      );
      await asUser(ADMIN_ID);
      expect(await expectQueryError(client, "select public.set_wallet_freee_sync($1, 5001, true)", [WALLET_A])).toContain("種類");
    });
  });

  it("オンの口座には CSV を取り込めない（取込記録の挿入で止まる）", async () => {
    await withFreeeWallet(async () => {
      await asUser(STAFF_ID);
      const message = await expectQueryError(
        client,
        `select * from public.import_bank_statement($1, $2, 'csv', 'a.csv', 'bank_generic',
           '[{"txn_date":"2026-11-02","amount":1,"direction":"expense","description":"x","balance":1,"dedupe_key":"k1"}]'::jsonb, 1, '[]'::jsonb)`,
        [CUSTOMER_A, WALLET_A],
      );
      expect(message).toContain("CSV は取り込めません");
    });
  });
});

describe("freee の口座明細の取込", () => {
  it("新しい明細は「未判定」で登録し、件数・金額を取込記録で照合できる。同じ freee の明細は読み飛ばす", async () => {
    await withFreeeWallet(async () => {
      await as("service_role");
      const first = await importRows([row(1), row(2, { amount: 5500, description: "ｸﾗｳﾄﾞﾃｽﾄ(ｶ" })]);
      expect(first.rows[0]).toMatchObject({ inserted_count: 2, skipped_duplicate_count: 0, suspected_duplicate_count: 0 });
      const again = await importRows([row(1), row(3, { amount: 110, description: "ATM ﾃｽｳﾘﾖｳ" })]);
      expect(again.rows[0]).toMatchObject({ inserted_count: 1, skipped_duplicate_count: 1, suspected_duplicate_count: 0 });

      await as("postgres");
      const txns = await client.query(
        "select freee_wallet_txn_id::int as id, status, amount::int as amount from public.bank_transactions where wallet_id = $1 and freee_wallet_txn_id is not null order by freee_wallet_txn_id",
        [WALLET_A],
      );
      expect(txns.rows).toEqual([
        { id: 1, status: "new", amount: 9020 },
        { id: 2, status: "new", amount: 5500 },
        { id: 3, status: "new", amount: 110 },
      ]);
      const imp = await client.query(
        "select source, row_count, inserted_count, skipped_duplicate_count, inserted_amount_total::int as ins, skipped_amount_total::int as skip from public.statement_imports where id = $1",
        [again.rows[0].import_id],
      );
      expect(imp.rows[0]).toEqual({ source: "freee_wallet_txns", row_count: 2, inserted_count: 1, skipped_duplicate_count: 1, ins: 110, skip: 9020 });
      const w = await client.query("select freee_synced_until::text as d from public.wallets where id = $1", [WALLET_A]);
      expect(w.rows[0].d).toBe("2026-11-30");
    });
  });

  it("CSV で取込済みの同じ口座・日付・入出金・金額の明細があれば、重複の疑いにして人に回す", async () => {
    await client.query("begin");
    try {
      // 先に CSV で取り込む（まだ取込は CSV）
      await asUser(STAFF_ID);
      await client.query(
        `select * from public.import_bank_statement($1, $2, 'csv', 'a.csv', 'bank_generic',
           '[{"txn_date":"2026-11-02","amount":9020,"direction":"expense","description":"ｹﾝｼｮｳﾂｳｼﾝ(ｶ","balance":2803030,"dedupe_key":"csv-k1"}]'::jsonb, 1, '[]'::jsonb)`,
        [CUSTOMER_A, WALLET_A],
      );
      await as("postgres");
      await client.query("savepoint s");
      // ここから freee に切り替え
      await client.query("set local role service_role");
      await client.query("select public.save_freee_connection($1, 900001, 'a', 'r', now() + interval '6 hours', $2)", [CUSTOMER_A, ADMIN_ID]);
      await client.query(`select public.save_freee_walletables($1, '[{"id": 5001, "name": "架空銀行", "type": "bank_account"}]'::jsonb)`, [
        CUSTOMER_A,
      ]);
      await asUser(ADMIN_ID);
      await client.query("select public.set_wallet_freee_sync($1, 5001, true)", [WALLET_A]);
      await as("service_role");
      const r = await importRows([row(1)]);
      expect(r.rows[0]).toMatchObject({ inserted_count: 0, suspected_duplicate_count: 1 });
      await as("postgres");
      const t = await client.query(
        "select status, duplicate_of_id is not null as has_twin from public.bank_transactions where freee_wallet_txn_id = 1 and customer_id = $1",
        [CUSTOMER_A],
      );
      expect(t.rows[0]).toEqual({ status: "duplicate_suspected", has_twin: true });
    } finally {
      await client.query("rollback");
    }
  });

  it("freee から取り込んだ後に CSV に戻し、同じ期間の CSV を取り込むと、freee の明細と重なる行は重複の疑いになる（二重に登録しない）", async () => {
    await withFreeeWallet(async () => {
      await as("service_role");
      await importRows([row(1)]);
      await asUser(ADMIN_ID);
      await client.query("select public.set_wallet_freee_sync($1, null, false)", [WALLET_A]);
      await asUser(STAFF_ID);
      const r = await client.query(
        `select * from public.import_bank_statement($1, $2, 'csv', 'a.csv', 'bank_generic',
           '[{"txn_date":"2026-11-02","amount":9020,"direction":"expense","description":"ｹﾝｼｮｳﾂｳｼﾝ(ｶ","balance":2803030,"dedupe_key":"csv-k1"},
             {"txn_date":"2026-11-03","amount":110,"direction":"expense","description":"ATM","balance":2802920,"dedupe_key":"csv-k2"}]'::jsonb,
           2, '[]'::jsonb)`,
        [CUSTOMER_A, WALLET_A],
      );
      expect(r.rows[0]).toMatchObject({ inserted_count: 1, suspected_duplicate_count: 1, skipped_duplicate_count: 0 });
      await as("postgres");
      const t = await client.query(
        `select t.status, f.freee_wallet_txn_id::int as twin from public.bank_transactions t
           join public.bank_transactions f on f.id = t.duplicate_of_id
          where t.import_id = $1 order by t.txn_date`,
        [r.rows[0].import_id],
      );
      expect(t.rows).toEqual([{ status: "duplicate_suspected", twin: 1 }]);
    });
  });

  it("明細を読んだ freee の口座と、取込の時点の対応付けが違えば拒否する", async () => {
    await withFreeeWallet(async () => {
      await as("service_role");
      expect(
        await expectQueryError(client, "select * from public.import_freee_wallet_txns($1, $2, 9999, '[]'::jsonb, '2026-11-30')", [
          CUSTOMER_A,
          WALLET_A,
        ]),
      ).toContain("対応付けが変わりました");
    });
  });

  it("取込をオンにしていない口座・形の壊れた行・同じ明細の2回の指定は拒否し、1件も登録しない", async () => {
    await client.query("begin");
    try {
      await as("service_role");
      await client.query("select public.save_freee_connection($1, 900001, 'a', 'r', now() + interval '6 hours', $2)", [CUSTOMER_A, ADMIN_ID]);
      expect(
        await expectQueryError(client, "select * from public.import_freee_wallet_txns($1, $2, 5001, '[]'::jsonb, '2026-11-30')", [
          CUSTOMER_A,
          WALLET_A,
        ]),
      ).toContain("設定になっていません");
    } finally {
      await client.query("rollback");
    }
    await withFreeeWallet(async () => {
      await as("service_role");
      expect(
        await expectQueryError(client, "select * from public.import_freee_wallet_txns($1, $2, 5001, $3::jsonb, '2026-11-30')", [
          CUSTOMER_A,
          WALLET_A,
          JSON.stringify([row(1, { amount: 0 })]),
        ]),
      ).toContain("形が正しくありません");
      expect(
        await expectQueryError(client, "select * from public.import_freee_wallet_txns($1, $2, 5001, $3::jsonb, '2026-11-30')", [
          CUSTOMER_A,
          WALLET_A,
          JSON.stringify([row(1), row(1)]),
        ]),
      ).toContain("2回含まれています");
    });
  });

  it("担当者は取込の関数・口座の写しの保存を実行できない", async () => {
    await client.query("begin");
    try {
      await asUser(STAFF_ID);
      expect(
        await expectQueryError(client, "select * from public.import_freee_wallet_txns($1, $2, 5001, '[]'::jsonb, '2026-11-30')", [
          CUSTOMER_A,
          WALLET_A,
        ]),
      ).toMatch(/permission denied/);
      expect(await expectQueryError(client, "select public.save_freee_walletables($1, '[]'::jsonb)", [CUSTOMER_A])).toMatch(/permission denied/);
    } finally {
      await client.query("rollback");
    }
  });
});
