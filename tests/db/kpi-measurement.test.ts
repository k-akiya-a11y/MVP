import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { ADMIN_ID, CUSTOMER_A, CUSTOMER_B, STAFF_ID, connect, expectQueryError, insertSampleDecision } from "./helpers";

// supabase/migrations/20261227000100_kpi_measurement.sql。1トランザクションで行いロールバックする。データは架空
let client: Client;
beforeAll(async () => {
  client = await connect();
});
afterAll(async () => {
  await client.end();
});

async function as(userId: string, fn: () => Promise<void>) {
  await client.query("begin");
  try {
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await client.query("set local role authenticated");
    await fn();
  } finally {
    await client.query("rollback");
  }
}
const record = (customer = CUSTOMER_A, phase: string | null = "before", day = "2026-11-10", minutes = 60, items: number | null = 20) =>
  client.query<{ id: string }>("select public.record_work_time($1, 'statement_entry', $2, $3, $4, $5, 'メモ') as id", [customer, phase, day, minutes, items]);

describe("作業時間の記録", () => {
  it("担当者は担当顧客の自分の分を記録でき、担当外は拒否される。記録は更新・削除できない", async () => {
    await as(STAFF_ID, async () => {
      const { id } = (await record()).rows[0]!;
      const row = await client.query("select staff_id, target_month::text as m, phase from public.work_time_logs where id = $1", [id]);
      expect(row.rows[0]).toEqual({ staff_id: STAFF_ID, m: "2026-11-01", phase: "before" });
      expect(await expectQueryError(client, "select public.record_work_time($1, 'other', 'before', '2026-11-10', 10, null, null)", [CUSTOMER_B])).toContain("担当外");
      expect(await expectQueryError(client, "update public.work_time_logs set minutes = 1 where id = $1", [id])).toMatch(/permission denied|append-only/);
      expect(await expectQueryError(client, "insert into public.work_time_logs (customer_id, staff_id) values ($1, $2)", [CUSTOMER_A, STAFF_ID])).toMatch(/permission denied/);
    });
  });

  it("未来の日付・範囲外の分数は拒否する。導入日を決めると、区分を省いた記録は導入日で分かれる", async () => {
    await client.query("begin");
    try {
      await client.query("update public.customers set go_live_on = '2026-12-01' where id = $1", [CUSTOMER_A]);
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [STAFF_ID]);
      await client.query("set local role authenticated");
      expect(await expectQueryError(client, "select public.record_work_time($1, 'other', 'before', '2999-01-01', 10, null, null)", [CUSTOMER_A])).toContain("未来の日付");
      // 失敗する文はセーブポイントで包む（トランザクションを壊さない）
      await expectQueryError(client, "select public.record_work_time($1, 'other', 'before', '2026-11-10', 0, null, null)", [CUSTOMER_A]);
      const before = (await record(CUSTOMER_A, null, "2026-11-30")).rows[0]!.id;
      const after = (await record(CUSTOMER_A, null, "2026-12-01")).rows[0]!.id;
      const r = await client.query("select id, phase from public.work_time_logs where id = any($1::uuid[])", [[before, after]]);
      expect(Object.fromEntries(r.rows.map((x) => [x.id, x.phase]))).toEqual({ [before]: "before", [after]: "after" });
    } finally {
      await client.query("rollback");
    }
  });

  it("取り消しは本人か管理者だけで、1回だけ。取り消した記録は KPI に入らない", async () => {
    await as(STAFF_ID, async () => {
      const { id } = (await record()).rows[0]!;
      await client.query("select public.cancel_work_time($1)", [id]);
      expect(await expectQueryError(client, "select public.cancel_work_time($1)", [id])).toContain("すでに取り消されています");
      const k = await client.query("select minutes_before from public.kpi_monthly($1, '2026-11-01', '2026-11-01')", [CUSTOMER_A]);
      expect(Number(k.rows[0].minutes_before)).toBe(0);
    });
  });
});

describe("導入日", () => {
  it("管理者だけが設定・解除でき、担当者は拒否される", async () => {
    await as(STAFF_ID, async () => {
      expect(await expectQueryError(client, "select public.set_customer_go_live($1, '2027-01-04')", [CUSTOMER_A])).toContain("管理者だけ");
    });
    await as(ADMIN_ID, async () => {
      await client.query("select public.set_customer_go_live($1, '2027-01-04')", [CUSTOMER_A]);
      expect((await client.query("select go_live_on::text as d from public.customers where id = $1", [CUSTOMER_A])).rows[0].d).toBe("2027-01-04");
      await client.query("select public.set_customer_go_live($1, null)", [CUSTOMER_A]);
      expect((await client.query("select go_live_on from public.customers where id = $1", [CUSTOMER_A])).rows[0].go_live_on).toBeNull();
      expect(await expectQueryError(client, "select public.set_customer_go_live($1, '1999-01-01')", [CUSTOMER_A])).toContain("正しく");
    });
  });
});

describe("取り消しの応答", () => {
  it("担当外の記録と存在しない記録の取り消しは、同じ応答になる（存在や取消済みの状態を漏らさない）", async () => {
    await client.query("begin");
    try {
      // 担当外（顧客B）の記録を管理者として作り、取消済みにしておく
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [ADMIN_ID]);
      await client.query("set local role authenticated");
      const other = (
        await client.query<{ id: string }>("select public.record_work_time($1, 'other', 'before', '2026-11-10', 10, null, null) as id", [CUSTOMER_B])
      ).rows[0]!.id;
      await client.query("select public.cancel_work_time($1)", [other]);
      await client.query("reset role");
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [STAFF_ID]);
      await client.query("set local role authenticated");
      const outOfScope = await expectQueryError(client, "select public.cancel_work_time($1)", [other]);
      const missing = await expectQueryError(client, "select public.cancel_work_time($1)", ["00000000-0000-4000-8000-00000000dead"]);
      expect(outOfScope).toBe(missing);
      expect(missing).toContain("見つかりません");
    } finally {
      await client.query("rollback");
    }
  });
});

describe("KPI", () => {
  it("作業時間を導入前・導入後に分けて月ごとに合計し、確認の記録から割合を千分率で出す。担当外は拒否", async () => {
    await client.query("begin");
    try {
      // 判定と承認を1件（既存の道具。承認は管理者）
      const { decisionId } = await insertSampleDecision(client);
      await client.query(
        "insert into public.human_reviews (customer_id, ai_decision_id, action, final_entry, reviewer_id, review_seconds, bulk) values ($1, $2, 'approve', '{}'::jsonb, $3, 30, false)",
        [CUSTOMER_A, decisionId, ADMIN_ID],
      );
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [STAFF_ID]);
      await client.query("set local role authenticated");
      await record(CUSTOMER_A, "before", "2026-11-10", 90);
      await record(CUSTOMER_A, "after", "2026-11-11", 30);
      const thisMonth = (await client.query("select date_trunc('month', now() at time zone 'Asia/Tokyo')::date::text as m")).rows[0].m;
      const k = await client.query("select *, month::text as m from public.kpi_monthly($1, '2026-11-01', $2)", [CUSTOMER_A, thisMonth]);
      const nov = k.rows.find((r) => r.m === "2026-11-01");
      expect(Number(nov.minutes_before)).toBe(90);
      expect(Number(nov.minutes_after)).toBe(30);
      const cur = k.rows[k.rows.length - 1];
      expect(cur.judged).toBe(1);
      expect(cur.finalized).toBe(1);
      expect(cur.accuracy_permille).toBe(1000);
      expect(cur.correction_rate_permille).toBe(0);
      expect(cur.auto_rate_permille).toBe(1000);
      expect(cur.human_check_rate_permille).toBe(1000);
      expect(Number(cur.review_seconds)).toBe(30);
      expect(await expectQueryError(client, "select * from public.kpi_monthly($1, '2026-11-01', '2026-11-01')", [CUSTOMER_B])).toContain("担当外");
    } finally {
      await client.query("rollback");
    }
  });

  it("月次決算の完了日は管理者だけが記録でき、同じ月は取り消してから。日数は月末からの日数", async () => {
    await as(STAFF_ID, async () => {
      expect(await expectQueryError(client, "select public.record_monthly_close($1, '2026-10-01', '2026-11-10')", [CUSTOMER_A])).toContain("管理者だけ");
    });
    await as(ADMIN_ID, async () => {
      const { id } = (await client.query<{ id: string }>("select public.record_monthly_close($1, '2026-10-01', '2026-11-10') as id", [CUSTOMER_A])).rows[0]!;
      expect(await expectQueryError(client, "select public.record_monthly_close($1, '2026-10-01', '2026-11-12')", [CUSTOMER_A])).toContain("すでに記録");
      const k = await client.query("select close_days from public.kpi_monthly($1, '2026-10-01', '2026-10-01')", [CUSTOMER_A]);
      expect(k.rows[0].close_days).toBe(10);
      await client.query("select public.cancel_monthly_close($1)", [id]);
      await client.query("select public.record_monthly_close($1, '2026-10-01', '2026-11-12')", [CUSTOMER_A]);
      expect(await expectQueryError(client, "delete from public.monthly_closes where id = $1", [id])).toMatch(/permission denied|append-only/);
    });
  });
});
