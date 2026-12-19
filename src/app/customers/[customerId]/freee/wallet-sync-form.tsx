"use client";

import { useState, useTransition } from "react";
import { setWalletFreeeSync, type WalletSyncResult } from "./actions";

/** 口座の取込元を freee にする（freee の口座を選んでオン）／CSV に戻す（オフ）。押している間は二重に送らない */
export function WalletSyncForm(props: {
  customerId: string;
  walletId: string;
  enabled: boolean;
  currentWalletableId: number | null;
  choices: { id: number; name: string }[];
  connected: boolean;
}) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<WalletSyncResult | null>(null);
  const initial = props.choices.some((c) => c.id === props.currentWalletableId) ? String(props.currentWalletableId) : "";
  const [selected, setSelected] = useState(initial);

  if (props.enabled) {
    return (
      <span>
        <button
          type="button"
          disabled={pending}
          onClick={() => start(async () => setResult(await setWalletFreeeSync(props.customerId, props.walletId, null, false)))}
        >
          CSV に戻す
        </button>
        {result && !result.ok && <span className="error"> {result.error}</span>}
      </span>
    );
  }
  if (!props.connected) return <span>freee と接続すると設定できます</span>;
  if (props.choices.length === 0) return <span>同じ種類の freee の口座がありません（先にマスタを同期してください）</span>;
  return (
    <span>
      <select value={selected} onChange={(e) => setSelected(e.target.value)} disabled={pending} aria-label="freee の口座">
        <option value="">freee の口座を選ぶ</option>
        {props.choices.map((c) => (
          <option key={c.id} value={String(c.id)}>
            {c.name}（ID {c.id}）
          </option>
        ))}
      </select>{" "}
      <button
        type="button"
        disabled={pending || selected === ""}
        onClick={() =>
          start(async () => setResult(await setWalletFreeeSync(props.customerId, props.walletId, Number(selected), true)))
        }
      >
        freee から取り込む
      </button>
      {result && !result.ok && <span className="error"> {result.error}</span>}
    </span>
  );
}
