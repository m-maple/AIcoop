/**
 * 操作の特定（5.2.4 の1）：リクエストに一致する操作を、すべてのサービス定義から求める。
 */
import { matchesGlob } from "./glob.ts";
import type { JsonFields } from "./request-body.ts";
import {
  allowsPlainHttpSecret,
  type CompiledMatcher,
  type CompiledOperation,
  type CompiledService,
  defaultPortOf,
  type ServiceCatalog,
  type ServiceScheme,
} from "./service.ts";

/** 箱から外へ出ようとしているリクエストの宛先 */
export interface RequestTarget {
  /** HTTPのメソッド。大文字・小文字を区別して照合する */
  readonly method: string;
  /** ホスト名（ポートは含めない） */
  readonly host: string;
  /** パス。クエリ文字列が付いていてもよい（照合には使わない） */
  readonly path: string;
  /**
   * 宛先の scheme とポート（5.2.4 の1、D-269）。資格プロキシ・再送は必ず渡す。
   * 渡さなければ、`port`・`scheme` を書いていないサービスにだけ当たる（宛先の分からないリクエストを、
   * ポートを決めたサービスに当てない）
   */
  readonly scheme?: ServiceScheme;
  readonly port?: number;
  /**
   * 5.2.3 の10（D-405）：照合に使う本文（`readJsonFields` の結果）。`undefined` は読んでいない、`null` は
   * 読めない・形が違う。どちらも `body` のある照合には当たらない。`body` のない照合は見ない
   */
  readonly body?: JsonFields | null;
}

/** メソッドを上書きするヘッダー（小文字。5.2.4 の8、D-259） */
export const METHOD_OVERRIDE_HEADERS: readonly string[] = Object.freeze([
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
]);

/** 本文を運ばないものとして扱うメソッド（5.2.4 の8） */
const BODYLESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * 上書きのヘッダーの値が、実際のメソッドと同じか（D-259 の1・2）。前後の空白（SP・HTAB）を除き、
 * ASCII の英字だけのときに大文字・小文字を問わずに比べる。空・ほかの文字（`poſt` など）は違うとみなす
 */
function sameMethod(value: string, method: string): boolean {
  const v = value.replace(/^[ \t]+|[ \t]+$/g, "");
  return /^[A-Za-z]+$/.test(v) && v.toUpperCase() === method.toUpperCase();
}

/**
 * 5.2.4 の8（D-227 の5・D-259）：判定（操作の特定）に使うメソッド。
 *
 * - メソッドを上書きするヘッダー（名前の大文字・小文字を問わない）があり、その値が実際のメソッドと違えば `null`
 *   （どの操作にも当てずに断る。上書きを読むサーバーと読まないサーバーがあり、どちらで動くか分からない。D-259）。
 *   同じ値なら、ヘッダーがないものとして扱う
 * - `GET`・`HEAD`・`OPTIONS` でも、本文がある（`Content-Length` が 0 でない・読めない、`Transfer-Encoding` がある、
 *   `bodyBytes` が 0 より大きい）なら `POST` とする（URL にしかデータを載せない読み取りとは言えない）
 */
export function judgedMethod(request: {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBytes?: number | null;
}): string | null {
  const headers = new Map<string, string>();
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    // 同じ名前が大文字・小文字を変えて2つあっても、どれか1つでも違えば断る（上書きで消さない）
    if (METHOD_OVERRIDE_HEADERS.includes(lower) && !sameMethod(value, request.method)) return null;
    headers.set(lower, value);
  }
  if (!BODYLESS_METHODS.has(request.method.toUpperCase())) return request.method;
  const length = headers.get("content-length");
  const hasBody =
    (request.bodyBytes ?? 0) > 0 ||
    (length !== undefined && length.trim() !== "0") ||
    headers.has("transfer-encoding");
  return hasBody ? "POST" : request.method;
}

export interface OperationMatch {
  readonly operation: CompiledOperation;
  /** パスから取り出したパラメーターの値（例：`{ repo: "myorg/app" }`） */
  readonly params: Readonly<Record<string, string>>;
}

/**
 * ホスト名をそろえる。DNS では大文字と小文字、末尾の `.` の有無は同じ宛先を指すので、
 * そろえないと `API.GitHub.com.` が github ではなく web の `*` に入ってしまう。
 */
export function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

export function identifyOperations(
  catalog: ServiceCatalog,
  request: RequestTarget,
): OperationMatch[] {
  const matches: OperationMatch[] = [];
  for (const { operation, matcher, params } of targetMatches(catalog, request)) {
    if (matcher.body !== undefined && !bodyMatches(matcher.body, request)) continue;
    // 1つの操作は1回だけ（先に当たった照合のパラメーター）
    if (matches.at(-1)?.operation === operation) continue;
    matches.push({ operation, params });
  }
  return matches;
}

/**
 * 5.2.3 の10（D-405 の3）：判定の前に本文を読む要があるか。`body` のある照合に、メソッド・ホスト・パス・
 * scheme・ポートが合うときだけ真（クエリのついたものは、読んでも当たらないので偽）
 */
export function needsBodyToJudge(catalog: ServiceCatalog, request: RequestTarget): boolean {
  if (hasQuery(request.path)) return false;
  for (const { matcher } of targetMatches(catalog, request)) {
    if (matcher.body !== undefined) return true;
  }
  return false;
}

/** メソッド・ホスト・パス・scheme・ポートが合う照合（本文は見ない）。サービス・操作・照合の順 */
function* targetMatches(
  catalog: ServiceCatalog,
  request: RequestTarget,
): Generator<{
  readonly operation: CompiledOperation;
  readonly matcher: CompiledMatcher;
  readonly params: Readonly<Record<string, string>>;
}> {
  const host = normalizeHost(request.host);
  for (const service of catalog.services) {
    if (!servesHost(catalog, service, host)) continue;
    if (!servesOrigin(service, request)) continue;

    for (const operation of service.operations) {
      for (const matcher of operation.matchers) {
        if (matcher.host !== undefined && matcher.host !== host) continue;
        if (!matcher.methods.has(request.method)) continue;
        const params = matcher.pattern.match(request.path);
        if (params === null) continue;
        yield { operation, matcher, params };
      }
    }
  }
}

/** パスにクエリ（フラグメント）があるか。空の `?` もあるとみなす */
function hasQuery(path: string): boolean {
  return path.includes("?") || path.includes("#");
}

/**
 * 5.2.3 の10（D-405 の2）：本文が照合の形に合うか。クエリがなく、読んだ本文の項目の組が `body` と同じで、
 * どの値もその項目の glob のどれかに一致する
 */
function bodyMatches(
  body: Readonly<Record<string, readonly string[]>>,
  request: RequestTarget,
): boolean {
  if (hasQuery(request.path)) return false;
  const fields = request.body;
  if (fields === undefined || fields === null) return false;
  const names = Object.keys(fields);
  if (names.length !== Object.keys(body).length) return false;
  return names.every((name) => {
    const globs = Object.hasOwn(body, name) ? body[name] : undefined;
    const value = fields[name];
    return globs !== undefined && value !== undefined && globs.some((g) => matchesGlob(g, value));
  });
}

/**
 * 5.2.4 の1（D-269 の2・D-272）：リクエストの scheme とポートが、サービスの宛先に合うか。
 * - `scheme` を書いたサービスは、その scheme だけ。資格のあるサービスは、`network: local` で
 *   `scheme: http` を書いたもののほかは https だけ
 * - ポートは `port`、書いていなければ scheme の既定のポート（https は 443・http は 80）だけ
 */
function servesOrigin(service: CompiledService, request: RequestTarget): boolean {
  if (request.scheme === undefined || request.port === undefined) {
    return service.port === undefined && service.scheme === undefined;
  }
  if (service.scheme !== undefined && service.scheme !== request.scheme) return false;
  if (service.secret !== null && request.scheme === "http" && !allowsPlainHttpSecret(service)) {
    return false;
  }
  return request.port === (service.port ?? defaultPortOf(request.scheme));
}

function servesHost(catalog: ServiceCatalog, service: CompiledService, host: string): boolean {
  if (service.hosts.has(host)) return true;
  // web の * は、ほかのサービスの hosts に入っているホストを含まない（6.7）
  return service.wildcard && !catalog.explicitHosts.has(host);
}
