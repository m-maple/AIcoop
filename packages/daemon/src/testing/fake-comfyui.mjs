#!/usr/bin/env node
/**
 * テスト用の偽の ComfyUI（5.12）。本物の ComfyUI・GPU は使わない。
 *
 * 使い方：node fake-comfyui.mjs --listen 127.0.0.1 --port <ポート> [--record <ファイル>] [--slow-start <ミリ秒>]
 *   [--history-polls <回数>] [--fail]
 *
 * - `GET /system_stats`：200（`--slow-start` のあいだは 503）。`system.argv` に起動の引数（`--no-argv` なら出さない）
 * - `POST /prompt`：受けたワークフローを `--record` のファイルに1行の JSON で足し、`{ prompt_id }` を返す
 * - `GET /history/<prompt_id>`：`--history-polls` 回目までは `{}`（まだ）、そのあとは画像1枚の出力。
 *   `--fail` なら status_str が error
 * - `GET /view?filename=&subfolder=&type=`：小さな PNG
 */
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const host = opt("--listen", "127.0.0.1");
const port = Number(opt("--port", "8188"));
const record = opt("--record", undefined);
const slowStart = Number(opt("--slow-start", "0"));
const historyPolls = Number(opt("--history-polls", "1"));
const fail = args.includes("--fail");
const startedAt = Date.now();

// 1x1 の透明な PNG
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let next = 0;
const polls = new Map();

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${host}:${port}`);
  const json = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET" && url.pathname === "/system_stats") {
    if (Date.now() - startedAt < slowStart) return json(503, { error: "starting" });
    // 本物の ComfyUI と同じく、起動の引数（sys.argv：スクリプトと引数）を返す。--no-argv なら返さない
    const system = args.includes("--no-argv")
      ? { os: "fake" }
      : { os: "fake", argv: ["main.py", ...args] };
    return json(200, { system, devices: [] });
  }
  if (req.method === "POST" && url.pathname === "/prompt") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (record !== undefined) appendFileSync(record, `${body}\n`);
      next += 1;
      const id = `fake-prompt-${next}`;
      polls.set(id, 0);
      json(200, { prompt_id: id, number: next, node_errors: {} });
    });
    return;
  }
  const history = url.pathname.match(/^\/history\/([A-Za-z0-9-]+)$/);
  if (req.method === "GET" && history) {
    const id = history[1];
    if (!polls.has(id)) return json(200, {});
    const n = polls.get(id) + 1;
    polls.set(id, n);
    if (n <= historyPolls) return json(200, {});
    return json(200, {
      [id]: {
        status: { status_str: fail ? "error" : "success", completed: !fail },
        outputs: fail
          ? {}
          : { 9: { images: [{ filename: "ComfyUI_00001_.png", subfolder: "", type: "output" }] } },
      },
    });
  }
  if (req.method === "GET" && url.pathname === "/view") {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(PNG);
    return;
  }
  json(404, { error: "not_found" });
});

server.listen(port, host);
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
