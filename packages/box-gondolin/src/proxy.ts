import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import {
  type BoxSecret,
  blockedAddressCheck,
  isBlockedAddressFor,
  isQuerySecretValue,
  isUnpassedAnthropicHost,
  mentionsInRequest,
  type NetworkPolicy,
  normalizeDestinationHost,
  type ProxiedRequest,
  type ProxyDecision,
  placeQuerySecret,
  responseEchoesSecret,
} from "@aicoop/shared";
import { createHttpHooks, type HttpHooks, type SecretDefinition } from "@earendil-works/gondolin";

/**
 * 資格プロキシのフック（5.2）。箱ごと（＝実行ごと）に作る（5.2.2 の1）。
 *
 * Gondolin の `createHttpHooks` は、利用者の `onRequest` を先に呼び、そのあとで仮の札を
 * 本物に置き換える（`@earendil-works/gondolin` 0.14.0 の `dist/src/http/hooks.js`）。
 * そのため、判定（`network.onRequest`）が見るヘッダーは仮の札のまま。
 * 判定が `forward` を返したときだけ、Gondolin が `hosts` 宛てのヘッダー（Basic 認証の中も）で置き換える。
 * 本文とクエリでは置き換えない（`replaceSecretsInQuery: false`）。
 *
 * ただし Gondolin はリダイレクトを箱の外で追いかけ、置き換えたあとのヘッダーのまま次の
 * リクエストでも `onRequest` を呼ぶ。判定に本物を見せないよう、判定の前に本物を仮の札へ戻す。
 *
 * 素通しでない Anthropic のホスト（claude.ai など。更新先の platform.claude.com は D-90 で素通しに足す）は、判定に渡さず、本文を読まずに断る（D-79）。
 * Gondolin は素通しでない宛先の TLS を箱の外で終わらせる作りなので、暗号を解く前には断れない。
 *
 * 名前解決のあとのアドレスは `isBlockedAddressFor` で照らす（5.1.4）。オーナーが登録した内向きの宛先
 * （`network.localDestinations`。D-267）だけは、その host:port ちょうどにローカルの網のアドレスでも届く。
 * Gondolin の内向きの範囲の判定（`blockInternalRanges`）は名前でしか外せないので、登録した名前を
 * `allowedInternalHosts` に渡し、ポートとアドレスはこちらの判定で照らす。設定に登録したローカルの網の宛先
 * （`network.localOnlyDestinations`）は、この箱に渡していなくても、インターネットのアドレスへは出さない（D-271 の3。
 * `isIpAllowed` はインターネットのアドレスでも呼ばれる）。
 *
 * クエリに入れる資格（`queryParam`。5.2.1 の6、D-366）は Gondolin に渡さない（Gondolin のクエリの置き換えは、
 * どの資格もどの名前の項目でも置き換えるため）。仮の札は同じ形でこちらで作り、判定の前に `placeQuerySecret` で
 * 置き場所を確かめる（合わなければ `secret_misplaced`）。判定が `forward` で鍵を入れるリクエストは、Gondolin に
 * 渡さず、このフックの中で送る（D-366 の4）：名前を引いて届いてはならないアドレスがあれば断り（`blocked_address`）、
 * 確かめたアドレスに、本物の証明書を名前（SNI・Host）で確かめてつなぎ、転送は追わない。応答が 3xx（304 を除く）か、
 * 理由句・ヘッダーに本物の値があれば、箱へ返さずに `redirect_refused`（srt と同じ決まり。`responseEchoesSecret`）。
 * それ以外の応答は Response として Gondolin に返す（Gondolin は 64 MiB までためてから箱へ渡す）。
 * 念のため、Gondolin が呼ぶ次のリクエストの URL・ヘッダーに本物があれば、判定に渡さずに `redirect_refused`。
 */
export interface ProxyHooks {
  /** Gondolin の VM に渡すフック */
  readonly httpHooks: HttpHooks;
  /** 箱の環境変数に入れる仮の札（環境変数の名前 → 仮の札） */
  readonly placeholders: Readonly<Record<string, string>>;
  /** 仮の札を無効にする（5.1.3 の2）。以後は置き換えても空文字になる */
  revoke(): void;
}

export interface ProxyHooksInput {
  readonly network: Pick<NetworkPolicy, "onRequest"> &
    Partial<
      Pick<NetworkPolicy, "passthroughHosts" | "localDestinations" | "localOnlyDestinations">
    >;
  readonly secrets: readonly BoxSecret[];
  /** 判定が例外を投げたときに呼ぶ（ログ用） */
  readonly onError?: (error: unknown) => void;
  /** テスト用：鍵をクエリに入れて自分で送るときに名前を引く（既定 `dns.lookup` の全部） */
  readonly resolve?: (host: string) => Promise<readonly string[]>;
  /** テスト用：届いてはならないアドレスか（既定は宛先ごとの `isBlockedAddressFor`） */
  readonly isBlocked?: (ip: string) => boolean;
  /** テスト用：自分で送るときに、Node.js の同梱のルート証明書に足して信じる CA（PEM） */
  readonly upstreamCa?: readonly string[] | undefined;
}

/**
 * 拒否の理由（5.2.5 の `reason`）。資格プロキシの判定ではなく、箱のドライバーが拒否したもの。
 * `secret_misplaced`・`redirect_refused`・`blocked_address` はクエリに入れる資格（D-366）のもの
 * （ほかのリクエストの届いてはならないアドレスは、Gondolin が断る）
 */
export type DriverDenyReason =
  | "proxy_error"
  | "invalid_request"
  | "not_allowed"
  | "blocked_address"
  | "secret_misplaced"
  | "redirect_refused";

/** 中継で取り除くヘッダー（RFC 9110 の 7.6.1 と、プロキシ向けのもの） */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const UPSTREAM_TIMEOUT_MS = 120_000;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** クエリの項目の名前（サービス定義の secret.query と同じ形。D-366） */
const QUERY_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** クエリに入れる資格（D-366） */
interface QuerySecret {
  readonly env: string;
  readonly real: string;
  readonly placeholder: string;
  readonly hosts: ReadonlySet<string>;
  readonly param: string;
}

export function createProxyHooks(input: ProxyHooksInput): ProxyHooks {
  const definitions: Record<string, SecretDefinition> = {};
  const querySecrets: QuerySecret[] = [];
  const seen: Record<string, true> = {};
  for (const secret of input.secrets) {
    validateSecret(secret, seen);
    seen[secret.env] = true;
    if (secret.queryParam !== undefined) {
      validateQuerySecret(secret);
      querySecrets.push({
        env: secret.env,
        real: secret.value,
        // Gondolin の仮の札と同じ形（11.5 の伏せ字・保留の保存がそのまま効く）
        placeholder: `GONDOLIN_SECRET_${randomBytes(24).toString("hex")}`,
        hosts: new Set(secret.hosts.map((h) => normalizeUrlHost(h))),
        param: secret.queryParam,
      });
      continue;
    }
    definitions[secret.env] = { hosts: [...secret.hosts], value: secret.value };
  }
  let queryRevoked = false;

  const passthrough = [...(input.network.passthroughHosts ?? [])];
  const localDestinations = [...(input.network.localDestinations ?? [])];
  const localOnly = [...(input.network.localOnlyDestinations ?? [])];
  const resolve = input.resolve ?? defaultResolve;
  const upstreamCa =
    input.upstreamCa === undefined ? undefined : [...rootCertificates, ...input.upstreamCa];
  // createHttpHooks の結果（仮の札）が決まってから埋める
  const pairs: { readonly real: string; readonly placeholder: string }[] = [];

  const onRequest = async (request: Request): Promise<Request | Response | undefined> => {
    try {
      // D-366 の4：クエリに入れる本物が URL・ヘッダーにある（ヘッダーの資格の転送を Gondolin が追った次など）なら、送らない
      if (querySecrets.length > 0) {
        const raw: Record<string, string> = {};
        request.headers.forEach((value, name) => {
          raw[name.toLowerCase()] = value;
        });
        if (querySecrets.some((q) => mentionsInRequest(request.url, raw, q.real))) {
          return denyResponse("redirect_refused");
        }
      }
      maskRealSecrets(request.headers, pairs);
      const proxied = toProxiedRequest(request);
      if (proxied === null) return denyResponse("invalid_request");
      if (isUnpassedAnthropicHost(proxied.host, passthrough)) return denyResponse("not_allowed");
      // 5.2.1 の6（D-366 の2・3）：判定の前に、クエリの仮の札の置き場所を確かめる（https の hosts 宛てだけ）
      let injected: {
        readonly target: string;
        readonly real: string;
        readonly placeholder: string;
      } | null = null;
      for (const q of querySecrets) {
        if (proxied.protocol !== "https" || !q.hosts.has(proxied.host)) continue;
        const placed = placeQuerySecret({
          target: proxied.path,
          headers: proxied.headers,
          hasBody: hasBody(request),
          param: q.param,
          placeholder: q.placeholder,
          value: q.real,
        });
        if (placed.kind === "reject") return denyResponse("secret_misplaced");
        if (placed.kind === "inject") {
          injected = { target: placed.target, real: q.real, placeholder: q.placeholder };
        }
      }
      // D-366 の8：置き換えると決めた仮の札を判定に知らせる（保留に保存するとき、これだけを別の伏せ字にする）
      const decision: unknown = await input.network.onRequest(
        injected === null ? proxied : { ...proxied, querySecretPlaceholder: injected.placeholder },
      );
      if (isForward(decision)) {
        if (injected === null) return undefined;
        // D-366 の6：無効にした札は置き換えない
        if (queryRevoked) return denyResponse("not_allowed");
        // D-366 の4：Gondolin に渡さず、ここで送って応答を確かめる
        return await sendWithQuerySecret(request, proxied, injected, {
          resolve,
          isBlocked:
            input.isBlocked ??
            blockedAddressCheck(
              { host: proxied.host, port: proxied.port },
              localDestinations,
              localOnly,
            ),
          ca: upstreamCa,
          onError: (error) => input.onError?.(error),
        });
      }
      if (isRespond(decision)) {
        return new Response(decision.body, { status: decision.status, headers: decision.headers });
      }
      throw new TypeError("資格プロキシの判定が forward でも respond でもない");
    } catch (error) {
      input.onError?.(error);
      return denyResponse("proxy_error");
    }
  };

  const created = createHttpHooks({
    secrets: definitions,
    secretPlaceholderMode: "unique",
    replaceSecretsInQuery: false,
    blockInternalRanges: true,
    allowedInternalHosts: [
      ...new Set(localDestinations.map((d) => normalizeDestinationHost(d.host))),
    ],
    isIpAllowed: (info) =>
      !isBlockedAddressFor(
        info.ip,
        { host: info.hostname, port: info.port },
        localDestinations,
        localOnly,
      ),
    onRequest,
  });

  const placeholders: Record<string, string> = {};
  for (const secret of input.secrets) {
    if (secret.queryParam !== undefined) continue;
    const placeholder = created.env[secret.env];
    if (placeholder === undefined) throw new Error(`仮の札を作れなかった：${secret.env}`);
    placeholders[secret.env] = placeholder;
    pairs.push({ real: secret.value, placeholder });
  }
  for (const q of querySecrets) placeholders[q.env] = q.placeholder;

  return {
    httpHooks: created.httpHooks,
    placeholders: Object.freeze(placeholders),
    revoke() {
      queryRevoked = true;
      for (const entry of created.secretManager.listSecrets()) {
        created.secretManager.deleteSecret(entry.name);
      }
    },
  };
}

/** 本文がある（`Content-Length` が 0 より大きい・`Transfer-Encoding` がある・本文の流れがある） */
function hasBody(request: Request): boolean {
  const length = request.headers.get("content-length");
  if (length !== null && length.trim() !== "0") return true;
  if (request.headers.get("transfer-encoding") !== null) return true;
  return request.body !== null;
}

async function defaultResolve(host: string): Promise<readonly string[]> {
  if (isIP(host) !== 0) return [host];
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((a) => a.address);
}

interface SendDeps {
  readonly resolve: (host: string) => Promise<readonly string[]>;
  readonly isBlocked: (ip: string) => boolean;
  readonly ca: readonly string[] | undefined;
  readonly onError: (error: unknown) => void;
}

/** 外のサービスにつなげなかったとき（srt の資格プロキシと同じ言葉） */
function upstreamError(): Response {
  return new Response("外のサービスにつなげませんでした", {
    status: 502,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * D-366 の4：鍵をクエリに入れたリクエストを、Gondolin に渡さずにここで送る。
 * 名前を引いて、届いてはならないアドレスが1つでもあれば送らない。確かめたアドレスにつなぎ、TLS は本物の
 * 証明書を名前で確かめる。転送は追わない。応答の状態・理由句・ヘッダーに本物が戻りうれば、箱へ返さない
 */
async function sendWithQuerySecret(
  request: Request,
  proxied: ProxiedRequest,
  injected: { readonly target: string; readonly real: string },
  deps: SendDeps,
): Promise<Response> {
  let address: string;
  try {
    const addresses = isIP(proxied.host) !== 0 ? [proxied.host] : await deps.resolve(proxied.host);
    if (addresses.length === 0 || addresses.some((a) => deps.isBlocked(a))) {
      return denyResponse("blocked_address");
    }
    address = addresses[0] ?? "";
  } catch (error) {
    deps.onError(error);
    return upstreamError();
  }

  const drop = new Set(HOP_BY_HOP);
  for (const name of (request.headers.get("connection") ?? "").split(",")) {
    if (name.trim() !== "") drop.add(name.trim().toLowerCase());
  }
  const headers: OutgoingHttpHeaders = {};
  request.headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (!drop.has(key) && key !== "host") headers[key] = value;
  });
  const hostName = proxied.host.includes(":") ? `[${proxied.host}]` : proxied.host;
  headers.host = proxied.port === 443 ? hostName : `${hostName}:${proxied.port}`;

  let up: IncomingMessage;
  try {
    up = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpsRequest({
        host: address,
        port: proxied.port,
        method: proxied.method,
        path: injected.target,
        headers,
        agent: false,
        timeout: UPSTREAM_TIMEOUT_MS,
        rejectUnauthorized: true,
        ...(isIP(proxied.host) === 0 && { servername: proxied.host }),
        ...(deps.ca !== undefined && { ca: [...deps.ca] }),
      });
      req.on("timeout", () => req.destroy(new Error("外のサービスが時間内に答えません")));
      req.on("error", reject);
      req.on("response", resolve);
      req.end();
    });
  } catch (error) {
    deps.onError(error);
    return upstreamError();
  }

  try {
    const status = up.statusCode ?? 502;
    const pairs: [string, string][] = [];
    for (let i = 0; i + 1 < up.rawHeaders.length; i += 2) {
      pairs.push([up.rawHeaders[i] ?? "", up.rawHeaders[i + 1] ?? ""]);
    }
    const statusText = up.statusMessage ?? "";
    if (responseEchoesSecret({ status, statusText, headers: pairs }, injected.real)) {
      up.destroy();
      return denyResponse("redirect_refused");
    }
    if (status < 200 || status > 599) {
      up.destroy();
      return upstreamError();
    }
    const dropResponse = new Set(HOP_BY_HOP);
    for (const [name, value] of pairs) {
      if (name.toLowerCase() !== "connection") continue;
      for (const n of value.split(",")) dropResponse.add(n.trim().toLowerCase());
    }
    const out = new Headers();
    for (const [name, value] of pairs) {
      if (!dropResponse.has(name.toLowerCase())) out.append(name, value);
    }
    const noBody =
      proxied.method.toUpperCase() === "HEAD" || status === 204 || status === 205 || status === 304;
    if (noBody) up.resume();
    const body = noBody ? null : (Readable.toWeb(up) as unknown as ReadableStream<Uint8Array>);
    return new Response(body, {
      status,
      // 理由句は表示できる ASCII のときだけ渡す（ほかは Response が受けない）
      statusText: /^[\t\x20-\x7e]*$/.test(statusText) ? statusText : "",
      headers: out,
    });
  } catch (error) {
    up.destroy();
    throw error;
  }
}

function validateQuerySecret(secret: BoxSecret): void {
  // メッセージには環境変数の名前だけを入れ、本物の値は入れない（5.2.8、11.5）
  if (!QUERY_NAME.test(secret.queryParam ?? "")) {
    throw new Error(`資格 ${secret.env} のクエリの名前が不正です`);
  }
  if (!isQuerySecretValue(secret.value)) {
    throw new Error(`資格 ${secret.env} の値が、URL のクエリにそのまま入る形ではありません`);
  }
}

function validateSecret(secret: BoxSecret, seen: Record<string, unknown>): void {
  // メッセージには環境変数の名前とホストだけを入れ、本物の値は入れない（5.2.8、11.5）
  if (!ENV_NAME.test(secret.env)) {
    throw new Error(`資格の環境変数の名前が不正です：${JSON.stringify(secret.env)}`);
  }
  if (Object.hasOwn(seen, secret.env)) {
    throw new Error(`資格の環境変数の名前が重なっています：${secret.env}`);
  }
  if (typeof secret.value !== "string" || secret.value.length === 0) {
    throw new Error(`資格 ${secret.env} の値が空です`);
  }
  for (const host of secret.hosts) {
    if (host.includes("*") || host.trim() === "") {
      throw new Error(`資格 ${secret.env} の hosts に * や空の値は書けません`);
    }
  }
}

/**
 * Gondolin の Request を、資格プロキシに渡す形にする。
 * Host ヘッダーと宛先が食い違うなど、判定したものと届くものがずれるおそれがあれば `null`。
 */
export function toProxiedRequest(request: Request): ProxiedRequest | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const protocol = url.protocol === "https:" ? "https" : url.protocol === "http:" ? "http" : null;
  if (protocol === null) return null;
  const port = url.port === "" ? (protocol === "https" ? 443 : 80) : Number(url.port);
  const host = normalizeUrlHost(url.hostname);
  if (host === "") return null;

  const hostHeader = request.headers.get("host");
  if (hostHeader !== null && !sameAuthority(hostHeader, protocol, host, port)) return null;

  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });

  const length = request.headers.get("content-length");
  const bodyBytes = length !== null && /^\d+$/.test(length) ? Number(length) : null;

  return Object.freeze({
    method: request.method,
    protocol,
    host,
    port,
    path: `${url.pathname}${url.search}`,
    headers: Object.freeze(headers),
    bodyBytes,
    readBody: async () => new Uint8Array(await request.clone().arrayBuffer()),
  });
}

function normalizeUrlHost(hostname: string): string {
  let host = hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

function sameAuthority(
  hostHeader: string,
  protocol: "http" | "https",
  host: string,
  port: number,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(`${protocol}://${hostHeader.trim()}/`);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/") return false;
  const headerPort = parsed.port === "" ? (protocol === "https" ? 443 : 80) : Number(parsed.port);
  return normalizeUrlHost(parsed.hostname) === host && headerPort === port;
}

/**
 * ヘッダーに本物の資格があれば、仮の札に戻す（その場で書き換える）。
 * Gondolin がリダイレクトを追うとき、置き換えたあとのヘッダーで次の `onRequest` を呼ぶため。
 */
function maskRealSecrets(
  headers: Headers,
  pairs: readonly { readonly real: string; readonly placeholder: string }[],
): void {
  if (pairs.length === 0) return;
  const updates: [string, string][] = [];
  headers.forEach((value, name) => {
    let next = replaceAll(value, pairs);
    if (/^(proxy-)?authorization$/i.test(name)) next = maskBasicAuth(next, pairs);
    if (next !== value) updates.push([name, next]);
  });
  for (const [name, value] of updates) headers.set(name, value);
}

function replaceAll(
  value: string,
  pairs: readonly { readonly real: string; readonly placeholder: string }[],
): string {
  let out = value;
  for (const { real, placeholder } of pairs) {
    if (out.includes(real)) out = out.split(real).join(placeholder);
  }
  return out;
}

function maskBasicAuth(
  value: string,
  pairs: readonly { readonly real: string; readonly placeholder: string }[],
): string {
  const match = /^(Basic)(\s+)(\S+)(\s*)$/i.exec(value);
  if (!match) return value;
  const [, scheme, space, token = "", trailing = ""] = match;
  const decoded = Buffer.from(token, "base64").toString("utf8");
  const masked = replaceAll(decoded, pairs);
  if (masked === decoded) return value;
  return `${scheme}${space}${Buffer.from(masked, "utf8").toString("base64")}${trailing}`;
}

function isForward(decision: unknown): boolean {
  return (
    typeof decision === "object" &&
    decision !== null &&
    (decision as { action?: unknown }).action === "forward"
  );
}

function isRespond(decision: unknown): decision is Extract<ProxyDecision, { action: "respond" }> {
  if (typeof decision !== "object" || decision === null) return false;
  const d = decision as Record<string, unknown>;
  return (
    d.action === "respond" &&
    typeof d.status === "number" &&
    typeof d.body === "string" &&
    typeof d.headers === "object" &&
    d.headers !== null
  );
}

/** 箱のドライバーが拒否したときの応答（5.2.5 の deny と同じ形） */
export function denyResponse(reason: DriverDenyReason): Response {
  return new Response(JSON.stringify({ aicoop: "deny", operation: null, reason }), {
    status: 403,
    headers: { "content-type": "application/json", "x-aicoop-decision": "deny" },
  });
}
