import { describe, expect, it, vi } from "vitest";
import { freeeReadApi, type FreeeUnsettledDeal } from "@/lib/freee/api";
import { masterRows, receivableRows, syncFreeeReceivables, type FreeeSyncStore } from "@/lib/freee/sync";
import { fakeFreee, page } from "../fixtures/fake-freee";

// データはすべて架空
const deal = (id: number, over: Partial<FreeeUnsettledDeal> = {}): FreeeUnsettledDeal => ({
  id,
  issue_date: "2026-11-30",
  due_date: "2026-12-31",
  type: "income",
  amount: 220000,
  due_amount: 220000,
  partner_id: 313,
  status: "unsettled",
  ...over,
});

describe("freee の未決済の収入取引 → 請求の写し", () => {
  it("請求先の名前は取引先のカナ名（マスタの attrs.name_kana）。未決済額を写す", () => {
    const { rows, counts } = receivableRows([deal(1, { due_amount: 100000 })], new Map([[313, "ｹﾝｼｮｳｺｷｬｸ"]]));
    expect(rows).toEqual([
      { source_id: 1, partner_id: 313, partner_name: "ｹﾝｼｮｳｺｷｬｸ", issue_date: "2026-11-30", due_date: "2026-12-31", amount: 220000, open_amount: 100000 },
    ]);
    expect(counts).toEqual({ fetched: 1, synced: 1, skipped_bad_amount: 0 });
  });

  it("未決済額が0以下・金額を超えるものは写さず、数を残す。取引先なしは名前なし", () => {
    const { rows, counts } = receivableRows(
      [deal(1, { due_amount: 0 }), deal(2, { due_amount: 300000 }), deal(3, { partner_id: null })],
      new Map(),
    );
    expect(rows.map((r) => [r.source_id, r.partner_name])).toEqual([[3, null]]);
    expect(counts.skipped_bad_amount).toBe(2);
  });

  it("マスタの同期で、取引先のカナ名を attrs に残す", () => {
    const rows = masterRows({
      accountItems: [],
      partners: [{ id: 313, name: "株式会社検証顧客", name_kana: "ｹﾝｼｮｳｺｷｬｸ" }, { id: 314, name: "名前だけ" }],
      items: [],
      sections: [],
      tags: [],
      taxes: [],
    });
    expect(rows.map((r) => r.attrs)).toEqual([{ name_kana: "ｹﾝｼｮｳｺｷｬｸ" }, {}]);
  });

  it("未決済の収入取引を全ページ読んでから、まとめて写す（読み取りだけ）", async () => {
    const all = Array.from({ length: 101 }, (_, i) => deal(i + 1));
    const f = fakeFreee({ "/api/1/deals": (url) => ({ body: { deals: page(url, all), meta: { total_count: all.length } } }) });
    const syncReceivables = vi.fn(async (_c: string, rows: unknown[]) => ({ upserted: rows.length, settled: 3 }));
    const store = { loadPartnerKanaNames: async () => new Map(), syncReceivables } as unknown as FreeeSyncStore;
    const r = await syncFreeeReceivables({
      customerId: "c",
      companyId: 900001,
      accessToken: "t",
      api: freeeReadApi({ fetch: f.fetch, counter: { calls: 0, limit: 10 } }),
      store,
    });
    expect(r).toMatchObject({ fetched: 101, synced: 101, upserted: 101, settled: 3 });
    expect(syncReceivables).toHaveBeenCalledTimes(1);
    expect(f.calls.map((c) => [c.method, c.url.searchParams.get("type"), c.url.searchParams.get("status")])).toEqual([
      ["GET", "income", "unsettled"],
      ["GET", "income", "unsettled"],
    ]);
  });

  it("予算が尽きたら何も写さない（途中まで写して決済済みと誤らない）", async () => {
    const all = Array.from({ length: 101 }, (_, i) => deal(i + 1));
    const f = fakeFreee({ "/api/1/deals": (url) => ({ body: { deals: page(url, all), meta: { total_count: all.length } } }) });
    const syncReceivables = vi.fn();
    const store = { loadPartnerKanaNames: async () => new Map(), syncReceivables } as unknown as FreeeSyncStore;
    await expect(
      syncFreeeReceivables({
        customerId: "c",
        companyId: 1,
        accessToken: "t",
        api: freeeReadApi({ fetch: f.fetch, counter: { calls: 0, limit: 1 } }),
        store,
      }),
    ).rejects.toThrow("上限");
    expect(syncReceivables).not.toHaveBeenCalled();
  });
});
