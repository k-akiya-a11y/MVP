import { beforeEach, describe, expect, it, vi } from "vitest";

// 「freee 連携」画面の口座の設定。DB の拒否文に付加情報が付いていても、固定の文言だけを出す
const rpc = vi.fn();
vi.mock("@/lib/supabase/server", () => ({ createUserClient: async () => ({ rpc }), createServiceClient: () => ({}) }));
vi.mock("@/lib/freee/admin", () => ({ currentAdminId: async () => "admin", todayJst: () => "2026-12-26" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const C = "10000000-0000-4000-8000-000000000001";
const W = "20000000-0000-4000-8000-000000000001";

describe("口座の freee 取込の設定のエラー文", async () => {
  const { setWalletFreeeSync } = await import("@/app/customers/[customerId]/freee/actions");
  beforeEach(() => rpc.mockReset());

  it("既知の拒否文は固定の文言に置き換え、付加情報は出さない", async () => {
    rpc.mockResolvedValue({ error: { message: "freee の口座の種類（credit_card）が、この口座の種類（bank_account）と合いません DETAIL: SECRET-x" } });
    expect(await setWalletFreeeSync(C, W, 5001, true)).toEqual({ ok: false, error: "freee の口座の種類が、この口座の種類と合いません" });
    rpc.mockResolvedValue({ error: { message: "freee の口座が見つかりません（先にマスタを同期してください） SECRET-y" } });
    expect(await setWalletFreeeSync(C, W, 5001, true)).toEqual({ ok: false, error: "freee の口座が見つかりません（先にマスタを同期してください）" });
  });

  it("未知のエラー文は出さない", async () => {
    rpc.mockResolvedValue({ error: { message: "boom SECRET-z" } });
    const r = await setWalletFreeeSync(C, W, 5001, true);
    expect(r).toEqual({ ok: false, error: "設定を保存できませんでした" });
  });
});
