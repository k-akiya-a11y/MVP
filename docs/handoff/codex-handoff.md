# Codex への引き継ぎ資料（2026-12-18 時点）

この文書は、結乃社 AI経理MVP の開発を OpenAI Codex が引き継ぐための資料です。これ1つで「何を作っているか・どこまでできたか・次に何をするか」が分かるように書いています。ルールの正本は [AGENTS.md](../../AGENTS.md)（＝CLAUDE.md）、設計の正本は [docs/design.md](../design.md) です。この資料と食い違う場合はそちらが優先します。

> 状態（ブランチ・CI・件数）は 2026-12-18 時点の観測です。作業を始めるときは「2. リポジトリとブランチの状態」のコマンドで最新を確かめてください。
>
> **2026-12-18 追記（Claude Code / MVP Builder）**: 初版はブランチ `claude/project-thread-p5yycf`（PR #4 の head `4dd9756` ＋ この文書の1コミット）にだけあり、11月下旬に push した `verify/real-env-prep`・`feat/freee-read`・`feat/freee-wallet-txns` が載っていなかったため、2章・6〜10章を実際に合わせて直しました。この文書は以後、ブランチ `docs/handoff-2026-12`（`feat/freee-wallet-txns` の上）で更新します。現在の役割は「Claude Code（MVP Builder）が実装、Codex（MVP Reviewer）が独立レビュー」で、レビューで必須修正なしになったまとまりだけを完了とします。

---

## 0. 最初に読む順番

1. [AGENTS.md](../../AGENTS.md) … 守るルール（特に4章 Human Approval、5章 判断ログ、7章 セキュリティ）
2. この資料 … 現状と次の作業
3. [docs/design.md](../design.md) … 技術設計（3章 freee、4章 Gmail/Drive、5章 顧客ルール、6章 過去仕訳、7章 確信度、8章 ログ）
4. [docs/requirements.md](../requirements.md) … 依頼書（何を作りたいか、KPI、成功条件）
5. [docs/development-rules.md](../development-rules.md) と [docs/completion-checklist.md](../completion-checklist.md) … 変更・検証・リリースの判定基準

---

## 1. プロジェクトの概要

- **目的**: 経理BPO 結乃社の自社業務を AI で高生産性化する。「人が月15時間かけている1社分の経理を5時間にできるか」を実測し、**人間作業時間50%以上削減**で MVP 成功とする。
- **基本方針**: AI は提案（JSON）を返すだけ。確信度はプログラムが計算する。freee・Gmail への書込は人の承認後に `src/lib/execution/` だけが行う。メールは下書きまで（送信 API を呼ぶコードを書かない）。
- **機能と開発順序**: ① 明細→仕訳候補 → ⑤ 入金確認→未入金一覧 → ③ 請求データ→請求書 ＋ ④ 請求書→メール下書き → ② 証憑→仕訳候補。
- **初回提供範囲（2026-10-24 Ken 承認）**: 「CSV取込 → 仕訳候補 → 人の確認」から段階提供する。freee 連携・⑤・③④・② は後続。これは範囲の承認で、本番公開・マージの承認ではない（[設計書末尾「Kenに決めてほしいこと」1](../design.md#kenに決めてほしいこと)）。
- **関係者**: Ken（業務要件・リスク受容・リリース可否を判断する唯一の人）。これまでは Claude Code が実装、Codex が独立レビューを担当してきた（[development-rules.md](../development-rules.md)「役割と変更の単位」）。

---

## 2. リポジトリとブランチの状態

リポジトリ: `k-akiya-a11y/MVP`（GitHub 上の表記。URL は大文字小文字を区別しない）

### ブランチと PR

| PR | ブランチ（head → base） | 状態 | 中身 |
| --- | --- | --- | --- |
| #1 | `claude/project-thread-gw51wd` → `main` | マージ済み（2026-10-22） | 設計書・ルール・ディレクトリの骨組み |
| #3 | `docs/shared-development-rules` → `claude/project-thread-gw51wd` | マージ済み | 共有開発ルール・完成チェックリスト |
| **#2** | `claude/project-thread-xd7oh4` → `main` | **マージ済み**（2026-12-20、merge commit `c24d5f3`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | 機能①: データモデル・明細CSV取込・仕訳候補と確信度・承認画面・判断ログ |
| **#4** | `fix/csv-integrity-and-proposal-hold` → `main` | **マージ済み**（2026-12-20、merge commit `831a7c5`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | #2 の上に積んだ修正と補助機能（CSV 整合性、保留の保護、顧客ルール・文章メモの版管理画面、過去仕訳の品質確認、確認履歴・取込記録・明細一覧画面、AI 遅延結果の扱い、PG16/17 の DB・アップグレード・並行・バックアップ復元テスト） |
| **#6** | `verify/real-env-prep` → `main` | **マージ済み**（2026-12-20、merge commit `b232811`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | 本物の環境での確認の準備（段階12）。Claude API を呼ばない偽のモデル、起動前チェック（実効値・検証用プロジェクトの許可リスト）、権限確認スクリプトの拡張、照合 SQL。`src/` は変更なし。PR 本文: [docs/pr/verify-real-env-prep.md](../pr/verify-real-env-prep.md) |
| **#7** | `feat/freee-read` → `main` | **マージ済み**（2026-12-20、merge commit `14bea43`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | B1-1: freee 接続（OAuth・Vault・ロック付き更新）、マスタと過去仕訳（取引）の読み取り同期、「freee 連携」画面。書込なし。PR 本文: [docs/pr/feat-freee-read.md](../pr/feat-freee-read.md) |
| **#8** | `feat/freee-wallet-txns` → `main` | **マージ済み**（2026-12-20、merge commit `07e0e3f`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | B1-2: freee の口座明細（wallet_txns、未登録のもの）を明細テーブルに取り込む。口座ごとに取込元を CSV か freee に限る。PR 本文: [docs/pr/feat-freee-wallet-txns.md](../pr/feat-freee-wallet-txns.md) |
| **#9** | `docs/handoff-2026-12` → `main` | **マージ済み**（2026-12-20、merge commit `16269ee`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | この文書の更新、PR 本文、承認後の freee 登録（B2）の設計追記と消込の検証手順（docs だけ） |
| **#10** | `design/payment-matching` → `main` | **マージ済み**（2026-12-20、merge commit `de3d1c1`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | ⑤ 入金確認の設計追記（設計書 11-2）。業務上の既定案は Ken確認待ち |
| **#11** | `docs/handoff-after-merge` → `main` | **マージ済み**（2026-12-25、merge commit `f5cea02`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | 引き継ぎ資料に #2〜#10 のマージ結果を反映 |
| **#12** | `feat/payment-matching-core` → `main` | **マージ済み**（2026-12-28、merge commit `c185339`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | ⑤ 入金確認の本体（請求の写し・判定・確定と取消、指紋とロック）。AI なし・freee 書込なし。PR 本文: [docs/pr/feat-payment-matching-core.md](../pr/feat-payment-matching-core.md) |
| **#13** | `feat/payment-matching-sync` → `main`（元は #12 の上） | **マージ済み**（2026-12-28、merge commit `5e8a9e1`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | ⑤ freee の未決済の請求の同期と「入金確認」画面。PR 本文: [docs/pr/feat-payment-matching-sync.md](../pr/feat-payment-matching-sync.md) |
| **#14** | `feat/kpi-measurement` → `main` | **マージ済み**（2026-12-28、merge commit `7817758`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | 計測と KPI（設計書 8-2）。作業時間の記録・月次の締め・KPI 画面。main との衝突（顧客画面のリンク、マイグレーション一覧）は両方を残して解消 |
| **#16** | `feat/kpi-go-live` → `main`（元は #14 の上） | **マージ済み**（2026-12-28、merge commit `81de1ae`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | 導入日の設定（管理者だけ） |
| **#15** | `fix/fixed-error-messages` → `main` | **マージ済み**（2026-12-28、merge commit `9776d36`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | freee 連携画面のエラーを固定の文言だけにする |
| **#17** | `design/invoice-mail` → `main` | **マージ済み**（2026-12-28、merge commit `33296f8`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | ③④ 請求書作成・メール下書きの設計追記（設計書 11-3、文書のみ）。業務上の既定案は Ken確認待ち |
| **#18** | `test/no-mail-send` → `main` | **マージ済み**（2026-12-28、merge commit `319a4cd`。マージ直前に base を main に付け替え、main 相手の CI 成功を確認） | メールを送るコードが存在しないことの静的チェック（テストのみ） |
| #5 | `claude/project-thread-p5yycf` → `fix/csv-integrity-and-proposal-hold` | **クローズ**（2026-12-25、Ken の承認。内容は #9 で main に取込済み） | この文書の初版だけ |

- **最新のコードは `main`**（2026-12-20 に #2・#4・#6〜#10、2026-12-25 に #11、2026-12-28 に #12〜#18 を順にマージ）。#18 のマージ直後（2026-12-28）の時点で、オープンの PR はなし（この文書の更新 #19 を除く）。新しい作業は `main` から切る。
- #6〜#10 は 2026-12-19 に Draft で作成し、CI は全ジョブ成功。2026-12-20 に Ken の承認で ready for review にしてマージした。PR 本文は `docs/pr/<ブランチ名>.md`。
- **DB テスト**: `tests/db/freee-connections.test.ts`・`tests/db/freee-wallet-txns.test.ts` は、この PC では Postgres を起動できないため手元では未実行。CI（#7・#8 以降）で成功（2026-12-19）。
- GitHub の **default branch が `claude/project-thread-gw51wd`**（初期構成のまま）になっていて、`main` ではありません。clone 直後のチェックアウトは古い骨組みです。default を `main` に変えるかは Ken の判断です。
- PR #4 の本文は 2026-10-27 時点の記述で、11月のコミット（`a2f37db`〜`4dd9756`）は反映されていません。コミット一覧とこの資料を正としてください。

### マージについて（重要）

- `main` に入ると Vercel の Production が動く設定です。現在は `vercel.json` の `git.deploymentEnabled` で `main` と `fix/csv-integrity-and-proposal-hold` の自動デプロイを止め、Cron は Ken がダッシュボードで無効化しています（[docs/deployment-hold.md](../deployment-hold.md)）。
- **PR のマージ・デプロイ・Cron 有効化・`deploymentEnabled` の解除は Ken の明示的な承認が必要**です。Codex が勝手に行わないでください。
- マージの結果（2026-12-20）: #2 → #4 → #6・#7 → #8 → #9 → #10 の順に merge commit でマージ。マージの前に、main に入る `vercel.json` に `git.deploymentEnabled.main = false` があることを確かめ、マージ後に GitHub 上の Production のデプロイが0件であることを確かめた。`deploymentEnabled` の解除・Cron の有効化・Vercel/Supabase の本番設定の変更はしていない。
- マージの結果（2026-12-28）: Ken の承認で #12 → #13 → #14 → #16 → #15 → #17 → #18 の順に merge commit でマージ（積んだ PR は前の PR のマージ後に base を main に付け替え、main 相手の CI 成功を確かめてからマージ）。`vercel.json` の `git.deploymentEnabled.main = false` を確かめ、マージ後の GitHub 上のデプロイは0件。新しいマイグレーション（20261225〜20261228）は、実環境（本番・検証用の Supabase）には適用していない（CI の使い捨ての Postgres でのテストだけ。実環境への適用は検証用 Supabase の準備の後）。Ken確認待ちの既定案は、マージ後も確認待ちのまま。

### 最新を確かめるコマンド

```bash
git fetch origin
git log --oneline -5 origin/fix/csv-integrity-and-proposal-hold
gh api 'repos/k-akiya-a11y/MVP/pulls?state=open' --jq '.[] | "\(.number) draft=\(.draft) \(.head.ref) -> \(.base.ref) \(.title)"'
gh api repos/k-akiya-a11y/MVP/commits/$(git rev-parse origin/fix/csv-integrity-and-proposal-hold)/check-runs --jq '.check_runs[] | "\(.name) \(.conclusion)"'
git log --oneline origin/fix/csv-integrity-and-proposal-hold..origin/feat/freee-wallet-txns   # PR #4 より後の freee の積み重ね
git log --oneline origin/fix/csv-integrity-and-proposal-hold..origin/verify/real-env-prep
```

---

## 3. セットアップと実行

前提: Node.js 22 以上。DB テストは Postgres 16 か 17（Docker 不要）。

```bash
git checkout fix/csv-integrity-and-proposal-hold
npm ci --ignore-scripts
cp .env.example .env.local     # 値は Ken から別経路で受け取る。リポジトリに入れない
npm run lint
npm run typecheck
npm test                        # ユニット（外部 API はすべてモック）
npm run build
npm run db:test:local           # ローカルの Postgres 16 を一時起動して DB テスト（Linux/macOS の Bash 前提）
# または: TEST_DATABASE_URL=postgres://... npm run db:apply && npm run test:db
npm run dev                     # 実 Supabase・Google ログインが必要
```

- **2026-12-18 の確認（このブランチ `4dd9756`、Linux）**: lint・型チェック成功、ユニット 75 ファイル 1,809 件成功。DB テストは CI（PG16.15・PG17.11 の両方）で成功。
- DB テストの仕組み: `tests/db/supabase-shim.sql`（Supabase の `auth` スキーマや `service_role` の代用）→ `supabase/migrations/*.sql` → `supabase/seed/*.sql` を空の DB に適用してから流します。**使い捨ての DB 専用**です（ロール作成・接続切断をするため、既存 DB に向けない）。
- CI: `.github/workflows/ci.yml`。`check`（lint・型・ユニット・build）と `db`（PG16/17 の行列でマイグレーション・RLS・アップグレード・並行・バックアップ復元）。詳細は [docs/ci-validation.md](../ci-validation.md)。
- 環境変数のキー一覧は `.env.example`。モデル名とプロンプト版は環境変数ではなく `src/lib/ai/version.ts` の定数です。

---

## 4. アーキテクチャ

### 機能①のデータの流れ

```
[担当者] CSV アップロード（口座と形式を毎回選ぶ）
   → POST /api/customers/[customerId]/statements   src/app/api/customers/[customerId]/statements/route.ts
   → src/lib/statements/（parse.ts → formats.ts → import.ts）
   → DB 関数 import_bank_statement（件数・金額の照合、重複キー、口座種類と形式の照合、顧客ロック）
   → bank_transactions（status=未判定）／statement_imports（取込記録）

[Vercel Cron 毎日 22:00 UTC = 07:00 JST] GET /api/cron/propose（Bearer CRON_SECRET）  ※現在 Cron は無効
   → src/jobs/propose-journal-entries.ts → src/lib/proposals/run.ts（貸出し・時間予算・60秒/280秒の締切）
   → src/lib/proposals/propose.ts（1件の判定）
        1. ルール照合        src/lib/rules/match.ts       一致すれば AI を呼ばない
        2. 過去仕訳の検索    src/lib/retrieval/            取引先キーの正規化＋類似度、集計と代表例5件
        3. AI（必要時のみ）  src/lib/ai/                   伏字（mask.ts）→ Claude 構造化出力 → zod 検証 → マスタ照合
        4. 確信度            src/lib/confidence/compute.ts 4つの証拠から 高・中・低、強制低（上限額・固定資産・役員/個人）
   → DB 関数 record_ai_decision（service_role のみ。未判定の明細に1回だけ）→ ai_decision_logs

[管理者・担当者] 承認画面 /customers/[customerId]   src/app/customers/[customerId]/review-board.tsx
   → src/lib/review/submit.ts → DB 関数 record_human_review
        承認・修正・却下 = 管理者のみ／保留 = 担当者も可（理由必須）／まとめて承認 = 「高」かつ未保留のみ
   → human_reviews（追記専用）、承認・修正は past_journal_entries に追記（次の判定から使われる）
```

freee への登録はまだありません（`src/lib/execution/`・`src/lib/freee/`・`src/lib/google/` は README のみ）。

### 画面（`src/app/customers/[customerId]/`）

| パス | 内容 |
| --- | --- |
| `/` （page.tsx） | 承認画面（確信度タブ、キーボード操作、保留理由、重複の疑いパネル、CSV アップロード） |
| `/statements` | 明細一覧（絞り込み） |
| `/imports` | CSV 取込の記録 |
| `/history` | 確認の履歴 |
| `/rules`, `/rules/new` | 構造化ルールの確認・新版保存・有効化、過去仕訳の抽出候補から提案中ルールを作成 |
| `/notes`, `/notes/new` | 文章メモの作成（無効の初版）・新版保存・有効/無効 |
| `/past-quality` | 過去仕訳の科目内訳（揺れの確認）と、科目が固定している取引先のルール候補 |

ログインは Google（Supabase Auth、`src/app/auth/callback/route.ts`、許可ドメインは `ALLOWED_LOGIN_DOMAIN`）。`src/middleware.ts` がセッションを更新します。

### DB（`supabase/migrations/`）

- 主なテーブル: `staff_members`（role = admin / staff）、`customers`、`customer_assignments`、freee マスタの写し、`wallets`（口座）、`journal_rules`＋版、`customer_notes`＋版、`past_journal_entries`、`bank_transactions`、`statement_imports`、`ai_decision_logs`、`human_reviews`、`duplicate_reviews`、`execution_logs`（土台のみ）。
- **すべてのテーブルに RLS**。担当者は `customer_assignments` の担当顧客だけ読めます。別顧客の行を指せないよう `(id, customer_id)` の複合外部キーでつないでいます。
- **担当者は業務テーブルに直接書けません**。書込は `SECURITY DEFINER` の DB 関数だけ（`import_bank_statement`、`record_failed_statement_import`、`record_human_review`、`resolve_suspected_duplicate`、ルール・メモの作成/版追加の関数）。関数の中で `auth.uid()` と担当範囲を確かめます。`record_ai_decision` は service_role だけ。
- ログテーブルは UPDATE・DELETE を DB 権限で禁止（追記専用）。`execution_logs` は「承認」か「修正」の確認がない実行の記録を拒否します。
- **適用済みのマイグレーションは書き換えない**。変更は新しいファイルを足します（アップグレードテスト `tests/db/upgrade.test.ts` が旧版からの移行を確かめます）。

### テスト

- `tests/unit/`（75 ファイル）: 外部 API はモック。AI クライアントは `JournalAi` インターフェース、DB は `ProposalStore` などの差し替えで試します。
- `tests/db/`（14 ファイル）: schema（RLS・追記専用・権限）、concurrency、upgrade、backup-restore、rule-create、note-create、proposal-* など。
- `tests/fixtures/`: 架空の CSV・過去仕訳。**本番データを入れない**。

---

## 5. Codex が特に守ること（AGENTS.md の要点）

1. AI（`src/lib/ai/`）は提案を返すだけ。AI の出力から外部書込・ツール実行を起動しない。
2. freee・Gmail への書込は `src/lib/execution/` に集約し、実行前に対応する人の承認記録（`human_reviews` の承認/修正）の存在を確かめる。承認を省く分岐・フラグ・環境変数・テスト用の抜け道を本番コードに入れない。
3. **Gmail は下書き作成のみ**。`messages.send`・`drafts.send` を呼ぶコードを書かない。
4. 確信度はプログラムで計算（AI の自己申告を使わない）。上限額（初期30万円）以上・固定資産・役員/個人は常に「低」。
5. AI 呼出しを追加・変更したら判断ログが漏れなく残ることをテストで確認する。モデル名とプロンプトは定数で版を固定し、変えるときは正解付きテストセットで正答率が悪化しないことを確かめる。
6. 新しいテーブルには必ず RLS。ルール・メモは上書きせず新しい版を作る。
7. 金額は整数（円）。外部 API と AI の出力は zod で検証してから使う。
8. シークレット・本番データをリポジトリに入れない。AI に送る自由記述は伏字にする。
9. 新しい外部サービスや AI を足すとき、設計書にない判断が要るときは、**先に設計書への追記案を出して Ken の了承を得る**。機能の実装は Ken が構成を確認してから始める。
10. 1 PR 1目的。実装前に「目的・入力例・予測出力・例外・変更しない範囲」を PR に書く（[development-rules.md](../development-rules.md)「人の理解を保つ軽量な手順」）。
11. CLAUDE.md と AGENTS.md は常に同じ内容（片方を変えたら同じコミットで `cp`）。

---

## 6. できていること（PR #2 ＋ #4 ＋ その上のブランチ）

| 区分 | 内容 | 主な場所 |
| --- | --- | --- |
| CSV 取込 | 銀行・カード CSV（Shift_JIS/UTF-8 BOM）、件数・金額の照合を DB 制約で保証、壊れた CSV はファイルごと失敗として行番号付きで記録、金額0行の記録、形式と口座種類の照合（アプリと DB の両方） | `src/lib/statements/`、`import_bank_statement` |
| 重複 | 同一内容の再取込だけ読み飛ばし、それ以外の重なりは「重複の疑い」として人が判断（除外は管理者のみ） | `resolve_suspected_duplicate`、`duplicates-panel.tsx` |
| 仕訳候補 | ルール一致なら AI なし、過去仕訳の集計＋代表例5件、Claude Sonnet 5.5 の構造化出力、マスタにない値は弾く、伏字、プロンプト注入対策（固定 system と参考データ JSON の分離） | `src/lib/proposals/`、`src/lib/ai/`（プロンプト版 `journal-proposal/2026-10-24.1`） |
| 確信度 | 4つの証拠（ルール一致・過去一致率・AIとの一致・検査）、強制低 | `src/lib/confidence/compute.ts` |
| 定期処理 | 貸出しと走査位置で二重呼出し・飢えを防止、60秒で次へ進み遅れた結果は280秒まで待って記録 | `src/lib/proposals/run.ts`、`/api/cron/propose` |
| 承認 | 承認・修正・却下は管理者のみ、担当者は理由付き保留、高のみまとめて承認、保留中への再保留を DB で拒否、確認秒数の記録 | `review-board.tsx`、`record_human_review` |
| ログ | AI判断・人の確認・重複の確認を1件1行、追記専用 | `ai_decision_logs`、`human_reviews`、`duplicate_reviews` |
| 顧客ルール・メモ | 版管理、新版保存・有効化、過去仕訳からのルール候補抽出、提案中ルールの作成 | `src/lib/rules/`、`src/lib/notes/` |
| 補助画面 | 過去仕訳の品質確認、明細一覧、取込記録、確認履歴 | `src/app/customers/[customerId]/*` |
| 実環境の確認の準備（`verify/real-env-prep`） | 段階12の手順書、Claude API を呼ばない偽のモデルでの候補生成（`npm run verify:mock-propose`）、起動前チェック（`npm run verify:start`。Next.js のローダーで実効値を確かめ、検証用プロジェクトの許可リスト `scripts/integration/verification-projects.json` と照合。リストは空で、空のあいだは必ず止まる）、権限確認スクリプトの拡張（P-1〜P-6、S-20）、照合 SQL | `docs/integration-check.md` 段階12、`scripts/integration/`、`tests/integration/` |
| freee 読み取り（`feat/freee-read`、B1-1） | 顧客ごとの OAuth 接続（管理者だけ、state は署名つき cookie、事業所の一致を確認）、トークンは Vault・更新は所有者と期限つきのロックで1つだけ・失敗したら再送せず再認可待ち、マスタ同期（人が付けた属性を残し、消えた値は使用不可）、過去仕訳（取引）の24か月取込と直近2か月の読み直し、呼出し上限300回/実行、外部のエラー文を記録に出さない | `src/lib/freee/`、`20261125000100_freee_connections.sql`、`/customers/[id]/freee` |
| freee 口座明細（`feat/freee-wallet-txns`、B1-2） | 未登録（due_amount ≠ 0）の口座明細を明細テーブルへ。口座ごとに取込元を CSV か freee に限る（DB でも拒否）、同じ freee 明細は再登録しない、CSV と同じ口座・日付・入出金・金額は重複の疑い、同期順はマスタ → 口座明細 → 過去仕訳 | `src/lib/freee/sync.ts`、`20261130000100_freee_wallet_txns.sql` |
| 検証 | ユニット 1,857 件（`feat/freee-wallet-txns` 時点）、DB テスト（PG16/17）、アップグレード・並行・バックアップ復元、Vercel プレビューでの実結合（2026-10-21〜22、PR #2 時点） | `tests/`、`docs/integration-results/`、`docs/reviews/` |

経緯の詳細は [docs/reviews/2026-10-23-csv-and-hold-fixes.md](../reviews/2026-10-23-csv-and-hold-fixes.md)（機能台帳 A〜I と要件対応台帳）と `docs/reviews/2026-11-*.md`（個別修正の記録）にあります。長いので、必要な節だけ読んでください。

---

## 7. まだ確認できていないこと（初回提供の前に必要）

コードと CI は揃っていますが、以下は**未実施**です。「リリース可能」とは判定されていません（[completion-checklist.md](../completion-checklist.md)「現在の状態」）。

1. **実 Supabase での確認**: 実認証・RLS・Vault・Google ログイン、管理者と担当者の別アカウントでの許可と拒否。実プロジェクトとマイグレーションのスキーマ差（drift）があることは確認済みで、安全な調整と適用が残っている。手順と道具は `verify/real-env-prep`（段階12）に用意済み。**k-aki の準備待ち**: 検証専用の Supabase プロジェクト、その Reference ID を許可リストへ追加する PR、Google のテスト用アカウント2つ、localhost の戻り先。
2. **ブラウザでの通し確認**（PR #4 の内容で）: ログイン → CSV → 候補 → 承認/修正/却下/保留 → 履歴、重複解決、ルール・メモの有効化後の反映。段階12で行う（候補生成は偽のモデル）。
3. **実モデルでの評価**: 最新プロンプト（`2026-10-24.1`）の正解付き比較、誤った「高」、トークン・費用・遅延、悪意ある参考文の扱い。**費用がかかるため保留中**（k-aki の判断、2026-11-24）。Claude API を呼ぶ作業はしない。
4. **freee のテスト事業所での確認**（B1-1・B1-2）: 開発者登録・テスト事業所・「参照」権限だけのアプリ作成と、`.env.local` の `FREEE_CLIENT_ID`・`FREEE_CLIENT_SECRET`・`FREEE_REDIRECT_URI` は k-aki の作業（手順は [docs/pr/feat-freee-wallet-txns.md](../pr/feat-freee-wallet-txns.md) の末尾）。本物の顧客の事業所は使わない。
5. **運用準備**: 対象顧客・口座・担当者・マスタ・過去仕訳の準備方法と責任者（freee 同期が後続なので手作業の準備が要る）。
6. **環境分離と復旧演習**: ステージングと本番の分離、停止・アプリロールバック・DB 復元の演習。
7. **Ken のリリース承認**（対象コミットと範囲を明示）。
8. **280秒を過ぎた AI 呼出しの限界**（PR #4、設計書8章「時間切れのAI呼出し」）: 開始から280秒までに届かない呼出しは、費用がかかっても判断ログに残らないことがある。**Ken確認待ち**。

業務上の判断待ち（2026-10-21 の実結合で出たもの。[2026-10-21-additional.md](../integration-results/2026-10-21-additional.md)「Ken への確認事項」）:
家賃の摘要の月、家賃のメモタグ「定期」、ATM手数料の税区分、同じ月の2回目の支払いの確信度、検証環境の二重明細の扱い。

既知の問題: 承認画面は明細を全件読み込む（月300件程度なら問題なし）。`npm audit` の high は lint 用の開発依存のみ（本番ビルドに入らない）。

---

## 8. 残りの機能と受入条件

下の受入条件は、依頼書・設計書から起こした**案**です。「先に決めること」が未決のまま実装に入らず、設計書への追記案を出して Ken の了承を得てから実装してください。

### ①' freee 連携（読取・承認後の登録）

| 項目 | 内容 |
| --- | --- |
| 目的 | freee から明細・過去仕訳・マスタを自動で取り、承認済みの仕訳を freee に登録する |
| 範囲 | OAuth 2.0（担当者アカウント、company_id で顧客切替）、トークンを Vault に暗号化保存、ロック付きの一か所でリフレッシュ／`wallet_txns` の取得（1日1回、CSV と同じ明細テーブル・同じ重複キー）／`deals`・`manual_journals` の過去24か月取込と差分／マスタ同期（account_items、partners、items、sections、tags、taxes）／承認後の `POST /api/1/deals`（`ref_number` に AI判断ログ ID）を `src/lib/execution/` から |
| 受入条件 | ① 承認・修正の確認がない明細は登録できない（アプリと DB の両方、`execution_logs` の制約）② 登録結果は `execution_logs` に1回1行で追記 ③ 同じ明細を二重登録しない（再試行・並行でも）④ リフレッシュの同時実行で連携が切れない（ロックのテスト）⑤ CSV で取り込んだ明細と `wallet_txns` の明細が二重にならない ⑥ API 上限（1日3,000回）を超えない分割取込 ⑦ テストは freee をモックし、本物を呼ばない |
| 先に決めること | **登録した取引で口座明細が消し込まれるか（due_amount が 0 になるか）をテスト事業所で検証**（設計書3章の最大リスク。消し込まれないなら運用が変わる）／検証顧客の freee プラン／過去仕訳の分割仕訳の扱い／障害時の照合手順（外部書込はロールバックできない） |
| 進み具合（2026-12-18） | **読み取りは実装済み**（B1-1 `feat/freee-read`、B1-2 `feat/freee-wallet-txns`）。受入条件 ④⑤⑥⑦ は読み取りの範囲で実装・単体テスト済み（DB テストは CI 待ち、本物の freee は未確認）。**承認後の登録（B2）は設計追記と消込の検証手順を `docs/handoff-2026-12` で作成中**（設計書3章「承認後の登録」、[docs/freee-reconciliation-check.md](../freee-reconciliation-check.md)）。実装は消込の検証結果と Ken の了承の後。振替伝票（manual_journals）と明細行が複数の取引は、過去仕訳に取り込まない（Ken確認待ち） |

### ⑤ 入金確認 → 未入金一覧

| 項目 | 内容 |
| --- | --- |
| 目的 | 銀行明細と請求データを照合し、人が見るべきものだけ一覧にする |
| 範囲 | 判定は「入金済・未入金・金額不一致・名義不一致・確認必要」。金額と名義の照合はプログラム、名義の揺れだけ AI に聞く（判断ログ必須）。請求データは③ができるまで freee の売掛金残高から取る |
| 受入条件 | ① 1請求1入金の完全一致は「入金済」② 金額差・名義差・合算・分割は黙って入金済にせず「確認必要」などに回す ③ 判定はすべてログに残る ④ 消込（freee への登録）は人の承認後のみ ⑤ 担当外顧客は見えない |
| 先に決めること | 請求データの必須項目と ID、振込手数料の差額許容幅（顧客ルールに持つ）、合算/分割を最初から扱うか（提案: 最初は完全一致だけ候補、それ以外は確認必要）、名義と請求先の対応表の持ち方 |
| 進み具合（2026-12-18） | **設計追記を作成**（ブランチ `design/payment-matching`、設計書「11-2」）。最初の版は AI なし・freee への書込なし・合算/分割なしの既定案で、Ken確認待ちの6点を設計書に列挙。実装は設計のレビュー後 |
| 進み具合（2026-12-25） | **最初の区切りを実装し、レビューで必須修正なし**（PR #12、ブランチ `feat/payment-matching-core`。以下はレビュー時点（2026-12-25）の記録: head `7b37bb7`、CI 成功。その後の修正を含め、マージ時の head は `718a2a0`、2026-12-28 にマージ済み）: DB（表・指紋・判定の記録・確定・まとめての承認・取消・名義の対応表、顧客単位のロック）、判定のロジック（AI なし）と実行、単体テストと DB テスト（受入条件 7 の (a)〜(k)）。次の区切りは請求の写しの同期（freee、読み取り）・画面・判定の起動 |
| 進み具合（2026-12-26） | **2つ目の区切りを実装し、レビューで必須修正なし**（PR #13、ブランチ `feat/payment-matching-sync`。以下はレビュー時点（2026-12-26）の記録: head `5daa70f`、当時の base は #12 のブランチ、CI 成功。マージ時の head は `dfd00da`、base を main に付け替えて 2026-12-28 にマージ済み）: freee の未決済の請求の同期（読み取りだけ、取引先のカナ名、全件性の確認、一覧になかった請求は1件ずつ確認、404・収入以外は「消えた」）と DB 関数、「入金確認」画面と操作。（レビュー時点では「マージは Ken の承認事項、#12 の後」だった。2026-12-28 に #12 の後でマージ済み） |

### ③ 請求データ → 請求書作成、④ 請求書 → メール下書き

| 項目 | 内容 |
| --- | --- |
| 目的 | 契約・請求ルールから「今月どこに何円」を判定し、承認後に freee 請求書を作り、Gmail 下書きを作る |
| 範囲 | 請求ルールのテーブル（請求先・金額・周期・締日・支払期日・税・宛先・特記事項、版管理）。請求額の計算はプログラム、AI は契約の特記事項の読解だけ。freee請求書API `POST /invoices` と Gmail 下書き（gmail.compose、請求業務用アカウント、PDF 添付）を `src/lib/execution/` から |
| 受入条件 | ① 金額は整数で計算し、前月と金額が違う請求は必ず人の確認に回す ② 請求書作成は人の承認後のみ ③ **メールは下書きのみ。送信 API を呼ぶコードが存在しないこと**（テストまたは静的チェックで担保。静的チェックはブランチ `test/no-mail-send` の `tests/unit/no-mail-send.test.ts` で先に追加。PR #18、レビュー済み・必須なし、2026-12-28 にマージ済み）④ 宛先・件名・本文の雛形は顧客ごとの請求ルールから ⑤ 作成結果を実行ログに残す |
| 先に決めること | 対象契約と日割り・従量・スポットの扱い、承認フロー、請求業務用アカウント、Google Workspace 内部アプリの登録 |
| 進み具合（2026-12-27） | **設計追記を作成**（ブランチ `design/invoice-mail`、設計書「11-3」）。最初の版は AI なし、定額の請求だけ、承認後に `src/lib/execution/` が freee 請求書と Gmail 下書きを作る、送信の API を持たない既定案。結果不明は自動で再送せず保留を維持（初版は結果不明から再送しない）。Ken確認待ち9点と外部の準備を列挙。PR #17 は5回の再レビューを経て必須修正なし、2026-12-28 にマージ済み（542d252、[レビュー記録](../reviews/2026-12-27-pr17-invoice-mail.md)）。実装は外部の準備の後 |

### ② 証憑 → 仕訳候補

| 項目 | 内容 |
| --- | --- |
| 目的 | 領収書・請求書から日付・取引先・金額・消費税・内容を読み、仕訳候補を作り、明細と紐付ける |
| 範囲 | 顧客ごとの共有ドライブ「証憑/未処理」から取込、処理後「処理済」へ移動。Claude で読取（PDF・画像）。①の過去仕訳検索と承認画面を再利用。承認後に `POST /api/1/receipts` |
| 受入条件 | ① 金額・日付が明細と合わないものは「低」② 同一取引先・同額・近い日付は重複候補として表示 ③ 証憑本文の指示文を処理に反映しない ④ 複数税率・インボイス番号を扱う ⑤ 判断ログ必須 |
| 先に決めること | 初回対象に含めるか（導入前計測で証憑の時間が大きければ③④より先にする、設計書11章） |

### 横断の残件

- **計測と KPI**: 2026-12-26 に最初の版を実装し、レビューで必須修正なし（PR #14、ブランチ `feat/kpi-measurement`。レビュー時点（2026-12-26）の記録: head `1a889e6`、CI 成功。マージ時の head は main との衝突を解消した `15e007a`、2026-12-28 にマージ済み。設計書 8-2。作業時間の記録・月次決算の完了日・顧客×月の KPI。Ken確認待ち6点）。それ以前の記述: 導入前の件数・月時間・1件分数を2週間以上計測する表（未実装）、KPI 集計（自動処理率・人間確認率・修正率・正答率・確信度帯ごとの修正率）。今あるのは判断ログ・確認ログと確認秒数だけ。分母・期間・数え方は Ken と決める。
- **同じ修正が3回続いたらルール候補を提案**（設計書6章5）: 未実装。「同じ修正」「続く」の定義が先。
- **自動化候補の判定**（直近50件の「高」で修正0件）: 未実装。判定を出すまで。有効化は管理者の操作で、Phase 1 では自動実行しない。
- **画面のエラー文の固定化（2026-12-26 のレビューで判明）**: `src/app/customers/[customerId]/payments/actions.ts`（PR #13）と `freee/actions.ts`（main）の `safe()`・`known` は、部分一致で DB のエラー文全体を返す。PR #14 と同じく「語 → 固定の文言」の表に変える修正を別に出す。
- **承認画面のページ分割**: 明細が大きく増えたら必要。

---

## 9. Ken に確認が必要なこと（作業前に）

1. **役割の変更**: 共有開発ルールでは「Claude が実装、Codex が独立レビュー」。Codex が実装を引き継ぐ場合、レビューを誰が担うか（例: Claude Code が独立レビュー）を決めて [development-rules.md](../development-rules.md) を更新するか。
2. **PR #2・#4 のマージ**: いつ、どの順でマージするか。マージ前に PR #4 の本文を最新に更新するか。
3. **default branch** を `main` に変えるか。
4. **次に着手する作業**: 「7. 初回提供の前に必要な確認」を先に片付けるか、①' freee 連携（消込の検証）から始めるか、⑤から始めるか。
5. 7章の業務判断5点。
6. **Ken確認待ち（B1-1 の既定案で実装済み）**: ① 過去仕訳の銀行の摘要は、同じ口座・日付・金額・入出金の口座明細が1件に決まるときだけ使い、それ以外は取引先名から取引先キーを作る ② 明細行が複数の取引と振替伝票は過去仕訳に取り込まない（設計書6章）。
7. **Ken確認待ち**: 280秒を過ぎた AI 呼出しが判断ログに残らないことがある限界（7章 8）。
8. **Ken確認待ち（B2 の既定案）**: 承認後の freee 登録の既定案（設計書3章「承認後の登録」）。特に、登録を誰がいつ押すか（既定案: 管理者が「登録」ボタンでまとめて実行。承認と同時には登録しない）。

---

## 10. 推奨する次の一歩と Codex 向けプロンプト例

推奨順（案。Ken の判断で変えてよい）。**2026-12-18 時点の次の一歩**:

- 2026-12-19: B1-2・`docs/handoff-2026-12`・`design/payment-matching` はレビューで必須修正なし。DB の回帰テスト（tests/db の freee 関連）は未実行のまま（CI で確認）。
- k-aki: 検証用 Supabase と freee テスト事業所の準備。PR は以後 MVP Builder が `gh` で Draft として作る（本文は `docs/pr/`）。
- MVP Builder: 消込の検証手順に沿ったテスト事業所での確認（準備ができたら）→ 結果を見て B2（承認後の登録）の実装。⑤ 入金確認は設計のレビューが済んだので、Ken確認待ちの既定案のまま実装に進む（まず請求の写しの同期と判定、AI なし・freee への書込なし）。

これまでの推奨順（初版）:

1. ブランチ状態の確認と、PR #4 の本文を現状に合わせる（コードは変えない）
2. 初回提供のゲート（7章）のうち、Codex だけで進められるもの: 実モデル評価用の正解付きテストセットと評価スクリプト、運用準備の手順書
3. ①' freee 連携の設計追記（消込検証の手順を含む）→ Ken 了承 → OAuth とトークン管理 → 読取 → 承認後の登録
4. ⑤ 入金確認の設計追記 → 実装
5. ③④ → ②

### プロンプト例

**最初の1回（状況把握だけ）**
```
AGENTS.md と docs/handoff/codex-handoff.md を読んでください。
ブランチ fix/csv-integrity-and-proposal-hold をチェックアウトし、npm ci --ignore-scripts、lint、typecheck、npm test を実行して結果を報告してください。
コードは変更しないでください。この資料と実際のリポジトリの食い違いがあれば一覧にしてください。
```

**PR #4 の本文を最新化**
```
PR #4 の本文は 2026-10-27 時点の記述です。a2f37db〜4dd9756 のコミットと docs/reviews/2026-11-*.md を読み、
変更点・検証結果（CI の実行 URL と件数）・残るゲートを追記した本文の案を作ってください。GitHub への反映は私が確認してから行います。
```

**freee 連携の設計追記**
```
docs/design.md の3章と AGENTS.md 4章を読み、①' freee 連携（OAuth・Vault でのトークン保存・ロック付きリフレッシュ・wallet_txns 取得・
deals/manual_journals 取込・マスタ同期・承認後の deals 登録）の設計追記案を docs/design.md への差分として作ってください。
登録した取引で口座明細が消し込まれるかを確かめる検証手順も入れてください。実装はまだしないでください。
外部への書込は src/lib/execution/ だけが行い、人の承認記録を確かめることを前提にしてください。
```

**⑤ 入金確認の設計追記**
```
docs/requirements.md の⑤と docs/design.md の10・11章を読み、入金確認→未入金一覧の設計追記案を作ってください。
判定区分、プログラムで判定する範囲と AI に聞く範囲、必要なテーブル（RLS 付き）、判断ログ、受入条件、
私（Ken）が決めるべきこと（差額許容幅、合算・分割の扱いなど）を分けて書いてください。実装はまだしないでください。
```

**実装を始めるとき（共通の型）**
```
<機能名> を実装します。AGENTS.md の4・5章を守ってください。
実装前に PR 本文へ「目的・入力の具体例（架空データ）・予測する出力・例外・変更しない範囲」を書いてください。
新しいマイグレーションは追加のみで、既存のマイグレーションは変えないこと。新しいテーブルには RLS を付けること。
外部 API はモックでテストし、本物を呼ばないこと。lint・typecheck・npm test・DB テストを通してから Draft PR を出してください。
マージ・デプロイ・Cron の有効化はしないでください。
```

---

## 11. 参考資料

| 資料 | 場所 |
| --- | --- |
| 開発ルール | [AGENTS.md](../../AGENTS.md)（＝CLAUDE.md） |
| 技術設計書 | [docs/design.md](../design.md)（原本は Claude Docs のアーティファクト。変更は両方に反映） |
| 依頼書 | [docs/requirements.md](../requirements.md) |
| 共有開発ルール・完成チェックリスト | [docs/development-rules.md](../development-rules.md)、[docs/completion-checklist.md](../completion-checklist.md) |
| 本番公開の保留と解除 | [docs/deployment-hold.md](../deployment-hold.md) |
| CI 検証の手順 | [docs/ci-validation.md](../ci-validation.md) |
| 実結合の手順と結果 | [docs/integration-check.md](../integration-check.md)、[docs/integration-results/](../integration-results/) |
| 作業記録・要件対応台帳 | [docs/reviews/2026-10-23-csv-and-hold-fixes.md](../reviews/2026-10-23-csv-and-hold-fixes.md)、`docs/reviews/2026-11-*.md` |
| PR | [#2](https://github.com/k-akiya-a11y/MVP/pull/2)、[#4](https://github.com/k-akiya-a11y/MVP/pull/4) |
