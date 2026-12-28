"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { WORK_CATEGORIES } from "@/lib/kpi/load";
import { createUserClient } from "@/lib/supabase/server";

/** 計測とKPIの画面の操作。担当者の認証で DB の関数を呼ぶ（担当範囲・本人・管理者は DB が確かめる）。AI・外部サービスは使わない */

export type KpiActionResult = { ok: true } | { ok: false; error: string };
const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// DB の拒否文は、含まれる語で判別して、この表の固定の文言に置き換える（DB の文をそのまま出さない。付加情報が出ないように）
const KNOWN: [string, string][] = [
  ["担当外", "担当外の顧客の作業時間は記録できません"],
  ["未来の日付", "作業した日を正しく入れてください（未来の日付は入れられません）"],
  ["見つかりません", "記録が見つかりません"],
  ["自分の記録だけ", "自分の記録だけを取り消せます（管理者はすべて）"],
  ["管理者だけ", "この操作は管理者だけが行えます"],
  ["完了日を正しく", "完了日を正しく入れてください（対象の月の初日以降、今日まで）"],
  ["すでに記録されています", "この月の完了日はすでに記録されています（直すときは先に取り消してください）"],
  ["すでに取り消されています", "この記録はすでに取り消されています"],
  ["導入日を正しく", "導入日を正しく入れてください"],
  ["顧客が見つかりません", "顧客が見つかりません"],
];
const safe = (m: string) => KNOWN.find(([k]) => m.includes(k))?.[1] ?? "記録できませんでした。入力を確かめてやり直してください";

const workSchema = z.object({
  category: z.enum(Object.keys(WORK_CATEGORIES) as [keyof typeof WORK_CATEGORIES, ...(keyof typeof WORK_CATEGORIES)[]]),
  phase: z.enum(["before", "after", "auto"]),
  workedOn: day,
  minutes: z.number().int().min(1).max(1440),
  itemCount: z.number().int().min(0).max(1_000_000).nullable(),
  note: z.string().max(500).refine((s) => !s.includes("\u0000")),
});

export async function recordWorkTime(customerId: string, input: z.input<typeof workSchema>): Promise<KpiActionResult> {
  const p = workSchema.safeParse(input);
  if (!uuid.safeParse(customerId).success || !p.success) {
    return { ok: false, error: "入力を確かめてください（分数は1〜1440、件数は0以上、メモは500文字まで）" };
  }
  const client = await createUserClient();
  const { error } = await client.rpc("record_work_time", {
    p_customer_id: customerId,
    p_category: p.data.category,
    p_phase: p.data.phase === "auto" ? null : p.data.phase,
    p_worked_on: p.data.workedOn,
    p_minutes: p.data.minutes,
    p_item_count: p.data.itemCount,
    p_note: p.data.note.trim() || null,
  });
  if (error) return { ok: false, error: safe(error.message) };
  revalidatePath(`/customers/${customerId}/kpi`);
  return { ok: true };
}

export async function cancelWorkTime(customerId: string, logId: string): Promise<KpiActionResult> {
  if (!uuid.safeParse(logId).success) return { ok: false, error: "指定が正しくありません" };
  const client = await createUserClient();
  const { error } = await client.rpc("cancel_work_time", { p_log_id: logId });
  if (error) return { ok: false, error: safe(error.message) };
  revalidatePath(`/customers/${customerId}/kpi`);
  return { ok: true };
}

export async function recordMonthlyClose(customerId: string, targetMonth: string, closedOn: string): Promise<KpiActionResult> {
  if (!uuid.safeParse(customerId).success || !/^\d{4}-\d{2}$/.test(targetMonth) || !day.safeParse(closedOn).success) {
    return { ok: false, error: "対象の月と完了日を入れてください" };
  }
  const client = await createUserClient();
  const { error } = await client.rpc("record_monthly_close", {
    p_customer_id: customerId,
    p_target_month: `${targetMonth}-01`,
    p_closed_on: closedOn,
  });
  if (error) return { ok: false, error: safe(error.message) };
  revalidatePath(`/customers/${customerId}/kpi`);
  return { ok: true };
}

/** 導入日（管理者だけ）。空なら未設定に戻す。記録済みの作業時間の区分は変えない */
export async function setGoLive(customerId: string, goLiveOn: string): Promise<KpiActionResult> {
  if (!uuid.safeParse(customerId).success || (goLiveOn !== "" && !day.safeParse(goLiveOn).success)) {
    return { ok: false, error: "導入日を正しく入れてください" };
  }
  const client = await createUserClient();
  const { error } = await client.rpc("set_customer_go_live", { p_customer_id: customerId, p_go_live_on: goLiveOn || null });
  if (error) return { ok: false, error: safe(error.message) };
  revalidatePath(`/customers/${customerId}/kpi`);
  return { ok: true };
}

export async function cancelMonthlyClose(customerId: string, closeId: string): Promise<KpiActionResult> {
  if (!uuid.safeParse(closeId).success) return { ok: false, error: "指定が正しくありません" };
  const client = await createUserClient();
  const { error } = await client.rpc("cancel_monthly_close", { p_close_id: closeId });
  if (error) return { ok: false, error: safe(error.message) };
  revalidatePath(`/customers/${customerId}/kpi`);
  return { ok: true };
}
