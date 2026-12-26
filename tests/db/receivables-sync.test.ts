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
let clock = 0;
/** 同期の開始時刻は呼ぶたびに進める（古い開始時刻は DB が拒否するため） */
const sync = (rows: unknown[], ids: { settled?: number[]; removed?: number[]; checked?: number[] } = {}, startedAt?: string) =>
  client.query<{ upserted: number; settled: number; removed: number }>(
    "select * from public.sync_receivables($1, $2::jsonb, $3::bigint[], $4::bigint[], $5::bigint[], $6)",
    [
      CUSTOMER_A,
      JSON.stringify(rows),
      ids.settled ?? [],
      ids.removed ?? [],
      ids.checked ?? [],
      startedAt ?? new Date(Date.UTC(2026, 11, 26, 0, 0, ++clock)).toISOString(),
    ],
  );
const open = async () =>
  (
    await client.query("select source_id::int as id, open_amount::int as open, version from public.receivables where customer_id = $1 order by source_id", [
      CUSTOMER_A,
    ])
  ).rows;

describe("請求の写しの同期（freee の未決済の収入取引）", () => {
  it("取引 ID で上書きし（内容が変われば版が増える）、一覧になかっただけの写しは決済済みにしない", async () => {
    await inTx(async () => {
      expect((await sync([row(1), row(2)])).rows[0]).toEqual({ upserted: 2, settled: 0, removed: 0 });
      expect((await sync([row(1, { open_amount: 100000 })])).rows[0]).toEqual({ upserted: 1, settled: 0, removed: 0 });
      expect(await open()).toEqual([
        { id: 1, open: 100000, version: 2 },
        { id: 2, open: 220000, version: 1 },
      ]);
    });
  });

  it("決済済みにするのは、確かめた取引 ID として渡されたものだけ（消さずに未決済額0）", async () => {
    await inTx(async () => {
      await sync([row(1), row(2), row(3)]);
      expect((await sync([row(1)], { settled: [2], checked: [2] })).rows[0]).toEqual({ upserted: 1, settled: 1, removed: 0 });
      expect(await open()).toEqual([
        { id: 1, open: 220000, version: 1 },
        { id: 2, open: 0, version: 2 },
        { id: 3, open: 220000, version: 1 },
      ]);
    });
  });

  it("404・収入でなくなった取引は決済済みにせず「消えた」として判定から外す（未決済額は変えない）。一覧に戻れば元に戻す", async () => {
    await inTx(async () => {
      await sync([row(1), row(2)]);
      expect((await sync([row(1)], { removed: [2], checked: [2] })).rows[0]).toEqual({ upserted: 1, settled: 0, removed: 1 });
      const r = await client.query(
        "select open_amount::int as open, removed_at is not null as removed, missing_checked_at is not null as checked from public.receivables where customer_id = $1 and source_id = 2",
        [CUSTOMER_A],
      );
      expect(r.rows[0]).toEqual({ open: 220000, removed: true, checked: true });
      const inputs = await client.query<{ j: { receivables: { id: string }[] } }>("select public.load_payment_match_inputs($1) as j", [CUSTOMER_A]);
      expect(inputs.rows[0]!.j.receivables).toHaveLength(1);
      await sync([row(1), row(2)]);
      const back = await client.query("select removed_at is null as back from public.receivables where customer_id = $1 and source_id = 2", [CUSTOMER_A]);
      expect(back.rows[0]).toEqual({ back: true });
    });
  });

  it("並行する同期で、先に保存された同期より前に始まった同期は保存しない（古い取得結果で上書きしない）", async () => {
    await inTx(async () => {
      await sync([row(1, { open_amount: 100000 })], {}, "2026-12-26T10:00:05Z");
      expect(
        await expectQueryError(client, "select * from public.sync_receivables($1, $2::jsonb, '{}', '{}', '{}', '2026-12-26T10:00:00Z')", [
          CUSTOMER_A,
          JSON.stringify([row(1)]),
        ]),
      ).toContain("より新しい請求の同期");
      expect(await open()).toEqual([{ id: 1, open: 100000, version: 1 }]);
    });
  });

  it("形の正しくない行・同じ取引の2回の指定・未決済と決済済みの両方の指定・接続していない顧客は拒否し、1件も書かない", async () => {
    await inTx(async () => {
      const q = "select * from public.sync_receivables($1, $2::jsonb, $3::bigint[], $4::bigint[], '{}', now())";
      expect(await expectQueryError(client, q, [CUSTOMER_A, JSON.stringify([row(1, { open_amount: 300000 })]), [], []])).toContain("形が正しくありません");
      expect(await expectQueryError(client, q, [CUSTOMER_A, JSON.stringify([row(1), row(1)]), [], []])).toContain("2回含まれています");
      expect(await expectQueryError(client, q, [CUSTOMER_A, JSON.stringify([row(1)]), [1], []])).toContain("2つ以上に含まれています");
      expect(await expectQueryError(client, q, [CUSTOMER_A, "[]", [2], [2]])).toContain("2つ以上に含まれています");
      expect(await expectQueryError(client, q, [CUSTOMER_B, "[]", [], []])).toContain("接続していない");
      expect(await open()).toEqual([]);
    });
  });

  it("担当者は同期の関数を実行できず、請求の写しにも直接書けない", async () => {
    await client.query("begin");
    try {
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [STAFF_ID]);
      await client.query("set local role authenticated");
      expect(await expectQueryError(client, "select * from public.sync_receivables($1, '[]'::jsonb, '{}', '{}', '{}', now())", [CUSTOMER_A])).toMatch(/permission denied/);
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
