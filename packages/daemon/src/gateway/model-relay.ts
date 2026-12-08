/**
 * 道具ゲートの、接続先のモデルへの中継（5.4.9 の4、D-262）。
 *
 * 接続先の役職の実行では、箱の中の Claude Code の `ANTHROPIC_BASE_URL` を道具ゲートの `/model` に向ける。
 * 道具ゲートは、トークン・Host・Origin を確かめたあと（server.ts）、決めた2つの道だけをここで接続先へ送る。
 *
 * - 道：`POST /model/v1/messages`・`POST /model/v1/messages/count_tokens`。問い合わせ（`?…`）は送らない
 * - 送る見出しは決めたものだけ。箱から来た `authorization`・`x-api-key` は捨て、接続先に鍵があれば
 *   `Authorization: Bearer <鍵>` と `x-api-key: <鍵>` を付ける（鍵は箱に入らない）
 * - 本文は 32 MiB まで。応答は流したまま返す（SSE）。返す見出しも決めたものだけ。転送（3xx）は辿らずに断る
 * - 送るたびに接続先の名前を引き、登録した内向きの宛先の判定（D-267）で照らし、さらにすべてのアドレスが
 *   ローカルの網（ループバック・プライベート・CGNAT・IPv6 の ULA）のときだけ送る。確かめたアドレスにつなぐ
 *   （Host と TLS の SNI は元の名前。model/endpoint.ts）
 * - 断ったとき・届かないときは、Anthropic の誤りの形の JSON を返す。鍵・会話の本文はログに書かない
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { localDestinationOf } from "@aicoop/shared";
import type { Logger } from "pino";
import {
  endpointAuthHeaders,
  endpointRequest,
  endpointRequestOptions,
  isHeaderSafeKey,
  resolveEndpointAddress,
} from "../model/endpoint.ts";
import type { HostLookup } from "../proxy/address.ts";

/** 中継する道（道具ゲートの上のパス → 接続先の上のパスの終わり） */
export const MODEL_RELAY_PATHS: ReadonlyMap<string, string> = new Map([
  ["/model/v1/messages", "/v1/messages"],
  ["/model/v1/messages/count_tokens", "/v1/messages/count_tokens"],
]);

/** 本文の上限（D-262 の2） */
export const MAX_MODEL_BODY_BYTES = 32 * 1024 * 1024;
/** 接続先が何も返さないまま待つ上限（Claude Code の既定の待ち時間 10分にそろえる） */
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/** 箱から接続先へ送る見出し（小文字）。ほかは捨てる */
const REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "accept",
  "anthropic-version",
  "anthropic-beta",
  "user-agent",
  "x-app",
]);

/** 接続先から箱へ返す見出し（小文字）。ほかは捨てる（Set-Cookie・Location など） */
const RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "cache-control",
  "retry-after",
  "request-id",
  "x-request-id",
  "x-should-retry",
]);

export interface ModelRelayTarget {
  /** 接続先の ID（ログ用） */
  readonly endpointId: string;
  /** 接続先の URL（`model_endpoints.<ID>.url`） */
  readonly url: string;
  /** 接続先の鍵（資格保管庫の `static_token`）。ログ・応答・エラーに出さない */
  readonly key?: string;
}

export interface ModelRelayOptions extends ModelRelayTarget {
  readonly logger?: Logger;
  /** テスト用：名前を引く（既定はホストの DNS） */
  readonly lookup?: HostLookup;
  /** テスト用：TLS で、同梱のルート証明書に足して信じる CA（PEM） */
  readonly ca?: readonly string[];
  /** テスト用：本文の上限 */
  readonly maxBodyBytes?: number;
}

/** 道具ゲートの `/model/...` のパスで、中継する道か（違えば null） */
export function modelRelayPath(path: string): string | null {
  return MODEL_RELAY_PATHS.get(path) ?? null;
}

/** 中継の前に、鍵と URL の形を確かめる（実行を始める前に呼ぶ。鍵の中身はメッセージに入れない） */
export function assertModelRelayTarget(target: ModelRelayTarget): void {
  if (localDestinationOf(target.url) === null) {
    throw new TypeError(`接続先 ${target.endpointId} の url が読めません`);
  }
  if (target.key !== undefined && !isHeaderSafeKey(target.key)) {
    throw new TypeError(
      `接続先 ${target.endpointId} の鍵の形が不正です（見出しに入れられない文字がある）`,
    );
  }
}

/**
 * 1つのリクエストを中継する。`suffix` は `modelRelayPath` の結果。例外は投げず、失敗は誤りの形で返す
 */
export async function relayModelRequest(
  req: IncomingMessage,
  res: ServerResponse,
  suffix: string,
  options: ModelRelayOptions,
): Promise<void> {
  const log = options.logger?.child({ endpoint: options.endpointId });
  const fail = (status: number, type: string, message: string, why: string) => {
    log?.warn({ why, status }, "接続先のモデルへの中継を断りました");
    respondError(res, status, type, message);
  };

  let body: Buffer;
  try {
    body = await readBody(req, options.maxBodyBytes ?? MAX_MODEL_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      fail(413, "request_too_large", "本文が大きすぎます（32 MiB まで）", "too_large");
    } else {
      fail(400, "invalid_request_error", "本文を読めませんでした", "read_failed");
    }
    return;
  }

  // D-262 の3・D-267：登録した宛先の判定に、「すべてのアドレスがローカルの網」を重ねる
  const destination = await resolveEndpointAddress(options.url, options.lookup);
  if (!destination.ok) {
    fail(
      502,
      "api_error",
      destination.reason === "blocked_address"
        ? "接続先が、ループバック・LAN でないアドレス（インターネット・リンクローカルなど）に引けたので送りません"
        : destination.reason === "bad_url"
          ? "接続先の URL が読めません"
          : "接続先の名前が引けませんでした",
      destination.reason,
    );
    return;
  }

  const upstream = endpointRequest(destination)(
    endpointRequestOptions(destination, {
      method: "POST",
      suffix,
      headers: requestHeaders(req, options.key, body.byteLength),
      ...(options.ca !== undefined && { ca: options.ca }),
    }),
  );
  upstream.setTimeout(IDLE_TIMEOUT_MS, () => {
    upstream.destroy(new Error("idle_timeout"));
  });
  let answered = false;
  upstream.on("error", (error: Error) => {
    if (answered || res.headersSent) {
      res.destroy();
      return;
    }
    answered = true;
    fail(
      502,
      "api_error",
      error.message === "idle_timeout"
        ? "接続先が答えませんでした（時間切れ）"
        : "接続先に届きませんでした",
      errorCode(error),
    );
  });
  upstream.on("response", (up) => {
    answered = true;
    const status = up.statusCode ?? 502;
    if (status >= 300 && status < 400) {
      up.resume();
      fail(502, "api_error", "接続先が転送（3xx）を返しました。辿りません", "redirect");
      return;
    }
    res.writeHead(status, responseHeaders(up.rawHeaders));
    up.pipe(res);
    up.on("error", () => res.destroy());
  });
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });
  upstream.end(body);
}

class BodyTooLargeError extends Error {
  override name = "BodyTooLargeError";
}

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(declared) && declared > max) {
      req.resume();
      reject(new BodyTooLargeError());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        req.removeAllListeners("data");
        req.resume();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });
}

function requestHeaders(
  req: IncomingMessage,
  key: string | undefined,
  length: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (!REQUEST_HEADERS.has(lower) || value === undefined) continue;
    const joined = Array.isArray(value) ? value.join(", ") : value;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 改行と NUL を拒否するため
    if (/[\r\n\u0000]/.test(joined)) continue;
    out[lower] = joined;
  }
  out["content-length"] = String(length);
  return { ...out, ...endpointAuthHeaders(key) };
}

function responseHeaders(raw: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = (raw[i] ?? "").toLowerCase();
    if (!RESPONSE_HEADERS.has(name)) continue;
    out[name] = raw[i + 1] ?? "";
  }
  return out;
}

/** Anthropic の誤りの形（Claude Code がそのまま読んで出す） */
function respondError(res: ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ type: "error", error: { type, message } }));
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : error instanceof Error ? error.name : typeof error;
}
