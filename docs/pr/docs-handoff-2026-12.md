# PR: docs/handoff-2026-12

- 作成リンク（base は B1-2 のブランチ）: https://github.com/k-akiya-a11y/MVP/compare/feat/freee-wallet-txns...docs/handoff-2026-12?expand=1
- レビュー: **未完了**（MVP Reviewer のログイン切れで止まっている）

## タイトル

docs: 引き継ぎ資料の更新、PR 本文の保存、承認後の freee 登録の設計追記と消込の検証手順

## 本文

## 概要
文書だけの変更です。コード・マイグレーション・設定は変えていません。
この PR は feat/freee-wallet-txns（B1-2）の上に作っています。

## 変更内容
- 引き継ぎ資料（docs/handoff/codex-handoff.md）
  - 初版（ブランチ claude/project-thread-p5yycf の c2bb2e6）を取り込み、リポジトリの実際に合わせました
  - verify/real-env-prep・feat/freee-read・feat/freee-wallet-txns の状態、レビュー状況、次の一歩、Ken確認待ちの項目を追記しました
- PR 本文（docs/pr/）：verify/real-env-prep、feat/freee-read、feat/freee-wallet-txns、このブランチの4つを全文で置きました
- 設計書3章に「承認後の登録（B2）」を追記しました（Ken確認待ちの既定案）
  - 承認と同時には登録せず、管理者が「登録」を押したときだけ、src/lib/execution/ が1件ずつ登録します
  - 送信開始・成功・失敗・結果不明を実行ログに追記します。結果不明は自動で再送せず、管理者が freee で確かめてから進めます
  - 登録用の freee アプリ（「取引の更新」の権限）は、読み取り用とは分けます。作成と本番での利用開始は Ken の承認事項です
- 消込の検証手順（docs/freee-reconciliation-check.md）
  - テスト事業所だけで、コードを書かずに API リファレンスの「試す」から登録して、口座明細の due_amount が 0 になるかを確かめます（V-1〜V-7）
  - 結果ごとの分かれ道（B2 を作る／代案にする）を決めています

## テスト
- 文書だけの変更のため、テストは変わりません

## 注意・リスク
- Ken確認待ち：B2 の既定案（特に、誰がいつ登録するか）と、消し込まれない場合の代案
- 消込の検証は、k-aki が freee のテスト事業所と検証用アプリ（「取引の更新」の権限つき）を用意してから行います。本物の顧客の事業所は使いません

🤖 Generated with [Claude Code](https://claude.com/claude-code)
