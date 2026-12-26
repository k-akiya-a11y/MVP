import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { fetchAll } from "../supabase/fetch-all";

/**
 * 導入前後の計測とKPI（設計書 8-2）の画面のデータ。担当者の権限で読む（RLS で担当顧客だけ）。AI・外部サービスは使わない。
 */

export const WORK_CATEGORIES = {
  statement_entry: "明細→仕訳（①）",
  receipt_entry: "証憑→仕訳（②）",
  invoice: "請求書（③）",
  invoice_mail: "請求メール（④）",
  payment_check: "入金確認（⑤）",
  month_close: "月次の締め",
  other: "その他",
} as const;
export type WorkCategory = keyof typeof WORK_CATEGORIES;
export const PHASE_LABEL = { before: "導入前", after: "導入後" } as const;

export type WorkLog = {
  id: string;
  staffId: string;
  category: WorkCategory;
  phase: "before" | "after";
  workedOn: string;
  minutes: number;
  itemCount: number | null;
  note: string | null;
};
export type MonthlyClose = { id: string; targetMonth: string; closedOn: string };
export type KpiRow = {
  month: string;
  minutesBefore: number;
  minutesAfter: number;
  itemsBefore: number;
  itemsAfter: number;
  judged: number;
  finalized: number;
  approvedAsIs: number;
  corrected: number;
  rejected: number;
  reviewedIndividually: number;
  reviewSeconds: number;
  autoRate: number | null;
  accuracy: number | null;
  humanCheckRate: number | null;
  correctionRate: number | null;
  closeDays: number | null;
};
export type KpiPageData = {
  customerName: string;
  goLiveOn: string | null;
  isAdmin: boolean;
  myId: string;
  logs: WorkLog[];
  closes: MonthlyClose[];
  kpi: KpiRow[];
  /** 導入前の基準（記録がある月の平均分数）と、各月の削減率（千分率） */
  baselineMinutes: number | null;
};

const int = z.union([z.number(), z.string().regex(/^-?\d+$/)]).transform(Number).pipe(z.number().int().safe());
const permille = int.nullable();

/** 月の加減（YYYY-MM-01） */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/** 導入前の基準: 導入前の記録がある月の、導入前の分数の平均（整数に丸める）。なければ null */
export function baselineMinutes(rows: Pick<KpiRow, "minutesBefore">[]): number | null {
  const months = rows.filter((r) => r.minutesBefore > 0);
  if (months.length === 0) return null;
  return Math.round(months.reduce((s, r) => s + r.minutesBefore, 0) / months.length);
}

/** 削減率（千分率の整数）: 1 − 導入後 ÷ 基準。導入後の記録がない月・基準がないときは null */
export function reductionPermille(minutesAfter: number, baseline: number | null): number | null {
  if (baseline === null || baseline <= 0 || minutesAfter <= 0) return null;
  return Math.round(((baseline - minutesAfter) * 1000) / baseline);
}

export async function loadKpiPage(client: SupabaseClient, customerId: string, toMonth: string, months = 12): Promise<KpiPageData | null> {
  const customer = await client.from("customers").select("name, go_live_on").eq("id", customerId).maybeSingle();
  if (customer.error) throw new Error("顧客を読めませんでした");
  if (!customer.data) return null;
  const c = z.object({ name: z.string(), go_live_on: z.string().nullable() }).parse(customer.data);
  const fromMonth = addMonths(toMonth, -(months - 1));

  const [admin, user, logs, closes, kpi] = await Promise.all([
    client.rpc("is_admin"),
    client.auth.getUser(),
    fetchAll("作業時間の記録", (f, t) =>
      client
        .from("work_time_logs")
        .select("id, staff_id, category, phase, worked_on, minutes, item_count, note, corrects_id")
        .eq("customer_id", customerId)
        .order("created_at", { ascending: false })
        .order("id")
        .range(f, t),
    ),
    fetchAll("月次決算の完了日", (f, t) =>
      client.from("monthly_closes").select("id, target_month, closed_on, corrects_id").eq("customer_id", customerId).order("id").range(f, t),
    ),
    client.rpc("kpi_monthly", { p_customer_id: customerId, p_from_month: fromMonth, p_to_month: toMonth }),
  ]);
  if (admin.error || kpi.error || !user.data.user) throw new Error("KPI を読めませんでした");

  const rawLogs = z
    .array(
      z.object({
        id: z.string(),
        staff_id: z.string(),
        category: z.enum(Object.keys(WORK_CATEGORIES) as [WorkCategory, ...WorkCategory[]]).nullable(),
        phase: z.enum(["before", "after"]).nullable(),
        worked_on: z.string().nullable(),
        minutes: int.nullable(),
        item_count: int.nullable(),
        note: z.string().nullable(),
        corrects_id: z.string().nullable(),
      }),
    )
    .parse(logs);
  const cancelledLogs = new Set(rawLogs.flatMap((l) => (l.corrects_id ? [l.corrects_id] : [])));
  const rawCloses = z
    .array(z.object({ id: z.string(), target_month: z.string().nullable(), closed_on: z.string().nullable(), corrects_id: z.string().nullable() }))
    .parse(closes);
  const cancelledCloses = new Set(rawCloses.flatMap((x) => (x.corrects_id ? [x.corrects_id] : [])));
  const kpiRows = z
    .array(
      z.object({
        month: z.string(),
        minutes_before: int,
        minutes_after: int,
        items_before: int,
        items_after: int,
        judged: int,
        finalized: int,
        approved_as_is: int,
        corrected: int,
        rejected: int,
        reviewed_individually: int,
        review_seconds: int,
        auto_rate_permille: permille,
        accuracy_permille: permille,
        human_check_rate_permille: permille,
        correction_rate_permille: permille,
        close_days: int.nullable(),
      }),
    )
    .parse(kpi.data)
    .map((r) => ({
      month: r.month,
      minutesBefore: r.minutes_before,
      minutesAfter: r.minutes_after,
      itemsBefore: r.items_before,
      itemsAfter: r.items_after,
      judged: r.judged,
      finalized: r.finalized,
      approvedAsIs: r.approved_as_is,
      corrected: r.corrected,
      rejected: r.rejected,
      reviewedIndividually: r.reviewed_individually,
      reviewSeconds: r.review_seconds,
      autoRate: r.auto_rate_permille,
      accuracy: r.accuracy_permille,
      humanCheckRate: r.human_check_rate_permille,
      correctionRate: r.correction_rate_permille,
      closeDays: r.close_days,
    }));

  return {
    customerName: c.name,
    goLiveOn: c.go_live_on,
    isAdmin: admin.data === true,
    myId: user.data.user.id,
    logs: rawLogs
      .filter((l) => !l.corrects_id && !cancelledLogs.has(l.id))
      .map((l) => ({
        id: l.id,
        staffId: l.staff_id,
        category: l.category!,
        phase: l.phase!,
        workedOn: l.worked_on!,
        minutes: l.minutes!,
        itemCount: l.item_count,
        note: l.note,
      })),
    closes: rawCloses
      .filter((x) => !x.corrects_id && !cancelledCloses.has(x.id))
      .map((x) => ({ id: x.id, targetMonth: x.target_month!, closedOn: x.closed_on! })),
    kpi: kpiRows,
    baselineMinutes: baselineMinutes(kpiRows),
  };
}
