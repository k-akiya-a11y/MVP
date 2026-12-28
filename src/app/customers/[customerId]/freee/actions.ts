"use server";

import { revalidatePath } from "next/cache";
import { currentAdminId, todayJst } from "@/lib/freee/admin";
import { freeeOAuthConfigFromEnv } from "@/lib/freee/oauth";
import { runFreeeSync } from "@/lib/freee/run";
import { createServiceClient, createUserClient } from "@/lib/supabase/server";

export type WalletSyncResult = { ok: true } | { ok: false; error: string };

/** 口座を freee の口座に対応付けて、freee からの明細の取込をオン・オフする（管理者だけ。DB の関数でも管理者・種類・接続を確かめる） */
export async function setWalletFreeeSync(
  customerId: string,
  walletId: string,
  freeeWalletableId: number | null,
  enabled: boolean,
): Promise<WalletSyncResult> {
  const client = await createUserClient();
  if (!(await currentAdminId(client))) return { ok: false, error: "freee からの明細の取込は管理者だけが設定できます" };
  if (enabled && (freeeWalletableId === null || !Number.isSafeInteger(freeeWalletableId) || freeeWalletableId <= 0)) {
    return { ok: false, error: "freee の口座を選んでください" };
  }
  const { error } = await client.rpc("set_wallet_freee_sync", {
    p_wallet_id: walletId,
    p_freee_walletable_id: freeeWalletableId,
    p_enabled: enabled,
  });
  if (error) {
    // DB の拒否文は、含まれる語で判別して固定の文言に置き換える（DB の文をそのまま出さない。付加情報が出ないように）
    const known: [string, string][] = [
      ["管理者だけが設定できます", "freee からの明細の取込は管理者だけが設定できます"],
      ["freee と接続していないため", "freee と接続していないため、取込をオンにできません"],
      ["freee の口座が見つかりません", "freee の口座が見つかりません（先にマスタを同期してください）"],
      ["freee の口座の種類", "freee の口座の種類が、この口座の種類と合いません"],
      ["口座が見つかりません", "口座が見つかりません"],
    ];
    return { ok: false, error: known.find(([k]) => error.message.includes(k))?.[1] ?? "設定を保存できませんでした" };
  }
  revalidatePath(`/customers/${customerId}/freee`);
  return { ok: true };
}

export type SyncNowResult = { ok: true; masters: string; walletTxns: string; pastEntries: string } | { ok: false; error: string };

/** 管理者の「今すぐ同期」。マスタと過去仕訳を freee から読む（書込はしない）。結果の詳細は同期の記録に残る */
export async function syncFreeeNow(customerId: string): Promise<SyncNowResult> {
  const client = await createUserClient();
  const adminId = await currentAdminId(client);
  if (!adminId) return { ok: false, error: "freee の同期は管理者だけが行えます" };
  const { data: customer } = await client.from("customers").select("id").eq("id", customerId).maybeSingle();
  if (!customer) return { ok: false, error: "顧客が見つかりません" };
  let oauth;
  try {
    oauth = freeeOAuthConfigFromEnv();
  } catch {
    return { ok: false, error: "freee の設定（FREEE_CLIENT_ID など）がありません" };
  }
  try {
    const r = await runFreeeSync(customerId, { service: createServiceClient(), oauth, today: todayJst() }, adminId);
    revalidatePath(`/customers/${customerId}/freee`);
    return {
      ok: true,
      masters: r.results.masters.status,
      walletTxns: r.results.wallet_txns.status,
      pastEntries: r.results.past_entries.status,
    };
  } catch {
    return { ok: false, error: "同期を記録できませんでした。時間をおいてやり直してください" };
  }
}
