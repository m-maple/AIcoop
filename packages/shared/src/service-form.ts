/**
 * 設定の画面の「サービス（HTTP の API）」のフォームと、サービス定義のファイル（5.2.3、D-268）。
 *
 * - `parseServiceEntry`：フォームの入力（`ServiceEntryInput`）を確かめ、サービス定義として読む。
 *   フォームで書けるキーだけを受け、ほか（`params`・`match.host`・`github_permissions` など）は断る
 * - `serviceYamlFrom`：フォームの入力から `services/<ID>.yaml` の中身を作る（ファイルを丸ごと書き直す。D-268 の3）
 * - `serviceEntryOf`・`serviceFormUnsupported`：いまの定義をフォームに入れる・フォームで変えられない理由
 */
import { Document, type YAMLMap, type YAMLSeq } from "yaml";
import {
  SERVICE_FORM_METHODS,
  type ServiceEntryInput,
  type ServiceOperationInput,
} from "./api-services.ts";
import { parseServiceDefinition, type ServiceDefinition } from "./service.ts";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const ENTRY_KEYS = ["name", "hosts", "port", "scheme", "network", "secret", "operations"];
const SECRET_KEYS = ["env", "header"];
const OPERATION_KEYS = ["access", "match", "tags"];
const MATCH_KEYS = ["method", "path"];

/** 本物の値ではない、利用者が書いた文字列の中の改行・制御文字 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 改行・制御文字を拒否するため
const CONTROL = /[\u0000-\u001f\u007f]/;

class EntryError extends Error {}

/**
 * フォームで書くパスのパターンの形。リクエストのパスは正規化してから照らすので（5.2.4 の1）、
 * `.`・`..` の区切り・`//`・クエリ（`?`）・`#` を含むパターンはどのリクエストにも合わない。書き誤りとして断る
 */
function isPlainPath(path: string): boolean {
  if (/[\s?#]/.test(path) || CONTROL.test(path) || path.includes("//")) return false;
  return path.split("/").every((segment) => segment !== "." && segment !== "..");
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const extra = Object.keys(value).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw new EntryError(
      `${where}に書けるのは ${allowed.join("・")} だけです（フォームで書けないもの：${extra.join("・")}。設定のファイルとして開けば書けます）`,
    );
  }
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) throw new EntryError(`${where}は JSON のオブジェクトにしてください`);
  return value;
}

/** フォームの入力を、サービス定義（6.7 の形）の入力にする。形の誤りは EntryError */
function definitionInput(id: string, body: unknown): Record<string, unknown> {
  const entry = record(body, "entry ");
  onlyKeys(entry, ENTRY_KEYS, "entry ");
  const out: Record<string, unknown> = { id };
  if (entry.name !== undefined) {
    if (typeof entry.name !== "string") throw new EntryError("name は文字列にしてください");
    const name = entry.name.trim();
    if (CONTROL.test(name)) throw new EntryError("name に、改行や制御文字は使えません");
    if (name !== "") out.name = name;
  }
  // D-268 の3：hosts の * は組み込みの web のためのもの。フォームでは書けない
  if (Array.isArray(entry.hosts) && entry.hosts.includes("*")) {
    throw new EntryError(
      "hosts に * は書けません。宛先のホストを名前か IP アドレスで書いてください",
    );
  }
  out.hosts = entry.hosts;
  if (entry.port !== undefined) out.port = entry.port;
  if (entry.scheme !== undefined) out.scheme = entry.scheme;
  if (entry.network !== undefined) out.network = entry.network;
  if (entry.secret !== undefined) {
    const secret = record(entry.secret, "secret ");
    onlyKeys(secret, SECRET_KEYS, "secret ");
    // D-268 の2：鍵は static_token（資格の ID はサービスの ID）
    out.secret = { env: secret.env, kind: "static_token", header: secret.header };
  }
  const operations = record(entry.operations, "operations ");
  const ops: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(operations)) {
    const op = record(value, `操作 ${name} `);
    onlyKeys(op, OPERATION_KEYS, `操作 ${name} `);
    if (!Array.isArray(op.match))
      throw new EntryError(`操作 ${name} の match は配列にしてください`);
    const match = op.match.map((m, i) => {
      const row = record(m, `操作 ${name} の match の ${i + 1} 行め `);
      onlyKeys(row, MATCH_KEYS, `操作 ${name} の match の ${i + 1} 行め `);
      const method = row.method;
      if (
        !Array.isArray(method) ||
        method.length === 0 ||
        !method.every((x) => (SERVICE_FORM_METHODS as readonly unknown[]).includes(x))
      ) {
        throw new EntryError(
          `操作 ${name} の match の ${i + 1} 行めの method は、${SERVICE_FORM_METHODS.join("・")} から1つ以上選んでください`,
        );
      }
      const path = row.path;
      if (typeof path === "string" && !isPlainPath(path)) {
        throw new EntryError(
          `操作 ${name} の match の ${i + 1} 行めの path（${JSON.stringify(path)}）は使えません。. と .. の区切り・//・? と #・空白や制御文字を含めずに書いてください`,
        );
      }
      return { method: [...new Set(method)], path };
    });
    ops[name] = {
      access: op.access,
      match,
      ...(op.tags !== undefined && { tags: op.tags }),
    };
  }
  if (Object.keys(ops).length === 0) throw new EntryError("操作を1つ以上書いてください");
  out.operations = ops;
  return out;
}

export type ParsedServiceEntry =
  | { readonly ok: true; readonly definition: ServiceDefinition; readonly entry: ServiceEntryInput }
  | { readonly ok: false; readonly message: string };

/**
 * フォームの入力（`POST /services/changes` の `entry`）を確かめ、サービス定義として読む（D-268 の2）。
 * 形・値の誤りは、どこが違うかを日本語で返す。設定の全体の検証（E-001・E-011 など）は、設定の変更を作るときにする
 */
export function parseServiceEntry(id: string, body: unknown): ParsedServiceEntry {
  let input: Record<string, unknown>;
  try {
    input = definitionInput(id, body);
  } catch (error) {
    if (error instanceof EntryError) return { ok: false, message: error.message };
    throw error;
  }
  const parsed = parseServiceDefinition(input);
  if (!parsed.ok) {
    return {
      ok: false,
      message: parsed.issues
        .map((i) => (i.path === undefined ? i.message : `${i.path}：${i.message}`))
        .join(" / "),
    };
  }
  return { ok: true, definition: parsed.value, entry: serviceEntryOf(parsed.value) };
}

/** いまの定義をフォームの形にする（フォームで変えられるかは `serviceFormUnsupported` で確かめる） */
export function serviceEntryOf(def: ServiceDefinition): ServiceEntryInput {
  const operations: Record<string, ServiceOperationInput> = {};
  for (const [name, op] of Object.entries(def.operations)) {
    operations[name] = {
      access: op.access,
      match: op.match.map((m) => ({
        method: m.method.filter((x): x is (typeof SERVICE_FORM_METHODS)[number] =>
          (SERVICE_FORM_METHODS as readonly string[]).includes(x),
        ),
        path: m.path,
      })),
      tags: [...op.tags],
    };
  }
  return {
    ...(def.name !== undefined && { name: def.name }),
    hosts: [...def.hosts],
    ...(def.port !== undefined && { port: def.port }),
    ...(def.scheme !== undefined && { scheme: def.scheme }),
    ...(def.network !== "internet" && { network: def.network }),
    // クエリに入れる資格（D-366）はフォームで変えない（serviceFormUnsupported）。ヘッダーが空なら、保存のときの確かめで断られる
    ...(def.secret !== null && {
      secret: { env: def.secret.env, header: def.secret.header ?? "" },
    }),
    operations,
  };
}

/**
 * D-268 の3：フォームで表せないものを使う定義なら、その理由（日本語）。表せるなら null。
 * 組み込みか・ファイルの名前が ID と同じかは、呼ぶ側で確かめる
 */
export function serviceFormUnsupported(def: ServiceDefinition): string | null {
  const found = new Set<string>();
  if (def.hosts.includes("*")) found.add("hosts の *");
  if (Object.keys(def.params).length > 0) found.add("パスのパラメーター（params）");
  if (def.secret !== null && def.secret.kind !== "static_token") {
    found.add(`鍵の種類 ${def.secret.kind}（フォームで書けるのは static_token だけ）`);
  }
  // D-367 の4：鍵をクエリに入れる・資格の ID をサービスの ID と変えるのは、ファイルでだけ書く
  if (def.secret?.query !== undefined) found.add("鍵をクエリに入れる secret.query");
  if (def.secret?.id !== undefined) found.add("資格の ID（secret.id）");
  for (const op of Object.values(def.operations)) {
    if (op.match.some((m) => m.host !== undefined)) found.add("match の host");
    // D-405 の6：フォームは body を書けないので、書き直すと body が消え、照合が広がる
    if (op.match.some((m) => m.body !== undefined)) found.add("match の body");
    if (op.github_permissions !== undefined) found.add("github_permissions");
    if (op.summary !== undefined) found.add("summary");
    if (op.host_limited) found.add("host_limited");
  }
  if (found.size === 0) return null;
  return `フォームで書けない項目（${[...found].join("・")}）を使っています。設定のファイルとして開いて直してください`;
}

const HEADER = [
  "# 承認アプリの設定の画面「サービス（HTTP の API）」で作ったファイルです（5.2.3、D-268）。",
  "# 画面で変えると、このファイルを丸ごと書き直します（コメントは残りません）。",
  "",
].join("\n");

/**
 * フォームの入力から `services/<ID>.yaml` の中身を作る（D-268 の3）。書いていない任意の項目は書かない。
 * 入力は `parseServiceEntry` で確かめたもの（`entry`）を渡す
 */
export function serviceYamlFrom(id: string, entry: ServiceEntryInput): string {
  const operations: Record<string, unknown> = {};
  for (const [name, op] of Object.entries(entry.operations)) {
    operations[name] = {
      access: op.access,
      match: op.match.map((m) => ({ method: [...m.method], path: m.path })),
      ...(op.tags !== undefined && op.tags.length > 0 && { tags: [...op.tags] }),
    };
  }
  const value = {
    id,
    ...(entry.name !== undefined && { name: entry.name }),
    hosts: [...entry.hosts],
    ...(entry.port !== undefined && { port: entry.port }),
    ...(entry.scheme !== undefined && { scheme: entry.scheme }),
    ...(entry.network !== undefined && { network: entry.network }),
    ...(entry.secret !== undefined && {
      secret: { env: entry.secret.env, kind: "static_token", header: entry.secret.header },
    }),
    operations,
  };
  const doc = new Document(value);
  // 宛先と match の1行は、1行に収める（読みやすさのため）
  (doc.get("hosts", true) as YAMLSeq).flow = true;
  for (const name of Object.keys(operations)) {
    const match = doc.getIn(["operations", name, "match"], true) as YAMLSeq;
    for (const item of match.items) (item as YAMLMap).flow = true;
    const tags = doc.getIn(["operations", name, "tags"], true) as YAMLSeq | undefined;
    if (tags !== undefined) tags.flow = true;
  }
  return `${HEADER}${doc.toString({ lineWidth: 0 })}`;
}
