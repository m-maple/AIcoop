// テスト用の偽の claude（箱なし（none）の CEO。box/host.test.ts・run/execute-ceo.test.ts）。
// 本物の Claude Code の代わりに、次のことをして終わる。
//   1. stream-json の system/init の行を出す
//   2. 見えたもの（引数・作業ディレクトリ・環境変数）を、作業ディレクトリの fake-claude-probe.json に書く
//   3. タスク本文に AICOOP_FAKE_SLEEP があれば、止められるまで眠る
//   4. --mcp-config の道具ゲートに、MCP の JSON-RPC をセッションなしで1つずつ送り（tools/list、report_result）、
//      応答を fake-claude-mcp.json に書く。タスク本文に AICOOP_FAKE_NO_REPORT があれば報告しない
//   5. stream-json の result の行を出して 0 で終わる（タスク本文に AICOOP_FAKE_EXIT_3 があれば 3）
// タスク本文に AICOOP_FAKE_WORKTREE_WRITE があれば、2 のあとで、本文の「作業ツリー（このスレッド専用）」の節に
// 書かれた作業ツリーに fake-worktree.txt を書く（コミットはしない。D-304 の自動のコミットを確かめる）
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf("-p") + 1] ?? "";
const sessionId = `fake-host-${process.pid}`;
const out = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);

out({ type: "system", subtype: "init", session_id: sessionId, tools: [], mcp_servers: [] });
writeFileSync(
  join(process.cwd(), "fake-claude-probe.json"),
  JSON.stringify({ argv, cwd: process.cwd(), env: process.env }),
);
process.stderr.write("偽の claude の標準エラー\n");
if (prompt.includes("AICOOP_FAKE_WORKTREE_WRITE")) {
  for (const m of prompt.matchAll(/ → 作業ツリー `([^`]+)`/g)) {
    writeFileSync(join(m[1], "fake-worktree.txt"), `${sessionId}\n`);
  }
}

if (prompt.includes("AICOOP_FAKE_SLEEP")) {
  process.on("SIGTERM", () => process.exit(143));
  setInterval(() => {}, 1000);
} else {
  const mcpPath = argv[argv.indexOf("--mcp-config") + 1];
  const server = JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.aicoop;
  const call = async (id, method, params) => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: {
        ...server.headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params && { params }) }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const results = { list: await call(1, "tools/list") };
  if (!prompt.includes("AICOOP_FAKE_NO_REPORT")) {
    results.report = await call(2, "tools/call", {
      name: "report_result",
      arguments: { summary: "CEO として、ホストから報告しました" },
    });
  }
  results.denied = await call(3, "tools/call", { name: "request_access", arguments: {} });
  writeFileSync(join(process.cwd(), "fake-claude-mcp.json"), JSON.stringify(results));
  out({ type: "result", subtype: "success", is_error: false, result: "終わりました" });
  process.exit(prompt.includes("AICOOP_FAKE_EXIT_3") ? 3 : 0);
}
