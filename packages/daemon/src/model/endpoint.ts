/**
 * モデルの接続先（5.4.9、D-260〜D-266）を、制御サーバーの側で扱うもの。
 *
 * - 鍵：資格保管庫（5.2.8）の `static_token` の資格。中身はログ・エラー・応答に出さない
 * - 宛先の確かめ：送るたびに名前を引き、登録した内向きの宛先の判定（D-267）に「すべてのアドレスがローカルの網」を
 *   重ねて照らす（D-262 の3）。確かめたアドレスにつなぐ（Host と TLS の SNI は元の名前）
 * - 起動の環境変数（D-261 の1）
 * - 答えるかの確かめ（D-266）：`GET <url>/v1/models` を1回だけ。会社のデータは送らない
 */
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { rootCertificates } from "node:tls";
import {
  isBlockedAddressFor,
  isLocalNetworkAddress,
  type LocalDestination,
  localDestinationOf,
  type ModelEndpointConfig,
} from "@aicoop/shared";
import { checkDestination, defaultLookup, type HostLookup } from "../proxy/address.ts";
import { readSecret } from "../secrets/store.ts";

// ---- 鍵 ----

export type EndpointKey =
  | { readonly ok: true; readonly key: string | undefined }
  | {
      readonly ok: false;
      /** missing：資格がない。wrong_kind：static_token でない。bad_format：見出しに入れられない文字がある */
      readonly reason: "missing" | "wrong_kind" | "bad_format";
    };

/** 見出しに入れてよい鍵か（空・空白・制御文字がない） */
export function isHeaderSafeKey(key: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 見出しに入れられない文字を拒否するため
  return key !== "" && !/[\s\u0000-\u001f\u007f]/.test(key);
}

/** 接続先の鍵を読む（`secret` を書いていなければ鍵なし）。読めない資格の中身はどこにも出さない */
export function readEndpointKey(secretsPath: string, endpoint: ModelEndpointConfig): EndpointKey {
  if (endpoint.secret === undefined) return { ok: true, key: undefined };
  let stored: ReturnType<typeof readSecret>;
  try {
    stored = readSecret(secretsPath, endpoint.secret);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (stored === undefined) return { ok: false, reason: "missing" };
  if (stored.kind !== "static_token" || !("token" in stored.value)) {
    return { ok: false, reason: "wrong_kind" };
  }
  const key = stored.value.token;
  return isHeaderSafeKey(key) ? { ok: true, key } : { ok: false, reason: "bad_format" };
}

/** 鍵の見出し（Anthropic の SDK の2つの形のどちらでも読めるように、両方を付ける。D-262 の2） */
export function endpointAuthHeaders(key: string | undefined): Record<string, string> {
  return key === undefined ? {} : { authorization: `Bearer ${key}`, "x-api-key": key };
}

// ---- 宛先 ----

export type EndpointAddress =
  | {
      readonly ok: true;
      readonly url: URL;
      readonly target: LocalDestination;
      /** 確かめたアドレス（ここへつなぐ） */
      readonly address: string;
    }
  | { readonly ok: false; readonly reason: "bad_url" | "blocked_address" | "lookup_failed" };

/** 接続先の名前を引き、ループバック・LAN のアドレスだけかを確かめる（D-262 の3・D-267） */
export async function resolveEndpointAddress(
  url: string,
  lookup: HostLookup = defaultLookup,
): Promise<EndpointAddress> {
  const target = localDestinationOf(url);
  if (target === null) return { ok: false, reason: "bad_url" };
  const checked = await checkDestination(
    target.host,
    lookup,
    (ip) => isBlockedAddressFor(ip, target, [target]) || !isLocalNetworkAddress(ip),
  );
  if (!checked.ok) return { ok: false, reason: checked.reason };
  return { ok: true, url: new URL(url), target, address: checked.address };
}

/** 確かめたアドレスへつなぐリクエストの設定（パスは `<url のパス><suffix>`） */
export function endpointRequestOptions(
  resolved: Extract<EndpointAddress, { ok: true }>,
  input: {
    readonly method: string;
    readonly suffix: string;
    readonly headers: Record<string, string>;
    readonly ca?: readonly string[];
  },
): RequestOptions & { servername?: string; ca?: string[] } {
  const https = resolved.url.protocol === "https:";
  const prefix = resolved.url.pathname.replace(/\/+$/, "");
  return {
    host: resolved.target.host,
    port: resolved.target.port,
    method: input.method,
    path: `${prefix}${input.suffix}`,
    headers: input.headers,
    agent: false,
    lookup: pinnedLookup(resolved.address),
    ...(https && isIP(resolved.target.host) === 0 && { servername: resolved.target.host }),
    ...(https && input.ca !== undefined && { ca: [...rootCertificates, ...input.ca] }),
  };
}

/** http か https かで、使う request を選ぶ */
export function endpointRequest(resolved: Extract<EndpointAddress, { ok: true }>) {
  return resolved.url.protocol === "https:" ? httpsRequest : httpRequest;
}

/** 確かめたアドレスにつなぐ（名前は引き直さない） */
function pinnedLookup(address: string): LookupFunction {
  const family = isIP(address);
  return ((_hostname, opts, callback) => {
    if (typeof opts === "object" && opts !== null && opts.all === true) {
      callback(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  }) as LookupFunction;
}

// ---- 起動の環境変数（D-261 の1） ----

/**
 * 接続先の役職の実行で、Claude Code の話す相手を道具ゲートの中継に替える環境変数。
 * `baseUrl` は箱の中から見た道具ゲートの `/model`、`token` はその実行の道具ゲートのトークン（接続先の鍵ではない）
 */
export function modelEndpointEnv(input: {
  readonly baseUrl: string;
  readonly token: string;
  readonly model: string;
  readonly contextTokens?: number;
}): Record<string, string> {
  if (!/^[A-Za-z0-9_-]+$/.test(input.token)) {
    throw new TypeError("道具ゲートのトークンの形が不正です");
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 改行と NUL を拒否するため
  if (input.model === "" || /[\r\n\u0000]/.test(input.model)) {
    throw new TypeError("モデルの名前の形が不正です");
  }
  return {
    ANTHROPIC_BASE_URL: input.baseUrl,
    ANTHROPIC_AUTH_TOKEN: input.token,
    ANTHROPIC_DEFAULT_OPUS_MODEL: input.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: input.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: input.model,
    ANTHROPIC_SMALL_FAST_MODEL: input.model,
    CLAUDE_CODE_SUBAGENT_MODEL: input.model,
    ...(input.contextTokens !== undefined && {
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(input.contextTokens),
    }),
  };
}

// ---- 答えるかの確かめ（D-266） ----

export type ModelEndpointCheck =
  /** 答える。`missing` は、役職の `model` のうち一覧にないもの */
  | {
      readonly state: "ok";
      readonly models: readonly string[];
      readonly missing: readonly string[];
    }
  /** 鍵が違う（401・403） */
  | { readonly state: "unauthorized"; readonly status: number }
  /** 鍵が登録されていない（資格がない・static_token でない・形が不正） */
  | { readonly state: "no_key" }
  /** ループバック・LAN のアドレスではない */
  | { readonly state: "not_local" }
  /** 届かない・答えない・読めない答え（`status` は答えたときだけ） */
  | { readonly state: "unreachable"; readonly status?: number };

const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_BYTES = 1024 * 1024;

export interface ProbeOptions {
  readonly secretsPath: string;
  readonly endpoint: ModelEndpointConfig;
  /** 接続先を使う役職の `model`（一覧にあるかを見る） */
  readonly roleModels?: readonly string[];
  /** テスト用 */
  readonly lookup?: HostLookup;
  readonly ca?: readonly string[];
  readonly timeoutMs?: number;
}

/** `GET <url>/v1/models` を1回だけ送って、接続先が答えるかを見る。例外は投げない */
export async function probeModelEndpoint(options: ProbeOptions): Promise<ModelEndpointCheck> {
  const key = readEndpointKey(options.secretsPath, options.endpoint);
  if (!key.ok) return { state: "no_key" };
  const resolved = await resolveEndpointAddress(options.endpoint.url, options.lookup);
  if (!resolved.ok) {
    return resolved.reason === "blocked_address"
      ? { state: "not_local" }
      : { state: "unreachable" };
  }
  const answer = await new Promise<{ status: number; body: string } | null>((resolve) => {
    const req = endpointRequest(resolved)(
      endpointRequestOptions(resolved, {
        method: "GET",
        suffix: "/v1/models",
        headers: {
          accept: "application/json",
          "anthropic-version": "2023-06-01",
          ...endpointAuthHeaders(key.key),
        },
        ...(options.ca !== undefined && { ca: options.ca }),
      }),
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_PROBE_BYTES) {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, body: "" });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", () => resolve(null));
      },
    );
    req.setTimeout(options.timeoutMs ?? PROBE_TIMEOUT_MS, () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
  if (answer === null) return { state: "unreachable" };
  if (answer.status === 401 || answer.status === 403) {
    return { state: "unauthorized", status: answer.status };
  }
  if (answer.status < 200 || answer.status >= 300) {
    return { state: "unreachable", status: answer.status };
  }
  const models = modelIds(answer.body);
  if (models === null) return { state: "unreachable", status: answer.status };
  const missing = [...new Set(options.roleModels ?? [])].filter((m) => !models.includes(m));
  return { state: "ok", models, missing };
}

/** `{"data":[{"id":"..."}]}`（Anthropic・OpenAI の形）からモデルの名前を読む。読めなければ null */
function modelIds(body: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const data = (parsed as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  return data
    .map((m) => (m as { id?: unknown } | null)?.id)
    .filter((id): id is string => typeof id === "string" && id.length <= 200)
    .slice(0, 500);
}
