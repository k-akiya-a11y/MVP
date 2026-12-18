# レビュー依頼（デスクトップの Codex 用）: B1-2 と docs/handoff-2026-12

Switch 上の MVP Reviewer が起動できないあいだ、k-aki がデスクトップの Codex に渡す指示文です。下の「指示文」をそのまま貼ってください。結果は Codex が `docs/reviews/2026-12-18-b1-2-and-handoff.md`（ブランチ `review/2026-12-18`）に書きます。

- 対象1: `feat/freee-wallet-txns`（B1-2）。範囲は `b4042a7..ad04c6b`（B1-1 の上の4コミット）
- 対象2: `docs/handoff-2026-12`（文書だけ）。範囲は `ad04c6b..origin/docs/handoff-2026-12`
- 実装者（MVP Builder）は、この結果を受けて必須の修正だけを直し、再レビューの指示文を `docs/reviews/` に用意します。レビューする側は修正をしません。

## 指示文

```
あなたはこのリポジトリの独立レビュー担当です。コードは変更しないでください（修正は実装者が行います）。
AGENTS.md（特に4章 Human Approval、5章 判断ログ、7章 セキュリティ）と docs/handoff/codex-handoff.md を先に読んでください。

git fetch origin のあと、次の2つをレビューしてください。

1. B1-2: git diff b4042a7..origin/feat/freee-wallet-txns
   freee の口座明細（wallet_txns）を明細テーブルに取り込む変更です（読み取りだけ）。特に見てほしい点:
   (1) 二重計上の経路が残っていないか（CSV で取り込んだ後に freee を有効にする順、freee の後に CSV に戻す順、同時実行）
   (2) supabase/migrations/20261130000100_freee_wallet_txns.sql のトリガーと set_wallet_freee_sync・import_freee_wallet_txns の権限
       （担当者が取込元の設定を変えられないこと、service_role 以外が取込関数を呼べないこと）
   (3) due_amount が 0 でない明細だけを「未登録」として取り込む判定（src/lib/freee/sync.ts の walletTxnRows）
   (4) 件数・金額が取込記録（statement_imports）の照合の制約と合うこと
   (5) freee に書き込む経路・トークンや外部のエラー文が画面や記録に出る経路がないこと

2. 文書: git diff origin/feat/freee-wallet-txns..origin/docs/handoff-2026-12
   引き継ぎ資料の更新、docs/pr/ の PR 本文、設計書3章「承認後の登録（B2）」、docs/freee-reconciliation-check.md。
   リポジトリの実際（ブランチ・コミット・レビュー状況）と食い違う記述、AGENTS.md 4章に反する設計、
   本番や本物の顧客の事業所に触れうる手順がないかを確かめてください。

可能なら npm ci --ignore-scripts、npm run lint、npm run typecheck、npm test を実行し、結果を書いてください。
DB テスト（tests/db/freee-*.test.ts）は TEST_DATABASE_URL の Postgres があるときだけ実行し、なければ「未実行」と書いてください。

結果は docs/reviews/2026-12-18-b1-2-and-handoff.md に、次の形で書いて、ブランチ review/2026-12-18 に commit・push してください。
- 対象（ブランチと head の SHA）
- 必須の修正（番号つき。ファイル:行、何が起きるか、どう確かめるか）
- 推奨（必須ではないもの）
- 実行したコマンドと結果
- 判定（必須の修正なし／あり）
```
