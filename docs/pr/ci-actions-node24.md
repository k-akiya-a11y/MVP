# PR: ci/actions-node24

## タイトル

ci: actions/checkout と actions/setup-node を v7（Node 24 で動く版）に上げる

## 本文

## 概要
CI の実行のたびに「Node.js 20 is deprecated. actions/checkout@v4, actions/setup-node@v4 は Node.js 24 で強制的に動かしている」という注記が出ていたため、両方を Node 24 で動く最新の版（2026-12-30 時点の最新リリース: checkout v7.0.1、setup-node v7.2.0）に上げました。CI の手順・テストの中身は変えていません。

## 変更（`.github/workflows/ci.yml` だけ）
- `actions/checkout@v4` → `@v7`（2か所。v6 で認証情報の保存先が別ファイルになった以外、使っている入力 `fetch-depth` は同じ）
- `actions/setup-node@v4` → `@v7`（2か所。`node-version: 22` は同じ）
- `package-manager-cache: false` を追加。setup-node v5 以降は package.json に `packageManager` を書くと依存のキャッシュを自動で使うため、今は書いていないが、書いても従来どおりキャッシュを使わない（キャッシュの汚染を避け、毎回 `npm ci --ignore-scripts` で入れる）

## 確認
- CI の全3ジョブ（lint・型チェック・ユニットテスト、PostgreSQL 16.15・17.11 の DB テスト）の成功と、Node.js 20 の注記が消えたことを確かめる
- 本番・Vercel・Supabase の設定には触れない

🤖 Generated with [Claude Code](https://claude.com/claude-code)
