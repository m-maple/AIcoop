/**
 * `srt` の箱の資格プロキシ（5.2、D-54）。箱ごとに `127.0.0.1` の空いているポートで待ち受ける HTTP プロキシで、
 * srt の設定の `network.httpProxyPort`・`socksProxyPort` に渡し、srt 自身のプロキシの代わりに使わせる。
 *
 * - CONNECT `<anthropic_passthrough_hosts>:443`：中身を開かずにつなぐ（5.2.7）
 * - CONNECT・平文の HTTP `127.0.0.1:<道具ゲートのポート>`：そのまま道具ゲートへつなぐ（5.3.1 の3）
 * - それ以外の CONNECT：箱ごとの CA（ca.ts）で TLS を終わらせ、リクエストごとに `network.onRequest` で判定する。
 *   平文の HTTP（絶対形式）も判定する
 * - 判定が `forward` のときだけ外へ送る。仮の札は HTTPS のヘッダー（Basic 認証の中も）で、宛先が資格の
 *   `hosts` のときだけ本物に置き換える。本文・クエリ・平文の HTTP では置き換えない（5.2.1）
 * - 判定の前に、ヘッダーの中の本物の値を仮の札に戻す。リダイレクトは追わずに箱へ返す（判定に本物を見せない）
 * - 外へつなぐ前に名前を引き、届いてはならないアドレス（`isBlockedAddressFor`）が1つでもあれば断る。
 *   確かめたアドレスにつなぎ、TLS は本物の証明書で確かめる。オーナーが登録した内向きの宛先
 *   （`network.localDestinations`。D-267）だけは、その host:port ちょうどにローカルの網のアドレスでも届く。
 *   設定に登録したローカルの網の宛先（`network.localOnlyDestinations`）は、この箱に渡していなくても、
 *   インターネットのアドレスへは出さない（D-271 の3）
 * - SOCKS・TLS でない CONNECT・`Upgrade` は切る
 * - 素通しでない Anthropic のホスト（`anthropic.com`・`claude.ai`・`claude.com` とその下。ログインのトークンの
 *   更新先 `platform.claude.com` は D-90 で素通しに足す）は、TLS をつながず・判定にも渡さずに `403` で断る（D-79）
 * - クエリに入れる資格（`queryParam`。5.2.1 の6、D-366）は、ヘッダーでは置き換えない。https の hosts 宛てで、
 *   判定の前に `placeQuerySecret` で置き場所を確かめ（合わなければ `secret_misplaced`）、判定が `forward` の
 *   ときだけ、送るパスのその項目を本物にする。箱が本物の値を URL・ヘッダーに入れていれば送らない
 *   （`secret_misplaced`）。鍵を入れたリクエストの応答が 3xx（304 を除く）か、応答のヘッダーに本物の値があれば、
 *   箱へ渡さずに `redirect_refused`（リダイレクトを箱へ返すので、`Location` に映った鍵を戻さない）
 */
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { createSecureContext, rootCertificates, TLSSocket } from "node:tls";
import {
  type BoxSecret,
  blockedAddressCheck,
  isQuerySecretValue,
  isUnpassedAnthropicHost,
  mentionsInRequest,
  type NetworkPolicy,
  type ProxiedRequest,
  type ProxyDecision,
  placeQuerySecret,
  reserveLoopbackPort,
  responseEchoesSecret,
} from "@aicoop/shared";
import { type BoxCa, createBoxCa } from "./ca.ts";

export interface SrtProxyOptions {
  readonly network: NetworkPolicy;
  readonly secrets: readonly BoxSecret[];
  /** 判定・外への送信で例外が起きたときに呼ぶ（ログ用。本物の資格は入らない） */
  readonly onError?: (error: unknown) => void;
  /** テスト用：名前を引く（既定 `dns.lookup` の全部） */
  readonly resolve?: (host: string) => Promise<readonly string[]>;
  /** テスト用：届いてはならないアドレスか（既定は宛先ごとの `isBlockedAddressFor`。D-267） */
  readonly isBlocked?: (ip: string) => boolean;
  /** テスト用：外の TLS で、Node.js の同梱のルート証明書に足して信じる CA（PEM） */
  readonly upstreamCa?: readonly string[];
  /** テスト用：CA を作る（既定 `createBoxCa`） */
  readonly ca?: BoxCa;
  /** テスト用：素通しにする宛先のポート（既定 443） */
  readonly passthroughPort?: number;
}

export interface SrtProxy {
  /** 待ち受けているポート（`127.0.0.1`） */
  readonly port: number;
  /** 箱に信じさせる CA の証明書（PEM） */
  readonly caCertPem: string;
  /** 箱の環境変数に入れる仮の札（環境変数の名前 → 仮の札） */
  readonly placeholders: Readonly<Record<string, string>>;
  /** 仮の札を無効にする（5.1.3 の2）。以後は置き換えても空文字になる */
  revoke(): void;
  /** 待ち受けをやめ、つながっているものをすべて切る */
  close(): Promise<void>;
}

/**
 * 箱のドライバーが拒否したときの理由（5.2.5 の `reason`）。
 * `secret_misplaced`・`redirect_refused` はクエリに入れる資格（D-366）のもの
 */
export type SrtDenyReason =
  | "proxy_error"
  | "invalid_request"
  | "blocked_address"
  | "not_allowed"
  | "secret_misplaced"
  | "redirect_refused";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** クエリの項目の名前（サービス定義の secret.query と同じ形。D-366） */
const QUERY_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** 英小文字・数字・ハイフンのラベルを `.` でつないだホスト名 */
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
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
/** 判定のために読む本文の上限（保留の上限 10 MiB より大きくしておく） */
const MAX_READ_BODY_BYTES = 64 * 1024 * 1024;
const TLS_HANDSHAKE_TIMEOUT_MS = 10_000;
const UPSTREAM_TIMEOUT_MS = 120_000;

interface Target {
  readonly protocol: "http" | "https";
  readonly host: string;
  readonly port: number;
}

interface SecretEntry {
  readonly real: string;
  readonly placeholder: string;
  readonly hosts: ReadonlySet<string>;
  /** 平文の HTTP でも置き換える（D-272） */
  readonly allowHttp: boolean;
  /** クエリのこの名前の項目でだけ置き換える（D-366）。null ならヘッダーで置き換える */
  readonly queryParam: string | null;
}

export async function startSrtProxy(options: SrtProxyOptions): Promise<SrtProxy> {
  const entries = prepareSecrets(options.secrets);
  /** クエリに入れる資格（D-366） */
  const queryEntries = [...entries.values()].filter((e) => e.queryParam !== null);
  const passthrough = new Set(options.network.passthroughHosts.map((h) => h.toLowerCase()));
  const gatewayPort = options.network.gatewayPort;
  const passthroughPort = options.passthroughPort ?? 443;
  const resolve = options.resolve ?? defaultResolve;
  const localDestinations = [...(options.network.localDestinations ?? [])];
  const localOnly = [...(options.network.localOnlyDestinations ?? [])];
  /**
   * 宛先ごとの判定（登録した内向きの宛先だけ、ローカルの網へも届く。D-267。登録したすべての
   * ローカルの網の宛先は、インターネットのアドレスへは出さない。D-271 の3）
   */
  const blockedFor = (target: { readonly host: string; readonly port: number }) =>
    options.isBlocked ?? blockedAddressCheck(target, localDestinations, localOnly);
  const upstreamCa =
    options.upstreamCa === undefined ? undefined : [...rootCertificates, ...options.upstreamCa];
  const ca = options.ca ?? createBoxCa();
  const onError = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      // ログの失敗で箱の通信を止めない
    }
  };
  let revoked = false;
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };
  /** TLS を終わらせたつなぎ → CONNECT の宛先 */
  const tunnels = new WeakMap<Socket, Target>();

  const placeholders: Record<string, string> = {};
  for (const [name, entry] of entries) placeholders[name] = entry.placeholder;

  // ---- 判定して送る ----

  const decideAndSend = async (
    req: IncomingMessage,
    res: ServerResponse,
    target: Target,
    rawPath: string,
  ): Promise<void> => {
    const path = normalizePath(rawPath);
    if (path === null) {
      writeDeny(res, "invalid_request");
      return;
    }
    const headers = forwardableHeaders(req.headers);
    if (headers === null) {
      writeDeny(res, "invalid_request");
      return;
    }
    const host = headers.host;
    if (host === undefined || !sameAuthority(host, target)) {
      writeDeny(res, "invalid_request");
      return;
    }
    // D-366 の4：クエリに入れる本物の値を箱が URL・ヘッダーに入れていれば、送らない（どの宛先でも）
    for (const q of queryEntries) {
      if (mentionsInRequest(rawPath, headers, q.real) || mentionsInRequest(path, {}, q.real)) {
        req.resume();
        writeDeny(res, "secret_misplaced");
        return;
      }
    }
    // 箱が本物の値を知っていても、判定と外へ送るものは仮の札にする（置き換えは宛先が hosts のときだけ）
    maskRealSecrets(headers, entries);

    const length = headers["content-length"];
    const bodyBytes = length !== undefined && /^\d+$/.test(length) ? Number(length) : null;
    // 本文の区切り（Transfer-Encoding）は中継用のヘッダーなので外したが、本文があることは判定に見せる
    // （本文のある GET を POST として判定するため。5.2.4 の8）。外へ送るときも区切りを保つ（下の send）
    const rawTe = req.headers["transfer-encoding"];
    const framing: Record<string, string> =
      rawTe === undefined
        ? {}
        : { "transfer-encoding": Array.isArray(rawTe) ? rawTe.join(", ") : rawTe };

    // 5.2.1 の6（D-366 の2・3）：判定の前に、クエリの仮の札の置き場所を確かめる（https の hosts 宛てだけ）
    let injected: {
      readonly path: string;
      readonly real: string;
      readonly placeholder: string;
    } | null = null;
    for (const q of queryEntries) {
      if (target.protocol !== "https" || !q.hosts.has(target.host)) continue;
      const placed = placeQuerySecret({
        target: path,
        headers,
        hasBody: (length !== undefined && length.trim() !== "0") || rawTe !== undefined,
        param: q.queryParam ?? "",
        placeholder: q.placeholder,
        value: q.real,
      });
      if (placed.kind === "reject") {
        req.resume();
        writeDeny(res, "secret_misplaced");
        return;
      }
      if (placed.kind === "inject") {
        injected = { path: placed.target, real: q.real, placeholder: q.placeholder };
      }
    }
    let body: Promise<Buffer> | null = null;
    const readBody = () => {
      body ??= collect(req, MAX_READ_BODY_BYTES);
      return body;
    };
    const proxied: ProxiedRequest = Object.freeze({
      method: req.method ?? "GET",
      protocol: target.protocol,
      host: target.host,
      port: target.port,
      path,
      headers: Object.freeze({ ...headers, ...framing }),
      bodyBytes,
      readBody: async () => new Uint8Array(await readBody()),
      // D-366 の8：置き換えると決めた仮の札を判定に知らせる（保留に保存するとき、これだけを別の伏せ字にする）
      ...(injected !== null && { querySecretPlaceholder: injected.placeholder }),
    });

    let decision: unknown;
    try {
      decision = await options.network.onRequest(proxied);
    } catch (error) {
      onError(error);
      writeDeny(res, "proxy_error");
      return;
    }
    if (isRespond(decision)) {
      res.writeHead(decision.status, { ...decision.headers });
      res.end(decision.body);
      return;
    }
    if (!isForward(decision)) {
      onError(new TypeError("資格プロキシの判定が forward でも respond でもない"));
      writeDeny(res, "proxy_error");
      return;
    }

    // D-366 の6：無効にした札は、クエリでは置き換えない
    if (injected !== null && revoked) {
      writeDeny(res, "not_allowed");
      return;
    }
    swapPlaceholders(headers, entries, target, revoked);
    let address: string;
    try {
      const found = await checkedAddress(target.host, resolve, blockedFor(target));
      if (found === null) {
        writeDeny(res, "blocked_address");
        return;
      }
      address = found;
    } catch (error) {
      onError(error);
      writeUpstreamError(res);
      return;
    }

    const send = target.protocol === "https" ? httpsRequest : httpRequest;
    const upstream = send({
      host: address,
      port: target.port,
      method: proxied.method,
      // D-366：クエリに入れる資格は、判定のあとでだけ本物を入れたパスで送る
      path: injected?.path ?? path,
      // 箱が Transfer-Encoding で送った本文は、外へも Transfer-Encoding で区切る。区切りがないと、
      // GET・DELETE などの本文が、外のサービスに次のリクエストとして読まれる
      headers: { ...headers, ...framing } as OutgoingHttpHeaders,
      agent: false,
      timeout: UPSTREAM_TIMEOUT_MS,
      ...(target.protocol === "https" && {
        rejectUnauthorized: true,
        ...(isIP(target.host) === 0 && { servername: target.host }),
        ...(upstreamCa !== undefined && { ca: upstreamCa }),
      }),
    });
    upstream.on("socket", (socket) => track(socket));
    upstream.on("timeout", () => upstream.destroy(new Error("外のサービスが時間内に答えません")));
    upstream.on("error", (error) => {
      onError(error);
      writeUpstreamError(res);
    });
    upstream.on("response", (up) => {
      // D-366 の4：鍵を入れたリクエストへの転送・本物の値を映したヘッダーは、箱へ渡さない
      if (injected !== null && echoesSecret(up, injected.real)) {
        writeDeny(res, "redirect_refused");
        up.resume();
        return;
      }
      res.writeHead(up.statusCode ?? 502, up.statusMessage, responseHeaders(up.rawHeaders));
      up.pipe(res);
      up.on("error", () => res.destroy());
    });
    res.on("close", () => upstream.destroy());
    if (body !== null) {
      try {
        upstream.end(await body);
      } catch (error) {
        onError(error);
        upstream.destroy();
        writeDeny(res, "proxy_error");
      }
    } else {
      req.pipe(upstream);
    }
  };

  // ---- 待ち受け ----

  const inner = createServer();
  inner.on("request", (req, res) => {
    const target = tunnels.get(req.socket);
    if (target === undefined || !(req.url ?? "").startsWith("/")) {
      writeDeny(res, "invalid_request");
      return;
    }
    void decideAndSend(req, res, target, req.url ?? "/").catch((error: unknown) => {
      onError(error);
      writeDeny(res, "proxy_error");
    });
  });
  inner.on("upgrade", (_req, socket) => socket.destroy());
  inner.on("connect", (_req, socket) => socket.destroy());
  inner.on("clientError", (_error, socket) => socket.destroy());

  const outer = createServer();
  outer.on("connection", track);
  outer.on("clientError", (_error, socket) => socket.destroy());
  outer.on("upgrade", (_req, socket) => socket.destroy());
  outer.on("request", (req, res) => {
    const url = parseAbsoluteHttp(req.url ?? "");
    if (url === null) {
      writeDeny(res, "invalid_request");
      return;
    }
    if (url.target.host === "127.0.0.1" && url.target.port === gatewayPort) {
      relayToGateway(req, res, gatewayPort, url.path, track);
      return;
    }
    if (isUnpassedAnthropicHost(url.target.host, [...passthrough])) {
      // D-79：本文（更新のトークンが入りうる）を読まずに断る
      req.resume();
      writeDeny(res, "not_allowed");
      return;
    }
    void decideAndSend(req, res, url.target, url.path).catch((error: unknown) => {
      onError(error);
      writeDeny(res, "proxy_error");
    });
  });
  outer.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const target = parseConnectTarget(req.url ?? "");
    if (target === null) {
      refuseConnect(client, 400);
      return;
    }
    if (target.host === "127.0.0.1" && target.port === gatewayPort) {
      tunnelTo(client, head, "127.0.0.1", gatewayPort, track);
      return;
    }
    if (passthrough.has(target.host)) {
      if (target.port !== passthroughPort) {
        refuseConnect(client, 403);
        return;
      }
      void checkedAddress(target.host, resolve, blockedFor(target)).then(
        (address) =>
          address === null
            ? refuseConnect(client, 403)
            : tunnelTo(client, head, address, passthroughPort, track),
        (error: unknown) => {
          onError(error);
          refuseConnect(client, 502);
        },
      );
      return;
    }
    if (isUnpassedAnthropicHost(target.host, [...passthrough])) {
      // D-79：素通しでない Anthropic のホストは、暗号を解かずに断る
      refuseConnect(client, 403);
      return;
    }
    let context: ReturnType<typeof createSecureContext>;
    try {
      // D-226 の2：鎖に箱の CA を含める（箱の中のブラウザは、CA の公開鍵で固定して信じる）
      const leaf = ca.leafFor(target.host);
      context = createSecureContext({ key: leaf.key, cert: `${leaf.cert.trim()}\n${ca.certPem}` });
    } catch (error) {
      onError(error);
      refuseConnect(client, 400);
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) client.unshift(head);
    const tls = new TLSSocket(client, {
      isServer: true,
      secureContext: context,
      ALPNProtocols: ["http/1.1"],
    });
    track(tls);
    const timer = setTimeout(() => tls.destroy(), TLS_HANDSHAKE_TIMEOUT_MS);
    tls.once("close", () => clearTimeout(timer));
    tls.once("secure", () => {
      clearTimeout(timer);
      // SNI が CONNECT の宛先と違えば、判定したものと届くものがずれるので切る
      const sni = tls.servername;
      if (typeof sni === "string" && sni !== "" && normalizeHost(sni) !== target.host) {
        tls.destroy();
        return;
      }
      tunnels.set(tls, { protocol: "https", host: target.host, port: target.port });
      inner.emit("connection", tls);
    });
  });

  await new Promise<void>((resolveListen, reject) => {
    outer.once("error", reject);
    outer.listen(0, "127.0.0.1", () => {
      outer.off("error", reject);
      resolveListen();
    });
  });
  const address = outer.address();
  if (address === null || typeof address === "string") throw new Error("プロキシを開けなかった");
  // D-267 の4：閉じるまで、このポートへは登録した宛先でも届かない（ほかの箱からも）
  const releasePort = reserveLoopbackPort(address.port);

  return {
    port: address.port,
    caCertPem: ca.certPem,
    placeholders: Object.freeze(placeholders),
    revoke() {
      revoked = true;
    },
    async close() {
      revoked = true;
      const closed = new Promise<void>((r) => outer.close(() => r()));
      for (const socket of sockets) socket.destroy();
      outer.closeAllConnections();
      await closed;
      releasePort();
    },
  };
}

// ---- 資格 ----

function prepareSecrets(secrets: readonly BoxSecret[]): Map<string, SecretEntry> {
  const entries = new Map<string, SecretEntry>();
  for (const secret of secrets) {
    // メッセージには環境変数の名前とホストだけを入れ、本物の値は入れない（5.2.8、11.5）
    if (!ENV_NAME.test(secret.env)) {
      throw new Error(`資格の環境変数の名前が不正です：${JSON.stringify(secret.env)}`);
    }
    if (entries.has(secret.env)) {
      throw new Error(`資格の環境変数の名前が重なっています：${secret.env}`);
    }
    if (typeof secret.value !== "string" || secret.value.length === 0) {
      throw new Error(`資格 ${secret.env} の値が空です`);
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 改行と NUL を拒否するため
    if (/[\r\n\u0000]/.test(secret.value)) {
      throw new Error(`資格 ${secret.env} の値に改行などの制御文字があります`);
    }
    const hosts = new Set<string>();
    for (const host of secret.hosts) {
      const h = typeof host === "string" ? host.toLowerCase() : "";
      if (!HOSTNAME.test(h)) {
        throw new Error(`資格 ${secret.env} の hosts に * や空の値・不正なホスト名は書けません`);
      }
      hosts.add(h);
    }
    if (secret.queryParam !== undefined) {
      if (!QUERY_NAME.test(secret.queryParam)) {
        throw new Error(`資格 ${secret.env} のクエリの名前が不正です`);
      }
      if (!isQuerySecretValue(secret.value)) {
        throw new Error(`資格 ${secret.env} の値が、URL のクエリにそのまま入る形ではありません`);
      }
    }
    entries.set(secret.env, {
      real: secret.value,
      // vm と同じ形にする（11.5 の伏せ字・保留の保存がそのまま効く）
      placeholder: `GONDOLIN_SECRET_${randomBytes(24).toString("hex")}`,
      hosts,
      allowHttp: secret.allowHttp === true,
      queryParam: secret.queryParam ?? null,
    });
  }
  return entries;
}

type HeaderMap = Record<string, string>;

function replaceIn(
  value: string,
  from: (e: SecretEntry) => string,
  to: (e: SecretEntry) => string,
  list: readonly SecretEntry[],
): string {
  let out = value;
  for (const entry of list) {
    const a = from(entry);
    if (out.includes(a)) out = out.split(a).join(to(entry));
  }
  return out;
}

function mapBasic(value: string, map: (decoded: string) => string): string {
  const match = /^(Basic)(\s+)(\S+)(\s*)$/i.exec(value);
  if (!match) return value;
  const [, scheme, space, token = "", trailing = ""] = match;
  const decoded = Buffer.from(token, "base64").toString("utf8");
  const mapped = map(decoded);
  if (mapped === decoded) return value;
  return `${scheme}${space}${Buffer.from(mapped, "utf8").toString("base64")}${trailing}`;
}

function rewriteHeaders(headers: HeaderMap, map: (value: string) => string): void {
  for (const [name, value] of Object.entries(headers)) {
    let next = map(value);
    if (name === "authorization") next = mapBasic(next, map);
    if (next !== value) headers[name] = next;
  }
}

/** ヘッダーの本物の値を仮の札に戻す（その場で書き換える） */
function maskRealSecrets(headers: HeaderMap, entries: ReadonlyMap<string, SecretEntry>): void {
  const list = [...entries.values()];
  if (list.length === 0) return;
  rewriteHeaders(headers, (v) =>
    replaceIn(
      v,
      (e) => e.real,
      (e) => e.placeholder,
      list,
    ),
  );
}

/**
 * 宛先がその資格の hosts のときだけ、仮の札を本物に置き換える（無効にした札は空文字にする）。
 * 平文の HTTP では、`allowHttp` の資格だけ（D-272）
 */
function swapPlaceholders(
  headers: HeaderMap,
  entries: ReadonlyMap<string, SecretEntry>,
  target: Target,
  revoked: boolean,
): void {
  const list = [...entries.values()].filter(
    (e) =>
      // D-366：クエリに入れる資格は、ヘッダーでは置き換えない
      e.queryParam === null &&
      e.hosts.has(target.host) &&
      (target.protocol === "https" || e.allowHttp),
  );
  if (list.length === 0) return;
  rewriteHeaders(headers, (v) =>
    replaceIn(
      v,
      (e) => e.placeholder,
      (e) => (revoked ? "" : e.real),
      list,
    ),
  );
}

/**
 * D-366 の4：鍵をクエリに入れて送ったリクエストの応答が、箱へ本物を返しうるか
 * （3xx（304 を除く）か、理由句・ヘッダーに本物の値がある。vm と同じ `responseEchoesSecret`）
 */
function echoesSecret(up: IncomingMessage, real: string): boolean {
  const headers: [string, string][] = [];
  for (let i = 0; i + 1 < up.rawHeaders.length; i += 2) {
    headers.push([up.rawHeaders[i] ?? "", up.rawHeaders[i + 1] ?? ""]);
  }
  return responseEchoesSecret(
    { status: up.statusCode ?? 502, statusText: up.statusMessage ?? "", headers },
    real,
  );
}

// ---- HTTP の形 ----

/** 外へ送ってよいヘッダー（名前は小文字。中継用のものを除く）。読めない値があれば null */
function forwardableHeaders(raw: IncomingHttpHeaders): HeaderMap | null {
  const drop = new Set(HOP_BY_HOP);
  const connection = raw.connection;
  if (typeof connection === "string") {
    for (const name of connection.split(",")) drop.add(name.trim().toLowerCase());
  }
  const out: HeaderMap = {};
  for (const [name, value] of Object.entries(raw)) {
    const key = name.toLowerCase();
    if (drop.has(key) || value === undefined) continue;
    const joined = Array.isArray(value) ? value.join(", ") : value;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 改行と NUL を拒否するため
    if (/[\r\n\u0000]/.test(joined)) return null;
    out[key] = joined;
  }
  return out;
}

/** 箱へ返すヘッダー（中継用のものを除く。Set-Cookie などの重なりはそのまま） */
function responseHeaders(raw: readonly string[]): string[] {
  const out: string[] = [];
  const drop = new Set(HOP_BY_HOP);
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i] ?? "";
    if (name.toLowerCase() === "connection") {
      for (const n of (raw[i + 1] ?? "").split(",")) drop.add(n.trim().toLowerCase());
    }
  }
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i] ?? "";
    if (drop.has(name.toLowerCase())) continue;
    out.push(name, raw[i + 1] ?? "");
  }
  return out;
}

export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/** CONNECT の宛先（`host:port`、IPv6 は `[...]:port`）。読めなければ null */
export function parseConnectTarget(authority: string): Target | null {
  const match = /^(\[[0-9a-fA-F:.]+\]|[^\s:/?#@[\]]+):(\d{1,5})$/.exec(authority);
  if (!match) return null;
  const host = normalizeHost(match[1] ?? "");
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (isIP(host) === 0 && !HOSTNAME.test(host)) return null;
  return { protocol: "https", host, port };
}

/** 平文の HTTP の絶対形式（`http://host[:port]/path`）。それ以外は null */
function parseAbsoluteHttp(raw: string): { target: Target; path: string } | null {
  if (!/^http:\/\//i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  const host = normalizeHost(url.hostname);
  if (host === "" || (isIP(host) === 0 && !HOSTNAME.test(host))) return null;
  const port = url.port === "" ? 80 : Number(url.port);
  return { target: { protocol: "http", host, port }, path: `${url.pathname}${url.search}` };
}

/** 判定と外への送信で同じものを使う、正規化したパス（`.`・`..` を解く）。読めなければ null */
function normalizePath(raw: string): string | null {
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;
  try {
    const url = new URL(raw, "https://aicoop.invalid");
    if (url.host !== "aicoop.invalid") return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

function sameAuthority(hostHeader: string, target: Target): boolean {
  let parsed: URL;
  try {
    parsed = new URL(`${target.protocol}://${hostHeader.trim()}/`);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/") return false;
  const port = parsed.port === "" ? (target.protocol === "https" ? 443 : 80) : Number(parsed.port);
  return normalizeHost(parsed.hostname) === target.host && port === target.port;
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
    Number.isInteger(d.status) &&
    d.status >= 100 &&
    d.status <= 599 &&
    typeof d.body === "string" &&
    typeof d.headers === "object" &&
    d.headers !== null
  );
}

/** 箱のドライバーが拒否したときの応答（5.2.5 の deny と同じ形） */
export function denyBody(reason: SrtDenyReason): string {
  return JSON.stringify({ aicoop: "deny", operation: null, reason });
}

function writeDeny(res: ServerResponse, reason: SrtDenyReason): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(403, {
    "content-type": "application/json; charset=utf-8",
    "x-aicoop-decision": "deny",
  });
  res.end(denyBody(reason));
}

function writeUpstreamError(res: ServerResponse): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
  res.end("外のサービスにつなげませんでした");
}

function refuseConnect(client: Socket, status: 400 | 403 | 502): void {
  const text = status === 400 ? "Bad Request" : status === 403 ? "Forbidden" : "Bad Gateway";
  client.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
}

// ---- つなぐ ----

async function defaultResolve(host: string): Promise<readonly string[]> {
  if (isIP(host) !== 0) return [host];
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((a) => a.address);
}

/** 名前を引き、届いてはならないアドレスが1つでもあれば null。あれば最初のアドレス */
async function checkedAddress(
  host: string,
  resolve: (host: string) => Promise<readonly string[]>,
  isBlocked: (ip: string) => boolean,
): Promise<string | null> {
  const addresses = isIP(host) !== 0 ? [host] : await resolve(host);
  if (addresses.length === 0 || addresses.some((a) => isBlocked(a))) return null;
  return addresses[0] ?? null;
}

function tunnelTo(
  client: Socket,
  head: Buffer,
  host: string,
  port: number,
  track: (socket: Socket) => void,
): void {
  const upstream = netConnect({ host, port });
  track(upstream);
  upstream.once("connect", () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.once("error", () => refuseConnect(client, 502));
  client.once("close", () => upstream.destroy());
  upstream.once("close", () => client.destroy());
}

function relayToGateway(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
  path: string,
  track: (socket: Socket) => void,
): void {
  const headers = forwardableHeaders(req.headers);
  if (headers === null) {
    writeDeny(res, "invalid_request");
    return;
  }
  const upstream = httpRequest({
    host: "127.0.0.1",
    port,
    method: req.method ?? "GET",
    path,
    headers: headers as OutgoingHttpHeaders,
    agent: false,
  });
  upstream.on("socket", (socket) => track(socket));
  upstream.on("error", () => writeUpstreamError(res));
  upstream.on("response", (up) => {
    res.writeHead(up.statusCode ?? 502, up.statusMessage, responseHeaders(up.rawHeaders));
    up.pipe(res);
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

function collect(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        reject(new Error("本文が大きすぎます"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });
}
