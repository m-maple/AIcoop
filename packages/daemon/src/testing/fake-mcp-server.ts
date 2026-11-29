/**
 * テスト用：同じプロセスの中で動く、偽の上流MCPサーバー（Streamable HTTP、`127.0.0.1`）。
 *
 * - 道具の一覧（名前・説明文・inputSchema）をテストから書き換えられる（説明文の固定 5.3.5 を確かめる）
 * - `Authorization` ヘッダーを覚える（資格が道具ゲートから届いているか、ほかに漏れていないか）
 * - 呼び出しを覚え、決まった答えを返す。`hang` なら答えない（時間切れを確かめる）
 */
import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export interface FakeTool {
  name: string;
  description?: string;
  inputSchema: { type: "object"; [key: string]: unknown };
}

export interface FakeMcpServer {
  readonly url: string;
  tools: FakeTool[];
  /** 呼ばれた道具と引数 */
  readonly calls: { readonly name: string; readonly args: unknown }[];
  /** 受けたリクエストの Authorization（なければ null） */
  readonly authorizations: (string | null)[];
  /** 道具の答え（既定：`{"echo": <引数>}` のテキスト） */
  respond: (name: string, args: unknown) => CallToolResult | "hang";
  /** これがあれば、Authorization が `Bearer <これ>` でないリクエストを 401 にする */
  requireToken: string | null;
  close(): Promise<void>;
}

export async function startFakeMcpServer(
  init: { readonly tools?: FakeTool[]; readonly requireToken?: string } = {},
): Promise<FakeMcpServer> {
  const state: FakeMcpServer = {
    url: "",
    tools: init.tools ?? [],
    calls: [],
    authorizations: [],
    respond: (_name, args) => ({
      content: [{ type: "text", text: JSON.stringify({ echo: args }) }],
    }),
    requireToken: init.requireToken ?? null,
    close: async () => {},
  };
  const pending = new Set<() => void>();

  const http: HttpServer = createServer((req: IncomingMessage, res) => {
    const auth = req.headers.authorization ?? null;
    state.authorizations.push(auth);
    if (state.requireToken !== null && auth !== `Bearer ${state.requireToken}`) {
      res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const server = new Server(
      { name: "fake-upstream", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: state.tools }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = request.params.arguments ?? {};
      state.calls.push({ name: request.params.name, args });
      const answer = state.respond(request.params.name, args);
      if (answer === "hang") {
        await new Promise<void>((resolve) => pending.add(resolve));
        return { content: [] };
      }
      return answer;
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    void server
      .connect(transport)
      .then(() => transport.handleRequest(req, res))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const r of pending) r();
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  });
}
