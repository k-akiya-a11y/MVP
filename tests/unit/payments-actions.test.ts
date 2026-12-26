import { beforeEach, describe, expect, it, vi } from "vitest";

// 「入金確認」画面の操作。DB の関数とサーバーの判定処理を偽物にして、権限の確認・引数・エラーの出し方を確かめる
const createUserClientMock = vi.fn();
const createServiceClientMock = vi.fn();
const runPaymentMatchingMock = vi.fn();
vi.mock("@/lib/supabase/server", () => ({ createUserClient: createUserClientMock, createServiceClient: createServiceClientMock }));
vi.mock("@/lib/payments/run", () => ({ runPaymentMatching: runPaymentMatchingMock, supabasePaymentMatchStore: () => ({}) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const C = "10000000-0000-4000-8000-000000000001";
const DEC = "20000000-0000-4000-8000-000000000001";
const TXN = "30000000-0000-4000-8000-000000000001";
const SECRET = "SECRET-internal-detail";

function client(opts: { user?: boolean; sees?: boolean; rpc?: { data?: unknown; error?: { message: string } | null } }) {
  const rpc = vi.fn(async () => ({ data: opts.rpc?.data ?? null, error: opts.rpc?.error ?? null }));
  return {
    rpc,
    auth: { getUser: async () => ({ data: { user: opts.user === false ? null : { id: "u" } } }) },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: opts.sees === false ? null : { id: C }, error: null }) }) }),
    }),
  };
}

beforeEach(() => {
  createUserClientMock.mockReset();
  runPaymentMatchingMock.mockReset();
});

describe("入金確認の操作", async () => {
  const actions = await import("@/app/customers/[customerId]/payments/actions");

  it("顧客が見えない担当者は、判定を実行できない（サーバーの判定処理を呼ばない）", async () => {
    createUserClientMock.mockResolvedValue(client({ sees: false }));
    expect(await actions.runJudgment(C)).toEqual({ ok: false, error: "この顧客の入金確認は行えません" });
    expect(runPaymentMatchingMock).not.toHaveBeenCalled();
  });

  it("確定は担当者の認証で DB の関数を呼ぶ。確認秒数は0〜1日に丸める", async () => {
    const c = client({});
    createUserClientMock.mockResolvedValue(c);
    expect(await actions.confirmMatch(C, DEC, TXN, -5)).toEqual({ ok: true, message: "確定しました" });
    expect(c.rpc).toHaveBeenCalledWith("confirm_payment_match", { p_decision_id: DEC, p_bank_transaction_id: TXN, p_review_seconds: 0 });
  });

  it("DB の固定の拒否文はそのまま出し、それ以外のエラー文は出さない", async () => {
    createUserClientMock.mockResolvedValue(client({ rpc: { error: { message: "この判定は古くなりました。画面を読み直してください" } } }));
    expect(await actions.confirmMatch(C, DEC, null, 3)).toEqual({ ok: false, error: "この判定は古くなりました。画面を読み直してください" });
    // 固定の文言に付加情報が付いていても、表の固定の文言だけを出す
    createUserClientMock.mockResolvedValue(client({ rpc: { error: { message: `この判定は古くなりました。画面を読み直してください DETAIL: ${SECRET}` } } }));
    expect(await actions.confirmMatch(C, DEC, null, 3)).toEqual({ ok: false, error: "この判定は古くなりました。画面を読み直してください" });
    createUserClientMock.mockResolvedValue(client({ rpc: { error: { message: `boom ${SECRET}` } } }));
    const r = await actions.confirmMatch(C, DEC, null, 3);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("まとめての承認は、確定できなかった件数も返す", async () => {
    createUserClientMock.mockResolvedValue(
      client({ rpc: { data: [{ decision_id: DEC, match_id: TXN, error: null }, { decision_id: TXN, match_id: null, error: "古くなりました" }] } }),
    );
    const r = await actions.confirmBulk(C, [DEC, TXN], 10);
    expect(r).toEqual({ ok: true, message: "1件を確定しました。1件は条件に合わないため確定していません（画面を読み直してください）" });
  });

  it("取消は理由が必要。形の正しくない ID は DB に送らない", async () => {
    const c = client({});
    createUserClientMock.mockResolvedValue(c);
    expect((await actions.cancelMatch(C, TXN, "  ")).ok).toBe(false);
    expect((await actions.confirmMatch(C, "not-a-uuid", null, 1)).ok).toBe(false);
    expect(c.rpc).not.toHaveBeenCalled();
  });
});
