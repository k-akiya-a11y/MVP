import { partnerKey } from "../retrieval/normalize";
import {
  FreeeCallBudgetExceeded,
  type FreeeDeal,
  type FreeeMasters,
  type FreeeReadApi,
  type FreeeUnsettledDeal,
  type FreeeWalletTxn,
} from "./api";

/** マスタを同期する前に過去仕訳を取り込もうとした */
export class FreeeMastersNotSyncedError extends Error {
  constructor() {
    super("先にマスタを同期してください（取引先名から取引先キーを作るため）");
  }
}
/** 残りの呼出し回数では1か月分も取り込めず、この実行では1か月も進めなかった（成功扱いにしない） */
export class FreeeSyncStuckError extends Error {
  constructor(month: string) {
    super(
      `${month.slice(0, 7)} の1か月分の取込が、この実行の呼出しの上限に収まりませんでした。1か月も進めていません（上限の見直しか、月の分割が必要です）`,
    );
  }
}

/**
 * freee からの読み取り同期（設計書3章: マスタは1日1回、過去仕訳は初回に24か月分、以降は差分）。
 * ここは「freee の応答 → DB に書く行」への変換と、進め方の判定だけを行う。書込は FreeeSyncStore（DB の関数）が1回のトランザクションで行う。
 * freee への書込はしない。
 */

export type MasterRow = {
  kind: "account_item" | "partner" | "item" | "section" | "tag" | "tax";
  freee_id: number;
  name: string;
  available: boolean;
  attrs: Record<string, unknown>;
};

/** freee のマスタをマスタの写しの行にする。税区分は code を freee_id に入れる（既存の表と同じ） */
export function masterRows(m: FreeeMasters): MasterRow[] {
  return [
    ...m.accountItems.map((a) => ({
      kind: "account_item" as const,
      freee_id: a.id,
      name: a.name,
      available: a.available ?? true,
      attrs: typeof a.default_tax_code === "number" ? { default_tax_code: a.default_tax_code } : {},
    })),
    ...m.partners.map((p) => ({
      kind: "partner" as const,
      freee_id: p.id,
      name: p.name,
      available: p.available ?? true,
      // カナ名は、⑤ 入金確認で振込名義（半角カナが多い）と照らすために持つ
      attrs: p.name_kana ? { name_kana: p.name_kana } : {},
    })),
    ...m.items.map((i) => ({ kind: "item" as const, freee_id: i.id, name: i.name, available: i.available ?? true, attrs: {} })),
    ...m.sections.map((s) => ({ kind: "section" as const, freee_id: s.id, name: s.name, available: s.available ?? true, attrs: {} })),
    ...m.tags.map((t) => ({ kind: "tag" as const, freee_id: t.id, name: t.name, available: true, attrs: {} })),
    ...m.taxes.map((t) => ({ kind: "tax" as const, freee_id: t.code, name: t.name_ja ?? t.name, available: t.available ?? true, attrs: {} })),
  ];
}

export type PastEntryRow = {
  freee_source_id: number;
  entry_date: string;
  amount: number;
  direction: "income" | "expense";
  bank_description: string | null;
  bank_description_source: "wallet_txn" | "partner_name" | "none";
  partner_key: string | null;
  partner_id: number | null;
  account_item_id: number;
  tax_code: number;
  item_id: number | null;
  section_id: number | null;
  tag_ids: number[];
  description: string | null;
};

export type PastEntryCounts = { deals: number; upserted: number; skipped_multi_line: number; skipped_non_positive: number; wallet_txn_matched: number };

const txnKey = (t: { walletable_type: string; walletable_id: number; date: string; amount: number; entry_side: string }) =>
  `${t.walletable_type}:${t.walletable_id}:${t.date}:${t.amount}:${t.entry_side}`;

/** 取引の決済に使った口座（1件だけのとき）。口座以外（プライベート資金など）や複数の決済は対象外 */
function singleWalletPayment(deal: FreeeDeal) {
  const payments = deal.payments ?? [];
  if (payments.length !== 1) return null;
  const p = payments[0]!;
  if (!p.from_walletable_id || !p.from_walletable_type || p.from_walletable_type === "private_account_item") return null;
  return { walletable_type: p.from_walletable_type, walletable_id: p.from_walletable_id, date: p.date, amount: p.amount };
}

/** 摘要を探すために口座明細を読む口座と期間（決済日の最小〜最大） */
export function walletWindows(deals: FreeeDeal[]) {
  const map = new Map<string, { type: FreeeWalletTxn["walletable_type"]; id: number; from: string; to: string }>();
  for (const d of deals) {
    const p = singleWalletPayment(d);
    if (!p) continue;
    const k = `${p.walletable_type}:${p.walletable_id}`;
    const w = map.get(k);
    if (!w) map.set(k, { type: p.walletable_type, id: p.walletable_id, from: p.date, to: p.date });
    else {
      if (p.date < w.from) w.from = p.date;
      if (p.date > w.to) w.to = p.date;
    }
  }
  return [...map.values()];
}

/**
 * 取引を過去仕訳の行にする。
 * - 明細行が1行の取引だけを取り込む（過去仕訳は取引1件につき1行で、科目が1つに決まらないものは代表例にできない）
 * - 銀行の摘要表記: 同じ口座・決済日・金額・入出金の口座明細が1件だけで、その明細に当たる取引も1件だけのとき、その摘要を使う
 *   （同日・同額が複数あるときは取り違えうるので使わない）。使えなければ取引先名から取引先キーを作る
 */
export function pastEntryRows(
  deals: FreeeDeal[],
  walletTxns: FreeeWalletTxn[],
  partnerNames: ReadonlyMap<number, string>,
): { rows: PastEntryRow[]; counts: PastEntryCounts } {
  const txnsByKey = new Map<string, FreeeWalletTxn[]>();
  for (const t of walletTxns) {
    const k = txnKey(t);
    txnsByKey.set(k, [...(txnsByKey.get(k) ?? []), t]);
  }
  const dealsByKey = new Map<string, number>();
  for (const d of deals) {
    const p = singleWalletPayment(d);
    if (p) {
      const k = txnKey({ ...p, entry_side: d.type });
      dealsByKey.set(k, (dealsByKey.get(k) ?? 0) + 1);
    }
  }

  const counts: PastEntryCounts = { deals: deals.length, upserted: 0, skipped_multi_line: 0, skipped_non_positive: 0, wallet_txn_matched: 0 };
  const rows: PastEntryRow[] = [];
  for (const d of deals) {
    if (d.details.length !== 1) {
      counts.skipped_multi_line++;
      continue;
    }
    if (d.amount <= 0) {
      counts.skipped_non_positive++;
      continue;
    }
    const line = d.details[0]!;
    const p = singleWalletPayment(d);
    const k = p ? txnKey({ ...p, entry_side: d.type }) : null;
    const candidates = k ? (txnsByKey.get(k) ?? []) : [];
    const matched = k && candidates.length === 1 && dealsByKey.get(k) === 1 ? candidates[0]! : null;
    const bankDescription = matched?.description?.trim() ? matched.description.trim() : null;
    const partnerName = d.partner_id ? partnerNames.get(d.partner_id) : undefined;
    let source: PastEntryRow["bank_description_source"] = "none";
    let key: string | null = null;
    if (bankDescription) {
      source = "wallet_txn";
      key = partnerKey(bankDescription);
      counts.wallet_txn_matched++;
    } else if (partnerName) {
      source = "partner_name";
      key = partnerKey(partnerName);
    }
    rows.push({
      freee_source_id: d.id,
      entry_date: d.issue_date,
      amount: d.amount,
      direction: d.type,
      bank_description: bankDescription,
      bank_description_source: source,
      partner_key: key,
      partner_id: d.partner_id ?? null,
      account_item_id: line.account_item_id,
      tax_code: line.tax_code,
      item_id: line.item_id ?? null,
      section_id: line.section_id ?? null,
      tag_ids: line.tag_ids ?? [],
      description: line.description ?? null,
    });
  }
  counts.upserted = rows.length;
  return { rows, counts };
}

// ---- 月単位の進め方 ----

/** 過去何か月分を取り込むか（設計書3章: 初回に過去24か月分） */
export const PAST_ENTRY_MONTHS = 24;
/** 初回の取込が終わった後、毎回読み直す直近の月数（freee 側の修正・追加を反映する差分取込） */
export const PAST_ENTRY_REFRESH_MONTHS = 2;

const pad = (n: number) => String(n).padStart(2, "0");
export const monthStart = (y: number, m: number) => {
  const d = new Date(Date.UTC(y, m - 1, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-01`;
};
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return monthStart(y, m + n);
}
export function monthEnd(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m, 0));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export type PastEntryState = { from: string | null; until: string | null; nextMonth: string | null; completed: boolean };

/** 今回の範囲。初回は24か月前の月から今月まで。初回が終わっていれば、直近2か月から今月まで */
export function planPastEntryRange(state: PastEntryState, today: string): { from: string; until: string; nextMonth: string } {
  const thisMonth = `${today.slice(0, 7)}-01`;
  if (state.from && state.nextMonth && !state.completed) {
    return { from: state.from, until: state.until ?? thisMonth, nextMonth: state.nextMonth };
  }
  if (state.completed && state.from) {
    return { from: state.from, until: thisMonth, nextMonth: addMonths(thisMonth, -(PAST_ENTRY_REFRESH_MONTHS - 1)) };
  }
  const from = addMonths(thisMonth, -(PAST_ENTRY_MONTHS - 1));
  return { from, until: thisMonth, nextMonth: from };
}

export type WalletableRow = { id: number; name: string; type: "bank_account" | "credit_card" | "wallet" };
export type SyncWallet = {
  walletId: string;
  kind: "bank_account" | "credit_card" | "wallet";
  freeeWalletableId: number;
  syncedUntil: string | null;
};
export type WalletTxnRow = {
  freee_wallet_txn_id: number;
  txn_date: string;
  amount: number;
  direction: "income" | "expense";
  description: string;
  balance: number | null;
};

export type ReceivableRow = {
  source_id: number;
  partner_id: number | null;
  partner_name: string | null;
  issue_date: string;
  due_date: string | null;
  amount: number;
  open_amount: number;
};

export type FreeeSyncStore = {
  /** 取引先の名前（カナ名があればカナ名）。⑤ の請求先の名前に使う */
  loadPartnerKanaNames(customerId: string): Promise<Map<number, string>>;
  /** 写しで未決済（未決済額 > 0）・freee から消えていない取引 ID。一覧に出てこなかったときの確認の順（確認日時の古い順） */
  loadOpenReceivableSourceIds(customerId: string): Promise<number[]>;
  syncReceivables(
    customerId: string,
    rows: ReceivableRow[],
    ids: { settled: number[]; removed: number[]; checked: number[] },
    fetchStartedAt: string,
  ): Promise<{ upserted: number; settled: number; removed: number }>;
  syncMasters(customerId: string, rows: MasterRow[]): Promise<{ upserted: number; madeUnavailable: number }>;
  saveWalletables(customerId: string, rows: WalletableRow[]): Promise<void>;
  loadSyncWallets(customerId: string): Promise<SyncWallet[]>;
  importWalletTxns(
    customerId: string,
    walletId: string,
    /** 明細を読んだ freee の口座。DB がロックを取った後の設定と照合する */
    freeeWalletableId: number,
    rows: WalletTxnRow[],
    syncedUntil: string,
  ): Promise<{ inserted: number; skipped: number; suspected: number }>;
  loadPastEntryState(customerId: string): Promise<PastEntryState & { mastersSyncedAt: string | null }>;
  loadPartnerNames(customerId: string): Promise<Map<number, string>>;
  applyPastEntries(
    customerId: string,
    rows: PastEntryRow[],
    progress: { from: string; until: string; nextMonth: string; completed: boolean },
  ): Promise<number>;
};

export async function syncFreeeMasters(args: {
  customerId: string;
  companyId: number;
  accessToken: string;
  api: FreeeReadApi;
  store: FreeeSyncStore;
}) {
  const masters = await args.api.masters(args.accessToken, args.companyId);
  const walletables = await args.api.walletables(args.accessToken, args.companyId);
  const rows = masterRows(masters);
  const result = await args.store.syncMasters(args.customerId, rows);
  // 口座の一覧の写し（口座の対応付けの候補と、種類の照合に使う）
  await args.store.saveWalletables(
    args.customerId,
    walletables.map((w) => ({ id: w.id, name: w.name, type: w.type })),
  );
  const byKind: Record<string, number> = {};
  for (const r of rows) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
  return { ...byKind, walletables: walletables.length, upserted: result.upserted, unavailable: result.madeUnavailable };
}

/**
 * 過去仕訳を月単位で取り込む。1か月分（取引と、摘要を探す口座明細）を読み終えてから、その月の行と「次の月」を同じトランザクションで書く。
 * 呼出しの予算（api の CallCounter）を使い切ったら、その月は書かずに止める（次回、同じ月から続ける）。
 * 1か月も書けないまま予算が尽きたら、前に進めないので FreeeSyncStuckError にする（毎回同じ月を読み直して「完了」と返さない）。
 */
export async function syncFreeePastEntries(args: {
  customerId: string;
  companyId: number;
  accessToken: string;
  api: FreeeReadApi;
  store: FreeeSyncStore;
  today: string;
  maxMonths?: number;
}) {
  const state = await args.store.loadPastEntryState(args.customerId);
  if (!state.mastersSyncedAt) throw new FreeeMastersNotSyncedError();
  const partnerNames = await args.store.loadPartnerNames(args.customerId);
  const range = planPastEntryRange(state, args.today);
  const total: PastEntryCounts & { months: number } = {
    months: 0,
    deals: 0,
    upserted: 0,
    skipped_multi_line: 0,
    skipped_non_positive: 0,
    wallet_txn_matched: 0,
  };
  let month = range.nextMonth;
  const maxMonths = args.maxMonths ?? Number.POSITIVE_INFINITY;
  while (month <= range.until && total.months < maxMonths) {
    let deals: FreeeDeal[];
    const txns: FreeeWalletTxn[] = [];
    try {
      deals = await args.api.deals(args.accessToken, args.companyId, month, monthEnd(month));
      for (const w of walletWindows(deals)) {
        txns.push(...(await args.api.walletTxns(args.accessToken, args.companyId, { type: w.type, id: w.id }, w.from, w.to)));
      }
    } catch (error) {
      if (!(error instanceof FreeeCallBudgetExceeded)) throw error;
      if (total.months === 0) throw new FreeeSyncStuckError(month);
      // 書き終えた月までは保存済み。この月から次回続ける
      return { ...total, done: false, stoppedByCallLimit: true, nextMonth: month };
    }
    const { rows, counts } = pastEntryRows(deals, txns, partnerNames);
    const next = addMonths(month, 1);
    const completed = next > range.until;
    await args.store.applyPastEntries(args.customerId, rows, {
      from: range.from,
      until: range.until,
      // 終わったら、次回は直近の月を読み直す（planPastEntryRange が completed を見て決める）
      nextMonth: completed ? range.until : next,
      completed,
    });
    total.months++;
    for (const k of ["deals", "upserted", "skipped_multi_line", "skipped_non_positive", "wallet_txn_matched"] as const) total[k] += counts[k];
    month = next;
  }
  return { ...total, done: month > range.until, stoppedByCallLimit: false, nextMonth: month > range.until ? null : month };
}

// ---- 口座明細（wallet_txns）の取込 ----

/** 初回に取り込む日数（直近）と、2回目以降に前回の終わりから読み直す日数（freee に後から入った明細を拾う） */
export const WALLET_TXN_INITIAL_DAYS = 90;
export const WALLET_TXN_OVERLAP_DAYS = 14;

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** 今回読む期間。初回は直近90日、以降は前回の終わりの14日前から今日まで */
export function walletTxnWindow(syncedUntil: string | null, today: string): { from: string; to: string } {
  const from = syncedUntil ? addDays(syncedUntil, -WALLET_TXN_OVERLAP_DAYS) : addDays(today, -(WALLET_TXN_INITIAL_DAYS - 1));
  return { from: from > today ? today : from, to: today };
}

export type WalletTxnCounts = {
  fetched: number;
  candidates: number;
  skipped_registered_in_freee: number;
  skipped_unknown_due_amount: number;
  skipped_partially_settled: number;
  skipped_zero_amount: number;
  skipped_other_wallet: number;
};

/**
 * freee の口座明細を、明細テーブルに入れる行にする。
 * - 取り込むのは、freee でまだ取引に1円も登録されていない明細だけ（未決済額 due_amount が金額と同じ。設計書3章）。
 *   一部だけ登録された明細（0 < 未決済額 < 金額）は取り込まず、数を残す
 *   登録済みのものは仕訳候補を作る必要がない。未決済額が分からないものは、登録済みかもしれないので取り込まない（数を残す）
 * - 金額が0の明細は取引にしない（CSV と同じ）。違う口座の明細は混ぜない
 */
export function walletTxnRows(txns: FreeeWalletTxn[], wallet: SyncWallet): { rows: WalletTxnRow[]; counts: WalletTxnCounts } {
  const counts: WalletTxnCounts = {
    fetched: txns.length,
    candidates: 0,
    skipped_registered_in_freee: 0,
    skipped_unknown_due_amount: 0,
    skipped_partially_settled: 0,
    skipped_zero_amount: 0,
    skipped_other_wallet: 0,
  };
  const rows: WalletTxnRow[] = [];
  for (const t of txns) {
    if (t.walletable_type !== wallet.kind || t.walletable_id !== wallet.freeeWalletableId) {
      counts.skipped_other_wallet++;
      continue;
    }
    if (t.amount === 0) {
      counts.skipped_zero_amount++;
      continue;
    }
    if (t.due_amount === undefined || t.due_amount === null) {
      counts.skipped_unknown_due_amount++;
      continue;
    }
    if (t.due_amount === 0) {
      counts.skipped_registered_in_freee++;
      continue;
    }
    // 一部だけ取引に登録された明細（未決済額が金額と違う）は、残りの分だけの仕訳候補を作ると取り違えうるので取り込まず、数を残す
    // （freee の画面で人が処理する。未処理の明細とは区別する）
    if (t.due_amount !== Math.abs(t.amount)) {
      counts.skipped_partially_settled++;
      continue;
    }
    rows.push({
      freee_wallet_txn_id: t.id,
      txn_date: t.date,
      amount: Math.abs(t.amount),
      direction: t.entry_side,
      description: (t.description ?? "").trim(),
      balance: t.balance ?? null,
    });
  }
  counts.candidates = rows.length;
  return { rows, counts };
}

/**
 * freee から取り込む設定の口座ごとに、口座明細を読んで取り込む。口座1つ分を読み終えてから書く（途中で書かない）。
 * 呼出しの予算が尽きたら、その口座は書かずに止める。1口座も進めなければ FreeeSyncStuckError（成功扱いにしない）
 */
export async function syncFreeeWalletTxns(args: {
  customerId: string;
  companyId: number;
  accessToken: string;
  api: FreeeReadApi;
  store: FreeeSyncStore;
  today: string;
}) {
  const wallets = await args.store.loadSyncWallets(args.customerId);
  const total = { wallets: wallets.length, done: 0, fetched: 0, inserted: 0, skipped: 0, suspected: 0, not_imported: 0 };
  for (const w of wallets) {
    const win = walletTxnWindow(w.syncedUntil, args.today);
    let txns: FreeeWalletTxn[];
    try {
      txns = await args.api.walletTxns(args.accessToken, args.companyId, { type: w.kind, id: w.freeeWalletableId }, win.from, win.to);
    } catch (error) {
      if (!(error instanceof FreeeCallBudgetExceeded)) throw error;
      if (total.done === 0) throw new FreeeSyncStuckError(win.from);
      return { ...total, stoppedByCallLimit: true };
    }
    const { rows, counts } = walletTxnRows(txns, w);
    const r = await args.store.importWalletTxns(args.customerId, w.walletId, w.freeeWalletableId, rows, win.to);
    total.done++;
    total.fetched += counts.fetched;
    total.not_imported += counts.fetched - counts.candidates;
    total.inserted += r.inserted;
    total.skipped += r.skipped;
    total.suspected += r.suspected;
  }
  return { ...total, stoppedByCallLimit: false };
}

// ---- ⑤ 入金確認の請求の写し ----

/** 未決済の取引の金額の形が正しくない（未決済額が 0 以下・金額を超える）。同期全体を止める */
export class FreeeReceivableShapeError extends Error {
  constructor(dealId: number) {
    super(`freee の取引（ID ${dealId}）の金額の形が想定と違うため、請求の同期を止めました（請求は更新していません）`);
  }
}

/** 一覧に出てこなかった請求を、1回の同期で1件ずつ確かめる上限。残りは次回以降（確認日時の古い順に進む） */
export const MAX_RECEIVABLE_RECHECKS = 30;

/**
 * 未決済の収入取引を請求の写しの行にする。請求先の名前は取引先のカナ名（なければ名前）。
 * 金額の形が正しくない取引が1件でもあれば、同期全体を止める（その取引だけ除くと、既存の写しを決済済みと取り違えうるため）。
 */
export function receivableRows(deals: Pick<FreeeUnsettledDeal, "id" | "issue_date" | "due_date" | "amount" | "due_amount" | "partner_id">[], partnerNames: ReadonlyMap<number, string>) {
  const rows: ReceivableRow[] = [];
  for (const d of deals) {
    if (d.amount <= 0 || d.due_amount <= 0 || d.due_amount > d.amount) throw new FreeeReceivableShapeError(d.id);
    rows.push({
      source_id: d.id,
      partner_id: d.partner_id ?? null,
      partner_name: d.partner_id ? (partnerNames.get(d.partner_id) ?? null) : null,
      issue_date: d.issue_date,
      due_date: d.due_date ?? null,
      amount: d.amount,
      open_amount: d.due_amount,
    });
  }
  return rows;
}

/**
 * 未決済の収入取引を全件読んでから、請求の写しを更新する（途中で書かない。予算が尽きたら何も書かずに失敗）。
 * - 一覧が全件だと確かめられなければ失敗（api.unsettledIncomeDeals）
 * - 一覧に出てこなかった既存の未決済の写しは、確認日時の古い順に上限件数まで1件ずつ取得する。決済済み（未決済額0）と
 *   確かめたものだけを決済済みにし、まだ未決済ならその内容で写す。404・収入でなくなったものは入金の証拠ではないので
 *   決済済みにせず「freee から消えた」として判定から外す。上限を超えた分は残り件数を返し、次回以降に確かめる
 * - 同期の開始時刻を渡し、DB はそれより新しい同期がすでに保存されていれば保存しない
 */
export async function syncFreeeReceivables(args: {
  customerId: string;
  companyId: number;
  accessToken: string;
  api: FreeeReadApi;
  store: FreeeSyncStore;
  now?: () => Date;
}) {
  const fetchStartedAt = (args.now ?? (() => new Date()))().toISOString();
  const deals = await args.api.unsettledIncomeDeals(args.accessToken, args.companyId);
  const names = await args.store.loadPartnerKanaNames(args.customerId);
  const rows = receivableRows(deals, names);
  const listed = new Set(rows.map((r) => r.source_id));
  const missing = (await args.store.loadOpenReceivableSourceIds(args.customerId)).filter((id) => !listed.has(id));
  const settled: number[] = [];
  const removed: number[] = [];
  const checked = missing.slice(0, MAX_RECEIVABLE_RECHECKS);
  for (const id of checked) {
    const d = await args.api.deal(args.accessToken, args.companyId, id);
    if (d === null || d.type !== "income") {
      removed.push(id);
    } else if (d.status === "settled" || d.due_amount === 0) {
      settled.push(id);
    } else {
      rows.push(...receivableRows([d], names));
    }
  }
  const r = await args.store.syncReceivables(args.customerId, rows, { settled, removed, checked }, fetchStartedAt);
  return {
    fetched: deals.length,
    rechecked: checked.length,
    unconfirmed_missing: missing.length - checked.length,
    upserted: r.upserted,
    settled: r.settled,
    removed: r.removed,
  };
}
