"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { todayJst } from "@/lib/freee/admin";
import { runPaymentMatching, supabasePaymentMatchStore } from "@/lib/payments/run";
import { createServiceClient, createUserClient } from "@/lib/supabase/server";

/**
 * 「入金確認」画面の操作。確定・取消は担当者の認証で DB の関数を呼ぶ（関数の中で担当範囲・管理者・指紋を確かめる）。
 * 判定の実行だけはサーバーの処理（service_role）で行うので、先に担当者の権限で顧客が見えることを確かめる。
 * freee への書込はしない。
 */

export type ActionResult = { ok: true; message: string } | { ok: false; error: string };
const uuid = z.string().uuid();

// DB の拒否文は、含まれる語で判別して固定の文言に置き換える（DB の文をそのまま出さない。付加情報が出ないように）
const KNOWN: [string, string][] = [
  ["古くなりました", "この判定は古くなりました。画面を読み直してください"],
  ["変わりました", "判定の後に請求・入金・名義の対応表・設定が変わりました。画面を読み直してください"],
  ["入金を選んで", "入金済（候補）ではない判定は、入金を選んで確定してください"],
  ["候補にありません", "選んだ入金は、この請求の候補にありません"],
  ["確認必要", "選んだ入金は名義か金額が一致しないため、確定できません（確認必要）"],
  ["確定に使えません", "この入金は確定に使えません"],
  ["すでに確定に使われています", "この請求か入金は、すでに確定に使われています"],
  ["担当外", "担当外の顧客の入金は確定できません"],
  ["管理者だけ", "確定の取消は管理者だけが行えます"],
  ["すでに取り消されています", "この対応はすでに取り消されています"],
  ["理由を入力", "取消の理由を入力してください"],
  ["判定が見つかりません", "判定が見つかりません"],
  ["入金済（候補）だけ", "まとめて承認できるのは入金済（候補）だけです"],
];
const safe = (message: string) => KNOWN.find(([k]) => message.includes(k))?.[1] ?? "操作を記録できませんでした。画面を読み直してください";

async function staffSees(customerId: string) {
  const client = await createUserClient();
  const { data: user } = await client.auth.getUser();
  if (!user.user) return null;
  const { data } = await client.from("customers").select("id").eq("id", customerId).maybeSingle();
  return data ? client : null;
}

export async function runJudgment(customerId: string): Promise<ActionResult> {
  if (!uuid.safeParse(customerId).success) return { ok: false, error: "顧客の指定が正しくありません" };
  if (!(await staffSees(customerId))) return { ok: false, error: "この顧客の入金確認は行えません" };
  try {
    const r = await runPaymentMatching(customerId, { store: supabasePaymentMatchStore(createServiceClient()), today: todayJst() });
    revalidatePath(`/customers/${customerId}/payments`);
    const stale = r.stale > 0 ? `（${r.stale}件は読込の後に変わったため、次の実行で判定し直します）` : "";
    return { ok: true, message: `${r.recorded}件の請求を判定しました${stale}` };
  } catch {
    return { ok: false, error: "判定を実行できませんでした。時間をおいてやり直してください" };
  }
}

export async function confirmMatch(customerId: string, decisionId: string, bankTransactionId: string | null, reviewSeconds: number): Promise<ActionResult> {
  if (!uuid.safeParse(decisionId).success || (bankTransactionId !== null && !uuid.safeParse(bankTransactionId).success)) {
    return { ok: false, error: "指定が正しくありません" };
  }
  const client = await staffSees(customerId);
  if (!client) return { ok: false, error: "この顧客の入金確認は行えません" };
  const { error } = await client.rpc("confirm_payment_match", {
    p_decision_id: decisionId,
    p_bank_transaction_id: bankTransactionId,
    p_review_seconds: Math.max(0, Math.min(86_400, Math.round(reviewSeconds))),
  });
  if (error) return { ok: false, error: safe(error.message) };
  revalidatePath(`/customers/${customerId}/payments`);
  return { ok: true, message: "確定しました" };
}

export async function confirmBulk(customerId: string, decisionIds: string[], reviewSeconds: number): Promise<ActionResult> {
  if (decisionIds.length === 0 || decisionIds.length > 500 || !decisionIds.every((d) => uuid.safeParse(d).success)) {
    return { ok: false, error: "まとめて承認する判定を選んでください" };
  }
  const client = await staffSees(customerId);
  if (!client) return { ok: false, error: "この顧客の入金確認は行えません" };
  const { data, error } = await client.rpc("confirm_payment_matches_bulk", {
    p_decision_ids: decisionIds,
    p_review_seconds: Math.max(0, Math.min(86_400, Math.round(reviewSeconds))),
  });
  if (error) return { ok: false, error: safe(error.message) };
  const rows = z.array(z.object({ decision_id: z.string(), match_id: z.string().nullable(), error: z.string().nullable() })).safeParse(data);
  revalidatePath(`/customers/${customerId}/payments`);
  if (!rows.success) return { ok: false, error: "結果を確かめられませんでした。画面を読み直してください" };
  const done = rows.data.filter((r) => r.match_id).length;
  const skipped = rows.data.length - done;
  return { ok: true, message: `${done}件を確定しました${skipped ? `。${skipped}件は条件に合わないため確定していません（画面を読み直してください）` : ""}` };
}

export async function cancelMatch(customerId: string, matchId: string, reason: string): Promise<ActionResult> {
  if (!uuid.safeParse(matchId).success) return { ok: false, error: "指定が正しくありません" };
  if (!reason.trim() || reason.length > 500 || reason.includes("\u0000")) return { ok: false, error: "取消の理由を入力してください（500文字まで）" };
  const client = await staffSees(customerId);
  if (!client) return { ok: false, error: "この顧客の入金確認は行えません" };
  const { error } = await client.rpc("cancel_payment_match", { p_match_id: matchId, p_reason: reason.trim() });
  if (error) return { ok: false, error: safe(error.message) };
  revalidatePath(`/customers/${customerId}/payments`);
  return { ok: true, message: "取り消しました" };
}
