/**
 * 手元の MCP サーバーを、その実行の専用の srt の箱で動かす（5.3.9、D-216・D-217）。
 *
 * - 設定の `sha256` のフォルダを、設定の取ってくる元と合わせてハッシュし直し、同じときだけ動かす（D-215 の6）
 * - 箱（`purpose: "mcp_server"`）：読めるのは入れたフォルダ（読み取り専用）と、その実行のサーバーのホーム
 *   （`runtime/<run_id>/mcp/<ID>/`。書ける）だけ。道具ゲート（`gatewayPort: null`）と Anthropic（素通しなし）には届かない
 * - 通信：`onRequest(via, allowHost)` が作る資格プロキシ（呼んだ社員の有効な許可で判定し、`services` の hosts だけに
 *   届く。web の `*` は、ほかのサービスの hosts に名前で書いたホストを含まない。6.7）。この PC・LAN の宛先
 *   （`network: local` のサービス）には届かない（D-270 の4。宛先を渡さず、判定も blocked_address で断る）
 * - 資格：`env` の `{ secret_of }` は、その実行で用意した資格（`secrets`。サービスの ID → BoxSecret）を、書いた名前で
 *   渡す（ドライバーが仮の札にする）。用意されなかったものは渡さない
 * - 動かすのは `node <bin のファイル> <args>`（この daemon の node）
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type BoxDriver,
  type BoxSecret,
  localOnlyDestinationsOf,
  type NetworkPolicy,
  type NpmMcpServerConfig,
  type ServiceDefinition,
} from "@aicoop/shared";
import type { Logger } from "pino";
import type { StdioServerStarter } from "../gateway/upstream.ts";
import type { AicoopPaths } from "../paths.ts";
import { NpmInstallError, resolveNpmBin } from "./npm.ts";
import { BoxStdioTransport } from "./stdio-transport.ts";
import { sourceOfMcp, verifyExtension } from "./store.ts";

export interface StdioStarterDeps {
  /** `~/.aicoop` */
  readonly home: string;
  readonly paths: AicoopPaths;
  readonly runId: string;
  readonly groupId: string;
  readonly memberId: string;
  /** srt の箱のドライバー。なければ動かさない（箱の外では動かさない） */
  readonly driver: BoxDriver | undefined;
  /** その実行の設定のサービス定義 */
  readonly services: readonly ServiceDefinition[];
  /** その実行で用意した資格（サービスの ID → BoxSecret） */
  readonly secrets: ReadonlyMap<string, BoxSecret>;
  /** 箱の通信の判定（`via` は監査ログの出どころ、`allowHost` は届いてよいホストか。小文字のホストで呼ぶ） */
  onRequest(via: string, allowHost: (host: string) => boolean): NetworkPolicy["onRequest"];
  readonly logger: Logger;
  /** 伏せ字（サーバーの標準エラーをログに書くとき） */
  readonly redact?: (text: string) => string;
}

/**
 * その実行で用意した資格（`prepareBoxSecrets` の secrets。環境変数の名前はサービス定義の `secret.env`）を、
 * サービスの ID ごとに引けるようにする
 */
export function preparedByService(
  config: { readonly services: readonly ServiceDefinition[] },
  secrets: readonly BoxSecret[],
): Map<string, BoxSecret> {
  const out = new Map<string, BoxSecret>();
  for (const service of config.services) {
    if (service.secret === null) continue;
    const env = service.secret.env;
    const found = secrets.find((s) => s.env === env);
    if (found !== undefined) out.set(service.id, found);
  }
  return out;
}

/**
 * D-217 の2：サーバーの箱が届いてよいホスト。`services` に書いたサービスの hosts だけ。
 * web の `*` は、ほかのサービスの hosts に名前で書いたホストを含まない（6.7。そのサービスも書けば届く）
 */
export function serverHostRule(
  definitions: readonly ServiceDefinition[],
  serviceIds: readonly string[],
): (host: string) => boolean {
  const lower = (hosts: readonly string[]) =>
    hosts.filter((h) => h !== "*").map((h) => h.toLowerCase());
  const named = new Set(definitions.flatMap((s) => lower(s.hosts)));
  const byId = new Map(definitions.map((s) => [s.id, s]));
  const listed = serviceIds.flatMap((id) => byId.get(id)?.hosts ?? []);
  const allowed = new Set(lower(listed));
  const wildcard = listed.includes("*");
  return (host) => {
    const h = host.toLowerCase();
    return allowed.has(h) || (wildcard && !named.has(h));
  };
}

export function createStdioStarter(deps: StdioStarterDeps): StdioServerStarter {
  const { logger } = deps;
  return {
    async start(serverId, server: NpmMcpServerConfig) {
      const log = logger.child({ mcp_server: serverId });
      if (deps.driver === undefined || deps.driver.kind !== "srt") {
        log.warn(
          "srt の箱を使えないので、手元の MCP サーバーを動かしません（箱の外では動かさない。D-216 の5）",
        );
        return null;
      }
      const verified = await verifyExtension(
        deps.home,
        "mcp",
        serverId,
        sourceOfMcp(server.npm),
        server.sha256,
      );
      if (verified.state !== "ready") {
        log.warn(
          { state: verified.state },
          verified.state === "unapproved"
            ? "手元の MCP サーバーを承認していないので、動かしません（承認アプリの設定の画面で入れて承認してください）"
            : verified.state === "not_installed"
              ? "承認した中身の手元の MCP サーバーが入っていないので、動かしません（承認アプリの設定の画面で入れてください）"
              : "手元の MCP サーバーの中身が、承認したものから変わったので、動かしません（入れ直して承認し直してください）",
        );
        return null;
      }
      let script: string;
      try {
        script = resolveNpmBin(verified.dir, server.npm, server.bin);
      } catch (error) {
        log.warn(
          { err: error instanceof NpmInstallError ? error.message : "bin" },
          "手元の MCP サーバーの bin が決まらないので、動かしません",
        );
        return null;
      }

      const serverHome = join(deps.paths.runDir(deps.runId), "mcp", serverId);
      mkdirSync(serverHome, { recursive: true, mode: 0o700 });

      const allowHost = serverHostRule(deps.services, server.services);

      // D-217 の3：資格の仮の札を、書いた名前で
      const env: Record<string, string> = { HOME: serverHome };
      const secrets: BoxSecret[] = [];
      for (const [name, value] of Object.entries(server.env)) {
        if (typeof value === "string") {
          env[name] = value;
          continue;
        }
        const prepared = deps.secrets.get(value.secret_of);
        if (prepared === undefined) {
          log.warn(
            { env: name, service: value.secret_of },
            "この社員の実行では、そのサービスの資格を用意していないので、環境変数を渡しません（役職・部署の許可にそのサービスの操作がありません）",
          );
          continue;
        }
        secrets.push({ env: name, hosts: [...prepared.hosts], value: prepared.value });
      }

      let box: Awaited<ReturnType<BoxDriver["create"]>>;
      try {
        box = await deps.driver.create({
          groupId: deps.groupId,
          memberId: deps.memberId,
          runId: deps.runId,
          kind: "srt",
          purpose: "mcp_server",
          mounts: [
            { hostPath: serverHome, guestPath: serverHome, readOnly: false },
            { hostPath: verified.dir, guestPath: verified.dir, readOnly: true },
          ],
          env,
          secrets,
          network: {
            passthroughHosts: [],
            gatewayPort: null,
            onRequest: deps.onRequest(`mcp:${serverId}`, allowHost),
            // D-270 の4：登録した内向きの宛先（localDestinations）は渡さない。D-271 の3：登録した
            // ローカルの網の宛先は、名前がインターネットのアドレスに引けても、そちらへ出さない
            localOnlyDestinations: localOnlyDestinationsOf(deps.services),
          },
        });
      } catch (error) {
        log.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "手元の MCP サーバーの箱を起こせなかったので、動かしません",
        );
        return null;
      }
      if (box.spawnStdio === undefined) {
        await box.destroy().catch(() => {});
        log.warn("この箱のドライバーは、手元の MCP サーバーを動かせません");
        return null;
      }
      let handle: ReturnType<NonNullable<typeof box.spawnStdio>>;
      try {
        handle = box.spawnStdio([process.execPath, script, ...server.args], { cwd: serverHome });
      } catch (error) {
        await box.destroy().catch(() => {});
        log.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "手元の MCP サーバーを動かせませんでした",
        );
        return null;
      }
      const transport = new BoxStdioTransport(handle, {
        logger: log,
        ...(deps.redact !== undefined && { redact: deps.redact }),
      });
      let closing: Promise<void> | null = null;
      return {
        transport,
        close() {
          closing ??= box.destroy().catch(() => {});
          return closing;
        },
      };
    },
  };
}
