/**
 * モデルの接続先の画面（5.4.9、5.14 の4、D-260・D-266）の中身。道は `api/routes/model-endpoints.ts`。
 *
 * - `list`：登録した接続先（`aicoop.yaml` の `model_endpoints`）と、それを頭にしている役職・鍵の状態
 *   （鍵の中身は出さない）
 * - `createChange`：足す・変える・消すを、`aicoop.yaml` の設定の変更（`config_change`。署名を待つ）にする。
 *   オーナーだけの道（CEO の提案ではできない。D-264 の2）
 * - `check`：答えるかを確かめる（`GET <url>/v1/models` を1回。D-266）
 */
import {
  type CompanyConfig,
  DELETE_KEY,
  deleteYamlEntry,
  endpointLabel,
  ID_PATTERN,
  isLoopbackAddress,
  isModelEndpointUrl,
  isReservedLoopbackPort,
  localDestinationOf,
  type ModelEndpointConfig,
  upsertYamlEntry,
  type YamlValue,
} from "@aicoop/shared";
import type {
  CheckModelEndpointResponse,
  CreateConfigChangeResponse,
  ListModelEndpointsResponse,
  ModelEndpointCheckView,
  ModelEndpointKeyState,
  ModelEndpointRoleView,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import { parse as parseYaml } from "yaml";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import type { HostLookup } from "../proxy/address.ts";
import { listSecrets } from "../secrets/store.ts";
import { readConfigFile } from "../settings/files.ts";
import type { Settings } from "../settings/service.ts";
import type { ReadinessItem } from "../setup/readiness.ts";
import { probeModelEndpoint, readEndpointKey } from "./endpoint.ts";

const FILE = "aicoop.yaml";
const TOP = "model_endpoints";
const MAX_NAME_CHARS = 60;
const MIN_CONTEXT_TOKENS = 1000;
const MAX_CONTEXT_TOKENS = 10_000_000;

export interface ModelEndpointsDeps {
  /** `~/.aicoop` */
  readonly home: string;
  readonly secretsPath: string;
  readonly config: () => CompanyConfig;
  readonly settings: Pick<Settings, "proposeConfigChange">;
  readonly now: () => Date;
  readonly logger: Logger;
  /** テスト用：名前を引く（既定はホストの DNS） */
  readonly lookup?: HostLookup;
  /** テスト用：TLS で信じる CA を足す */
  readonly ca?: readonly string[];
}

export interface ModelEndpointsService {
  list(): ListModelEndpointsResponse;
  /** 本文（`POST /model-endpoints/changes`）を確かめてから、設定の変更を作る */
  createChange(body: unknown): CreateConfigChangeResponse;
  check(id: string): Promise<CheckModelEndpointResponse>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** その接続先を頭にしている役職（ID の順） */
export function rolesUsingEndpoint(config: CompanyConfig, id: string): ModelEndpointRoleView[] {
  return Object.entries(config.roles)
    .filter(([, r]) => r.endpoint === id)
    .map(([roleId, r]) => ({ id: roleId, name: r.name, model: r.model }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function keyState(secretsPath: string, endpoint: ModelEndpointConfig): ModelEndpointKeyState {
  if (endpoint.secret === undefined) return "none";
  const key = readEndpointKey(secretsPath, endpoint);
  return key.ok ? "ok" : key.reason;
}

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw invalidInput(`書けるのは ${allowed.join("・")} だけです`);
}

function parseId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalidInput(
      "id は英小文字・数字・ハイフンで1〜40文字にしてください（先頭は英小文字か数字）",
    );
  }
  return value;
}

/**
 * upsert の `entry` を、aicoop.yaml に書く項目にする。`entry` は接続先の項目のすべてで、
 * 書いていない項目は消す（名前の空の文字は、書いていないのと同じ）
 */
function upsertEntry(body: unknown): Record<string, YamlValue | typeof DELETE_KEY> {
  if (!isRecord(body)) throw invalidInput("entry は JSON のオブジェクトにしてください");
  onlyKeys(body, ["name", "url", "secret", "context_tokens"]);
  const url = body.url;
  if (typeof url !== "string" || !isModelEndpointUrl(url)) {
    throw invalidInput(
      "url は http:// か https:// で始まる URL にしてください（利用者名・パスワード・?・# は書けません。ホストは IP アドレスか、英小文字・数字・ハイフンの名前です（* や _ は書けません）。鍵は secret に資格の ID で書きます）",
    );
  }
  let name: string | null = null;
  if (body.name !== undefined) {
    if (typeof body.name !== "string") throw invalidInput("name は文字列にしてください");
    const trimmed = body.name.trim();
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 改行・制御文字を拒否するため
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw invalidInput("name に、改行や制御文字は使えません");
    }
    if ([...trimmed].length > MAX_NAME_CHARS) {
      throw invalidInput(`name は${MAX_NAME_CHARS}文字までにしてください`);
    }
    name = trimmed === "" ? null : trimmed;
  }
  let secret: string | null = null;
  if (body.secret !== undefined) {
    if (typeof body.secret !== "string" || !ID_PATTERN.test(body.secret)) {
      throw invalidInput("secret は資格の ID（英小文字・数字・ハイフン）にしてください");
    }
    secret = body.secret;
  }
  let contextTokens: number | null = null;
  if (body.context_tokens !== undefined) {
    const n = body.context_tokens;
    if (
      typeof n !== "number" ||
      !Number.isInteger(n) ||
      n < MIN_CONTEXT_TOKENS ||
      n > MAX_CONTEXT_TOKENS
    ) {
      throw invalidInput(
        `context_tokens は ${MIN_CONTEXT_TOKENS}〜${MAX_CONTEXT_TOKENS} の整数にしてください`,
      );
    }
    contextTokens = n;
  }
  return {
    name: name ?? DELETE_KEY,
    url,
    secret: secret ?? DELETE_KEY,
    context_tokens: contextTokens ?? DELETE_KEY,
  };
}

/** `model_endpoints:` の行が空（`{}`・null）なら、その行。なければ null */
const EMPTY_TOP_LINE = /^model_endpoints:[ \t]*(?:\{[ \t]*\}|null|~)?[ \t]*(?:#.*)?$/m;

/**
 * まだ項目のない `model_endpoints` に、最初の項目をブロックで書く（空の行があれば置き換え、なければ最後に足す）。
 * ほかの行は1文字も変えない
 */
function addFirstEntry(
  text: string,
  id: string,
  entry: Record<string, YamlValue | typeof DELETE_KEY>,
): string {
  const lines = [`${TOP}:`, `  ${id}:`];
  for (const [key, value] of Object.entries(entry)) {
    if (value === DELETE_KEY) continue;
    lines.push(`    ${key}: ${JSON.stringify(value)}`);
  }
  const block = lines.join("\n");
  if (EMPTY_TOP_LINE.test(text)) return text.replace(EMPTY_TOP_LINE, block);
  const sep = text === "" || text.endsWith("\n") ? "" : "\n";
  return `${text}${sep}\n${block}\n`;
}

/** 書いたあとで読み直し、意図した値になったかを確かめる（ならなければ書かない） */
/**
 * D-267 の4：この PC の aicoop 自身の待ち受け（制御サーバーの daemon.port と、いま開いている道具ゲート・
 * srt のプロキシのポート）を指す url は登録しない。名前で書いたもの（localhost のほか）は、送るたびに断る
 */
function refuseOwnPort(url: string, daemonPort: number): void {
  const destination = localDestinationOf(url);
  if (destination === null) return;
  const host = destination.host;
  const loopback = isLoopbackAddress(host) || host === "localhost" || host.endsWith(".localhost");
  if (!loopback) return;
  if (destination.port === daemonPort || isReservedLoopbackPort(destination.port)) {
    throw invalidInput(
      `url のポート ${destination.port} は、この PC の aicoop 自身が使っています（制御サーバー・道具ゲート・プロキシ）。モデルを動かしているサーバーのポートを書いてください`,
    );
  }
}

function verifyEntry(
  text: string,
  id: string,
  entry: Record<string, YamlValue | typeof DELETE_KEY> | undefined,
): void {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    throw invalidInput("aicoop.yaml を書き換えると yaml として読めなくなるので、書きません");
  }
  const top = isRecord(parsed) ? parsed[TOP] : undefined;
  const got = isRecord(top) ? top[id] : undefined;
  if (entry === undefined) {
    if (got !== undefined) throw invalidInput(`${TOP}.${id} を消せませんでした（書きません）`);
    return;
  }
  const ok =
    isRecord(got) &&
    Object.entries(entry).every(([k, v]) => (v === DELETE_KEY ? !(k in got) : got[k] === v));
  if (!ok)
    throw invalidInput(`${TOP}.${id} を、意図した値に書き換えられませんでした（書きません）`);
}

export function createModelEndpointsService(deps: ModelEndpointsDeps): ModelEndpointsService {
  const readText = (): { content: string; base: string } => {
    const got = readConfigFile(deps.home, FILE);
    return { content: got.content, base: got.sha256 };
  };

  const propose = (content: string, base: string) =>
    deps.settings.proposeConfigChange([{ path: FILE, content, base_sha256: base }]);

  const endpointOf = (config: CompanyConfig, id: string): ModelEndpointConfig => {
    const endpoints = config.aicoop.model_endpoints;
    const endpoint = Object.hasOwn(endpoints, id) ? endpoints[id] : undefined;
    if (endpoint === undefined) {
      throw new ApprovalFailure(404, "not_found", `接続先「${id}」は登録されていません`);
    }
    return endpoint;
  };

  return {
    list() {
      const config = deps.config();
      const endpoints = Object.entries(config.aicoop.model_endpoints)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, e]) => ({
          id,
          name: e.name ?? null,
          url: e.url,
          format: e.format,
          secret: e.secret ?? null,
          context_tokens: e.context_tokens ?? null,
          key: keyState(deps.secretsPath, e),
          roles: rolesUsingEndpoint(config, id),
        }));
      let keySecrets: string[] = [];
      try {
        keySecrets = listSecrets(deps.secretsPath)
          .filter((s) => s.kind === "static_token")
          .map((s) => s.id);
      } catch {
        // 資格保管庫が読めなくても、一覧は返す（鍵の状態は missing になる）
      }
      return { endpoints, key_secrets: keySecrets };
    },

    createChange(body) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      const id = parseId(body.id);
      const config = deps.config();
      const { content, base } = readText();
      if (body.op === "upsert") {
        onlyKeys(body, ["op", "id", "entry"]);
        const entry = upsertEntry(body.entry);
        refuseOwnPort(String(entry.url), config.aicoop.daemon.port);
        const parsed = parseYaml(content) as unknown;
        const top = isRecord(parsed) ? parsed[TOP] : undefined;
        const hasEntries = isRecord(top) && Object.keys(top).length > 0;
        const text = hasEntries
          ? upsertYamlEntry(content, FILE, TOP, id, entry, { flowEntry: false })
          : addFirstEntry(content, id, entry);
        verifyEntry(text, id, entry);
        return propose(text, base);
      }
      if (body.op === "remove") {
        onlyKeys(body, ["op", "id"]);
        endpointOf(config, id);
        const users = rolesUsingEndpoint(config, id);
        if (users.length > 0) {
          throw new ApprovalFailure(
            422,
            "config_invalid",
            `役職 ${users.map((r) => r.id).join("・")} の頭なので消せません。先に役職の頭を Claude か別の接続先にしてください`,
          );
        }
        let text = deleteYamlEntry(content, FILE, TOP, id);
        // 最後の項目を消すと `model_endpoints:` だけ（null）が残るので、空の表にする
        const after = parseYaml(text) as unknown;
        if (isRecord(after) && TOP in after && after[TOP] === null) {
          text = text.replace(EMPTY_TOP_LINE, `${TOP}: {}`);
        }
        verifyEntry(text, id, undefined);
        return propose(text, base);
      }
      throw invalidInput("op は upsert か remove です");
    },

    async check(id) {
      parseId(id);
      const config = deps.config();
      const endpoint = endpointOf(config, id);
      const check = await probeModelEndpoint({
        secretsPath: deps.secretsPath,
        endpoint,
        roleModels: rolesUsingEndpoint(config, id).map((r) => r.model),
        ...(deps.lookup !== undefined && { lookup: deps.lookup }),
        ...(deps.ca !== undefined && { ca: deps.ca }),
      });
      deps.logger.info(
        { endpoint: id, state: check.state },
        "モデルの接続先が答えるかを確かめました",
      );
      return { id, check, checked_at: deps.now().toISOString() };
    },
  };
}

/** `aicoop check` の準備の項目（D-266 の3）。役職が頭にしている接続先ごとに1つ */
export async function modelEndpointReadinessItems(
  config: CompanyConfig,
  secretsPath: string,
  options: { readonly lookup?: HostLookup; readonly ca?: readonly string[] } = {},
): Promise<ReadinessItem[]> {
  const used = [
    ...new Set(
      Object.values(config.roles)
        .map((r) => r.endpoint)
        .filter((e): e is string => e !== undefined),
    ),
  ].sort();
  const endpoints = config.aicoop.model_endpoints;
  return Promise.all(
    used
      .filter((id) => Object.hasOwn(endpoints, id))
      .map(async (id) => {
        const endpoint = endpoints[id] as ModelEndpointConfig;
        const check = await probeModelEndpoint({
          secretsPath,
          endpoint,
          roleModels: rolesUsingEndpoint(config, id).map((r) => r.model),
          ...(options.lookup !== undefined && { lookup: options.lookup }),
          ...(options.ca !== undefined && { ca: options.ca }),
        });
        return modelEndpointItem(id, endpointLabel(config, id), endpoint, check);
      }),
  );
}

export function modelEndpointItem(
  id: string,
  label: string,
  endpoint: ModelEndpointConfig,
  check: ModelEndpointCheckView,
): ReadinessItem {
  const itemId = `model_endpoint:${id}`;
  const head = `モデルの接続先「${label}」`;
  const registerKey =
    endpoint.secret === undefined
      ? `aicoop.yaml の model_endpoints.${id}.secret に鍵の資格の ID を書き、aicoop secret set <ID> --kind static_token で登録してください`
      : `aicoop secret set ${endpoint.secret} --kind static_token で、正しい鍵を登録し直してください`;
  switch (check.state) {
    case "ok": {
      if (check.missing.length === 0) {
        return {
          id: itemId,
          ok: true,
          message: `${head}が答えました（モデル ${check.models.length} 個）`,
        };
      }
      const shown = check.models.slice(0, 5).join("・");
      return {
        id: itemId,
        ok: false,
        message: `${head}は答えましたが、役職の model（${check.missing.join("・")}）がモデルの一覧にありません`,
        hint:
          check.models.length === 0
            ? "接続先にモデルを読み込んでから、もう一度 aicoop check を実行してください"
            : `roles.yaml の model を、接続先のモデルの名前（${shown}${check.models.length > 5 ? " など" : ""}）にしてください`,
      };
    }
    case "unauthorized":
      return {
        id: itemId,
        ok: false,
        message: `${head}が鍵を断りました（HTTP ${check.status}）`,
        hint: registerKey,
      };
    case "no_key":
      return {
        id: itemId,
        ok: false,
        message: `${head}の鍵（資格「${endpoint.secret ?? ""}」）が登録されていないか、static_token ではありません`,
        hint: registerKey,
      };
    case "not_local":
      return {
        id: itemId,
        ok: false,
        message: `${head}の url が、ループバック・LAN でないアドレスに引けます（送りません）`,
        hint: `aicoop.yaml の model_endpoints.${id}.url を、この PC か LAN の中の接続先にしてください`,
      };
    case "reserved_port":
      return {
        id: itemId,
        ok: false,
        message: `${head}の url が、この PC の aicoop 自身が使っているポート（制御サーバー・道具ゲート・プロキシ）を指しています（送りません）`,
        hint: `aicoop.yaml の model_endpoints.${id}.url を、モデルを動かしているサーバーのポートにしてください`,
      };
    case "unreachable":
      return {
        id: itemId,
        ok: false,
        message: `${head}に届かないか、答えません${check.status === undefined ? "" : `（HTTP ${check.status}）`}`,
        hint: `接続先（Strata・Ollama など）が起きているか、aicoop.yaml の model_endpoints.${id}.url を確かめてください`,
      };
  }
}
