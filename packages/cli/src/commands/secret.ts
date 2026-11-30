/**
 * `aicoop secret set|list|rm`（9.1、5.2.8）。
 *
 * 守ること：
 * - 資格の中身を、画面・エラー・ログに出さない（11.5）。JSON.parse の誤りの文は入力の一部を含むので使わない
 * - 標準入力を読む前に、ID と種類を確かめる（貼り付けたあとで弾かない）
 * - 登録・削除のたびに、監査ログに `secret.change` を書く（5.10）。actor は `owner:cli`
 *   （CLI はオーナー本人がホストで打つもの。端末の ID はないので `cli` とする）
 */
import {
  aicoopPaths,
  appendAudit,
  listSecrets,
  openStateDb,
  removeSecret,
  SecretStoreError,
  setSecret,
} from "@aicoop/daemon";
import { ID_PATTERN, type SecretKind, secretKindSchema } from "@aicoop/shared";
import type { CommandInput } from "../command.ts";
import { CliError, UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { readTimezone, requireInitialized } from "../home.ts";
import { readAll, readHidden, readLine } from "../stdin.ts";
import { suggest } from "../suggest.ts";
import { renderTable } from "../ui/table.ts";
import { formatTime } from "../ui/time.ts";

const KINDS = secretKindSchema.options as readonly SecretKind[];
/** 資格の入力の上限（GitHub App の秘密鍵でも 4 KiB ほど） */
const MAX_INPUT_BYTES = 64 * 1024;

const SHAPES: Readonly<Record<SecretKind, string>> = {
  static_token: '{"token": "..."}、またはトークンだけ',
  anthropic_oauth:
    "（もう登録できません。aicoop login で公式の Claude Code にログインします。D-77）",
  github_app: '{"app_id": 123, "installation_id": 456, "private_key": "-----BEGIN ..."}',
  google_oauth: '{"client_id": "...", "client_secret": "...", "refresh_token": "..."}',
};

function checkId(value: string): string {
  if (!ID_PATTERN.test(value)) {
    throw new UsageError(`資格の ID として使えません：${JSON.stringify(value.slice(0, 40))}`, [
      "英小文字・数字・ハイフンで1〜40文字にしてください（例：anthropic、github）",
    ]);
  }
  return value;
}

function checkKind(value: string): SecretKind {
  const parsed = secretKindSchema.safeParse(value);
  if (parsed.success && parsed.data === "anthropic_oauth") {
    // D-77：Claude へのログインは公式の Claude Code が持つ。AIcoop はトークンを預からない
    throw new UsageError("anthropic_oauth（Claude のトークン）の資格は、もう登録できません", [
      "Claude へのログインは aicoop login（AI 社員専用の場所で公式の claude auth login を動かす）で行います（設計書 D-77）",
    ]);
  }
  if (parsed.success) return parsed.data;
  if (value === "gh_cli") {
    // D-81：gh のログインは写さない。登録がなければ使う
    throw new UsageError("gh_cli は登録する種類ではありません", [
      "制御サーバーが動く場所で gh auth login を実行すれば、AIcoop はそのログインを使います（トークンは写しません）",
      "登録した資格 github があると、そちらを使います。gh のログインに戻すなら aicoop secret rm github",
    ]);
  }
  const close = suggest(value.replaceAll("-", "_"), KINDS);
  throw new UsageError(`知らない資格の種類です：${value.slice(0, 40)}`, [
    ...(close.length > 0 ? [`もしかして --kind ${close.join("、")}`] : []),
    `種類：${KINDS.join("・")}`,
  ]);
}

/** 入力を、種類の形にする。誤りの文には、中身を一切入れない */
function parseInput(kind: SecretKind, raw: string): unknown {
  const text = raw.replace(/^\ufeff/, "").trim();
  if (text === "") {
    throw new UsageError("資格を受け取りませんでした（入力が空です）", [
      `標準入力から渡してください：aicoop secret set <id> --kind ${kind} < 資格のファイル`,
      `形：${SHAPES[kind]}`,
    ]);
  }
  const tokenOnly = kind === "static_token";
  if (tokenOnly && !/^[{["]/.test(text)) {
    if (/\s/.test(text)) {
      throw new UsageError("トークンに空白や改行が入っています（中身は表示しません）", [
        `トークンだけを1行で貼り付けるか、${SHAPES[kind]} の JSON で渡してください`,
      ]);
    }
    if (!/^[\x21-\x7e]+$/.test(text)) {
      throw new UsageError(
        "トークンに使えない文字（全角の文字など）が入っています（中身は表示しません）",
        ["コピーしたトークンを、そのまま貼り付けてください"],
      );
    }
    return { token: text };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UsageError("JSON として読めません（中身は表示しません）", [`形：${SHAPES[kind]}`]);
  }
  rejectUnknownKeys(kind, value);
  return value;
}

/** 種類ごとの、使えるキー（5.2.8 の4の表） */
const KEYS: Readonly<Record<SecretKind, readonly string[]>> = {
  static_token: ["token"],
  anthropic_oauth: ["token"],
  github_app: ["app_id", "installation_id", "private_key"],
  google_oauth: ["client_id", "client_secret", "refresh_token"],
};

/**
 * 知らないキーは、名前も出さずに止める。キーの位置にトークンを貼ってしまうことがあり
 * （例：{"ghp_...": ""}）、キーの名前もそのまま出すと漏れるため。
 */
function rejectUnknownKeys(kind: SecretKind, value: unknown): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const allowed = KEYS[kind];
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unknown.length === 0) return;
  throw new UsageError(`知らないキーが ${unknown.length}個 あります（キーの名前も表示しません）`, [
    `${kind} で使えるキー：${allowed.join("・")}`,
    `形：${SHAPES[kind]}`,
  ]);
}

function auditSecretChange(home: string, id: string, change: "set" | "rm"): void {
  const db = openStateDb(aicoopPaths(home).stateDb);
  try {
    appendAudit(db, {
      actor: "owner:cli",
      kind: "secret.change",
      subject: id,
      data: { secret_id: id, change },
    });
  } finally {
    db.close();
  }
}

function safeList(path: string) {
  try {
    return listSecrets(path);
  } catch (e) {
    throw new CliError(
      EXIT.failure,
      e instanceof SecretStoreError ? e.message : "secrets.json を読めません（中身は表示しません）",
    );
  }
}

export async function runSet(input: CommandInput): Promise<number> {
  const { home, positionals, values, ctx } = input;
  const id = checkId(positionals[0] ?? "");
  const kind = checkKind(String(values.kind ?? ""));
  requireInitialized(home);
  const before = registeredKind(home, id);

  const value = ctx.stdin.isTTY
    ? await readPastedSecret(input, id, kind)
    : parseInput(kind, (await readAll(ctx.stdin, MAX_INPUT_BYTES)).toString("utf8"));
  storeSecret(input, id, kind, value, before);
  return EXIT.ok;
}

/**
 * 資格を保存し、監査ログに書き、結果を出す（secret set と login で使う）。
 * before：もとから登録されていた種類（なければ undefined）
 */
export function storeSecret(
  input: CommandInput,
  id: string,
  kind: SecretKind,
  value: unknown,
  before: SecretKind | undefined,
): void {
  const { home, out, ctx } = input;
  const paths = aicoopPaths(home);
  try {
    setSecret(paths.secrets, id, kind, value, ctx.deps.now());
  } catch (e) {
    if (e instanceof SecretStoreError) throw new UsageError(e.message);
    throw new CliError(EXIT.failure, "secrets.json に保存できませんでした（中身は表示しません）", [
      `${paths.secrets} の置き場所と権限を確かめてください`,
    ]);
  }
  try {
    auditSecretChange(home, id, "set");
  } catch {
    throw new CliError(
      EXIT.failure,
      "資格は保存しましたが、監査ログ（state.db）に書けませんでした",
      ["aicoop audit verify で監査ログを確かめてください"],
    );
  }

  const style = out.style;
  out.line(`${style.green("✓")} 資格 ${id}（${kind}）を${before ? "更新" : "登録"}しました`);
  if (before && before !== kind) out.line(`    種類を ${before} から ${kind} に変えました`);
  out.line(style.dim("    中身は画面に出していません。監査ログに記録しました（secret.change）"));
}

/** 登録されている資格の種類（なければ undefined） */
export function registeredKind(home: string, id: string): SecretKind | undefined {
  return safeList(aicoopPaths(home).secrets).find((s) => s.id === id)?.kind;
}

/** 貼り付けを、打った文字を出さずに読む（端末のとき） */
export async function readPastedSecret(
  input: CommandInput,
  id: string,
  kind: SecretKind,
): Promise<unknown> {
  const { err, ctx } = input;
  err.line(
    `資格 ${id}（${kind}）を貼り付けて、Enter を押してください。打った文字は画面に出ません。`,
  );
  err.line(err.style.dim(`  形：${SHAPES[kind]}`));
  err.line(err.style.dim("  取りやめるときは Ctrl+C"));
  err.write("> ");
  return parseInput(kind, await readHidden(ctx.stdin, ctx.stderr, MAX_INPUT_BYTES));
}

export async function runList(input: CommandInput): Promise<number> {
  const { home, values, out } = input;
  requireInitialized(home);
  const entries = safeList(aicoopPaths(home).secrets);
  if (values.json === true) {
    out.line(
      JSON.stringify(
        entries.map((e) => ({ id: e.id, kind: e.kind, updated_at: e.updatedAt })),
        null,
        2,
      ),
    );
    return EXIT.ok;
  }
  if (entries.length === 0) {
    out.line("資格はまだ登録されていません。");
    out.line(
      "  Claude へのログインは資格ではありません：aicoop login（公式の Claude Code でログインする）",
    );
    out.line("  使うサービスの資格は、aicoop check で確かめられます");
    return EXIT.ok;
  }
  const tz = await readTimezone(home);
  out.lines(
    renderTable(
      [{ header: "ID" }, { header: "種類" }, { header: `更新（${tz}）` }],
      entries.map((e) => [e.id, e.kind, formatTime(e.updatedAt, tz)]),
      { style: out.style, width: out.columns },
    ),
  );
  return EXIT.ok;
}

export async function runRm(input: CommandInput): Promise<number> {
  const { home, positionals, values, out, err, ctx } = input;
  const id = checkId(positionals[0] ?? "");
  requireInitialized(home);
  const paths = aicoopPaths(home);
  const entries = safeList(paths.secrets);
  const entry = entries.find((e) => e.id === id);
  if (!entry) {
    const close = suggest(
      id,
      entries.map((e) => e.id),
    );
    throw new CliError(EXIT.failure, `資格 ${id} は登録されていません`, [
      ...(close.length > 0 ? [`もしかして ${close.join("、")}`] : []),
      "登録されている資格：aicoop secret list",
    ]);
  }

  if (values.yes !== true) {
    if (!ctx.stdin.isTTY) {
      throw new UsageError("確かめられないので、消していません", [
        `消すなら --yes を付けてください：aicoop secret rm ${id} --yes`,
      ]);
    }
    err.write(`資格 ${id}（${entry.kind}）を消します。よろしいですか？ [y/N] `);
    const answer = (await readLine(ctx.stdin)).trim().toLowerCase();
    if (!["y", "yes", "はい"].includes(answer)) {
      err.line("取りやめました（何も消していません）");
      return EXIT.failure;
    }
  }

  try {
    removeSecret(paths.secrets, id);
  } catch (e) {
    throw new CliError(
      EXIT.failure,
      e instanceof SecretStoreError ? e.message : "secrets.json を書き換えられませんでした",
    );
  }
  try {
    auditSecretChange(home, id, "rm");
  } catch {
    throw new CliError(EXIT.failure, "資格は消しましたが、監査ログ（state.db）に書けませんでした", [
      "aicoop audit verify で監査ログを確かめてください",
    ]);
  }
  out.line(`${out.style.green("✓")} 資格 ${id}（${entry.kind}）を消しました`);
  out.line(out.style.dim("    動いている実行には、すでに渡したトークンが残ります（最長1時間）"));
  if (entry.kind === "anthropic_oauth") {
    out.line(
      out.style.dim(
        "    トークンそのものを無効にするには、Claude のアカウントの設定で取り消してください（いまの Claude へのログインは aicoop login。D-77）",
      ),
    );
  }
  return EXIT.ok;
}
