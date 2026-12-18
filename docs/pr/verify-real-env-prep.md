# PR: verify/real-env-prep

- 作成リンク（base は PR #4 のブランチ）: https://github.com/k-akiya-a11y/MVP/compare/fix/csv-integrity-and-proposal-hold...verify/real-env-prep?expand=1
- レビュー: 必須修正なし（2026-11-25、head `3b34b95`）

## タイトル

検証の準備: PR #4 の版を本物の Supabase・ブラウザで通す手順と、Claude API を呼ばない候補生成

## 本文

## 概要
PR #4 の版を、本物の Supabase・Google ログイン・ブラウザで通すための準備です。費用がかかる確認は保留にしているため、候補生成は Claude API を呼ばない偽のモデルで動かします。アプリのコード（src/）は変更していません。
この PR は PR #4 のブランチの上に作っています。PR #4 がマージされたら、base を main に付け替えます。

## 変更内容
- 偽のモデル（tests/integration/mock-journal-ai.ts）：過去仕訳の多数派をそのまま返すだけです。SDK を使わず、費用は0です。判断ログの model は mock/ で始まり、本物と区別できます
- 候補生成を1回動かすスクリプト（npm run verify:mock-propose）
  - 接続する前に、接続先が検証専用の一覧にあり、VERIFY_PROJECT_REF と一致することを確かめます
  - 接続した後は、service_role のキーであることを確かめ、顧客の表の全行を数えます。架空データ以外の顧客が1件でもあれば止まります
  - ANTHROPIC_API_KEY は使いません。npm test には含みません
- 接続してよい検証用プロジェクトの一覧（scripts/integration/verification-projects.json）：今は空です。PR で追加し、レビューで本番でないことを確かめます。空のあいだは、起動前チェックとスクリプトが必ず止まります
- 起動は npm run verify:start
  - 起動元の環境変数を含む実効値を、Next.js と同じローダーで確かめます。値は表示しません
  - ANTHROPIC_API_KEY と CRON_SECRET は空であることを求めます
  - OK のときだけ、同じ環境で .next を作り直してから起動します
- 担当者の権限確認スクリプトに、確認を2つ追加しました。候補ジョブ用の関数・表が担当者から拒否されること（P-1〜P-6）と、保留中の明細への再保留が拒否されること（S-20）です。S-20 は保留の直後に実行する順にし、対象がなければ失敗にします
- 照合用の SQL：ログと状態の照合8項目と、検証用の12件を期待値と並べる一覧です（どちらも読むだけ）
- 手順書の段階12（手元の PC で通す手順）と、結果の雛形

## テスト
- 型チェック・lint・ユニット 77ファイル1,820件・ビルドが成功しました（偽のモデルと起動前チェックの単体テストを含む）
- 本物の Supabase・Claude API には接続していません。段階12の実施はこれからです

## 注意・リスク
- 偽のモデルの結果は、精度の評価に使えません。本物のモデルでの評価は、費用の判断が出るまで保留です
- 段階12を始めるには、次の準備が必要です（手順書の 12-1）：検証専用の Supabase プロジェクト、その Reference ID を一覧に追加する PR、Google のテスト用アカウント、localhost の戻り先の設定
- 秘密の値は本人が .env.local と各設定画面に直接入力します
- @next/env は、Next.js が依存しているパッケージを直接使っています（package.json には未記載。レビューでは明記を推奨、必須ではない）

🤖 Generated with [Claude Code](https://claude.com/claude-code)
