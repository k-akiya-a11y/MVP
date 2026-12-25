import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { fetchAll } from "../supabase/fetch-all";
import type { Verdict } from "./judge";

/**
 * 「入金確認」画面のデータ（担当者の権限で読む。RLS で担当顧客だけ）。
 * 請求ごとに最新の判定と、有効な確定を並べる。未決済の請求と、確定済みの請求（取消の対象）を出す。
 */

export type PaymentRow = {
  receivableId: string;
  partnerName: string | null;
  issueDate: string;
  dueDate: string | null;
  amount: number;
  openAmount: number;
  decision: {
    id: string;
    verdict: Verdict;
    reason: string;
    judgedOn: string;
    candidates: { bankTransactionId: string; amount: number; nameMatch: boolean; amountDiff: number; date: string | null; description: string | null }[];
    matchedBankTransactionId: string | null;
  } | null;
  match: { id: string; bankTransactionId: string; confirmedAt: string } | null;
};

export type PaymentsPageData = { customerName: string; isAdmin: boolean; rows: PaymentRow[] };

const yen = z.union([z.number(), z.string().regex(/^-?\d+$/)]).transform(Number).pipe(z.number().int().safe());
const verdict = z.enum(["paid_candidate", "amount_mismatch", "name_mismatch", "needs_review", "unpaid", "awaiting"]);

/** 顧客が見えなければ null。読めなければ例外（画面は固定の文言で「読めなかった」と表示する） */
export async function loadPaymentsPage(client: SupabaseClient, customerId: string): Promise<PaymentsPageData | null> {
  const customer = await client.from("customers").select("name").eq("id", customerId).maybeSingle();
  if (customer.error) throw new Error("顧客を読めませんでした");
  if (!customer.data) return null;
  const name = z.object({ name: z.string() }).parse(customer.data).name;

  const [admin, receivables, decisions, matches] = await Promise.all([
    client.rpc("is_admin"),
    fetchAll("請求", (f, t) =>
      client
        .from("receivables")
        .select("id, partner_name, issue_date, due_date, amount, open_amount")
        .eq("customer_id", customerId)
        .is("removed_at", null)
        .order("issue_date")
        .order("id")
        .range(f, t),
    ),
    fetchAll("判定", (f, t) =>
      client
        .from("payment_match_decisions")
        .select("id, receivable_id, verdict, reason, judged_on, candidates, matched_bank_transaction_id, created_at")
        .eq("customer_id", customerId)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(f, t),
    ),
    fetchAll("確定", (f, t) =>
      client
        .from("payment_matches")
        .select("id, receivable_id, bank_transaction_id, confirmed_at")
        .eq("customer_id", customerId)
        .eq("status", "active")
        .order("id")
        .range(f, t),
    ),
  ]);
  if (admin.error) throw new Error("権限を確認できませんでした");

  const recv = z
    .array(
      z.object({
        id: z.string(),
        partner_name: z.string().nullable(),
        issue_date: z.string(),
        due_date: z.string().nullable(),
        amount: yen,
        open_amount: yen,
      }),
    )
    .parse(receivables);
  const decs = z
    .array(
      z.object({
        id: z.string(),
        receivable_id: z.string(),
        verdict,
        reason: z.string(),
        judged_on: z.string(),
        candidates: z.array(z.object({ bank_transaction_id: z.string(), amount: yen, name_match: z.boolean(), amount_diff: yen })),
        matched_bank_transaction_id: z.string().nullable(),
      }),
    )
    .parse(decisions);
  const ms = z
    .array(z.object({ id: z.string(), receivable_id: z.string(), bank_transaction_id: z.string(), confirmed_at: z.string() }))
    .parse(matches);

  // 最新の判定（作成日時の新しい順に並んでいるので、最初に出てきたもの）
  const latest = new Map<string, (typeof decs)[number]>();
  for (const d of decs) if (!latest.has(d.receivable_id)) latest.set(d.receivable_id, d);
  const matchBy = new Map(ms.map((m) => [m.receivable_id, m]));

  // 候補の入金の日付・摘要
  const txnIds = [...new Set([...latest.values()].flatMap((d) => d.candidates.map((c) => c.bank_transaction_id)))];
  const txns = new Map<string, { date: string; description: string }>();
  for (let i = 0; i < txnIds.length; i += 200) {
    const chunk = txnIds.slice(i, i + 200);
    const res = await client.from("bank_transactions").select("id, txn_date, description").in("id", chunk);
    if (res.error) throw new Error("入金を読めませんでした");
    for (const t of z.array(z.object({ id: z.string(), txn_date: z.string(), description: z.string() })).parse(res.data)) {
      txns.set(t.id, { date: t.txn_date, description: t.description });
    }
  }

  const rows: PaymentRow[] = recv
    .filter((r) => r.open_amount > 0 || matchBy.has(r.id))
    .map((r) => {
      const d = latest.get(r.id);
      const m = matchBy.get(r.id);
      return {
        receivableId: r.id,
        partnerName: r.partner_name,
        issueDate: r.issue_date,
        dueDate: r.due_date,
        amount: r.amount,
        openAmount: r.open_amount,
        decision: d
          ? {
              id: d.id,
              verdict: d.verdict,
              reason: d.reason,
              judgedOn: d.judged_on,
              matchedBankTransactionId: d.matched_bank_transaction_id,
              candidates: d.candidates.map((c) => ({
                bankTransactionId: c.bank_transaction_id,
                amount: c.amount,
                nameMatch: c.name_match,
                amountDiff: c.amount_diff,
                date: txns.get(c.bank_transaction_id)?.date ?? null,
                description: txns.get(c.bank_transaction_id)?.description ?? null,
              })),
            }
          : null,
        match: m ? { id: m.id, bankTransactionId: m.bank_transaction_id, confirmedAt: m.confirmed_at } : null,
      };
    });
  return { customerName: name, isAdmin: admin.data === true, rows };
}

/** 画面での並び（人が確認すべきものを上に）。確定済みは最後 */
export const VERDICT_ORDER: Verdict[] = ["needs_review", "amount_mismatch", "name_mismatch", "unpaid", "paid_candidate", "awaiting"];
export const VERDICT_LABEL: Record<Verdict, string> = {
  needs_review: "確認必要",
  amount_mismatch: "金額不一致",
  name_mismatch: "名義不一致",
  unpaid: "未入金（期日超過）",
  paid_candidate: "入金済（候補）",
  awaiting: "入金待ち",
};
