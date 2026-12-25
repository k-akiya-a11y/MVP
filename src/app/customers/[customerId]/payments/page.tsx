import Link from "next/link";
import { notFound } from "next/navigation";
import { loadPaymentsPage, type PaymentsPageData } from "@/lib/payments/page-load";
import { createUserClient } from "@/lib/supabase/server";
import { PaymentsBoard } from "./board";

export const dynamic = "force-dynamic";

export default async function PaymentsPage({ params }: { params: Promise<{ customerId: string }> }) {
  const { customerId } = await params;
  let data: PaymentsPageData | null = null;
  let failure = false;
  try {
    data = await loadPaymentsPage(await createUserClient(), customerId);
  } catch {
    // 例外の中身は画面に出さない。「請求なし」とも見せない
    failure = true;
  }
  if (!failure && !data) notFound();

  return (
    <main>
      <p>
        <Link href={`/customers/${customerId}`}>← 承認画面に戻る</Link>
        {" / "}
        <Link href={`/customers/${customerId}/freee`}>freee 連携</Link>
      </p>
      <h1>{data ? `${data.customerName}：入金確認` : "入金確認"}</h1>
      <p className="note">
        freee の未決済の請求と、銀行口座の入金を照らして、人が確認すべきものを上から並べます。判定はプログラムだけで行い（AI
        は使いません）、確定は人が行います。freee での消込（入金の登録）はしません。請求は「freee 連携」の同期で更新されます。
      </p>
      {failure || !data ? (
        <p className="error">入金確認の一覧を読み込めなかったため表示できません（「請求がない」ことを意味しません）。時間をおいて再読み込みしてください。</p>
      ) : data.rows.length === 0 ? (
        <p>未決済の請求はありません（freee 連携で同期していない場合も、ここには出ません）。</p>
      ) : (
        <PaymentsBoard customerId={customerId} rows={data.rows} isAdmin={data.isAdmin} />
      )}
    </main>
  );
}
