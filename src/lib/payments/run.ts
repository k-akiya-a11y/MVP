import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { judgePayments, paymentMatchInputsSchema, type PaymentDecision, type PaymentMatchInputs } from "./judge";

/**
 * 1顧客分の入金確認の判定を実行する（サーバーの処理。service_role で呼ぶ）。
 * 読む（1つのスナップショット）→ 判定（プログラムだけ）→ 記録（DB がロックを取って指紋を確かめ、古い入力の判定は記録しない）。
 * freee への書込はしない。AI は呼ばない。
 */
export type PaymentMatchStore = {
  loadInputs(customerId: string): Promise<PaymentMatchInputs>;
  recordDecisions(customerId: string, runId: string, judgedOn: string, decisions: PaymentDecision[]): Promise<{ recorded: number; stale: number }>;
};

export class PaymentMatchStoreError extends Error {}
const codeOf = (e: { code?: string } | null) => (e && typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code) ? `（コード ${e.code}）` : "");

export function supabasePaymentMatchStore(service: SupabaseClient): PaymentMatchStore {
  return {
    async loadInputs(customerId) {
      const { data, error } = await service.rpc("load_payment_match_inputs", { p_customer_id: customerId });
      if (error) throw new PaymentMatchStoreError(`入金確認の入力を読めませんでした${codeOf(error)}`);
      const parsed = paymentMatchInputsSchema.safeParse(data);
      if (!parsed.success) throw new PaymentMatchStoreError("入金確認の入力の形が想定と違います");
      return parsed.data;
    },
    async recordDecisions(customerId, runId, judgedOn, decisions) {
      const { data, error } = await service.rpc("record_payment_match_decisions", {
        p_customer_id: customerId,
        p_run_id: runId,
        p_judged_on: judgedOn,
        p_decisions: decisions,
      });
      if (error) throw new PaymentMatchStoreError(`入金確認の判定を記録できませんでした${codeOf(error)}`);
      const r = z.array(z.object({ recorded: z.number().int().nonnegative(), stale: z.number().int().nonnegative() })).length(1).safeParse(data);
      if (!r.success) throw new PaymentMatchStoreError("入金確認の判定の記録の結果の形が想定と違います");
      return r.data[0]!;
    },
  };
}

export async function runPaymentMatching(customerId: string, deps: { store: PaymentMatchStore; today: string; runId?: string }) {
  const inputs = await deps.store.loadInputs(customerId);
  const decisions = judgePayments(inputs, deps.today);
  const byVerdict: Record<string, number> = {};
  for (const d of decisions) byVerdict[d.verdict] = (byVerdict[d.verdict] ?? 0) + 1;
  if (decisions.length === 0) return { judged: 0, recorded: 0, stale: 0, byVerdict };
  const r = await deps.store.recordDecisions(customerId, deps.runId ?? randomUUID(), deps.today, decisions);
  // 記録されなかった分（読んだ後に入力が変わった請求）は、次の実行で判定し直す
  return { judged: decisions.length, recorded: r.recorded, stale: r.stale, byVerdict };
}
