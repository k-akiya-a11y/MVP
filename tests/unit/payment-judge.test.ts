import { describe, expect, it, vi } from "vitest";
import { judgePayments, type PaymentMatchInputs } from "@/lib/payments/judge";
import { runPaymentMatching, type PaymentMatchStore } from "@/lib/payments/run";

// データはすべて架空
const FP = "a".repeat(64);
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const R1 = uid(1);
const R2 = uid(2);
const D1 = uid(11);
const D2 = uid(12);
const D3 = uid(13);
const A1 = uid(21);

type Recv = PaymentMatchInputs["receivables"][number];
function recv(over: Partial<Recv> = {}): Recv {
  return {
    id: R1,
    partner_id: 313,
    partner_name: "ケンショウコキャク株式会社", // 請求先のカナ名（freee の取引先のカナ。同期は次の区切り）
    issue_date: "2026-11-30",
    due_date: "2026-12-31",
    open_amount: 220000,
    matched: false,
    fingerprint: FP,
    deposits: [],
    ...over,
  };
}
const dep = (id: string, amount: number, description = "ﾌﾘｺﾐ ｹﾝｼｮｳｺｷﾔｸ(ｶ", txn_date = "2026-12-28") => ({ id, amount, description, txn_date });
function inputs(receivables: Recv[], over: Partial<PaymentMatchInputs> = {}): PaymentMatchInputs {
  return { settings: { fee_tolerance: 0, grace_days: 30 }, receivables, aliases: [], used_deposits: [], ...over };
}
const TODAY = "2027-01-05";

describe("入金確認の判定（AI なし）", () => {
  it("名義と金額が合う入金がちょうど1件なら入金済（候補）", () => {
    const [d] = judgePayments(inputs([recv({ deposits: [dep(D1, 220000)] })]), TODAY);
    expect(d).toMatchObject({ verdict: "paid_candidate", matched_bank_transaction_id: D1, fingerprint: FP });
    expect(d!.candidates).toEqual([{ bank_transaction_id: D1, amount: 220000, name_match: true, amount_diff: 0 }]);
  });

  it("同じ名義・同額の入金が2件あれば、黙って入金済にせず確認必要", () => {
    const [d] = judgePayments(inputs([recv({ deposits: [dep(D1, 220000), dep(D2, 220000)] })]), TODAY);
    expect(d).toMatchObject({ verdict: "needs_review", matched_bank_transaction_id: null });
  });

  it("1つの入金が2つの請求の候補になるときは、どちらも確認必要（1入金を2請求に使わない）", () => {
    const ds = judgePayments(
      inputs([recv({ deposits: [dep(D1, 220000)] }), recv({ id: R2, deposits: [dep(D1, 220000)] })]),
      TODAY,
    );
    expect(ds.map((d) => d.verdict)).toEqual(["needs_review", "needs_review"]);
  });

  it("名義が合うが金額が違えば金額不一致。手数料の許容幅以内なら確認必要", () => {
    const one = inputs([recv({ deposits: [dep(D1, 219340)] })]);
    expect(judgePayments(one, TODAY)[0]).toMatchObject({ verdict: "amount_mismatch" });
    const tol = { ...one, settings: { fee_tolerance: 660, grace_days: 30 } };
    expect(judgePayments(tol, TODAY)[0]).toMatchObject({ verdict: "needs_review", reason: expect.stringContaining("手数料") });
  });

  it("金額が合うが名義が違えば名義不一致。名義の対応表に当たれば名義一致として扱い、使った行を残す", () => {
    const base = inputs([recv({ deposits: [dep(D1, 220000, "ﾌﾘｺﾐ ﾔﾏﾀﾞ ﾀﾛｳ")] })]);
    expect(judgePayments(base, TODAY)[0]).toMatchObject({ verdict: "name_mismatch" });
    const withAlias = { ...base, aliases: [{ id: A1, payer_key: "ヤマダタロウ", partner_id: 313 }] };
    expect(judgePayments(withAlias, TODAY)[0]).toMatchObject({ verdict: "paid_candidate", alias_ids: [A1] });
  });

  it("名義の対応表は請求先が違えば使わない", () => {
    const x = inputs([recv({ deposits: [dep(D1, 220000, "ﾌﾘｺﾐ ﾔﾏﾀﾞ ﾀﾛｳ")] })], {
      aliases: [{ id: A1, payer_key: "ヤマダタロウ", partner_id: 999 }],
    });
    expect(judgePayments(x, TODAY)[0]).toMatchObject({ verdict: "name_mismatch", alias_ids: [] });
  });

  it("候補がなければ、期日を過ぎていれば未入金、期日前なら入金待ち", () => {
    const x = inputs([recv({ deposits: [dep(D3, 5000, "ﾍﾞﾂﾉﾋﾄ")] })]);
    expect(judgePayments(x, "2027-01-01")[0]).toMatchObject({ verdict: "unpaid", candidates: [] });
    expect(judgePayments(x, "2026-12-31")[0]).toMatchObject({ verdict: "awaiting" });
  });

  it("確定に使われた入金は候補にしない。確定済みの請求は判定しない", () => {
    const x = inputs([recv({ deposits: [dep(D1, 220000)] }), recv({ id: R2, matched: true })], { used_deposits: [D1] });
    const ds = judgePayments(x, TODAY);
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ receivable_id: R1, verdict: "unpaid" });
  });

  it("金額は整数で比べ、1円の差も一致にしない", () => {
    expect(judgePayments(inputs([recv({ deposits: [dep(D1, 220001)] })]), TODAY)[0]).toMatchObject({ verdict: "amount_mismatch" });
  });
});

describe("判定の実行", () => {
  it("読んだ入力で判定し、指紋つきで記録に渡す。記録されなかった（古い入力の）件数を返す", async () => {
    const store: PaymentMatchStore = {
      loadInputs: async () => inputs([recv({ deposits: [dep(D1, 220000)] })]),
      recordDecisions: vi.fn(async () => ({ recorded: 0, stale: 1 })),
    };
    const r = await runPaymentMatching(R1, { store, today: TODAY, runId: uid(99) });
    expect(r).toMatchObject({ judged: 1, recorded: 0, stale: 1, byVerdict: { paid_candidate: 1 } });
    expect(store.recordDecisions).toHaveBeenCalledWith(R1, uid(99), TODAY, [expect.objectContaining({ fingerprint: FP })]);
  });

  it("判定する請求がなければ記録を呼ばない", async () => {
    const store: PaymentMatchStore = { loadInputs: async () => inputs([]), recordDecisions: vi.fn() };
    await runPaymentMatching(R1, { store, today: TODAY });
    expect(store.recordDecisions).not.toHaveBeenCalled();
  });
});
