#!/usr/bin/env node
// テスト用：偽の手元の MCP サーバー（stdio。D-216）。npm で入れたパッケージの bin のつもりで動く。
// - 道具は echo（引数と、環境変数 SERVER_TOKEN・LOG_LEVEL・HOME を返す）と other の2つ
// - 環境変数 FAKE_MCP_DESCRIPTION があれば、echo の説明文をそれにする（説明文の固定 5.3.5 を確かめる）
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "fake-stdio", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: "echo",
      description: process.env.FAKE_MCP_DESCRIPTION ?? "引数を返します",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    },
    { name: "other", description: "使わない", inputSchema: { type: "object" } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, (request) => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({
        name: request.params.name,
        args: request.params.arguments ?? {},
        env: {
          SERVER_TOKEN: process.env.SERVER_TOKEN ?? null,
          LOG_LEVEL: process.env.LOG_LEVEL ?? null,
          HOME: process.env.HOME ?? null,
        },
        argv: process.argv.slice(2),
      }),
    },
  ],
}));
process.stderr.write("fake-stdio-mcp: started\n");
await server.connect(new StdioServerTransport());
