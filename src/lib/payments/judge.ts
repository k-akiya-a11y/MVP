import { z } from "zod";
import { partnerKey } from "../retrieval/normalize";

/**
 * ⑤ 入金確認の判定（設計書 11-2）。プログラムだけで判定し、AI は呼ばない。
 * 入力は DB の load_payment_match_inputs が1つのスナップショットで返したもの。判定は DB の record_payment_match_decisions が
 * ロックを取ってから指紋を計算し直し、読んだときと同じ請求だけを記録する（古い入力での判定は記録されない）。
 *
 * 名義の一致: 振込名義（入金の摘要）を取引先キー（設計書6章）に正規化し、請求先の名前のキーと完全一致するか、
 * 名義の対応表（payer_key → 請求先 partner_id）に当たるか。類似度は使わない。
 * 合算・分割は扱わない（1入金と1請求の組だけ。それ以外は「確認必要」）。金額は整数で比べる。
 */

const id = z.string().uuid();
const yen = z.number().int().safe();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const paymentMatchInputsSchema = z.object({
  settings: z.object({ fee_tolerance: yen.nonnegative(), grace_days: z.number().int().nonnegative() }),
  receivables: z.array(
    z.object({
      id,
      partner_id: z.number().int().nullable(),
      partner_name: z.string().nullable(),
      issue_date: date,
      due_date: date.nullable(),
      open_amount: yen.positive(),
      matched: z.boolean(),
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      deposits: z.array(z.object({ id, txn_date: date, amount: yen.positive(), description: z.string() })),
    }),
  ),
  aliases: z.array(z.object({ id, payer_key: z.string(), partner_id: z.number().int() })),
  used_deposits: z.array(id),
});
export type PaymentMatchInputs = z.infer<typeof paymentMatchInputsSchema>;

export type Verdict = "paid_candidate" | "amount_mismatch" | "name_mismatch" | "needs_review" | "unpaid" | "awaiting";

export type Candidate = { bank_transaction_id: string; amount: number; name_match: boolean; amount_diff: number };

export type PaymentDecision = {
  receivable_id: string;
  verdict: Verdict;
  reason: string;
  candidates: Candidate[];
  matched_bank_transaction_id: string | null;
  alias_ids: string[];
  fingerprint: string;
};

/** 判定のログに残す候補の上限（同じ請求に大量の入金が当たっても、ログを膨らませない） */
const MAX_CANDIDATES = 20;

export function judgePayments(inputs: PaymentMatchInputs, today: string): PaymentDecision[] {
  const used = new Set(inputs.used_deposits);
  const tolerance = inputs.settings.fee_tolerance;
  const open = inputs.receivables.filter((r) => !r.matched);

  // 請求ごとの候補（未使用の入金のうち、名義か金額が合うもの）
  const evaluated = open.map((r) => {
    const recvKey = r.partner_name ? partnerKey(r.partner_name) : null;
    const aliasIds: string[] = [];
    const candidates: Candidate[] = [];
    for (const d of r.deposits) {
      if (used.has(d.id)) continue;
      const payerKey = partnerKey(d.description);
      let nameMatch = payerKey !== null && recvKey !== null && payerKey === recvKey;
      if (payerKey !== null && r.partner_id !== null) {
        const hit = inputs.aliases.find((a) => a.payer_key === payerKey && a.partner_id === r.partner_id);
        if (hit) {
          nameMatch = true;
          if (!aliasIds.includes(hit.id)) aliasIds.push(hit.id);
        }
      }
      const diff = d.amount - r.open_amount;
      if (nameMatch || diff === 0) candidates.push({ bank_transaction_id: d.id, amount: d.amount, name_match: nameMatch, amount_diff: diff });
    }
    return { r, candidates, aliasIds };
  });

  // 名義と金額がどちらも合う入金が、2つ以上の請求の候補になっていないか
  const exactUse = new Map<string, number>();
  for (const e of evaluated) {
    for (const c of e.candidates) if (c.name_match && c.amount_diff === 0) exactUse.set(c.bank_transaction_id, (exactUse.get(c.bank_transaction_id) ?? 0) + 1);
  }

  return evaluated.map(({ r, candidates, aliasIds }) => {
    const base = { receivable_id: r.id, candidates: candidates.slice(0, MAX_CANDIDATES), alias_ids: aliasIds, fingerprint: r.fingerprint };
    const exact = candidates.filter((c) => c.name_match && c.amount_diff === 0);
    const nameOnly = candidates.filter((c) => c.name_match && c.amount_diff !== 0);
    const amountOnly = candidates.filter((c) => !c.name_match && c.amount_diff === 0);
    const decide = (verdict: Verdict, reason: string, matched: string | null = null): PaymentDecision => ({
      ...base,
      verdict,
      reason,
      matched_bank_transaction_id: matched,
    });

    if (exact.length === 1 && nameOnly.length === 0 && amountOnly.length === 0) {
      const only = exact[0]!;
      if ((exactUse.get(only.bank_transaction_id) ?? 0) > 1) {
        return decide("needs_review", "名義と金額が合う入金が、ほかの請求の候補にもなっています");
      }
      return decide("paid_candidate", "名義と金額が合う入金が1件だけあります", only.bank_transaction_id);
    }
    if (exact.length + nameOnly.length + amountOnly.length > 1) {
      return decide("needs_review", "候補の入金が2件以上あります（同額の複数・合算・分割の可能性）");
    }
    if (nameOnly.length === 1) {
      const diff = nameOnly[0]!.amount_diff;
      if (tolerance > 0 && Math.abs(diff) <= tolerance) {
        return decide("needs_review", `名義が合う入金の金額が ${diff} 円違います（振込手数料の差引きの可能性）`);
      }
      return decide("amount_mismatch", `名義が合う入金の金額が ${diff} 円違います`);
    }
    if (amountOnly.length === 1) {
      return decide("name_mismatch", "金額が合う入金がありますが、名義が一致しません");
    }
    const due = r.due_date ?? r.issue_date;
    return today > due
      ? decide("unpaid", "候補の入金がなく、支払期日を過ぎています")
      : decide("awaiting", "候補の入金がまだありません（支払期日前）");
  });
}
