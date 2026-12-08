/**
 * 5.3.7・5.3.9・D-215〜D-219：役職で宣言した手元の MCP サーバーとプラグインだけを、承認した中身のまま渡す。
 * 偽の箱（vm の Claude Code）と、偽の MCP サーバーの箱（mcp_server。閉じ込めずに子のプロセスで動かす）で確かめる。
 * 本物の srt の箱の中で動くかは box-srt の driver.test.ts（Linux・macOS）。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProxyDecision } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import type { CommandRunner } from "../extensions/command.ts";
import { installNpmServer } from "../extensions/npm.ts";
import { installPlugin } from "../extensions/plugin.ts";
import { contentDir } from "../extensions/store.ts";
import { DEFAULT_GROUPS, DEFAULT_ROLES } from "../testing/company-config.ts";
import type { FakeClaude } from "../testing/fake-box.ts";
import { FakeMcpBoxDriver } from "../testing/fake-mcp-box.ts";
import { writeRegistryLock } from "../testing/npm-lock.ts";
import { createTestRunEnv, type TestRunEnv } from "../testing/run-env.ts";
import { createStartRun } from "./execute.ts";

const startRun = createStartRun({ stopWaitMs: 2000 });
const FAKE_SERVER = pathToFileURL(
  join(import.meta.dirname, "..", "testing", "fake-stdio-mcp.mjs"),
).href;
const REAL = "ghp_REAL_TOKEN_FOR_STDIO_MCP_0123456789";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const GIT = "https://github.com/example/market.git";

let t: TestRunEnv;
let mcpDriver: FakeMcpBoxDriver;
beforeEach(() => {
  t = createTestRunEnv();
  mcpDriver = new FakeMcpBoxDriver();
});
afterEach(() => t.cleanup());

async function runOnce(claude: FakeClaude, memberId = "dev-implementer") {
  t.driver.claude = claude;
  const task = t.queueTask({ memberId });
  const handle = startRun({ ...t.env, mcpDriver }, { taskId: task.id, config: t.config });
  return handle.done;
}

const fakeNpm: CommandRunner = async (_file, args) => {
  const prefix = args[args.indexOf("--prefix") + 1] as string;
  const pkg = join(prefix, "node_modules", "mcp-gh");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "mcp-gh", bin: "server.mjs" }));
  writeFileSync(join(pkg, "server.mjs"), `await import(${JSON.stringify(FAKE_SERVER)});\n`);
  writeRegistryLock(prefix, ["mcp-gh"]);
  return { code: 0, stdout: "", stderr: "", timedOut: false };
};

async function installServer(): Promise<string> {
  return (
    await installNpmServer({
      home: t.paths.home,
      id: "gh",
      spec: "mcp-gh@1.0.0",
      bin: null,
      run: fakeNpm,
    })
  ).sha256;
}

function withServer(sha256: string | null, tools: string[] = ["gh.echo"]) {
  t.setSecret("github", "static_token", { token: REAL });
  t.reloadConfig({
    roles: { ...DEFAULT_ROLES, implementer: { ...DEFAULT_ROLES.implementer, tools } },
    mcpServers: {
      gh: {
        npm: "mcp-gh@1.0.0",
        env: { SERVER_TOKEN: { secret_of: "github" }, LOG_LEVEL: "info" },
        services: ["github"],
        ...(sha256 === null ? {} : { sha256 }),
      },
    },
  });
}

describe("5.3.9・D-216・D-217：役職の tools の手元の MCP サーバー", () => {
  it("承認したサーバーを専用の箱で動かし、役職の道具だけを見せる。サーバーには仮の札だけ、箱の通信は社員の許可と services のホストで判定する", async () => {
    withServer(await installServer());
    let tools: string[] = [];
    let echoed: Record<string, unknown> = {};
    let claudeMd = "";
    let outside: ProxyDecision | undefined;
    let allowed: ProxyDecision | undefined;
    const outcome = await runOnce(async (claude) => {
      tools = await claude.listTools();
      const r = await claude.callTool("gh__echo", { text: "やあ" });
      echoed = JSON.parse((r.content[0] as { text: string }).text);
      claudeMd = readFileSync(claude.hostPath("/home/agent/.claude/CLAUDE.md"), "utf8");
      const onRequest = mcpDriver.specs[0]?.network.onRequest;
      const req = (host: string, path: string) =>
        onRequest?.({
          method: "GET",
          protocol: "https",
          host,
          port: 443,
          path,
          headers: {},
          bodyBytes: null,
          readBody: async () => new Uint8Array(),
        });
      outside = await req("evil.example.com", "/");
      allowed = await req("api.github.com", "/repos/myorg/app");
      await claude.reportResult("呼びました");
      return 0;
    });
    expect(outcome.status, t.logs.join("\n")).toBe("done");
    expect(tools).toContain("gh__echo");
    expect(tools).not.toContain("gh__other");
    expect((echoed.env as Record<string, unknown>).SERVER_TOKEN).toBe(
      "FAKE_PLACEHOLDER_SERVER_TOKEN",
    );
    expect(JSON.stringify(echoed)).not.toContain(REAL);
    expect(claudeMd).toContain("mcp__aicoop__gh__echo");
    // 社員の箱には、サーバーの資格の名前は入らない
    expect(t.driver.lastBox.spec.env).not.toHaveProperty("SERVER_TOKEN");
    expect(outside).toMatchObject({ action: "respond", status: 403 });
    expect(allowed).toEqual({ action: "forward" });
    expect(mcpDriver.boxes[0]?.destroyed).toBe(1);
    const calls = listAuditLog(t.db)
      .filter((r) => r.kind === "gateway.call")
      .map((r) => JSON.parse(r.data).tool);
    expect(calls).toEqual(["gh__echo", "report_result"]);
    const via = listAuditLog(t.db)
      .filter((r) => r.kind === "proxy.decision")
      .map((r) => JSON.parse(r.data));
    expect(via.map((d) => [d.host, d.decision, d.via])).toEqual([
      ["evil.example.com", "deny", "mcp:gh"],
      ["api.github.com", "allow", "mcp:gh"],
    ]);
  });

  it("拒否：承認していない（sha256 がない）サーバーは動かさず、道具も出さない", async () => {
    await installServer();
    withServer(null);
    let tools: string[] = [];
    await runOnce(async (claude) => {
      tools = await claude.listTools();
      await claude.reportResult("見ました");
      return 0;
    });
    expect(tools.filter((n) => n.startsWith("gh__"))).toEqual([]);
    expect(mcpDriver.specs).toEqual([]);
  });

  it("拒否：役職の tools に書いていない社員の実行では動かさない", async () => {
    withServer(await installServer(), []);
    await runOnce(async (claude) => {
      await claude.reportResult("見ました");
      return 0;
    });
    expect(mcpDriver.specs).toEqual([]);
  });

  it("拒否側（D-270 の4・D-271 の3）：手元の MCP サーバーの箱には登録した宛先を渡さず、社員の許可にある network: local（https・鍵あり）のサービスへの通信も blocked_address で断る", async () => {
    const sha256 = await installServer();
    const LAN_KEY = "lan-REALKEY-FOR-MCP-0123456789";
    t.setSecret("lanapi", "static_token", { token: LAN_KEY });
    const dev = DEFAULT_GROUPS.dev as { ceiling: unknown[] };
    const implementer = DEFAULT_ROLES.implementer as { allow: unknown[] };
    t.reloadConfig({
      groups: {
        ...DEFAULT_GROUPS,
        dev: { ...dev, ceiling: [...dev.ceiling, { op: "lanapi.models.read" }] },
      },
      roles: {
        ...DEFAULT_ROLES,
        implementer: {
          ...implementer,
          tools: ["gh.echo"],
          allow: [...implementer.allow, { op: "lanapi.models.read" }],
        },
      },
      mcpServers: {
        gh: {
          npm: "mcp-gh@1.0.0",
          env: { LAN_KEY: { secret_of: "lanapi" } },
          services: ["lanapi"],
          sha256,
        },
      },
      services: {
        lanapi: {
          id: "lanapi",
          hosts: ["llm.lan"],
          port: 8443,
          scheme: "https",
          network: "local",
          secret: { env: "LANAPI_KEY", kind: "static_token", header: "authorization" },
          operations: {
            "models.read": { access: "read", match: [{ method: "GET", path: "/v1/models" }] },
          },
        },
      },
    });
    const models = {
      method: "GET",
      protocol: "https" as const,
      host: "llm.lan",
      port: 8443,
      path: "/v1/models",
      headers: {},
      bodyBytes: null,
      readBody: async () => new Uint8Array(),
    };
    let fromMcp: ProxyDecision | undefined;
    let fromMember: ProxyDecision | undefined;
    const outcome = await runOnce(async (claude) => {
      await claude.listTools();
      fromMcp = await mcpDriver.specs[0]?.network.onRequest(models);
      fromMember = await claude.box.spec.network.onRequest(models);
      await claude.reportResult("呼びました");
      return 0;
    });
    expect(outcome.status, t.logs.join("\n")).toBe("done");
    const network = mcpDriver.specs[0]?.network;
    expect(network?.localDestinations ?? []).toEqual([]);
    expect(network?.localOnlyDestinations).toEqual([{ host: "llm.lan", port: 8443 }]);
    expect(fromMcp).toMatchObject({ action: "respond", status: 403 });
    expect(JSON.parse((fromMcp as { body: string }).body)).toMatchObject({
      reason: "blocked_address",
    });
    // 社員の箱（vm）には渡す（ループバックでない名前なので、vm の箱からも届く）
    expect(t.driver.lastBox.spec.network.localDestinations).toEqual([
      { host: "llm.lan", port: 8443 },
    ]);
    expect(fromMember).toEqual({ action: "forward" });
    // 鍵の本物は資格（ドライバーが仮の札にする）にだけあり、箱の環境変数には入らない
    expect(JSON.stringify(mcpDriver.specs[0]?.env)).not.toContain(LAN_KEY);
  });
});

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

async function installReview(): Promise<string> {
  const repo = join(t.tmp.path, "repo");
  put(
    repo,
    ".claude-plugin/marketplace.json",
    JSON.stringify({
      name: "m",
      owner: { name: "o" },
      plugins: [{ name: "review", source: "./p" }],
    }),
  );
  put(
    repo,
    "p/.claude-plugin/plugin.json",
    JSON.stringify({ name: "review", hooks: "./hooks/hooks.json" }),
  );
  put(repo, "p/commands/check.md", "確かめてください\n");
  put(repo, "p/hooks/hooks.json", "{}");
  const run: CommandRunner = async (_f, args) => {
    const at = args.indexOf("-C");
    if (args.includes("init")) mkdirSync(args[args.length - 1] as string, { recursive: true });
    if (args.includes("checkout")) cpSync(repo, args[at + 1] as string, { recursive: true });
    return {
      code: 0,
      stdout: args.includes("rev-parse") ? `${COMMIT}\n` : "",
      stderr: "",
      timedOut: false,
    };
  };
  const meta = await installPlugin({
    home: t.paths.home,
    id: "review",
    git: GIT,
    commit: COMMIT,
    plugin: "review",
    run,
  });
  return meta.sha256;
}

function withPlugin(sha256: string | null, rolePlugins: string[] = ["review"]) {
  t.reloadConfig({
    roles: {
      ...DEFAULT_ROLES,
      implementer: { ...DEFAULT_ROLES.implementer, plugins: rolePlugins },
    },
    plugins: { review: { git: GIT, commit: COMMIT, ...(sha256 === null ? {} : { sha256 }) } },
  });
}

describe("5.3.7・D-218・D-219：役職の plugins のプラグイン", () => {
  it("承認したプラグインを複製し、フックの定義を外して、読み取り専用の /etc/aicoop/plugins/<ID> から --plugin-dir で渡す", async () => {
    withPlugin(await installReview());
    let cmd: readonly string[] = [];
    let hooksLeft = true;
    let manifest: Record<string, unknown> = {};
    let command = "";
    await runOnce(async (claude) => {
      cmd = claude.cmd;
      const dir = claude.hostPath("/etc/aicoop/plugins/review");
      hooksLeft = existsSync(join(dir, "hooks", "hooks.json"));
      manifest = JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"));
      command = readFileSync(join(dir, "commands", "check.md"), "utf8");
      await claude.reportResult("使いました");
      return 0;
    });
    const at = cmd.indexOf("--plugin-dir");
    expect(cmd.slice(at, at + 2)).toEqual(["--plugin-dir", "/etc/aicoop/plugins/review"]);
    expect(hooksLeft).toBe(false);
    expect(manifest).toEqual({ name: "review" });
    expect(command).toBe("確かめてください\n");
    // /etc/aicoop は読み取り専用のマウント（5.1.7）
    expect(t.driver.lastBox.spec.mounts.find((m) => m.guestPath === "/etc/aicoop")?.readOnly).toBe(
      true,
    );
  });

  it("拒否：承認していない・中身が変わった・役職に書いていないプラグインは渡さない", async () => {
    const sha = await installReview();
    const argvOf = async (memberId = "dev-implementer") => {
      let cmd: readonly string[] = [];
      await runOnce(async (claude) => {
        cmd = claude.cmd;
        await claude.reportResult("見ました");
        return 0;
      }, memberId);
      return cmd;
    };
    withPlugin(null);
    expect(await argvOf()).not.toContain("--plugin-dir");
    withPlugin(sha, []);
    expect(await argvOf()).not.toContain("--plugin-dir");
    withPlugin(sha);
    writeFileSync(
      join(contentDir(t.paths.home, "plugin", "review", sha), "commands", "check.md"),
      "ほかの指示\n",
    );
    expect(await argvOf()).not.toContain("--plugin-dir");
  });
});
