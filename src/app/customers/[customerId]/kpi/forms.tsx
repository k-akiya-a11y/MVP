"use client";

import { useState, useTransition } from "react";
import { WORK_CATEGORIES } from "@/lib/kpi/load";
import { cancelMonthlyClose, cancelWorkTime, recordMonthlyClose, recordWorkTime, setGoLive, type KpiActionResult } from "./actions";

function Message({ r }: { r: KpiActionResult | null }) {
  if (!r) return null;
  return r.ok ? <span> 記録しました</span> : <span className="error"> {r.error}</span>;
}

/** 作業時間の記録の追加。押している間は二重に送らない */
export function WorkTimeForm({ customerId, today }: { customerId: string; today: string }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<KpiActionResult | null>(null);
  const [f, setF] = useState({ category: "statement_entry", phase: "auto", workedOn: today, minutes: "", itemCount: "", note: "" });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const r = await recordWorkTime(customerId, {
            category: f.category as keyof typeof WORK_CATEGORIES,
            phase: f.phase as "before" | "after" | "auto",
            workedOn: f.workedOn,
            minutes: Number(f.minutes),
            itemCount: f.itemCount === "" ? null : Number(f.itemCount),
            note: f.note,
          });
          setResult(r);
          if (r.ok) setF({ ...f, minutes: "", itemCount: "", note: "" });
        });
      }}
    >
      <select value={f.category} onChange={set("category")} aria-label="作業の種類">
        {Object.entries(WORK_CATEGORIES).map(([k, v]) => (
          <option key={k} value={k}>
            {v}
          </option>
        ))}
      </select>{" "}
      <select value={f.phase} onChange={set("phase")} aria-label="導入前・導入後">
        <option value="auto">導入日から決める</option>
        <option value="before">導入前</option>
        <option value="after">導入後</option>
      </select>{" "}
      <input type="date" value={f.workedOn} max={today} onChange={set("workedOn")} aria-label="作業した日" />{" "}
      <input type="number" min={1} max={1440} value={f.minutes} onChange={set("minutes")} placeholder="分" aria-label="分数" required />{" "}
      <input type="number" min={0} value={f.itemCount} onChange={set("itemCount")} placeholder="件数" aria-label="件数" />{" "}
      <input type="text" maxLength={500} value={f.note} onChange={set("note")} placeholder="メモ" aria-label="メモ" />{" "}
      <button type="submit" disabled={pending}>
        記録する
      </button>
      <Message r={result} />
    </form>
  );
}

export function CancelWorkTimeButton({ customerId, logId }: { customerId: string; logId: string }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<KpiActionResult | null>(null);
  return (
    <>
      <button type="button" disabled={pending} onClick={() => start(async () => setResult(await cancelWorkTime(customerId, logId)))}>
        取り消す
      </button>
      {result && !result.ok && <span className="error"> {result.error}</span>}
    </>
  );
}

/** 導入日（管理者だけ）。空にして保存すると未設定に戻す */
export function GoLiveForm({ customerId, current }: { customerId: string; current: string | null }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<KpiActionResult | null>(null);
  const [value, setValue] = useState(current ?? "");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => setResult(await setGoLive(customerId, value)));
      }}
    >
      <input type="date" value={value} onChange={(e) => setValue(e.target.value)} aria-label="導入日" />{" "}
      <button type="submit" disabled={pending}>
        導入日を保存する
      </button>
      {result && (result.ok ? <span> 保存しました（記録済みの作業時間の区分は変わりません）</span> : <span className="error"> {result.error}</span>)}
    </form>
  );
}

/** 月次決算の完了日（管理者だけ） */
export function MonthlyCloseForm({ customerId, today }: { customerId: string; today: string }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<KpiActionResult | null>(null);
  const [month, setMonth] = useState(today.slice(0, 7));
  const [closedOn, setClosedOn] = useState(today);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => setResult(await recordMonthlyClose(customerId, month, closedOn)));
      }}
    >
      <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} aria-label="対象の月" />{" "}
      <input type="date" value={closedOn} max={today} onChange={(e) => setClosedOn(e.target.value)} aria-label="完了日" />{" "}
      <button type="submit" disabled={pending}>
        完了日を記録する
      </button>
      <Message r={result} />
    </form>
  );
}

export function CancelCloseButton({ customerId, closeId }: { customerId: string; closeId: string }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<KpiActionResult | null>(null);
  return (
    <>
      <button type="button" disabled={pending} onClick={() => start(async () => setResult(await cancelMonthlyClose(customerId, closeId)))}>
        取り消す
      </button>
      {result && !result.ok && <span className="error"> {result.error}</span>}
    </>
  );
}
