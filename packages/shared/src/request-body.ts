/**
 * 本文の項目で照らす照合（5.2.3 の10、D-405 の2・3）のための、本文の読み方。
 *
 * 読むのは、`Content-Type: application/json` の、値がどれも文字列の JSON のオブジェクトだけ。
 * サーバーと資格プロキシで読み方が分かれうるもの（ほかの Content-Type・Content-Encoding・入れ子・数・
 * 同じ名前の項目が2つ・64 KiB を超える本文）は読まず、null を返す（body のある照合には当たらない。P-3）。
 */

/** D-405 の2(c)：照合のために読む本文の上限 */
export const MAX_MATCH_BODY_BYTES = 64 * 1024;

/** 照合に使う本文：項目の名前 → 文字列の値 */
export type JsonFields = Readonly<Record<string, string>>;

const JSON_MEDIA_TYPE =
  /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;

/** JSON の空白（RFC 8259） */
const WS = /[ \t\n\r]*/y;
/** JSON の文字列（制御文字はエスケープしたものだけ） */
// biome-ignore lint/suspicious/noControlCharactersInRegex: エスケープしていない制御文字を JSON の文字列として認めないため（RFC 8259）
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

/**
 * D-405 の2(b)(c)(d)：照合に使う本文を読む。ヘッダーの名前は大文字・小文字を問わない（同じ名前が2つあれば読まない）。
 * 読めない・形の違う本文は null
 */
export function readJsonFields(
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
): JsonFields | null {
  const contentType = singleHeader(headers, "content-type");
  if (typeof contentType !== "string" || !JSON_MEDIA_TYPE.test(contentType.trim())) return null;
  // 圧縮した本文は、資格プロキシが読んだものとサーバーが読むものが違う（identity は圧縮なし）
  const encoding = singleHeader(headers, "content-encoding");
  if (encoding !== undefined && encoding?.trim().toLowerCase() !== "identity") return null;
  if (body.byteLength > MAX_MATCH_BODY_BYTES) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
  return parseFlatObject(text);
}

/**
 * D-405 の3：資格プロキシが、照合のために箱からのリクエストの本文を読む。`Content-Length` で上限を超えると
 * 分かれば読まない。読めなければ（大きすぎて読むのをやめた・切れた）null
 */
export async function readJsonFieldsOf(request: {
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBytes: number | null;
  readonly readBody: () => Promise<Uint8Array>;
}): Promise<JsonFields | null> {
  if (request.bodyBytes !== null && request.bodyBytes > MAX_MATCH_BODY_BYTES) return null;
  let body: Uint8Array;
  try {
    body = await request.readBody();
  } catch {
    return null;
  }
  return readJsonFields(request.headers, body);
}

/** ヘッダーの値。なければ undefined、同じ名前が2つ以上あれば null */
function singleHeader(
  headers: Readonly<Record<string, string>>,
  name: string,
): string | null | undefined {
  const values = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (values.length === 0) return undefined;
  return values.length === 1 ? (values[0]?.[1] ?? null) : null;
}

/** 値がどれも文字列の JSON のオブジェクト（空白のほかに前後に何もない）。同じ名前が2つあれば null */
function parseFlatObject(text: string): JsonFields | null {
  let at = 0;
  const skip = () => {
    WS.lastIndex = at;
    WS.exec(text);
    at = WS.lastIndex;
  };
  const string = (): string | null => {
    STRING.lastIndex = at;
    const m = STRING.exec(text);
    if (m === null) return null;
    at = STRING.lastIndex;
    return JSON.parse(m[0]) as string;
  };
  const fields = new Map<string, string>();

  skip();
  if (text[at] !== "{") return null;
  at++;
  skip();
  if (text[at] === "}") {
    at++;
  } else {
    for (;;) {
      const name = string();
      if (name === null || fields.has(name)) return null;
      skip();
      if (text[at] !== ":") return null;
      at++;
      skip();
      const value = string();
      if (value === null) return null;
      fields.set(name, value);
      skip();
      if (text[at] === ",") {
        at++;
        skip();
        continue;
      }
      if (text[at] !== "}") return null;
      at++;
      break;
    }
  }
  skip();
  if (at !== text.length) return null;
  return Object.fromEntries(fields);
}
