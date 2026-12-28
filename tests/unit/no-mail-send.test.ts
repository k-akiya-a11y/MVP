import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * メールを送るコードが存在しないことの静的チェック（CLAUDE.md 4章「メールは送信しない」、設計書 11-3 の受入条件）。
 * gmail.compose 権限は送信もできるため、権限ではなくコードとこのテストで担保する。
 *
 * 1. 送信の API（messages.send・drafts.send、その REST の URL）と、送信用の権限（gmail.send・mail.google.com）をどこにも書かない
 * 2. メール送信のライブラリ（nodemailer・SMTP・SendGrid など）を使わない（コードと package.json の両方）
 * 3. Gmail の API を呼べるのは src/lib/google と src/lib/execution だけ
 */

const ROOT = join(__dirname, "..", "..");
const SCAN_DIRS = ["src", "scripts", "supabase"];
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|sql|sh)$/;
const GMAIL_ALLOWED = [`src${sep}lib${sep}google${sep}`, `src${sep}lib${sep}execution${sep}`];

type Finding = { rule: string; match: string };

// 送信メソッドへの、名前が静的に分かるアクセス（動的に組み立てた名前は対象外。レビューで見る）
//   入れ物: messages / drafts を識別子または文字列のキー（["messages"]）で
//   アクセス: .send / ?.send / ["send"] / ?.["send"]（' " ` のどれでも、空白・改行を挟んでも）
const Q = "[\"'`]";
const CONTAINER = `(?:\\b(?:messages|drafts)\\b|${Q}(?:messages|drafts)${Q}\\s*\\])`;
const SEND_ACCESS = `(?:\\??\\.\\s*send\\b|(?:\\?\\.)?\\s*\\[\\s*${Q}send${Q}\\s*\\])`;
const SEND_METHOD = new RegExp(`${CONTAINER}\\s*${SEND_ACCESS}`, "i");
// 分割代入で取り出す書き方: const { send } = gmail.users.messages / const { send: s } = ...drafts
const SEND_DESTRUCTURE = /\{[^{}]*\bsend\b[^{}]*\}\s*=\s*[^;\n]*\b(?:messages|drafts)\b/i;

const SEND_RULES: [string, RegExp][] = [
  ["Gmail の送信 API", SEND_METHOD],
  ["Gmail の送信 API（分割代入）", SEND_DESTRUCTURE],
  ["Gmail の送信 API（REST）", /\/(messages|drafts)\/send\b/i],
  ["送信用の権限", /auth\/gmail\.send\b|https:\/\/mail\.google\.com\/?["'`\s]/i],
  ["メール送信のライブラリ", /\b(nodemailer|@sendgrid\/|smtp-client|emailjs|@aws-sdk\/client-ses|mailgun|postmark)\b/i],
  ["メール送信のライブラリ（resend）", /from\s+["']resend["']|require\(\s*["']resend["']\s*\)/],
  ["SMTP", /\bsmtps?:\/\//i],
];

const GMAIL_RULE = /gmail\.googleapis\.com|from\s+["']googleapis["']|require\(\s*["']googleapis["']\s*\)|@googleapis\/gmail/;

/** 1ファイル分の違反を返す（ファイルの位置で Gmail の呼出しの可否を決める） */
function findMailSendViolations(path: string, text: string): Finding[] {
  const found: Finding[] = [];
  for (const [rule, re] of SEND_RULES) {
    const m = text.match(re);
    if (m) found.push({ rule, match: m[0] });
  }
  const m = text.match(GMAIL_RULE);
  if (m && !GMAIL_ALLOWED.some((p) => path.startsWith(p))) {
    found.push({ rule: "Gmail の API は src/lib/google・src/lib/execution の外で呼ばない", match: m[0] });
  }
  return found;
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (CODE_EXT.test(name)) out.push(full);
  }
}

describe("メールを送るコードが存在しない", () => {
  it("src・scripts・supabase に送信の API・送信用の権限・送信のライブラリがなく、Gmail は決めた層だけで呼ぶ", () => {
    const files: string[] = [];
    for (const d of SCAN_DIRS) walk(join(ROOT, d), files);
    expect(files.length).toBeGreaterThan(50); // 走査の対象が空になっていないこと

    const violations = files.flatMap((f) => {
      const rel = relative(ROOT, f);
      return findMailSendViolations(rel, readFileSync(f, "utf8")).map((v) => `${rel}: ${v.rule}（${v.match}）`);
    });
    expect(violations).toEqual([]);
  });

  it("package.json にメール送信のライブラリがない", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, unknown>;
    const deps = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((k) =>
      Object.keys((pkg[k] as Record<string, string> | undefined) ?? {}),
    );
    const banned = deps.filter((d) =>
      /^(nodemailer|resend|emailjs|smtp-client|mailgun(\.js)?|postmark|@sendgrid\/.+|@aws-sdk\/client-ses(v2)?)$/.test(d),
    );
    expect(banned).toEqual([]);
  });

  // チェックが空振りしていないことを、違反の例で確かめる
  describe("違反の例を見つける", () => {
    const lib = `src${sep}lib${sep}google${sep}gmail.ts`;
    const page = `src${sep}app${sep}page.tsx`;
    const cases: [string, string, string][] = [
      ["users.messages.send", lib, "await gmail.users.messages.send({ userId: 'me' })"],
      ["users.drafts.send", lib, "await gmail.users.drafts .send({ userId: 'me' })"],
      ["オプショナルチェーン", lib, "await gmail.users.messages?.send({ userId: 'me' })"],
      ["オプショナルチェーン（改行）", lib, "await gmail.users.drafts\n  ?.send({ userId: 'me' })"],
      ["文字列のキー", lib, "await gmail.users.messages['send']({ userId: 'me' })"],
      ["文字列のキー（二重引用符）", lib, 'await gmail.users.drafts["send"]({ userId: "me" })'],
      ["文字列のキー（テンプレート）", lib, "await gmail.users.messages[`send`]({ userId: 'me' })"],
      ["オプショナルチェーンと文字列のキー", lib, "await gmail.users.drafts?.[ 'send' ]({ userId: 'me' })"],
      ["入れ物も文字列のキー", lib, "await gmail.users['messages'].send({ userId: 'me' })"],
      ["入れ物も送信も文字列のキー", lib, 'await gmail["users"]["drafts"]?.["send"]({ userId: "me" })'],
      ["分割代入", lib, "const { send } = gmail.users.messages;"],
      ["分割代入（別名）", lib, "const { create, send: sendDraft } = gmail.users.drafts;"],
      ["REST の送信", lib, "fetch(`${BASE}/users/me/messages/send`)"],
      ["REST の下書き送信", lib, "fetch(BASE + '/users/me/drafts/send', { method: 'POST' })"],
      ["送信用の権限", lib, "const SCOPES = ['https://www.googleapis.com/auth/gmail.send'];"],
      ["全権限", lib, "const SCOPES = ['https://mail.google.com/'];"],
      ["nodemailer", lib, "import nodemailer from 'nodemailer';"],
      ["resend", lib, "import { Resend } from 'resend';"],
      ["SMTP", lib, "const url = 'smtps://smtp.gmail.com:465';"],
      ["決めた層の外の Gmail", page, "fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts')"],
    ];
    it.each(cases)("%s", (_label, path, code) => {
      expect(findMailSendViolations(path, code).length).toBeGreaterThan(0);
    });

    it("下書きの作成（drafts.create・REST の drafts）は決めた層の中なら許す", () => {
      expect(findMailSendViolations(lib, "await gmail.users.drafts.create({ userId: 'me' })")).toEqual([]);
      expect(
        findMailSendViolations(lib, "fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts', { method: 'POST' })"),
      ).toEqual([]);
      expect(findMailSendViolations(lib, "const SCOPES = ['https://www.googleapis.com/auth/gmail.compose'];")).toEqual([]);
      expect(findMailSendViolations(lib, "await gmail.users.drafts?.['create']({ userId: 'me' })")).toEqual([]);
      expect(findMailSendViolations(lib, "const { create, list } = gmail.users.drafts;")).toEqual([]);
    });
  });
});
