import { NextResponse } from "next/server";
import { z } from "zod";
import { supabaseStatementImportGateway } from "@/lib/statements/gateway";
import { importStatementCsv } from "@/lib/statements/import";
import { createUserClient } from "@/lib/supabase/server";

// 明細 CSV の上限（月数百件の明細なら十分）
const MAX_BYTES = 5 * 1024 * 1024;

const formSchema = z.object({
  walletId: z.string().uuid(),
  formatId: z.string().min(1),
});

// freee_sync_enabled: freee から明細を取り込む口座（20261130000100）。CSV は取り込まない（二重計上を防ぐ。DB でも拒否する）
const walletSchema = z.object({ kind: z.enum(["bank_account", "credit_card", "wallet"]), freee_sync_enabled: z.boolean().optional() });

/**
 * 明細 CSV のアップロード（multipart/form-data: file, walletId, formatId）。
 * 担当者の権限で登録するので、担当外の顧客には RLS で登録できない。外部への書込はしない。
 */
export async function POST(request: Request, context: { params: Promise<{ customerId: string }> }) {
  const { customerId } = await context.params;
  if (!z.string().uuid().safeParse(customerId).success) {
    return NextResponse.json({ error: "顧客IDが不正です" }, { status: 400 });
  }

  const supabase = await createUserClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) {
    return NextResponse.json({ error: "ログインしてください" }, { status: 401 });
  }

  // multipart として読めない本文（boundary 欠落・途中切れ等）は 400。ここだけを捕捉し、口座検索・取込の例外は握りつぶさない
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "アップロードの形式が不正です" }, { status: 400 });
  }
  const fields = formSchema.safeParse({ walletId: form.get("walletId"), formatId: form.get("formatId") });
  const file = form.get("file");
  if (!fields.success || !(file instanceof File)) {
    return NextResponse.json({ error: "file・walletId・formatId を指定してください" }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json({ error: "ファイルが大きすぎます（5MB まで）" }, { status: 413 });
  }

  // 口座の種類（担当外の顧客の口座は RLS で見えない）
  const { data: wallet, error: walletError } = await supabase
    .from("wallets")
    .select("kind, freee_sync_enabled")
    .eq("id", fields.data.walletId)
    .eq("customer_id", customerId)
    .maybeSingle();
  if (walletError) {
    return NextResponse.json({ error: "口座を確認できませんでした" }, { status: 500 });
  }
  const walletKind = walletSchema.safeParse(wallet);
  if (!walletKind.success) {
    return NextResponse.json({ error: "口座が見つかりません" }, { status: 404 });
  }
  if (walletKind.data.freee_sync_enabled === true) {
    return NextResponse.json(
      { error: "この口座は freee から明細を取り込む設定のため、CSV は取り込めません（「freee 連携」画面で CSV に戻せます）" },
      { status: 409 },
    );
  }

  const result = await importStatementCsv(
    {
      customerId,
      walletId: fields.data.walletId,
      walletKind: walletKind.data.kind,
      fileName: file.name,
      formatId: fields.data.formatId,
      bytes: new Uint8Array(await file.arrayBuffer()),
    },
    supabaseStatementImportGateway(supabase),
  );
  return NextResponse.json(result, { status: result.ok ? 200 : 422 });
}
