/**
 * テスト用：箱の中で Claude Code の代わりに動く、ブラウザの MCP サーバーのクライアント（5.19 の結合テスト）。
 *
 * `node browser-mcp-client.mjs --mcp-config <mcp.json> --plan <plan.json>`
 *
 * - mcp.json の `browser`（stdio）を、Claude Code と同じように起こす：`env` の `${VAR:-default}` を自分の環境変数で
 *   展開し、自分の環境変数に重ねて渡す
 * - plan.json の手順を順に行い、結果を1行の JSON で標準出力に書く。手順：
 *   - `{ "call": "<道具>", "args": {...} }`：MCP の道具を呼ぶ（結果の文を残す）
 *   - `{ "click": "<見出し>" }`：直前のスナップショットから、その名前のボタン・リンクの ref を探して browser_click
 *   - `{ "direct": { "host": "...", "port": 443 } }`：プロキシを使わずに TCP でつなぐ（つながれば "connected"）
 *   - `{ "dns": "<ホスト名>" }`：名前を引く（引ければ "resolved"）
 */
import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const arg = (name) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};
const mcpConfig = JSON.parse(readFileSync(arg("--mcp-config"), "utf8"));
const plan = JSON.parse(readFileSync(arg("--plan"), "utf8"));
const server = mcpConfig.mcpServers?.browser;
if (server === undefined) {
  process.stdout.write(`${JSON.stringify({ error: "mcp.json に browser がない" })}\n`);
  process.exit(3);
}

const expand = (value) =>
  value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, fallback) => {
    const v = process.env[name];
    return v !== undefined && v !== "" ? v : (fallback ?? "");
  });
const env = { ...process.env };
for (const [k, v] of Object.entries(server.env ?? {})) env[k] = expand(String(v));

const child = spawn(server.command, server.args ?? [], { env, stdio: ["pipe", "pipe", "pipe"] });
let stderr = "";
child.stderr.on("data", (c) => {
  stderr += c.toString();
});
const pending = new Map();
let nextId = 1;
createInterface({ input: child.stdout }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id !== undefined && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});
const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));

function rpc(method, params, timeoutMs = 90_000) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return Promise.race([
    new Promise((resolve) => pending.set(id, resolve)),
    exited.then((code) => ({
      error: { message: `サーバーが終わった（${code}）：${stderr.slice(-2000)}` },
    })),
    new Promise((resolve) =>
      setTimeout(() => resolve({ error: { message: `${method} が時間内に答えない` } }), timeoutMs),
    ),
  ]);
}

const textOf = (res) =>
  (res.result?.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");

async function tryConnect(host, port) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("timeout");
    }, 5000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (e) => {
      clearTimeout(timer);
      resolve(`error:${e.code ?? e.message}`);
    });
  });
}

const results = [];
try {
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "aicoop-browser-it", version: "0.0.0" },
  });
  if (init.error !== undefined) throw new Error(init.error.message);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const list = await rpc("tools/list", {});
  results.push({ tools: (list.result?.tools ?? []).map((t) => t.name) });
  let snapshot = "";
  for (const step of plan) {
    await runStep(step);
    // 手順に label があれば、その結果に付ける（テストは label で結果を探す）
    const last = results.at(-1);
    if (step.label !== undefined && last !== undefined) last.label = step.label;
  }
  async function runStep(step) {
    if (step.call !== undefined) {
      const res = await rpc("tools/call", { name: step.call, arguments: step.args ?? {} });
      const text = res.error?.message ?? textOf(res);
      if (/Page Snapshot|\[ref=/.test(text)) snapshot = text;
      results.push({
        call: step.call,
        isError: res.result?.isError === true || res.error !== undefined,
        text,
      });
    } else if (step.click !== undefined) {
      const escaped = step.click.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`(?:button|link) "${escaped}"[^\\n]*\\[ref=([^\\]]+)\\]`).exec(
        snapshot,
      );
      if (match === null) {
        results.push({
          click: step.click,
          isError: true,
          text: `見つからない：${snapshot.slice(0, 2000)}`,
        });
        return;
      }
      const res = await rpc("tools/call", {
        name: "browser_click",
        arguments: { element: step.click, target: match[1] },
      });
      const text = res.error?.message ?? textOf(res);
      if (/\[ref=/.test(text)) snapshot = text;
      results.push({ click: step.click, isError: res.result?.isError === true, text });
    } else if (step.direct !== undefined) {
      results.push({
        direct: step.direct,
        outcome: await tryConnect(step.direct.host, step.direct.port),
      });
    } else if (step.dns !== undefined) {
      let outcome;
      try {
        await lookup(step.dns);
        outcome = "resolved";
      } catch (e) {
        outcome = `error:${e.code ?? e.message}`;
      }
      results.push({ dns: step.dns, outcome });
    }
  }
} catch (e) {
  results.push({ error: e instanceof Error ? e.message : String(e), stderr: stderr.slice(-4000) });
}
process.stdout.write(`${JSON.stringify({ results, stderr: stderr.slice(-4000) })}\n`);
child.stdin.end();
child.kill("SIGTERM");
setTimeout(() => process.exit(0), 2000).unref();
