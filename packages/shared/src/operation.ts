/**
 * 操作の特定（5.2.4 の1）：リクエストに一致する操作を、すべてのサービス定義から求める。
 */
import type { CompiledOperation, CompiledService, ServiceCatalog } from "./service.ts";

/** 箱から外へ出ようとしているリクエストの宛先 */
export interface RequestTarget {
  /** HTTPのメソッド。大文字・小文字を区別して照合する */
  readonly method: string;
  /** ホスト名（ポートは含めない） */
  readonly host: string;
  /** パス。クエリ文字列が付いていてもよい（照合には使わない） */
  readonly path: string;
}

/** メソッドを上書きするヘッダー（小文字。5.2.4 の8） */
export const METHOD_OVERRIDE_HEADERS: readonly string[] = Object.freeze([
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
]);

/** 本文を運ばないものとして扱うメソッド（5.2.4 の8） */
const BODYLESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * 5.2.4 の8（D-227 の5）：判定（操作の特定）に使うメソッド。`GET`・`HEAD`・`OPTIONS` でも、
 * 本文がある（`Content-Length` が 0 でない・読めない、`Transfer-Encoding` がある、`bodyBytes` が 0 より大きい）か、
 * メソッドを上書きするヘッダーがあれば `POST` とする（URL にしかデータを載せない読み取りとは言えない）
 */
export function judgedMethod(request: {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBytes?: number | null;
}): string {
  if (!BODYLESS_METHODS.has(request.method.toUpperCase())) return request.method;
  const headers = new Map<string, string>();
  for (const [name, value] of Object.entries(request.headers)) {
    headers.set(name.toLowerCase(), value);
  }
  const length = headers.get("content-length");
  const hasBody =
    (request.bodyBytes ?? 0) > 0 ||
    (length !== undefined && length.trim() !== "0") ||
    headers.has("transfer-encoding");
  const overridden = METHOD_OVERRIDE_HEADERS.some((name) => headers.has(name));
  return hasBody || overridden ? "POST" : request.method;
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
  const host = normalizeHost(request.host);
  const matches: OperationMatch[] = [];

  for (const service of catalog.services) {
    if (!servesHost(catalog, service, host)) continue;

    for (const operation of service.operations) {
      for (const matcher of operation.matchers) {
        if (matcher.host !== undefined && matcher.host !== host) continue;
        if (!matcher.methods.has(request.method)) continue;
        const params = matcher.pattern.match(request.path);
        if (params === null) continue;
        matches.push({ operation, params });
        break;
      }
    }
  }

  return matches;
}

function servesHost(catalog: ServiceCatalog, service: CompiledService, host: string): boolean {
  if (service.hosts.has(host)) return true;
  // web の * は、ほかのサービスの hosts に入っているホストを含まない（6.7）
  return service.wildcard && !catalog.explicitHosts.has(host);
}
