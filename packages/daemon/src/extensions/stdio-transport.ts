/**
 * 箱の中で動く手元の MCP サーバーの、標準入出力の MCP の Transport（5.3.9、D-216）。
 *
 * MCP の stdio は、1行に1つの JSON-RPC のメッセージ。箱（`Box.spawnStdio`）の標準出力の行を読み、
 * 標準入力へ1行ずつ書く。
 * - 読めない行は捨てる（`onerror` に知らせ、つなぎは続ける）
 * - 長すぎる行（4 MiB を超える）は、箱のドライバーが、ためている途中で切ってサーバーを止める（D-216 の4。
 *   srt の driver.ts）。ここでは念のためにもう一度確かめて捨てる
 * - 標準エラーの行は、短くしてログに書く（デバッグ用。サーバーには仮の札しかないが、伏せ字の関数を通す）
 * - サーバーが終われば `onclose`
 */
import type { StdioHandle } from "@aicoop/shared";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type JSONRPCMessage, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";

const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_STDERR_LINE = 500;

export class BoxStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #handle: StdioHandle;
  readonly #logger: Logger | undefined;
  readonly #redact: (text: string) => string;
  #started = false;
  #closed = false;

  constructor(
    handle: StdioHandle,
    opts: { readonly logger?: Logger; readonly redact?: (text: string) => string } = {},
  ) {
    this.#handle = handle;
    this.#logger = opts.logger;
    this.#redact = opts.redact ?? ((t) => t);
  }

  async start(): Promise<void> {
    if (this.#started) throw new Error("この Transport はもう始まっています");
    this.#started = true;
    void (async () => {
      try {
        for await (const line of this.#handle) {
          if (line.stream === "stderr") {
            this.#logger?.debug(
              { stderr: this.#redact(line.line).slice(0, MAX_STDERR_LINE) },
              "手元の MCP サーバーの標準エラー",
            );
            continue;
          }
          if (line.line.trim() === "") continue;
          if (line.line.length > MAX_LINE_CHARS) {
            this.onerror?.(new Error("MCP サーバーの1行が長すぎるので捨てました"));
            continue;
          }
          let message: JSONRPCMessage;
          try {
            message = JSONRPCMessageSchema.parse(JSON.parse(line.line));
          } catch {
            this.onerror?.(
              new Error("MCP サーバーの出力に、JSON-RPC として読めない行がありました"),
            );
            continue;
          }
          this.onmessage?.(message);
        }
      } finally {
        this.#finish();
      }
    })();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.#closed) throw new Error("MCP サーバーとのつなぎは閉じています");
    this.#handle.write(`${JSON.stringify(message)}\n`);
  }

  async close(): Promise<void> {
    this.#finish();
  }

  #finish(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.onclose?.();
  }
}
