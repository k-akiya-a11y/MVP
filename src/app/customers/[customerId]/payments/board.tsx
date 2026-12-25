"use client";

import { useRef, useState, useTransition } from "react";
import type { PaymentRow } from "@/lib/payments/page-load";
import { VERDICT_LABEL, VERDICT_ORDER } from "@/lib/payments/page-load";
import { cancelMatch, confirmBulk, confirmMatch, runJudgment, type ActionResult } from "./actions";

const yen = (n: number) => `${n.toLocaleString("ja-JP")}円`;

/** 入金確認の一覧。確定は DB が条件（最新の判定・入力の変化・入金の未使用など）を確かめ直す。押している間は二重に送らない */
export function PaymentsBoard({ customerId, rows, isAdmin }: { customerId: string; rows: PaymentRow[]; isAdmin: boolean }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<ActionResult | null>(null);
  const shownAt = useRef(Date.now());
  const seconds = () => (Date.now() - shownAt.current) / 1000;
  const act = (f: () => Promise<ActionResult>) =>
    start(async () => {
      setResult(await f());
      shownAt.current = Date.now();
    });

  const open = rows.filter((r) => !r.match);
  const matched = rows.filter((r) => r.match);
  const notJudged = open.filter((r) => !r.decision);
  const paid = open.filter((r) => r.decision?.verdict === "paid_candidate");

  return (
    <>
      <p>
        <button type="button" disabled={pending} onClick={() => act(() => runJudgment(customerId))}>
          {pending ? "処理中…" : "判定を実行する（プログラムだけ。freee には書き込みません）"}
        </button>{" "}
        {result && (result.ok ? <span>{result.message}</span> : <span className="error">{result.error}</span>)}
      </p>
      {notJudged.length > 0 && <p className="note">まだ判定していない請求が {notJudged.length} 件あります。</p>}

      {VERDICT_ORDER.map((v) => {
        const list = open.filter((r) => r.decision?.verdict === v);
        if (list.length === 0) return null;
        return (
          <section key={v}>
            <h2>
              {VERDICT_LABEL[v]}（{list.length}件）
            </h2>
            {v === "paid_candidate" && (
              <p>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => act(() => confirmBulk(customerId, paid.map((r) => r.decision!.id), seconds()))}
                >
                  入金済（候補）をまとめて確定する
                </button>
              </p>
            )}
            <table>
              <thead>
                <tr>
                  <th>請求先</th>
                  <th>発生日</th>
                  <th>支払期日</th>
                  <th className="num">未決済額</th>
                  <th>判定の理由</th>
                  <th>候補の入金</th>
                </tr>
              </thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.receivableId}>
                    <td>{r.partnerName ?? "（請求先なし）"}</td>
                    <td>{r.issueDate}</td>
                    <td>{r.dueDate ?? "—"}</td>
                    <td className="num">{yen(r.openAmount)}</td>
                    <td>{r.decision!.reason}</td>
                    <td>
                      {r.decision!.candidates.length === 0
                        ? "なし"
                        : r.decision!.candidates.map((c) => (
                            <div key={c.bankTransactionId}>
                              {c.date ?? "?"} {c.description ?? "?"} {yen(c.amount)}（名義{c.nameMatch ? "一致" : "不一致"}
                              {c.amountDiff !== 0 ? `、差 ${c.amountDiff}円` : ""}）
                              {c.nameMatch && c.amountDiff === 0 && (
                                <button
                                  type="button"
                                  disabled={pending}
                                  onClick={() =>
                                    act(() =>
                                      confirmMatch(
                                        customerId,
                                        r.decision!.id,
                                        r.decision!.verdict === "paid_candidate" ? null : c.bankTransactionId,
                                        seconds(),
                                      ),
                                    )
                                  }
                                >
                                  この入金で確定
                                </button>
                              )}
                            </div>
                          ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}

      {matched.length > 0 && (
        <section>
          <h2>確定済み（{matched.length}件）</h2>
          <table>
            <thead>
              <tr>
                <th>請求先</th>
                <th>発生日</th>
                <th className="num">金額</th>
                <th>確定日時</th>
                {isAdmin && <th>取消（管理者）</th>}
              </tr>
            </thead>
            <tbody>
              {matched.map((r) => (
                <tr key={r.receivableId}>
                  <td>{r.partnerName ?? "（請求先なし）"}</td>
                  <td>{r.issueDate}</td>
                  <td className="num">{yen(r.amount)}</td>
                  <td>{r.match!.confirmedAt}</td>
                  {isAdmin && (
                    <td>
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => {
                          const reason = window.prompt("取消の理由");
                          if (reason) act(() => cancelMatch(customerId, r.match!.id, reason));
                        }}
                      >
                        取り消す
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}
