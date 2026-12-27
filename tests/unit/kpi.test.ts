import { beforeEach, describe, expect, it, vi } from "vitest";
import { addMonths, baselineMinutes, reductionPermille } from "@/lib/kpi/load";

// 導入前後の計測とKPI（設計書 8-2）。データは架空
describe("KPI の計算", () => {
  it("導入前の基準は、導入前の記録がある月の平均（記録がない月は数えない）", () => {
    expect(baselineMinutes([{ minutesBefore: 900 }, { minutesBefore: 0 }, { minutesBefore: 840 }])).toBe(870);
    expect(baselineMinutes([{ minutesBefore: 0 }])).toBeNull();
  });

  it("削減率は 1 − 導入後 ÷ 基準 の千分率。基準・導入後の記録がなければなし", () => {
    expect(reductionPermille(300, 900)).toBe(667); // 15時間 → 5時間で約67%
    expect(reductionPermille(0, 900)).toBeNull();
    expect(reductionPermille(300, null)).toBeNull();
    expect(reductionPermille(1000, 900)).toBe(-111); // 増えたら負
  });

  it("月の加減", () => {
    expect(addMonths("2026-12-01", -11)).toBe("2026-01-01");
    expect(addMonths("2026-12-01", 1)).toBe("2027-01-01");
  });
});

const rpc = vi.fn();
vi.mock("@/lib/supabase/server", () => ({ createUserClient: async () => ({ rpc }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const C = "10000000-0000-4000-8000-000000000001";

describe("作業時間の記録の操作", async () => {
  const actions = await import("@/app/customers/[customerId]/kpi/actions");
  beforeEach(() => {
    rpc.mockReset();
    rpc.mockResolvedValue({ data: "x", error: null });
  });

  it("担当者の認証で DB の関数を呼ぶ。「導入日から決める」は phase を渡さない", async () => {
    const r = await actions.recordWorkTime(C, { category: "statement_entry", phase: "auto", workedOn: "2026-12-20", minutes: 45, itemCount: 30, note: " 月初分 " });
    expect(r).toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledWith("record_work_time", {
      p_customer_id: C,
      p_category: "statement_entry",
      p_phase: null,
      p_worked_on: "2026-12-20",
      p_minutes: 45,
      p_item_count: 30,
      p_note: "月初分",
    });
  });

  it("分数・件数・メモの形が違えば DB を呼ばない", async () => {
    for (const bad of [
      { minutes: 0 },
      { minutes: 1441 },
      { minutes: 1.5 },
      { itemCount: -1 },
      { note: "x".repeat(501) },
      { note: "a\u0000b" },
      { workedOn: "2026/12/20" },
    ]) {
      const r = await actions.recordWorkTime(C, { category: "other", phase: "before", workedOn: "2026-12-20", minutes: 10, itemCount: null, note: "", ...bad });
      expect(r.ok).toBe(false);
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it("導入日は管理者の DB の関数に渡す。空は未設定（null）。形の違う日付は送らない", async () => {
    expect(await actions.setGoLive(C, "2027-01-04")).toEqual({ ok: true });
    expect(rpc).toHaveBeenLastCalledWith("set_customer_go_live", { p_customer_id: C, p_go_live_on: "2027-01-04" });
    await actions.setGoLive(C, "");
    expect(rpc).toHaveBeenLastCalledWith("set_customer_go_live", { p_customer_id: C, p_go_live_on: null });
    rpc.mockClear();
    expect((await actions.setGoLive(C, "2027/01/04")).ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValue({ data: null, error: { message: "導入日は管理者だけが設定できます SECRET" } });
    expect(await actions.setGoLive(C, "2027-01-04")).toEqual({ ok: false, error: "この操作は管理者だけが行えます" });
  });

  it("DB の固定の拒否文だけを出し、それ以外のエラー文は出さない", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "担当外の顧客の作業時間は記録できません" } });
    expect(await actions.cancelWorkTime(C, C)).toEqual({ ok: false, error: "担当外の顧客の作業時間は記録できません" });
    // 固定の文言に外部の詳細が付いていても、表の固定の文言だけを出す
    rpc.mockResolvedValue({ data: null, error: { message: "この記録はすでに取り消されています DETAIL: SECRET-extra" } });
    expect(await actions.cancelWorkTime(C, C)).toEqual({ ok: false, error: "この記録はすでに取り消されています" });
    rpc.mockResolvedValue({ data: null, error: { message: "boom SECRET-detail" } });
    expect(JSON.stringify(await actions.recordMonthlyClose(C, "2026-11", "2026-12-10"))).not.toContain("SECRET");
  });
});
