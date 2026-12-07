/**
 * 承認アプリの「MCP サーバーとプラグイン」（5.14 の4の6・5.3.10、9.2、D-215・D-220）。
 *
 * - `view`（`GET /extensions`）：`mcp_servers.yaml`・`plugins.yaml` の項目ごとの取ってくる元・状態・入れたもの・
 *   使っている役職。資格の中身は出さない（リモートの資格は ID だけ、環境変数の資格は `secret_of` のサービス名だけ）。
 *   状態は、前に確かめたとき（入れたとき・前の表示・承認）から大きさ・更新時刻などが変わっていなければ、中身を
 *   読み直さない（store.ts の ViewVerifier。D-215 の6）。承認の前は、いつもハッシュし直す
 * - `install`（`POST /extensions/install`）：オーナーの「入れる」。同時に1つ。npm（npm.ts）か git（plugin.ts）で
 *   取ってきて、ハッシュの名前のフォルダに置く。監査ログ `extension.install`。承認はしない（D-215 の4）
 * - `createChange`（`POST /extensions/changes`）：登録・承認（`sha256` を書く）・消すを、設定の変更（`config_change`）
 *   として作る。署名して書くまでは何も変わらない（設定の画面と同じ道。5.14 の4）
 */
import { isDeepStrictEqual } from "node:util";
import {
  type AuditActor,
  type CompanyConfig,
  DELETE_KEY,
  deleteYamlEntry,
  EXTENSION_SHA256_PATTERN,
  ID_PATTERN,
  isNpmMcpServer,
  upsertYamlEntry,
  type YamlValue,
} from "@aicoop/shared";
import type {
  CreateConfigChangeResponse,
  ExtensionKind,
  ExtensionState,
  ExtensionsResponse,
  InstallExtensionResponse,
  InstalledExtensionView,
  McpServerExtensionView,
  PluginExtensionView,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import { parse as parseYaml } from "yaml";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import { appendAudit } from "../db/audit.ts";
import type { StateDb } from "../db/open.ts";
import { readConfigFile } from "../settings/files.ts";
import type { Settings } from "../settings/service.ts";
import type { CommandRunner } from "./command.ts";
import { installNpmServer, NpmInstallError } from "./npm.ts";
import { installPlugin, PluginInstallError } from "./plugin.ts";
import {
  createViewVerifier,
  type InstalledExtension,
  type InstalledMeta,
  listInstalled,
  pruneInstalled,
  removeExtensionFiles,
  sourceOfMcp,
  sourceOfPlugin,
  verifyExtension,
} from "./store.ts";
import type { ExtensionSource } from "./tree.ts";

export { sourceOfMcp, sourceOfPlugin } from "./store.ts";

export interface ExtensionsDeps {
  /** `~/.aicoop` */
  readonly home: string;
  readonly db: StateDb;
  readonly logger: Logger;
  readonly now: () => Date;
  config(): CompanyConfig;
  readonly settings: Settings;
  /** npm・git を動かす（テストでは偽物） */
  readonly run?: CommandRunner;
}

export interface ExtensionsService {
  view(): Promise<ExtensionsResponse>;
  install(body: unknown, by: `owner:${string}`): Promise<InstallExtensionResponse>;
  createChange(body: unknown): Promise<CreateConfigChangeResponse>;
}

const FILE_OF = { mcp: "mcp_servers.yaml", plugin: "plugins.yaml" } as const;
const TOP_OF = { mcp: "servers", plugin: "plugins" } as const;
const EMPTY_OF = { mcp: "servers: {}\n", plugin: "plugins: {}\n" } as const;
/** npm の項目のキー（6.8） */
const NPM_KEYS = ["npm", "bin", "args", "env", "services", "sha256"] as const;
const URL_KEYS = ["url", "secret"] as const;
const PLUGIN_KEYS = ["git", "commit", "plugin", "sha256"] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw invalidInput(`${what}に書けるのは ${allowed.join("・")} だけです`);
  }
}

function parseKind(value: unknown): ExtensionKind {
  if (value !== "mcp" && value !== "plugin") throw invalidInput("kind は mcp か plugin です");
  return value;
}

function parseId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalidInput("id は英小文字・数字・ハイフンで1〜40文字にしてください");
  }
  return value;
}

function installedView(meta: InstalledMeta): InstalledExtensionView {
  return {
    sha256: meta.sha256,
    installed_at: meta.installed_at,
    files: meta.files,
    bytes: meta.bytes,
    ...(meta.bins !== undefined && { bins: [...meta.bins] }),
    ...(meta.components !== undefined && { components: meta.components }),
  };
}

/** 役職の tools で、そのサーバーを書いている役職 */
function rolesUsingServer(config: CompanyConfig, id: string): string[] {
  return Object.entries(config.roles)
    .filter(([, r]) => r.tools.some((t) => t.startsWith(`${id}.`)))
    .map(([rid]) => rid)
    .sort();
}

function rolesUsingPlugin(config: CompanyConfig, id: string): string[] {
  return Object.entries(config.roles)
    .filter(([, r]) => r.plugins.includes(id))
    .map(([rid]) => rid)
    .sort();
}

export function createExtensionsService(deps: ExtensionsDeps): ExtensionsService {
  const { home, db, logger } = deps;
  let installing: { kind: ExtensionKind; id: string } | null = null;
  const verifier = createViewVerifier(home);

  const stateOf = async (
    kind: ExtensionKind,
    id: string,
    source: ExtensionSource,
    sha256: string | null,
    installed: readonly InstalledMeta[],
  ): Promise<Exclude<ExtensionState, "remote">> => {
    const verified = await verifier.state(kind, id, source, sha256);
    if (verified.state === "unapproved") {
      return installed.length > 0 ? "unapproved" : "not_installed";
    }
    return verified.state === "ready" ? "ready" : verified.state;
  };

  const readText = (kind: ExtensionKind): { content: string; base: string | null } => {
    try {
      const got = readConfigFile(home, FILE_OF[kind]);
      return { content: got.content, base: got.sha256 };
    } catch {
      return { content: EMPTY_OF[kind], base: null };
    }
  };

  const propose = (
    kind: ExtensionKind,
    content: string,
    base: string | null,
    onApplied?: () => void,
  ): CreateConfigChangeResponse =>
    deps.settings.proposeConfigChange(
      [{ path: FILE_OF[kind], content, base_sha256: base }],
      onApplied === undefined ? {} : { onApplied },
    );

  const yamlPatch = (
    entry: Readonly<Record<string, YamlValue | undefined>>,
    keys: readonly string[],
  ) => {
    const patch: Record<string, YamlValue | typeof DELETE_KEY> = {};
    for (const key of keys) {
      const v = entry[key];
      patch[key] = v === undefined ? DELETE_KEY : v;
    }
    return patch;
  };

  const register = (kind: ExtensionKind, id: string, entry: unknown) => {
    if (!isRecord(entry)) throw invalidInput("entry は JSON のオブジェクトにしてください");
    const config = deps.config();
    const { content, base } = readText(kind);
    let next: Record<string, YamlValue | undefined>;
    let keys: readonly string[];
    if (kind === "mcp") {
      if ("url" in entry) {
        onlyKeys(entry, URL_KEYS, "リモートの MCP サーバーの項目");
        next = { url: entry.url as YamlValue, secret: (entry.secret ?? null) as YamlValue };
      } else {
        onlyKeys(
          entry,
          NPM_KEYS.filter((k) => k !== "sha256"),
          "手元の MCP サーバーの項目",
        );
        const before = Object.hasOwn(config.mcpServers, id) ? config.mcpServers[id] : undefined;
        // 取ってくる元が同じなら、承認した中身（sha256）を残す（D-215 の6）
        const keep =
          before !== undefined && isNpmMcpServer(before) && before.npm === entry.npm
            ? before.sha256
            : null;
        next = {
          npm: entry.npm as YamlValue,
          bin: entry.bin as YamlValue | undefined,
          args: entry.args as YamlValue | undefined,
          env: entry.env as YamlValue | undefined,
          services: entry.services as YamlValue | undefined,
          sha256: keep ?? undefined,
        };
      }
      keys = [...URL_KEYS, ...NPM_KEYS];
    } else {
      onlyKeys(entry, ["git", "commit", "plugin"], "プラグインの項目");
      const before = Object.hasOwn(config.plugins, id) ? config.plugins[id] : undefined;
      const same =
        before !== undefined &&
        before.git === entry.git &&
        before.commit === entry.commit &&
        (before.plugin ?? id) === ((entry.plugin as string | undefined) ?? id);
      next = {
        git: entry.git as YamlValue,
        commit: entry.commit as YamlValue,
        plugin: entry.plugin as YamlValue | undefined,
        sha256: same ? (before?.sha256 ?? undefined) : undefined,
      };
      keys = PLUGIN_KEYS;
    }
    const text = upsertYamlEntry(content, FILE_OF[kind], TOP_OF[kind], id, yamlPatch(next, keys), {
      flowEntry: false,
    });
    return propose(kind, text, base);
  };

  const approve = async (kind: ExtensionKind, id: string, sha256: unknown) => {
    if (typeof sha256 !== "string" || !EXTENSION_SHA256_PATTERN.test(sha256)) {
      throw invalidInput("sha256 は64桁の16進の小文字です");
    }
    const config = deps.config();
    const source = sourceFromConfig(config, kind, id);
    if (source === null) {
      throw new ApprovalFailure(
        404,
        "not_found",
        `${kind === "mcp" ? "手元の MCP サーバー" : "プラグイン"}「${id}」は登録されていません`,
      );
    }
    const meta = listInstalled(home, kind, id).find((m) => m.sha256 === sha256);
    if (meta === undefined || !isDeepStrictEqual(meta.source, source)) {
      throw new ApprovalFailure(
        409,
        "invalid_state",
        "そのハッシュのものは入れていません（いまの設定の版で、先に「入れる」を押してください）",
      );
    }
    // 承認する前に、入れたものがそのままかを確かめる（覚えを使わず、ハッシュし直す）
    const verified = await verifyExtension(home, kind, id, source, sha256);
    if (verified.fingerprint !== undefined && verified.state === "ready") {
      verifier.remember(kind, id, source, sha256, verified.fingerprint);
    }
    if (verified.state !== "ready") {
      throw new ApprovalFailure(
        409,
        "invalid_state",
        "入れたものの中身が変わっています。もう一度「入れる」を押してください",
      );
    }
    const { content, base } = readText(kind);
    const text = upsertYamlEntry(
      content,
      FILE_OF[kind],
      TOP_OF[kind],
      id,
      { sha256 },
      {
        flowEntry: false,
      },
    );
    return propose(kind, text, base);
  };

  const remove = (kind: ExtensionKind, id: string) => {
    const config = deps.config();
    const exists =
      kind === "mcp" ? Object.hasOwn(config.mcpServers, id) : Object.hasOwn(config.plugins, id);
    if (!exists) {
      throw new ApprovalFailure(404, "not_found", `「${id}」は登録されていません`);
    }
    const users = kind === "mcp" ? rolesUsingServer(config, id) : rolesUsingPlugin(config, id);
    if (users.length > 0) {
      throw new ApprovalFailure(
        422,
        "config_invalid",
        `役職 ${users.join("・")} が使っているので消せません。先に役職の${kind === "mcp" ? "道具（tools）" : "プラグイン（plugins）"}から外してください`,
      );
    }
    const { content, base } = readText(kind);
    let text = deleteYamlEntry(content, FILE_OF[kind], TOP_OF[kind], id);
    // 最後の項目を消すと `servers:` だけ（null）が残るので、空の表にする
    const top = TOP_OF[kind];
    const after = parseYaml(text) as Record<string, unknown> | null;
    if (after?.[top] === null || after?.[top] === undefined) {
      const line = new RegExp(`^${top}:[ \\t]*(#.*)?$`, "m");
      text = line.test(text) ? text.replace(line, `${top}: {}`) : `${text}${top}: {}\n`;
    }
    return propose(kind, text, base, () => {
      try {
        removeExtensionFiles(home, kind, id);
      } catch (error) {
        logger.warn({ kind, id, err: error }, "消した拡張のファイルを消せませんでした");
      }
    });
  };

  return {
    async view() {
      const config = deps.config();
      const mcp: McpServerExtensionView[] = [];
      for (const [id, s] of Object.entries(config.mcpServers)) {
        const used_by = rolesUsingServer(config, id);
        if (!isNpmMcpServer(s)) {
          mcp.push({
            id,
            transport: "http",
            url: s.url,
            secret: s.secret,
            sha256: null,
            state: "remote",
            installed: [],
            used_by,
          });
          continue;
        }
        const installed = listInstalled(home, "mcp", id);
        mcp.push({
          id,
          transport: "stdio",
          npm: s.npm,
          bin: s.bin,
          args: [...s.args],
          env: Object.entries(s.env).map(([name, v]) =>
            typeof v === "string"
              ? { name, value: v, secret_of: null }
              : { name, value: null, secret_of: v.secret_of },
          ),
          services: [...s.services],
          sha256: s.sha256,
          state: await stateOf("mcp", id, sourceOfMcp(s.npm), s.sha256, installed),
          installed: installed.map(installedView),
          used_by,
        });
      }
      const plugins: PluginExtensionView[] = [];
      for (const [id, p] of Object.entries(config.plugins)) {
        const installed = listInstalled(home, "plugin", id);
        plugins.push({
          id,
          git: p.git,
          commit: p.commit,
          plugin: p.plugin ?? id,
          sha256: p.sha256,
          state: await stateOf("plugin", id, sourceOfPlugin(id, p), p.sha256, installed),
          installed: installed.map(installedView),
          used_by: rolesUsingPlugin(config, id),
        });
      }
      return {
        mcp,
        plugins,
        services: config.services.map((s) => ({ id: s.id, has_secret: s.secret !== null })),
        installing,
      };
    },

    async install(body, by) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      onlyKeys(body, ["kind", "id"], "本文");
      const kind = parseKind(body.kind);
      const id = parseId(body.id);
      const config = deps.config();
      const source = sourceFromConfig(config, kind, id);
      if (source === null) {
        const remote =
          kind === "mcp" && Object.hasOwn(config.mcpServers, id)
            ? config.mcpServers[id]
            : undefined;
        if (remote !== undefined) {
          throw invalidInput("リモートの MCP サーバー（url）は入れるものがありません");
        }
        throw new ApprovalFailure(404, "not_found", `「${id}」は登録されていません`);
      }
      if (installing !== null) {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          `いま「${installing.id}」を入れています。終わってからもう一度押してください`,
        );
      }
      installing = { kind, id };
      try {
        let meta: InstalledExtension;
        try {
          if (source.kind === "mcp") {
            const s = config.mcpServers[id];
            meta = await installNpmServer({
              home,
              id,
              spec: source.npm,
              bin: s !== undefined && isNpmMcpServer(s) ? s.bin : null,
              now: deps.now,
              ...(deps.run !== undefined && { run: deps.run }),
            });
          } else {
            meta = await installPlugin({
              home,
              id,
              git: source.git,
              commit: source.commit,
              plugin: source.plugin,
              now: deps.now,
              ...(deps.run !== undefined && { run: deps.run }),
            });
          }
        } catch (error) {
          if (error instanceof NpmInstallError || error instanceof PluginInstallError) {
            throw new ApprovalFailure(422, "invalid_input", error.message);
          }
          throw error;
        }
        verifier.remember(kind, id, meta.source, meta.sha256, meta.fingerprint);
        // 入れているあいだに承認が書かれることがあるので、入れ終えたときの設定を読み直す
        const approvedSha = approvedShaOf(deps.config(), kind, id);
        // 承認したもの・入れたばかりのもののほかは消す
        pruneInstalled(home, kind, id, [approvedSha, meta.sha256]);
        appendAudit(db, {
          actor: by as AuditActor,
          kind: "extension.install",
          subject: `${kind}:${id}`,
          data: {
            kind,
            id,
            sha256: meta.sha256,
            files: meta.files,
            bytes: meta.bytes,
            by,
          },
        });
        logger.info(
          { kind, id, sha256: meta.sha256 },
          "拡張を入れました（承認するまで使いません）",
        );
        return {
          kind,
          id,
          installed: installedView(meta),
          approved: approvedSha === meta.sha256,
        };
      } finally {
        installing = null;
      }
    },

    async createChange(body) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      const op = body.op;
      if (op === "register") {
        onlyKeys(body, ["op", "kind", "id", "entry"], "本文");
        return register(parseKind(body.kind), parseId(body.id), body.entry);
      }
      if (op === "approve") {
        onlyKeys(body, ["op", "kind", "id", "sha256"], "本文");
        return approve(parseKind(body.kind), parseId(body.id), body.sha256);
      }
      if (op === "remove") {
        onlyKeys(body, ["op", "kind", "id"], "本文");
        return remove(parseKind(body.kind), parseId(body.id));
      }
      throw invalidInput("op は register・approve・remove のどれかです");
    },
  };
}

/** 設定の項目の承認した中身（`sha256`）。ない・リモートなら null */
function approvedShaOf(config: CompanyConfig, kind: ExtensionKind, id: string): string | null {
  if (kind === "mcp") {
    const s = Object.hasOwn(config.mcpServers, id) ? config.mcpServers[id] : undefined;
    return s !== undefined && isNpmMcpServer(s) ? s.sha256 : null;
  }
  const p = Object.hasOwn(config.plugins, id) ? config.plugins[id] : undefined;
  return p?.sha256 ?? null;
}

/** 設定の項目の取ってくる元。リモートの MCP サーバー・ない項目なら null */
function sourceFromConfig(
  config: CompanyConfig,
  kind: ExtensionKind,
  id: string,
): ExtensionSource | null {
  if (kind === "mcp") {
    const s = Object.hasOwn(config.mcpServers, id) ? config.mcpServers[id] : undefined;
    return s !== undefined && isNpmMcpServer(s) ? sourceOfMcp(s.npm) : null;
  }
  const p = Object.hasOwn(config.plugins, id) ? config.plugins[id] : undefined;
  return p === undefined ? null : sourceOfPlugin(id, p);
}
