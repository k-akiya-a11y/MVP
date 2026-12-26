import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { fetchAll } from "../supabase/fetch-all";
import {
  FreeeApiError,
  FreeeCallBudgetExceeded,
  FreeeIncompleteListError,
  FreeeUnauthorizedError,
  freeeReadApi,
  type CallCounter,
  type FetchLike,
} from "./api";
import { refreshAccessToken, type FreeeOAuthConfig } from "./oauth";
import {
  FreeeMastersNotSyncedError,
  FreeeReceivableShapeError,
  FreeeSyncStuckError,
  syncFreeeMasters,
  syncFreeePastEntries,
  syncFreeeWalletTxns,
  syncFreeeReceivables,
  type ReceivableRow,
  type FreeeSyncStore,
  type MasterRow,
  type PastEntryRow,
  type WalletTxnRow,
} from "./sync";
import { FreeeTokenStoreError, supabaseFreeeTokenStore } from "./token-store";
import {
  FreeeNeedsReauthError,
  FreeeNotConnectedError,
  FreeeRefreshNotSavedError,
  getFreeeAccessToken,
  type FreeeTokenStore,
} from "./tokens";

/**
 * freee の読み取り同期を1顧客分実行する（管理者の「今すぐ同期」と、CRON_SECRET で守った API から呼ぶ）。
 * - マスタ → 過去仕訳の順。どちらも実行記録（freee_sync_runs）を1行ずつ残し、失敗しても理由を残す
 * - freee の呼出し回数に上限を置く（設計書3章: 1日3,000回。初回の過去仕訳取込は数日に分ける）。上限に達したら、
 *   書き終えた月までで止め、次回はその続きから取り込む（失敗にはしない）
 * - アクセストークンが 401 になったら、1回だけ更新し直して続ける
 * freee への書込はしない。
 */

/** 1回の実行で freee を呼んでよい回数（1日の上限 3,000 回より十分小さくする） */
export const DEFAULT_CALL_LIMIT = 300;

/** DB の失敗は固定の文言にする（エラー文は同期の記録と画面に残るため、DB のエラー文は載せない。SQLSTATE だけ残す） */
export class FreeeSyncStoreError extends Error {}
function codeOf(error: { code?: string } | null) {
  return typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? `（コード ${error.code}）` : "";
}

/**
 * 同期の記録に残してよい失敗の説明。自分で作った固定の文言の例外だけをそのまま使い、それ以外（通信の失敗・SDK・想定外の例外）は
 * 固定の文言に置き換える（外部のエラー文にトークンや会社のデータが入っていても、記録と画面に出さない）
 */
export function safeSyncError(error: unknown): string {
  if (
    error instanceof FreeeApiError ||
    error instanceof FreeeUnauthorizedError ||
    error instanceof FreeeCallBudgetExceeded ||
    error instanceof FreeeNeedsReauthError ||
    error instanceof FreeeNotConnectedError ||
    error instanceof FreeeRefreshNotSavedError ||
    error instanceof FreeeTokenStoreError ||
    error instanceof FreeeSyncStoreError ||
    error instanceof FreeeSyncStuckError ||
    error instanceof FreeeMastersNotSyncedError ||
    error instanceof FreeeIncompleteListError ||
    error instanceof FreeeReceivableShapeError
  ) {
    return error.message;
  }
  if (error instanceof z.ZodError) return "freee または DB の応答の形が想定と違います";
  return "同期中に想定外のエラーが起きました";
}

export function supabaseFreeeSyncStore(service: SupabaseClient): FreeeSyncStore {
  return {
    async syncMasters(customerId, rows: MasterRow[]) {
      const { data, error } = await service.rpc("sync_freee_masters", { p_customer_id: customerId, p_rows: rows });
      if (error) throw new FreeeSyncStoreError(`マスタの写しの更新に失敗しました${codeOf(error)}`);
      const r = z.array(z.object({ upserted: z.number().int(), made_unavailable: z.number().int() })).length(1).parse(data)[0]!;
      return { upserted: r.upserted, madeUnavailable: r.made_unavailable };
    },
    async saveWalletables(customerId, rows) {
      const { error } = await service.rpc("save_freee_walletables", { p_customer_id: customerId, p_rows: rows });
      if (error) throw new FreeeSyncStoreError(`freee の口座の一覧の保存に失敗しました${codeOf(error)}`);
    },
    async loadSyncWallets(customerId) {
      const { data, error } = await service
        .from("wallets")
        .select("id, kind, freee_walletable_id, freee_synced_until")
        .eq("customer_id", customerId)
        .eq("freee_sync_enabled", true)
        .order("id");
      if (error) throw new FreeeSyncStoreError(`取込の対象の口座を読めませんでした${codeOf(error)}`);
      return z
        .array(
          z.object({
            id: z.string(),
            kind: z.enum(["bank_account", "credit_card", "wallet"]),
            freee_walletable_id: z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number).pipe(z.number().int().positive().safe()),
            freee_synced_until: z.string().nullable(),
          }),
        )
        .parse(data)
        .map((w) => ({ walletId: w.id, kind: w.kind, freeeWalletableId: w.freee_walletable_id, syncedUntil: w.freee_synced_until }));
    },
    async importWalletTxns(customerId, walletId, freeeWalletableId, rows: WalletTxnRow[], syncedUntil) {
      const { data, error } = await service.rpc("import_freee_wallet_txns", {
        p_customer_id: customerId,
        p_wallet_id: walletId,
        p_freee_walletable_id: freeeWalletableId,
        p_rows: rows,
        p_synced_until: syncedUntil,
      });
      if (error) throw new FreeeSyncStoreError(`口座明細の取込に失敗しました${codeOf(error)}`);
      const r = z
        .array(
          z.object({
            inserted_count: z.number().int().nonnegative(),
            skipped_duplicate_count: z.number().int().nonnegative(),
            suspected_duplicate_count: z.number().int().nonnegative(),
          }),
        )
        .length(1)
        .parse(data)[0]!;
      if (r.inserted_count + r.skipped_duplicate_count + r.suspected_duplicate_count !== rows.length) {
        throw new FreeeSyncStoreError("口座明細の取込の件数が合いません");
      }
      return { inserted: r.inserted_count, skipped: r.skipped_duplicate_count, suspected: r.suspected_duplicate_count };
    },
    async loadPartnerKanaNames(customerId) {
      const rows = await fetchAll("取引先", (from, to) =>
        service
          .from("freee_masters")
          .select("freee_id, name, attrs")
          .eq("customer_id", customerId)
          .eq("kind", "partner")
          .order("freee_id")
          .range(from, to),
      );
      const parsed = z
        .array(
          z.object({
            freee_id: z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number),
            name: z.string(),
            attrs: z.record(z.string(), z.unknown()),
          }),
        )
        .parse(rows);
      return new Map(
        parsed.map((r) => [r.freee_id, typeof r.attrs.name_kana === "string" && r.attrs.name_kana.trim() ? r.attrs.name_kana : r.name]),
      );
    },
    async loadOpenReceivableSourceIds(customerId) {
      const rows = await fetchAll("請求", (from, to) =>
        service
          .from("receivables")
          .select("source_id")
          .eq("customer_id", customerId)
          .eq("source", "freee_deal")
          .gt("open_amount", 0)
          .is("removed_at", null)
          .order("missing_checked_at", { ascending: true, nullsFirst: true })
          .order("source_id")
          .range(from, to),
      );
      return z
        .array(z.object({ source_id: z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number) }))
        .parse(rows)
        .map((r) => r.source_id);
    },
    async syncReceivables(customerId, rows: ReceivableRow[], ids, fetchStartedAt) {
      const { data, error } = await service.rpc("sync_receivables", {
        p_customer_id: customerId,
        p_rows: rows,
        p_settled_source_ids: ids.settled,
        p_removed_source_ids: ids.removed,
        p_checked_source_ids: ids.checked,
        p_fetch_started_at: fetchStartedAt,
      });
      if (error) throw new FreeeSyncStoreError(`請求の写しの更新に失敗しました${codeOf(error)}`);
      const r = z
        .array(z.object({ upserted: z.number().int().nonnegative(), settled: z.number().int().nonnegative(), removed: z.number().int().nonnegative() }))
        .length(1)
        .parse(data)[0]!;
      return r;
    },
    async loadPastEntryState(customerId) {
      const { data, error } = await service
        .from("freee_sync_state")
        .select("masters_synced_at, past_entries_from, past_entries_until, past_entries_next_month, past_entries_completed_at")
        .eq("customer_id", customerId)
        .maybeSingle();
      if (error) throw new FreeeSyncStoreError(`同期の状態を読めませんでした${codeOf(error)}`);
      const s = z
        .object({
          masters_synced_at: z.string().nullable(),
          past_entries_from: z.string().nullable(),
          past_entries_until: z.string().nullable(),
          past_entries_next_month: z.string().nullable(),
          past_entries_completed_at: z.string().nullable(),
        })
        .nullable()
        .parse(data);
      return {
        mastersSyncedAt: s?.masters_synced_at ?? null,
        from: s?.past_entries_from ?? null,
        until: s?.past_entries_until ?? null,
        nextMonth: s?.past_entries_next_month ?? null,
        completed: Boolean(s?.past_entries_completed_at),
      };
    },
    async loadPartnerNames(customerId) {
      const rows = await fetchAll("取引先", (from, to) =>
        service
          .from("freee_masters")
          .select("freee_id, name")
          .eq("customer_id", customerId)
          .eq("kind", "partner")
          .order("freee_id")
          .range(from, to),
      );
      const parsed = z
        .array(z.object({ freee_id: z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number), name: z.string() }))
        .parse(rows);
      return new Map(parsed.map((r) => [r.freee_id, r.name]));
    },
    async applyPastEntries(customerId, rows: PastEntryRow[], progress) {
      const { data, error } = await service.rpc("apply_freee_past_entries", {
        p_customer_id: customerId,
        p_rows: rows,
        p_from: progress.from,
        p_until: progress.until,
        p_next_month: progress.nextMonth,
        p_completed: progress.completed,
      });
      if (error) throw new FreeeSyncStoreError(`過去仕訳の書込に失敗しました${codeOf(error)}`);
      return z.number().int().parse(data);
    },
  };
}

type RunKind = "masters" | "wallet_txns" | "receivables" | "past_entries";

async function startRun(service: SupabaseClient, customerId: string, kind: RunKind, startedBy: string | null) {
  const { data, error } = await service
    .from("freee_sync_runs")
    .insert({ customer_id: customerId, kind, status: "running", started_by: startedBy })
    .select("id")
    .single();
  if (error) throw new FreeeSyncStoreError(`同期の実行記録を作れませんでした${codeOf(error)}`);
  return z.object({ id: z.string() }).parse(data).id;
}

async function finishRun(
  service: SupabaseClient,
  runId: string,
  result: { status: "completed" | "failed"; counts: Record<string, unknown>; apiCalls: number; error?: string },
) {
  const { error } = await service
    .from("freee_sync_runs")
    .update({
      status: result.status,
      counts: result.counts,
      api_calls: result.apiCalls,
      error: result.error ?? null,
      finished_at: new Date().toISOString(),
    })
    .eq("id", runId);
  if (error) throw new FreeeSyncStoreError(`同期の実行記録を更新できませんでした${codeOf(error)}`);
}

/** 同期の実行記録（freee_sync_runs）。テストでは差し替える */
export type FreeeSyncRunLog = {
  start(customerId: string, kind: RunKind, startedBy: string | null): Promise<string>;
  finish(runId: string, result: { status: "completed" | "failed"; counts: Record<string, unknown>; apiCalls: number; error?: string }): Promise<void>;
};

export function supabaseFreeeSyncRunLog(service: SupabaseClient): FreeeSyncRunLog {
  return { start: (c, k, b) => startRun(service, c, k, b), finish: (id, r) => finishRun(service, id, r) };
}

export type FreeeSyncDeps = {
  service: SupabaseClient;
  runLog?: FreeeSyncRunLog;
  oauth: FreeeOAuthConfig;
  fetch?: FetchLike;
  tokenStore?: FreeeTokenStore;
  syncStore?: FreeeSyncStore;
  today: string;
  callLimit?: number;
};

export async function runFreeeSync(customerId: string, deps: FreeeSyncDeps, startedBy: string | null = null) {
  const counter: CallCounter = { calls: 0, limit: deps.callLimit ?? DEFAULT_CALL_LIMIT };
  const api = freeeReadApi({ fetch: deps.fetch, counter });
  const tokenStore = deps.tokenStore ?? supabaseFreeeTokenStore(deps.service);
  const syncStore = deps.syncStore ?? supabaseFreeeSyncStore(deps.service);
  const runLog = deps.runLog ?? supabaseFreeeSyncRunLog(deps.service);
  const tokenDeps = { store: tokenStore, refresh: (rt: string) => refreshAccessToken(rt, deps.oauth, { fetch: deps.fetch }) };

  /** 401 なら1回だけトークンを更新し直してやり直す */
  async function withToken<T>(fn: (token: string, companyId: number) => Promise<T>): Promise<T> {
    const t = await getFreeeAccessToken(customerId, tokenDeps);
    try {
      return await fn(t.accessToken, t.companyId);
    } catch (error) {
      if (!(error instanceof FreeeUnauthorizedError)) throw error;
      const again = await getFreeeAccessToken(customerId, tokenDeps, { force: true });
      return fn(again.accessToken, again.companyId);
    }
  }

  const results: Record<RunKind, { status: "completed" | "failed"; counts: Record<string, unknown>; error?: string }> = {
    masters: { status: "failed", counts: {}, error: "未実行" },
    wallet_txns: { status: "failed", counts: {}, error: "未実行" },
    receivables: { status: "failed", counts: {}, error: "未実行" },
    past_entries: { status: "failed", counts: {}, error: "未実行" },
  };

  // 毎日の明細（wallet_txns）を、過去仕訳の初回取込（24か月分）より先に取り込む（呼出しの予算を取られないように）
  for (const kind of ["masters", "wallet_txns", "receivables", "past_entries"] as const) {
    if (kind !== "masters" && results.masters.status !== "completed") {
      results[kind] = { status: "failed", counts: {}, error: "マスタの同期が終わらなかったため、取り込みませんでした" };
      const runId = await runLog.start(customerId, kind, startedBy);
      await runLog.finish(runId, { ...results[kind], apiCalls: 0 });
      continue;
    }
    const runId = await runLog.start(customerId, kind, startedBy);
    const before = counter.calls;
    try {
      const counts =
        kind === "masters"
          ? await withToken((token, companyId) =>
              syncFreeeMasters({ customerId, companyId, accessToken: token, api, store: syncStore }),
            )
          : kind === "wallet_txns"
            ? await withToken((token, companyId) =>
                syncFreeeWalletTxns({ customerId, companyId, accessToken: token, api, store: syncStore, today: deps.today }),
              )
            : kind === "receivables"
              ? await withToken((token, companyId) => syncFreeeReceivables({ customerId, companyId, accessToken: token, api, store: syncStore }))
            : await withToken((token, companyId) =>
                syncFreeePastEntries({ customerId, companyId, accessToken: token, api, store: syncStore, today: deps.today }),
              );
      results[kind] = { status: "completed", counts };
    } catch (error) {
      // 失敗の説明は固定の文言だけ（外部のエラー文は記録・画面に出さない）
      results[kind] = { status: "failed", counts: {}, error: safeSyncError(error) };
    }
    await runLog.finish(runId, { ...results[kind], apiCalls: counter.calls - before });
  }
  return { results, apiCalls: counter.calls };
}
