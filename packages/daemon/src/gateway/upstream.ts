/**
 * 上流MCP（5.3.4、6.8、D-41）と、道具の説明文の固定（5.3.5、D-42）。
 *
 * 実行を始めるとき（箱を起こす前）に `connectUpstreamTools` を呼ぶ：
 * 1. 役職の `tools`（`<上流のID>.<道具名>`・`<上流のID>.*`）が指す上流だけを選ぶ
 * 2. 上流の資格（`mcp_servers.yaml` の `secret`。`static_token` だけ）を読み、`Authorization: Bearer` を付けて
 *    MCP クライアント（Streamable HTTP）としてつなぐ。資格がない・種類が違う上流には、資格なしでもつながない
 * 3. `tools/list` を読み、役職が書いた道具だけを、説明文の固定（`checkToolPin`）を通してから見せる
 *    （見せる名前は `<上流のID>__<道具名>`。全体の `mcp__aicoop__…` が `^[A-Za-z0-9_-]{1,64}$` に合うものだけ）
 * 4. 呼び出しは上流へそのまま送り、`content`・`isError` をそのまま返す。届かない・答えないときは `upstream_unavailable`
 *
 * つなげない上流は、その実行では道具を出さずに続ける（ログに警告）。一覧は、その実行のあいだ変えない。
 * 資格の値は、ログ・道具の一覧・エラーの文に出さない（`secrets` を返すので、呼ぶ側の伏せ字に足す）。
 * 監査ログ `gateway.call` は、道具ゲート（server.ts）がすべての呼び出しで書く（5.3.4 の4）。
 *
 * 手元で動く MCP サーバー（`npm` の項目。5.3.9、D-216）は `connectStdioTools` でつなぐ。サーバーを箱で動かすのは
 * 呼ぶ側が渡す `StdioServerStarter`（extensions/mcp-box.ts）で、つないだあと（2〜4）は同じ道を通す。
 * `connectUpstreamTools` はリモートの上流（`url`）だけ、`connectStdioTools` は手元のものだけを扱う。
 */
import { isNpmMcpServer, type McpServerConfig, type NpmMcpServerConfig } from "@aicoop/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";
import type { StateDb } from "../db/open.ts";
import { checkToolPin } from "../db/tool-pins.ts";
import { readSecret } from "../secrets/store.ts";
import type { GatewayTool } from "./server.ts";

/** 呼び出しを待つ長さ（D-41） */
export const UPSTREAM_CALL_TIMEOUT_MS = 60_000;
/** つなぐ・一覧を読むのを待つ長さ */
export const UPSTREAM_LIST_TIMEOUT_MS = 15_000;
/** 1つの上流から読む道具の数の上限（ページをたどる回数も限る） */
const MAX_TOOLS_PER_SERVER = 500;
const MAX_PAGES = 20;
/** 箱の中の Claude Code から見える名前（`mcp__aicoop__<上流のID>__<道具名>`）の形 */
const EXPOSED_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SERVER_PREFIX = "mcp__aicoop__";

export interface UpstreamOptions {
  readonly db: StateDb;
  /** `mcp_servers.yaml` の servers */
  readonly servers: Readonly<Record<string, McpServerConfig>>;
  /** 役職の `tools`（6.4） */
  readonly roleTools: readonly string[];
  readonly secretsPath: string;
  readonly logger: Logger;
  readonly callTimeoutMs?: number;
  readonly listTimeoutMs?: number;
  /** 上流へ送る fetch（テスト用） */
  readonly fetch?: typeof fetch;
}

export interface UpstreamTools {
  /** 道具ゲートに渡す道具（`<上流のID>__<道具名>`） */
  readonly tools: GatewayTool[];
  /** 見せる道具の `<上流のID>.<道具名>`（CLAUDE.md の「使える道具とルール」に書く） */
  readonly names: string[];
  /** 説明文が変わって、新しく承認待ちになった道具（`<上流のID>.<道具名>`） */
  readonly changed: string[];
  /** 使った資格の値（ログの伏せ字に足す） */
  readonly secrets: string[];
  /** 上流とのつながりを閉じる。何度呼んでもよい */
  close(): Promise<void>;
}

/** 役職の tools を、上流ごとの「全部」か道具名の集まりに分ける（generate_image は除く） */
export function upstreamSelection(
  roleTools: readonly string[],
): Map<string, { all: boolean; names: Set<string> }> {
  const out = new Map<string, { all: boolean; names: Set<string> }>();
  for (const entry of roleTools) {
    const dot = entry.indexOf(".");
    if (dot <= 0) continue;
    const server = entry.slice(0, dot);
    const tool = entry.slice(dot + 1);
    const sel = out.get(server) ?? { all: false, names: new Set<string>() };
    if (tool === "*") sel.all = true;
    else sel.names.add(tool);
    out.set(server, sel);
  }
  return out;
}

export async function connectUpstreamTools(opts: UpstreamOptions): Promise<UpstreamTools> {
  return collectTools(opts, async (serverId, server, secrets) => {
    // 手元の MCP サーバーは connectStdioTools でつなぐ
    if (isNpmMcpServer(server)) return null;
    let token: string | null = null;
    if (server.secret !== null) {
      token = upstreamToken(opts.secretsPath, server.secret);
      if (token === null) {
        opts.logger.warn(
          { server: serverId, secret: server.secret },
          `上流MCP ${serverId} の資格 ${server.secret}（static_token）が登録されていないので、つなぎません`,
        );
        return null;
      }
      secrets.push(token);
    }
    return {
      transport: new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
          redirect: "error",
          ...(token !== null && { headers: { authorization: `Bearer ${token}` } }),
        },
        redirectPolicy: "same-origin",
        ...(opts.fetch !== undefined && { fetch: opts.fetch }),
      }),
    };
  });
}

/** 手元の MCP サーバーを箱で動かして、標準入出力の MCP の Transport を返す（extensions/mcp-box.ts） */
export interface StdioServerStarter {
  /**
   * 動かせなければ null（理由は starter がログに書く）。`close` は箱ごと止める。何度呼んでもよい
   */
  start(
    serverId: string,
    server: NpmMcpServerConfig,
  ): Promise<{ readonly transport: Transport; close(): Promise<void> } | null>;
}

export interface StdioOptions extends Omit<UpstreamOptions, "secretsPath" | "fetch"> {
  readonly starter: StdioServerStarter;
}

/** 5.3.9・D-216：役職の tools が指す手元の MCP サーバーを箱で動かし、上流と同じ道で道具を見せる */
export async function connectStdioTools(opts: StdioOptions): Promise<UpstreamTools> {
  return collectTools(opts, async (serverId, server) => {
    if (!isNpmMcpServer(server)) return null;
    const started = await opts.starter.start(serverId, server);
    return started === null ? null : { transport: started.transport, close: started.close };
  });
}

type Connector = (
  serverId: string,
  server: McpServerConfig,
  secrets: string[],
) => Promise<{ readonly transport: Transport; close?(): Promise<void> } | null>;

async function collectTools(
  opts: Pick<
    UpstreamOptions,
    "db" | "servers" | "roleTools" | "logger" | "callTimeoutMs" | "listTimeoutMs"
  >,
  connect: Connector,
): Promise<UpstreamTools> {
  const { db, logger } = opts;
  const callTimeout = opts.callTimeoutMs ?? UPSTREAM_CALL_TIMEOUT_MS;
  const listTimeout = opts.listTimeoutMs ?? UPSTREAM_LIST_TIMEOUT_MS;
  const clients: Client[] = [];
  const closers: Array<() => Promise<void>> = [];
  const tools: GatewayTool[] = [];
  const names: string[] = [];
  const changed: string[] = [];
  const secrets: string[] = [];

  for (const [serverId, selection] of upstreamSelection(opts.roleTools)) {
    const server = Object.hasOwn(opts.servers, serverId) ? opts.servers[serverId] : undefined;
    if (server === undefined) {
      logger.warn({ server: serverId }, "mcp_servers.yaml にない上流MCPなので、つなぎません");
      continue;
    }
    const connected = await connect(serverId, server, secrets);
    if (connected === null) continue;
    if (connected.close !== undefined) closers.push(connected.close);

    const client = new Client({ name: "aicoop", version: "0.0.0" });
    let listed: Tool[];
    try {
      await client.connect(connected.transport, { timeout: listTimeout });
      clients.push(client);
      listed = await listAllTools(client, listTimeout);
    } catch (error) {
      await client.close().catch(() => {});
      await connected.close?.().catch(() => {});
      logger.warn(
        { server: serverId, err: errorName(error) },
        `上流MCP ${serverId} につなげないので、この実行では、その道具を出しません`,
      );
      continue;
    }

    for (const tool of listed) {
      if (typeof tool.name !== "string") continue;
      if (!selection.all && !selection.names.has(tool.name)) continue;
      const exposed = `${serverId}__${tool.name}`;
      if (!EXPOSED_NAME.test(`${SERVER_PREFIX}${exposed}`)) {
        logger.warn(
          { server: serverId, tool: safeName(tool.name) },
          "上流MCPの道具の名前が、Claude Code の道具の名前の形に合わないので、見せません",
        );
        continue;
      }
      const pin = checkToolPin(db, serverId, tool.name, tool);
      if (pin.notify) changed.push(`${serverId}.${tool.name}`);
      if (!pin.show) {
        logger.warn(
          { server: serverId, tool: tool.name },
          "上流MCPの道具の説明文が、記録したものから変わったので、見せません（承認アプリで確かめてください。5.3.5）",
        );
        continue;
      }
      names.push(`${serverId}.${tool.name}`);
      tools.push(upstreamTool(client, serverId, tool, exposed, callTimeout, logger));
    }
  }

  let closing: Promise<void> | null = null;
  return {
    tools,
    names,
    changed,
    secrets,
    close() {
      closing ??= Promise.all(clients.map((c) => c.close().catch(() => {})))
        .then(() => Promise.all(closers.map((close) => close().catch(() => {}))))
        .then(() => {});
      return closing;
    },
  };
}

function upstreamTool(
  client: Client,
  serverId: string,
  tool: Tool,
  exposed: string,
  timeout: number,
  logger: Logger,
): GatewayTool {
  return {
    name: exposed,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
    async call(args) {
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return {
          ok: false,
          code: "invalid_input",
          message: "引数は JSON のオブジェクトで渡してください",
        };
      }
      try {
        const result = (await client.callTool(
          { name: tool.name, arguments: args as Record<string, unknown> },
          undefined,
          { timeout },
        )) as CallToolResult;
        const content = Array.isArray(result.content) ? result.content : [];
        return {
          ok: true,
          passthrough: result.isError === true ? { isError: true, content } : { content },
        };
      } catch (error) {
        logger.warn(
          { server: serverId, tool: tool.name, err: errorName(error) },
          "上流MCPの道具を呼べませんでした",
        );
        return {
          ok: false,
          code: "upstream_unavailable",
          message: `上流の MCP サーバー ${serverId} に届かないか、答えがありませんでした。しばらくしてから呼び直すか、この道具を使わずに進めてください`,
        };
      }
    },
  };
}

async function listAllTools(client: Client, timeout: number): Promise<Tool[]> {
  const out: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await client.listTools(cursor === undefined ? {} : { cursor }, { timeout });
    out.push(...result.tools);
    if (out.length >= MAX_TOOLS_PER_SERVER) return out.slice(0, MAX_TOOLS_PER_SERVER);
    if (typeof result.nextCursor !== "string" || result.nextCursor === "") return out;
    cursor = result.nextCursor;
  }
  return out;
}

/** 上流の資格（static_token だけ）。なければ null。読めないときも null（中身はエラーに出さない） */
function upstreamToken(secretsPath: string, id: string): string | null {
  try {
    const stored = readSecret(secretsPath, id);
    if (stored === undefined || stored.kind !== "static_token" || !("token" in stored.value)) {
      return null;
    }
    return stored.value.token;
  } catch {
    return null;
  }
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 128);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
