import { describe, expect, it, vi } from "vitest";
import { FreeeIncompleteListError, freeeReadApi, type FreeeUnsettledDeal } from "@/lib/freee/api";
import {
  FreeeReceivableShapeError,
  MAX_RECEIVABLE_RECHECKS,
  masterRows,
  receivableRows,
  syncFreeeReceivables,
  type FreeeSyncStore,
} from "@/lib/freee/sync";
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
const NOW = new Date("2026-12-26T00:00:00Z");

function store(open: number[] = []) {
  const syncReceivables = vi.fn(async (...args: [string, unknown[], { settled: number[]; removed: number[]; checked: number[] }, string]) => ({
    upserted: args[1].length,
    settled: args[2].settled.length,
    removed: args[2].removed.length,
  }));
  const s = { loadPartnerKanaNames: async () => new Map([[313, "ｹﾝｼｮｳｺｷｬｸ"]]), loadOpenReceivableSourceIds: async () => open, syncReceivables };
  return { s: s as unknown as FreeeSyncStore, syncReceivables };
}
function listRoute(all: FreeeUnsettledDeal[], total = all.length) {
  return (url: URL) => ({ body: { deals: page(url, all), meta: { total_count: total } } });
}
const api = (f: ReturnType<typeof fakeFreee>, limit = 50) => freeeReadApi({ fetch: f.fetch, counter: { calls: 0, limit } });
const run = (f: ReturnType<typeof fakeFreee>, s: FreeeSyncStore, limit = 50) =>
  syncFreeeReceivables({ customerId: "c", companyId: 900001, accessToken: "t", api: api(f, limit), store: s, now: () => NOW });

describe("freee の未決済の収入取引 → 請求の写し", () => {
  it("請求先の名前は取引先のカナ名。未決済額を写す", () => {
    expect(receivableRows([deal(1, { due_amount: 100000 })], new Map([[313, "ｹﾝｼｮｳｺｷｬｸ"]]))).toEqual([
      { source_id: 1, partner_id: 313, partner_name: "ｹﾝｼｮｳｺｷｬｸ", issue_date: "2026-11-30", due_date: "2026-12-31", amount: 220000, open_amount: 100000 },
    ]);
  });

  it("金額の形が正しくない取引が1件でもあれば、同期全体を止める（その取引だけ除いて、既存の写しを決済済みと取り違えない）", async () => {
    expect(() => receivableRows([deal(1), deal(2, { due_amount: 300000 })], new Map())).toThrow(FreeeReceivableShapeError);
    const f = fakeFreee({ "/api/1/deals": listRoute([deal(1), deal(2, { due_amount: 0 })]) });
    const { s, syncReceivables } = store([2]);
    await expect(run(f, s)).rejects.toBeInstanceOf(FreeeReceivableShapeError);
    expect(syncReceivables).not.toHaveBeenCalled();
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
});

describe("一覧の全件性", () => {
  it("ページが短くても件数が total_count に届かなければ失敗にし、何も写さない", async () => {
    const f = fakeFreee({ "/api/1/deals": listRoute([deal(1), deal(2)], 3) });
    const { s, syncReceivables } = store();
    await expect(run(f, s)).rejects.toBeInstanceOf(FreeeIncompleteListError);
    expect(syncReceivables).not.toHaveBeenCalled();
  });

  it("読む間に対象がずれて同じ取引が2回出たら失敗にする", async () => {
    const all = Array.from({ length: 101 }, (_, i) => deal(i + 1));
    // 2ページ目を読む前に先頭側の1件が消え、offset がずれて、1ページ目の取引がもう一度出る（件数は合っている）
    const f = fakeFreee({
      "/api/1/deals": (url) => ({
        body: { deals: url.searchParams.get("offset") === "0" ? all.slice(0, 100) : [all[0]!], meta: { total_count: 101 } },
      }),
    });
    const { s, syncReceivables } = store();
    await expect(run(f, s)).rejects.toBeInstanceOf(FreeeIncompleteListError);
    expect(syncReceivables).not.toHaveBeenCalled();
  });
});

describe("一覧に出てこなかった既存の請求", () => {
  it("1件ずつ取得し、決済済みと確かめたものだけを決済済みにする。まだ未決済ならその内容で写す。404・収入以外は決済済みにせず「消えた」にする", async () => {
    const f = fakeFreee({
      "/api/1/deals": listRoute([deal(1)]),
      "/api/1/deals/2": () => ({ body: { deal: { ...deal(2), status: "settled", due_amount: 0 } } }),
      "/api/1/deals/3": () => ({ status: 404, body: {} }),
      "/api/1/deals/4": () => ({ body: { deal: { ...deal(4), due_amount: 50000 } } }),
      "/api/1/deals/5": () => ({ body: { deal: { ...deal(5), type: "expense" } } }),
    });
    const { s, syncReceivables } = store([1, 2, 3, 4, 5]);
    const r = await run(f, s);
    expect(r).toMatchObject({ fetched: 1, rechecked: 4, unconfirmed_missing: 0, settled: 1, removed: 2 });
    const [, rows, ids, startedAt] = syncReceivables.mock.calls[0]!;
    expect((rows as { source_id: number; open_amount: number }[]).map((x) => [x.source_id, x.open_amount])).toEqual([
      [1, 220000],
      [4, 50000],
    ]);
    expect(ids).toEqual({ settled: [2], removed: [3, 5], checked: [2, 3, 4, 5] });
    expect(startedAt).toBe(NOW.toISOString());
  });

  it(`件数が ${MAX_RECEIVABLE_RECHECKS} を超えれば、上限まで確かめて残りの件数を返す。次回は確認日時の古い順（残り）から進む`, async () => {
    const all = Array.from({ length: MAX_RECEIVABLE_RECHECKS + 5 }, (_, i) => i + 100);
    const routes: Parameters<typeof fakeFreee>[0] = { "/api/1/deals": listRoute([deal(1)]) };
    for (const id of all) routes[`/api/1/deals/${id}`] = () => ({ body: { deal: { ...deal(id), status: "settled", due_amount: 0 } } });
    // 1回目: 先頭から上限まで
    const first = store(all);
    const r1 = await run(fakeFreee(routes), first.s, 100);
    expect(r1).toMatchObject({ rechecked: MAX_RECEIVABLE_RECHECKS, unconfirmed_missing: 5, settled: MAX_RECEIVABLE_RECHECKS });
    expect(first.syncReceivables.mock.calls[0]![2].checked).toEqual(all.slice(0, MAX_RECEIVABLE_RECHECKS));
    // 2回目: DB は確認日時の古い順（未確認が先）に返すので、残りの5件から確かめる
    const rest = all.slice(MAX_RECEIVABLE_RECHECKS);
    const second = store(rest);
    const r2 = await run(fakeFreee(routes), second.s, 100);
    expect(r2).toMatchObject({ rechecked: 5, unconfirmed_missing: 0 });
    expect(second.syncReceivables.mock.calls[0]![2].checked).toEqual(rest);
  });

  it("予算が尽きたら何も写さない", async () => {
    const f = fakeFreee({ "/api/1/deals": listRoute([deal(1)]), "/api/1/deals/2": () => ({ body: { deal: { ...deal(2), status: "settled" } } }) });
    const { s, syncReceivables } = store([2]);
    await expect(run(f, s, 1)).rejects.toThrow("上限");
    expect(syncReceivables).not.toHaveBeenCalled();
  });
});
