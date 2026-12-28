# PR: test/no-mail-send

## タイトル

test: メールを送るコードが存在しないことを静的に確かめるテストを追加

## 本文

## 概要
CLAUDE.md 4章「メールは送信しない」と、③④の受入条件「送信 API を呼ぶコードが存在しないこと（テストまたは静的チェックで担保）」を、Gmail のコードを書く前に自動の確認にしました。gmail.compose 権限は送信もできるため、権限ではなくコードとテストで担保します。テストだけの変更で、アプリの動作は変わりません。

## 確かめること（`tests/unit/no-mail-send.test.ts`）
`src`・`scripts`・`supabase` の全コード（ts・tsx・js・sql・sh など）を走査して、次がないことを確かめます。
1. Gmail の送信 API（`messages.send`・`drafts.send`、REST の `/messages/send`・`/drafts/send`）
2. 送信用の権限（`gmail.send`、全権限の `https://mail.google.com/`）
3. メール送信のライブラリ（nodemailer・resend・SendGrid・SES など）と SMTP の URL。package.json の依存にもないこと
4. Gmail の API（`gmail.googleapis.com`・`googleapis`）を、`src/lib/google`・`src/lib/execution` の外で呼ぶこと

チェックが空振りしていないことを、違反の例10件で確かめ、下書きの作成（`drafts.create`・REST の drafts・gmail.compose）は決めた層の中なら許すことも確かめます。

## 確認
- `npx tsc --noEmit`・`npx eslint .`・`npx vitest run --project unit`（85ファイル・1882件）がすべて成功
- 今の main には Gmail のコードがまだなく、違反は0件

## 対象外
- 送信を防ぐのは、このテストとレビューです。文字列を組み立てて呼ぶような書き方は静的には見つけきれないため、Gmail のクライアントを実装するときは、呼べる API を下書きの作成と検索だけに絞った形にします（③④の実装の PR で扱う）

🤖 Generated with [Claude Code](https://claude.com/claude-code)
