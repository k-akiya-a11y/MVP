import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { ADMIN_ID, CUSTOMER_A, CUSTOMER_B, STAFF_ID, connect, expectQueryError } from "./helpers";

// supabase/migrations/20261226000100_receivables_sync.sql。1トランザクションで行いロールバックする。データは架空
let client: Client;
beforeAll(async () => {
  client = await connect();
});
afterAll(async () => {
  await client.end();
});

const row = (sourceId: number, over: Record<string, unknown> = {}) => ({
  source_id: sourceId,
  partner_id: 313,
  partner_name: "ｹﾝｼｮｳｺｷｬｸ",
  issue_date: "2026-11-30",
  due_date: "2026-12-31",
  amount: 220000,
  open_amount: 220000,
  ...over,
});

async function inTx(fn: () => Promise<void>) {
  await client.query("begin");
  try {
    await client.query("set local role service_role");
    await client.query("select public.save_freee_connection($1, 900001, 'fake-a', 'fake-r', now() + interval '6 hours', $2)", [CUSTOMER_A, ADMIN_ID]);
    await fn();
  } finally {
    await client.query("rollback");
  }
}
const sync = (rows: unknown[]) =>
  client.query<{ upserted: number; settled: number }>("select * from public.sync_receivables($1, $2::jsonb)", [CUSTOMER_A, JSON.stringify(rows)]);

describe("請求の写しの同期（freee の未決済の収入取引）", () => {
  it("取引 ID で上書きし（内容が変われば版が増える）、今回なかった未決済の写しは決済済み（未決済額0）にして残す", async () => {
    await inTx(async () => {
      expect((await sync([row(1), row(2)])).rows[0]).toEqual({ upserted: 2, settled: 0 });
      expect((await sync([row(1, { open_amount: 100000 })])).rows[0]).toEqual({ upserted: 1, settled: 1 });
      const r = await client.query(
        "select source_id::int as id, open_amount::int as open, version from public.receivables where customer_id = $1 order by source_id",
        [CUSTOMER_A],
      );
      expect(r.rows).toEqual([
        { id: 1, open: 100000, version: 2 },
        { id: 2, open: 0, version: 2 },
      ]);
    });
  });

  it("形の正しくない行・同じ取引の2回の指定・接続していない顧客は拒否し、1件も書かない", async () => {
    await inTx(async () => {
      expect(await expectQueryError(client, "select * from public.sync_receivables($1, $2::jsonb)", [CUSTOMER_A, JSON.stringify([row(1, { open_amount: 300000 })])])).toContain(
        "形が正しくありません",
      );
      expect(await expectQueryError(client, "select * from public.sync_receivables($1, $2::jsonb)", [CUSTOMER_A, JSON.stringify([row(1), row(1)])])).toContain(
        "2回含まれています",
      );
      expect(await expectQueryError(client, "select * from public.sync_receivables($1, '[]'::jsonb)", [CUSTOMER_B])).toContain("接続していない");
      const n = await client.query("select count(*)::int as n from public.receivables where customer_id = $1", [CUSTOMER_A]);
      expect(n.rows[0].n).toBe(0);
    });
  });

  it("担当者は同期の関数を実行できず、請求の写しにも直接書けない", async () => {
    await client.query("begin");
    try {
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [STAFF_ID]);
      await client.query("set local role authenticated");
      expect(await expectQueryError(client, "select * from public.sync_receivables($1, '[]'::jsonb)", [CUSTOMER_A])).toMatch(/permission denied/);
      expect(
        await expectQueryError(
          client,
          "insert into public.receivables (customer_id, source, source_id, issue_date, amount, open_amount) values ($1, 'freee_deal', 9, '2026-11-30', 1, 1)",
          [CUSTOMER_A],
        ),
      ).toMatch(/permission denied/);
    } finally {
      await client.query("rollback");
    }
  });

  it("同期の実行記録の種類に receivables を使える", async () => {
    await inTx(async () => {
      await client.query("insert into public.freee_sync_runs (customer_id, kind, status) values ($1, 'receivables', 'running')", [CUSTOMER_A]);
    });
  });
});
