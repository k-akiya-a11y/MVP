# PR: docs/invoice-mail-check

## タイトル

docs: ③④ の外部の確認手順（freee 請求書の識別子・Gmail の Message-ID・冪等性）を追加

## 本文

## 概要
文書だけの変更です。設計書 11-3 の「安定した識別子」と「照合」の前提（freee 請求書に識別子を入れて検索で1件に特定できるか、Gmail の下書きの Message-ID が残り rfc822msgid: で検索できるか、同じ識別子での2回目を外部が拒否するか、検索に反映されるまでの遅れ）を、テスト事業所・テスト用アカウントで確かめる手順を追加しました（Ken確認待ち 7・9 の材料）。

## 変更
- `docs/invoice-mail-check.md`（新規）: 守ること（テスト用だけ、アプリからは呼ばない、メールは送らない・gmail.compose だけ、freee の送付を使わない、トークンを貼らない）、準備、freee の確認 F-1〜F-6、Gmail の確認 G-1〜G-7、結果ごとの設計への反映
- `docs/design.md` 11-3: Ken確認待ち 9 と「外部の準備」から手順へのリンク
- `docs/handoff/codex-handoff.md`: ③④の進み具合にリンク

## 確認
- 文書だけの変更。CI の全ジョブ成功を確かめる
- 手順の実施は k-aki（テスト用の事業所・アカウントの準備の後）

🤖 Generated with [Claude Code](https://claude.com/claude-code)
