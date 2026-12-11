/**
 * クエリに入れる資格（5.2.1 の6、D-366）。FRED の v1 のように、鍵を URL のクエリ（`api_key=<鍵>`）でしか
 * 受けない API のために、仮の札を「決めた名前の項目の、ちょうど仮の札だけの値」でだけ本物に置き換える。
 *
 * 箱のドライバー（vm・srt）と保留の再送が同じものを使う。OS に依存しない純粋な関数だけを置く。
 *
 * 迷う形はすべて断る（P-3）：
 * - その名前の項目が2つ以上（サーバーが同じ名前として読む形を含む：`%xx`・`+`・大文字・`.`・空白・`[` 以降）
 * - 項目の名前が書いたとおりでない・値が仮の札とちょうど同じでない
 * - 仮の札が、その値のほかのどこか（パス・ほかの項目・`#` のあと・ヘッダー）にもある
 *   （そのまま・`%xx` を何度か解いた形・大文字と小文字の違いも探す）
 * - 本文がある
 * - 本物の値が URL にそのまま入る形でない
 *
 * 本物の値は、戻り値の `target` にしか入れない。理由（`why`）には値を入れない（11.5）。
 */

export interface QuerySecretInput {
  /** リクエストの対象（パスとクエリ。例：`/fred/series?series_id=DGS10&api_key=<仮の札>`） */
  readonly target: string;
  /** リクエストのヘッダー（名前 → 値） */
  readonly headers: Readonly<Record<string, string>>;
  /** 本文がある（`Content-Length` が 0 より大きい・`Transfer-Encoding` がある） */
  readonly hasBody: boolean;
  /** 置き換えるクエリの項目の名前（サービス定義の `secret.query`） */
  readonly param: string;
  /** 仮の札 */
  readonly placeholder: string;
  /** 本物の値 */
  readonly value: string;
}

/** 断った理由（ログ・テスト用。値は含まない） */
export type QuerySecretProblem = "body" | "duplicate" | "not_exact" | "elsewhere" | "unsafe_value";

export type QuerySecretPlacement =
  /** 仮の札がどこにもない（置き換えない。今までどおり送る） */
  | { readonly kind: "absent" }
  /** 置き換えたあとの対象 */
  | { readonly kind: "inject"; readonly target: string }
  /** 仮の札はあるが、決まりに合わない（送らない） */
  | { readonly kind: "reject"; readonly why: QuerySecretProblem };

/** URL にそのまま入る文字（RFC 3986 の unreserved）で8〜512文字（D-366 の5） */
const QUERY_SAFE_VALUE = /^[A-Za-z0-9._~-]{8,512}$/;

/** `%xx` を何度まで解いて探すか（二重・三重に符号にしたものまで） */
const MAX_DECODE_ROUNDS = 4;

/** 本物の値が、クエリにそのまま入る形か（D-366 の5） */
export function isQuerySecretValue(value: string): boolean {
  return QUERY_SAFE_VALUE.test(value);
}

/**
 * `%xx` を解く（読めない `%` はそのまま残す）。1バイトを1文字にする（ASCII の仮の札・鍵を探すためだけに使う）。
 * クエリの `+` は空白にする
 */
function decodeOnce(text: string): string {
  return text
    .replace(/\+/g, " ")
    .replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
}

/** そのままの形と、`%xx` を解いていった形（どれも小文字） */
function forms(text: string): string[] {
  const out = [text.toLowerCase()];
  let current = text;
  for (let i = 0; i < MAX_DECODE_ROUNDS; i++) {
    const next = decodeOnce(current);
    if (next === current) break;
    current = next;
    out.push(current.toLowerCase());
  }
  return out;
}

/** `text` のどこかに `needle` があるか（そのまま・`%xx` を解いた形、大文字と小文字を区別しない） */
function mentions(text: string, needle: string): boolean {
  const n = needle.toLowerCase();
  return forms(text).some((f) => f.includes(n));
}

/** Basic 認証の中身（読めなければ null） */
function basicCredentials(value: string): string | null {
  const m = /^\s*Basic\s+([A-Za-z0-9+/=_-]+)\s*$/i.exec(value);
  if (m === null) return null;
  const token = (m[1] ?? "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  try {
    return atob(token.padEnd(Math.ceil(token.length / 4) * 4, "="));
  } catch {
    return null;
  }
}

function headerMentions(name: string, value: string, needle: string): boolean {
  if (mentions(value, needle)) return true;
  if (/^(proxy-)?authorization$/i.test(name)) {
    const decoded = basicCredentials(value);
    if (decoded !== null && mentions(decoded, needle)) return true;
  }
  return false;
}

/**
 * D-366 の4：リクエストの対象（パスとクエリ）かヘッダーのどこかに、`needle`（本物の値など）があるか。
 * そのまま・`%xx` を解いた形・Basic 認証の中を、大文字と小文字を区別せずに探す
 */
export function mentionsInRequest(
  target: string,
  headers: Readonly<Record<string, string>>,
  needle: string,
): boolean {
  if (needle === "") return false;
  if (mentions(target, needle)) return true;
  return Object.entries(headers).some(([name, value]) => headerMentions(name, value, needle));
}

/** 外のサービスの応答の、状態・理由句・ヘッダー（[名前, 値] の並び。同じ名前の重なりもそのまま） */
export interface UpstreamResponseHead {
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
}

/**
 * D-366 の4：鍵をクエリに入れて送ったリクエストへの応答を、箱へ返してはならないか。
 * 3xx（304 を除く。`Location` がない・崩れている・規格にない番号でも、箱が追えば鍵が戻りうる）か、
 * 理由句・ヘッダーの名前か値（`Location`・`Content-Location`・`Link`・`Set-Cookie` などすべて）に本物の値が
 * あれば true。本文は探さない（D-366 の9）
 */
export function responseEchoesSecret(response: UpstreamResponseHead, real: string): boolean {
  if (response.status >= 300 && response.status < 400 && response.status !== 304) return true;
  if (real === "") return false;
  if (mentions(response.statusText, real)) return true;
  return response.headers.some(
    ([name, value]) => mentions(name, real) || headerMentions(name, value, real),
  );
}

interface QuerySegment {
  readonly raw: string;
  readonly name: string;
  /** `=` があるときだけ値 */
  readonly value: string | null;
}

/**
 * サーバーが読む項目の名前にそろえる（PHP の読み方に合わせる：`%xx`・`+` を解き、前の空白を除き、
 * `[` より前を取り、`.` と空白を `_` にする）。大文字と小文字は区別しない
 */
function normalizedName(rawName: string): string {
  const decoded = forms(rawName).at(-1) ?? "";
  const head = decoded.replace(/^\s+/, "").split("[", 1)[0] ?? "";
  return head.replace(/[. ]/g, "_");
}

/**
 * 5.2.1 の6（D-366 の2・3）：仮の札をクエリの `param` の項目に置き換えてよいかを決め、よければ置き換えた対象を返す。
 * 判定（allow）・宛先（そのサービスの hosts・https）・仮の札を無効にしたかは、呼ぶ側が確かめる
 */
export function placeQuerySecret(input: QuerySecretInput): QuerySecretPlacement {
  const { target, headers, param, placeholder } = input;
  const hashAt = target.indexOf("#");
  const beforeHash = hashAt < 0 ? target : target.slice(0, hashAt);
  const fragment = hashAt < 0 ? null : target.slice(hashAt + 1);
  const queryAt = beforeHash.indexOf("?");
  const path = queryAt < 0 ? beforeHash : beforeHash.slice(0, queryAt);
  const query = queryAt < 0 ? null : beforeHash.slice(queryAt + 1);
  const segments: QuerySegment[] =
    query === null
      ? []
      : query.split("&").map((raw) => {
          const eq = raw.indexOf("=");
          return eq < 0
            ? { raw, name: raw, value: null }
            : { raw, name: raw.slice(0, eq), value: raw.slice(eq + 1) };
        });
  const headerList = Object.entries(headers);

  const anywhere =
    mentions(path, placeholder) ||
    (fragment !== null && mentions(fragment, placeholder)) ||
    segments.some((s) => mentions(s.raw, placeholder)) ||
    headerList.some(([name, value]) => headerMentions(name, value, placeholder));
  if (!anywhere) return { kind: "absent" };

  if (input.hasBody) return { kind: "reject", why: "body" };
  const wanted = param.toLowerCase();
  const keyed = segments.filter((s) => normalizedName(s.name) === wanted);
  if (keyed.length > 1) return { kind: "reject", why: "duplicate" };
  const key = keyed[0];
  if (key === undefined || key.name !== param || key.value !== placeholder) {
    return { kind: "reject", why: "not_exact" };
  }
  const elsewhere =
    mentions(path, placeholder) ||
    (fragment !== null && mentions(fragment, placeholder)) ||
    mentions(key.name, placeholder) ||
    segments.some((s) => s !== key && mentions(s.raw, placeholder)) ||
    headerList.some(([name, value]) => headerMentions(name, value, placeholder));
  if (elsewhere) return { kind: "reject", why: "elsewhere" };
  if (!isQuerySecretValue(input.value)) return { kind: "reject", why: "unsafe_value" };

  const replaced = segments.map((s) => (s === key ? `${s.name}=${input.value}` : s.raw)).join("&");
  return {
    kind: "inject",
    target: `${path}?${replaced}${fragment === null ? "" : `#${fragment}`}`,
  };
}
