import { describe, expect, it, vi } from "vitest";
import { freeeReadApi, type FreeeWalletTxn } from "@/lib/freee/api";
import {
  FreeeSyncStuckError,
  syncFreeeWalletTxns,
  walletTxnRows,
  walletTxnWindow,
  type FreeeSyncStore,
  type SyncWallet,
} from "@/lib/freee/sync";
import { fakeFreee } from "../fixtures/fake-freee";

// データはすべて架空
const WALLET: SyncWallet = { walletId: "w1", kind: "bank_account", freeeWalletableId: 7, syncedUntil: null };
function txn(id: number, over: Partial<FreeeWalletTxn> = {}): FreeeWalletTxn {
  return {
    id,
    date: "2026-11-02",
    amount: 9020,
    entry_side: "expense",
    walletable_type: "bank_account",
    walletable_id: 7,
    description: " ｹﾝｼｮｳﾂｳｼﾝ(ｶ ",
    due_amount: 9020,
    balance: 2803030,
    ...over,
  };
}

describe("freee の口座明細 → 明細テーブルの行", () => {
  it("freee で未登録（未決済額が0でない）の明細だけを、摘要の前後の空白を除いて取り込む", () => {
    const { rows, counts } = walletTxnRows(
      [txn(1), txn(2, { due_amount: 0 }), txn(3, { due_amount: undefined }), txn(4, { amount: 0, due_amount: 0 })],
      WALLET,
    );
    expect(rows).toEqual([
      { freee_wallet_txn_id: 1, txn_date: "2026-11-02", amount: 9020, direction: "expense", description: "ｹﾝｼｮｳﾂｳｼﾝ(ｶ", balance: 2803030 },
    ]);
    expect(counts).toEqual({
      fetched: 4,
      candidates: 1,
      skipped_registered_in_freee: 1,
      skipped_unknown_due_amount: 1,
      skipped_partially_settled: 0,
      skipped_zero_amount: 1,
      skipped_other_wallet: 0,
    });
  });

  it("一部だけ取引に登録された明細（0 < 未決済額 < 金額）は、未処理の明細と区別して取り込まず、数を残す", () => {
    const { rows, counts } = walletTxnRows([txn(1, { due_amount: 4000 }), txn(2)], WALLET);
    expect(rows.map((r) => r.freee_wallet_txn_id)).toEqual([2]);
    expect(counts.skipped_partially_settled).toBe(1);
  });

  it("違う口座・違う種類の明細は混ぜない", () => {
    const { rows, counts } = walletTxnRows([txn(1, { walletable_id: 8 }), txn(2, { walletable_type: "credit_card" })], WALLET);
    expect(rows).toEqual([]);
    expect(counts.skipped_other_wallet).toBe(2);
  });

  it("読む期間: 初回は直近90日、以降は前回の終わりの14日前から今日まで", () => {
    expect(walletTxnWindow(null, "2026-11-30")).toEqual({ from: "2026-09-02", to: "2026-11-30" });
    expect(walletTxnWindow("2026-11-20", "2026-11-30")).toEqual({ from: "2026-11-06", to: "2026-11-30" });
    expect(walletTxnWindow("2026-03-10", "2026-03-10")).toEqual({ from: "2026-02-24", to: "2026-03-10" });
  });
});

describe("口座明細の同期", () => {
  function store(wallets: SyncWallet[]) {
    const imported: { walletId: string; walletableId: number; rows: unknown[]; until: string }[] = [];
    const s: FreeeSyncStore = {
      syncMasters: vi.fn(),
      saveWalletables: vi.fn(),
      loadSyncWallets: async () => wallets,
      importWalletTxns: async (_c, walletId, walletableId, rows, until) => {
        imported.push({ walletId, walletableId, rows, until });
        return { inserted: rows.length, skipped: 0, suspected: 0 };
      },
      loadPastEntryState: vi.fn(),
      loadPartnerKanaNames: vi.fn(),
      loadOpenReceivableSourceIds: vi.fn(),
      syncReceivables: vi.fn(),
      loadPartnerNames: vi.fn(),
      applyPastEntries: vi.fn(),
    };
    return { s, imported };
  }

  it("取込をオンにした口座ごとに読み、期間の終わり（今日）までを取り込んだことにする", async () => {
    const f = fakeFreee({ "/api/1/wallet_txns": () => ({ body: { wallet_txns: [txn(1), txn(2, { due_amount: 0 })] } }) });
    const { s, imported } = store([WALLET]);
    const api = freeeReadApi({ fetch: f.fetch, counter: { calls: 0, limit: 10 } });
    const r = await syncFreeeWalletTxns({ customerId: "c", companyId: 900001, accessToken: "t", api, store: s, today: "2026-11-30" });
    expect(r).toMatchObject({ wallets: 1, done: 1, fetched: 2, inserted: 1, not_imported: 1, stoppedByCallLimit: false });
    expect(imported).toEqual([
      { walletId: "w1", walletableId: 7, rows: [expect.objectContaining({ freee_wallet_txn_id: 1 })], until: "2026-11-30" },
    ]);
    const q = f.calls[0]!.url.searchParams;
    expect([q.get("walletable_type"), q.get("walletable_id"), q.get("start_date"), q.get("end_date")]).toEqual([
      "bank_account",
      "7",
      "2026-09-02",
      "2026-11-30",
    ]);
  });

  it("予算が尽きたら、読み終えていない口座は書かない。1口座も進めなければ失敗にする", async () => {
    const f = fakeFreee({ "/api/1/wallet_txns": () => ({ body: { wallet_txns: [txn(1)] } }) });
    const two = [WALLET, { ...WALLET, walletId: "w2", freeeWalletableId: 8 }];
    const a = store(two);
    const r = await syncFreeeWalletTxns({
      customerId: "c",
      companyId: 1,
      accessToken: "t",
      api: freeeReadApi({ fetch: f.fetch, counter: { calls: 0, limit: 1 } }),
      store: a.s,
      today: "2026-11-30",
    });
    expect(r).toMatchObject({ done: 1, stoppedByCallLimit: true });
    expect(a.imported.map((i) => i.walletId)).toEqual(["w1"]);

    const b = store(two);
    await expect(
      syncFreeeWalletTxns({
        customerId: "c",
        companyId: 1,
        accessToken: "t",
        api: freeeReadApi({ fetch: f.fetch, counter: { calls: 0, limit: 0 } }),
        store: b.s,
        today: "2026-11-30",
      }),
    ).rejects.toBeInstanceOf(FreeeSyncStuckError);
    expect(b.imported).toEqual([]);
  });
});
