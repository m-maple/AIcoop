/**
 * テスト用：偽の Anthropic 互換のサーバー（モデルの接続先。5.4.9、D-260〜D-266）。
 * `127.0.0.1` の空いているポートで待ち、届いたリクエストを記録する。本物のモデル・資格は使わない。
 *
 * - `POST /v1/messages`：本文の `stream` が true なら SSE、でなければ JSON の答え
 * - `POST /v1/messages/count_tokens`：`{"input_tokens": 12}`
 * - `GET /v1/models`：`models` の一覧
 * - `respond` を渡すと、それが返したものを先に使う（転送・見出しの確かめなど）
 */
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { TEST_UPSTREAM_TLS } from "./browser-upstream.ts";

export interface SeenModelRequest {
  readonly method: string;
  /** 問い合わせを含む、届いたままのパス */
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

export interface FakeModelAnswer {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface FakeModelEndpoint {
  readonly port: number;
  readonly seen: SeenModelRequest[];
  /** `http(s)://<host>:<port>` */
  origin(host?: string): string;
  close(): Promise<void>;
}

export interface FakeModelEndpointOptions {
  /** `*.aicoop.test` の証明書で HTTPS にする（CA は TEST_UPSTREAM_CA） */
  readonly https?: boolean;
  /** `GET /v1/models` で返すモデルの名前 */
  readonly models?: readonly string[];
  readonly respond?: (req: SeenModelRequest) => FakeModelAnswer | undefined;
  /** 答える前に待つもの（同時の数を確かめるテスト用。記録はその前にする） */
  readonly waitBefore?: () => Promise<void>;
}

/** 偽の答えの文（テストで、箱まで届いたかを見る） */
export const FAKE_MODEL_TEXT = "偽の接続先のモデルの答え";

export async function startFakeModelEndpoint(
  options: FakeModelEndpointOptions = {},
): Promise<FakeModelEndpoint> {
  const seen: SeenModelRequest[] = [];
  const handler = (req: IncomingMessage, res: import("node:http").ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const entry: SeenModelRequest = {
        method: req.method ?? "",
        url: req.url ?? "/",
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(entry);
      void (options.waitBefore?.() ?? Promise.resolve()).then(() => answer(entry, res));
    });
  };
  const answer = (entry: SeenModelRequest, res: import("node:http").ServerResponse) => {
    const custom = options.respond?.(entry);
    if (custom !== undefined) {
      res.writeHead(custom.status, custom.headers ?? {});
      res.end(custom.body ?? "");
      return;
    }
    const path = entry.url.split("?")[0];
    if (entry.method === "GET" && path === "/v1/models") {
      const data = (options.models ?? ["qwen3"]).map((id) => ({ id, type: "model" }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data, has_more: false }));
      return;
    }
    if (entry.method === "POST" && path === "/v1/messages/count_tokens") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 12 }));
      return;
    }
    if (entry.method === "POST" && path === "/v1/messages") {
      let parsed: { stream?: unknown; model?: unknown } = {};
      try {
        parsed = JSON.parse(entry.body) as typeof parsed;
      } catch {
        // 読めない本文でも答える
      }
      const model = typeof parsed.model === "string" ? parsed.model : "unknown";
      if (parsed.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        for (const event of sseEvents(model)) res.write(event);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "request-id": "req_fake" });
      res.end(JSON.stringify(message(model)));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "no" } }));
  };
  const server: Server =
    options.https === true
      ? createHttpsServer({ ...TEST_UPSTREAM_TLS }, handler)
      : createHttpServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const scheme = options.https === true ? "https" : "http";
  return {
    port,
    seen,
    origin: (host = "127.0.0.1") => `${scheme}://${host}:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function message(model: string) {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: FAKE_MODEL_TEXT }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 5 },
  };
}

function sseEvents(model: string): string[] {
  const event = (name: string, data: unknown) =>
    `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const start = { ...message(model), content: [], stop_reason: null };
  return [
    event("message_start", { type: "message_start", message: start }),
    event("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    event("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: FAKE_MODEL_TEXT },
    }),
    event("content_block_stop", { type: "content_block_stop", index: 0 }),
    event("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 5 },
    }),
    event("message_stop", { type: "message_stop" }),
  ];
}
