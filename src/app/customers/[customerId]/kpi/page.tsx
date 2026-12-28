import Link from "next/link";
import { notFound } from "next/navigation";
import { todayJst } from "@/lib/freee/admin";
import { PHASE_LABEL, WORK_CATEGORIES, loadKpiPage, reductionPermille, type KpiPageData } from "@/lib/kpi/load";
import { createUserClient } from "@/lib/supabase/server";
import { CancelCloseButton, CancelWorkTimeButton, GoLiveForm, MonthlyCloseForm, WorkTimeForm } from "./forms";

export const dynamic = "force-dynamic";

const pct = (p: number | null) => (p === null ? "—" : `${(p / 10).toFixed(1)}%`);
const hours = (min: number) => (min === 0 ? "—" : `${(min / 60).toFixed(1)}時間`);

export default async function KpiPage({ params }: { params: Promise<{ customerId: string }> }) {
  const { customerId } = await params;
  const today = todayJst();
  let data: KpiPageData | null = null;
  let failure = false;
  try {
    data = await loadKpiPage(await createUserClient(), customerId, `${today.slice(0, 7)}-01`);
  } catch {
    failure = true;
  }
  if (!failure && !data) notFound();

  return (
    <main>
      <p>
        <Link href={`/customers/${customerId}`}>← 承認画面に戻る</Link>
      </p>
      <h1>{data ? `${data.customerName}：作業時間の記録とKPI` : "作業時間の記録とKPI"}</h1>
      <p className="note">
        導入前と導入後で、各作業にかかった時間と件数を記録します（依頼書9章）。KPI はこの記録と、承認画面の確認の記録から計算します。
        記録は変更・削除できず、誤りは「取り消し」で直します。
      </p>
      {failure || !data ? (
        <p className="error">記録とKPIを読み込めなかったため表示できません。時間をおいて再読み込みしてください。</p>
      ) : (
        <>
          <h2>作業時間を記録する</h2>
          <p className="note">導入日: {data.goLiveOn ?? "未設定（未設定のあいだは「導入日から決める」は導入前になります）"}</p>
          {data.isAdmin && <GoLiveForm customerId={customerId} current={data.goLiveOn} />}
          <WorkTimeForm customerId={customerId} today={today} />

          <h2>KPI（直近12か月）</h2>
          <p className="note">
            導入前の基準（導入前の記録がある月の平均）: {data.baselineMinutes === null ? "まだありません" : hours(data.baselineMinutes)}。
            割合は、承認画面の確認の記録から数えます（確認・判定をした月）。
          </p>
          <table>
            <thead>
              <tr>
                <th>月</th>
                <th className="num">人の作業時間（導入前）</th>
                <th className="num">人の作業時間（導入後）</th>
                <th className="num">削減率</th>
                <th className="num">判定した明細</th>
                <th className="num">AI自動処理率</th>
                <th className="num">正答率</th>
                <th className="num">人間確認率</th>
                <th className="num">修正率</th>
                <th className="num">確認秒数の合計</th>
                <th className="num">月次決算までの日数</th>
              </tr>
            </thead>
            <tbody>
              {data.kpi.map((r) => (
                <tr key={r.month}>
                  <td>{r.month.slice(0, 7)}</td>
                  <td className="num">{hours(r.minutesBefore)}</td>
                  <td className="num">{hours(r.minutesAfter)}</td>
                  <td className="num">{pct(reductionPermille(r.minutesAfter, data!.baselineMinutes))}</td>
                  <td className="num">{r.judged}</td>
                  <td className="num">{pct(r.autoRate)}</td>
                  <td className="num">{pct(r.accuracy)}</td>
                  <td className="num">{pct(r.humanCheckRate)}</td>
                  <td className="num">{pct(r.correctionRate)}</td>
                  <td className="num">{r.reviewSeconds}</td>
                  <td className="num">{r.closeDays ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>月次決算の完了日</h2>
          {data.isAdmin && <MonthlyCloseForm customerId={customerId} today={today} />}
          {data.closes.length === 0 ? (
            <p>まだ記録がありません。</p>
          ) : (
            <ul>
              {data.closes.map((c) => (
                <li key={c.id}>
                  {c.targetMonth.slice(0, 7)} → {c.closedOn} {data!.isAdmin && <CancelCloseButton customerId={customerId} closeId={c.id} />}
                </li>
              ))}
            </ul>
          )}

          <h2>作業時間の記録（新しい順）</h2>
          {data.logs.length === 0 ? (
            <p>まだ記録がありません。</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>作業した日</th>
                  <th>作業</th>
                  <th>区分</th>
                  <th className="num">分</th>
                  <th className="num">件数</th>
                  <th>メモ</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {data.logs.map((l) => (
                  <tr key={l.id}>
                    <td>{l.workedOn}</td>
                    <td>{WORK_CATEGORIES[l.category]}</td>
                    <td>{PHASE_LABEL[l.phase]}</td>
                    <td className="num">{l.minutes}</td>
                    <td className="num">{l.itemCount ?? "—"}</td>
                    <td>{l.note ?? ""}</td>
                    <td>{(l.staffId === data!.myId || data!.isAdmin) && <CancelWorkTimeButton customerId={customerId} logId={l.id} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </main>
  );
}
