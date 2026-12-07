/**
 * 5.3.10・D-215・D-220 の受け入れ条件（拡張の登録・入れる・承認・付け外し・消す）を、本物の daemon と、承認アプリと
 * 同じ HTTP の流れ（端末の登録 → ログイン → 変更を作る → 承認の意思 → パスキーで署名）で確かめる。
 * npm・git は偽物（ネットワークを使わない）。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { CommandRunner } from "../extensions/command.ts";
import { contentDir, extensionDir } from "../extensions/store.ts";
import { type Browser, browser } from "../testing/browser.ts";
import { fakeClaudeLoginNear } from "../testing/claude-login.ts";
import { writeCompanyFiles } from "../testing/company-config.ts";
import { unusedVmDriver } from "../testing/daemon.ts";
import { fakeStartRun } from "../testing/fake-start-run.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { writeRegistryLock } from "../testing/npm-lock.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const GIT = "https://github.com/example/market.git";

let dir: TempDir;
let home: string;
let repo: string;
let daemon: DaemonHandle;
let owner: Browser;
const runs: Array<{ file: string; args: readonly string[] }> = [];

const read = (relative: string) => readFileSync(join(home, relative), "utf8");
const bearer = (req: TestRequest) => apiRequest(daemon.port, { token: daemon.token, ...req });

/** 偽の npm と git（npm は bin のあるパッケージを置き、git はマーケットプレイスの中身を写す） */
const runner: CommandRunner = async (file, args) => {
  runs.push({ file, args });
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false });
  if (file === "npm") {
    const prefix = args[args.indexOf("--prefix") + 1] as string;
    const pkg = join(prefix, "node_modules", "mcp-gh");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "mcp-gh", bin: "server.js" }));
    writeFileSync(join(pkg, "server.js"), "// mcp\n");
    writeRegistryLock(prefix, ["mcp-gh"]);
    return ok();
  }
  const at = args.indexOf("-C");
  if (args.includes("init")) mkdirSync(args[args.length - 1] as string, { recursive: true });
  if (args.includes("checkout")) cpSync(repo, args[at + 1] as string, { recursive: true });
  return ok(args.includes("rev-parse") ? `${COMMIT}\n` : "");
};

async function sign(id: string) {
  const intent = await owner.post("/approvals/intent", {
    type: "config_change",
    id,
    decision: "approve",
  });
  expect(intent.status, intent.text).toBe(200);
  const response = owner.auth.getAssertion(intent.json.options as never);
  const res = await owner.post("/approvals/assert", { payload: intent.json.payload, response });
  expect(res.status, res.text).toBe(200);
}

/** 変更を作って署名する（作れなければ応答を返す） */
async function change(body: unknown) {
  const res = await owner.post("/extensions/changes", body);
  if (res.status !== 201) return res;
  await sign(res.json.id as string);
  return res;
}

async function view() {
  const res = await owner.get("/extensions");
  expect(res.status, res.text).toBe(200);
  return res.json as {
    mcp: Array<{ id: string; state: string; installed: unknown[]; used_by: string[] }>;
    plugins: Array<{ id: string; state: string; installed: unknown[] }>;
  };
}

function put(path: string, text: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

beforeAll(async () => {
  dir = tempDir();
  home = join(dir.path, ".aicoop");
  repo = join(dir.path, "repo");
  writeCompanyFiles(home);
  put(
    ".claude-plugin/marketplace.json",
    JSON.stringify({
      name: "m",
      owner: { name: "o" },
      plugins: [{ name: "review", source: "./p" }],
    }),
  );
  put("p/.claude-plugin/plugin.json", JSON.stringify({ name: "review" }));
  put("p/commands/check.md", "確かめてください\n");
  daemon = await startDaemon({
    claudeLogin: fakeClaudeLoginNear(home),
    home,
    startRun: fakeStartRun({ auto: true }).startRun,
    drivers: { vm: unusedVmDriver },
    port: 0,
    extensionRunner: runner,
  });
  owner = browser(daemon.port);
  await owner.pair(daemon.token, "オーナーのPC");
  expect((await owner.login()).status).toBe(200);
}, 30_000);

afterAll(async () => {
  await daemon?.stop();
  dir?.cleanup();
});

describe("5.3.10・D-220：拡張の道は PC のブラウザのセッションだけ", () => {
  it("拒否：CLI の Bearer トークンでは 401 で、何も入れず・何も変えない", async () => {
    for (const req of [
      { path: "/extensions" },
      { method: "POST", path: "/extensions/install", body: { kind: "mcp", id: "gh" } },
      {
        method: "POST",
        path: "/extensions/changes",
        body: { op: "register", kind: "mcp", id: "gh", entry: { npm: "mcp-gh@1.0.0" } },
      },
    ] as TestRequest[]) {
      expect((await bearer(req)).status, req.path).toBe(401);
    }
    expect(runs).toEqual([]);
    expect(existsSync(join(home, "mcp_servers.yaml"))).toBe(false);
  });
});

describe("5.3.10・D-215：手元の MCP サーバーの登録 → 入れる → 承認 → 付け外し → 消す", () => {
  it("登録しただけでは取ってこない（オーナーが「入れる」を押す前に、daemon は取ってこない）", async () => {
    const res = await change({
      op: "register",
      kind: "mcp",
      id: "gh",
      entry: {
        npm: "mcp-gh@1.0.0",
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: { secret_of: "github" } },
        services: ["github"],
      },
    });
    expect(res.status, res.text).toBe(201);
    expect(parse(read("mcp_servers.yaml")).servers.gh.npm).toBe("mcp-gh@1.0.0");
    expect(runs).toEqual([]);
    expect((await view()).mcp.find((m) => m.id === "gh")?.state).toBe("not_installed");
  });

  it("入れると承認待ち（unapproved）になり、監査ログ extension.install を書く。承認すると使える（ready）", async () => {
    const res = await owner.post("/extensions/install", { kind: "mcp", id: "gh" });
    expect(res.status, res.text).toBe(200);
    expect(res.json.approved).toBe(false);
    const sha = res.json.installed.sha256 as string;
    expect(runs.map((r) => r.file)).toEqual(["npm"]);
    expect((await view()).mcp.find((m) => m.id === "gh")?.state).toBe("unapproved");
    const audit = await bearer({ path: "/audit?limit=1000" });
    const installs = (audit.json.entries as Array<{ kind: string; subject: string }>).filter(
      (e) => e.kind === "extension.install",
    );
    expect(installs.map((e) => e.subject)).toEqual(["mcp:gh"]);

    expect((await change({ op: "approve", kind: "mcp", id: "gh", sha256: sha })).status).toBe(201);
    expect(parse(read("mcp_servers.yaml")).servers.gh.sha256).toBe(sha);
    expect((await view()).mcp.find((m) => m.id === "gh")?.state).toBe("ready");
  });

  it("拒否：入れていないハッシュは承認できない", async () => {
    const res = await owner.post("/extensions/changes", {
      op: "approve",
      kind: "mcp",
      id: "gh",
      sha256: "f".repeat(64),
    });
    expect(res.status).toBe(409);
  });

  it("入れたあとに中身が変わると changed になり、承認し直すまで使わない", async () => {
    const sha = parse(read("mcp_servers.yaml")).servers.gh.sha256 as string;
    const file = join(contentDir(home, "mcp", "gh", sha), "node_modules", "mcp-gh", "server.js");
    const before = readFileSync(file, "utf8");
    writeFileSync(file, "// 書き換えた\n");
    expect((await view()).mcp.find((m) => m.id === "gh")?.state).toBe("changed");
    writeFileSync(file, before);
    expect((await view()).mcp.find((m) => m.id === "gh")?.state).toBe("ready");
  });

  it("版を書き換えただけ（入れ直し・承認なし）では、承認した中身（sha256）を外し、使わない", async () => {
    const res = await change({
      op: "register",
      kind: "mcp",
      id: "gh",
      entry: { npm: "mcp-gh@1.0.1", services: ["github"] },
    });
    expect(res.status, res.text).toBe(201);
    expect(parse(read("mcp_servers.yaml")).servers.gh.sha256).toBeUndefined();
    expect((await view()).mcp.find((m) => m.id === "gh")?.state).not.toBe("ready");
  });

  it("役職の tools で付けると used_by に出て、使っているあいだは消せない。外せば消せ、ファイルも消える", async () => {
    const roleChange = await owner.post("/org/changes", {
      changes: [{ type: "role_update", role: "implementer", tools: ["gh.*"] }],
    });
    expect(roleChange.status, roleChange.text).toBe(201);
    await sign(roleChange.json.id as string);
    expect((await view()).mcp.find((m) => m.id === "gh")?.used_by).toEqual(["implementer"]);

    const refused = await owner.post("/extensions/changes", {
      op: "remove",
      kind: "mcp",
      id: "gh",
    });
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain("implementer");

    const off = await owner.post("/org/changes", {
      changes: [{ type: "role_update", role: "implementer", tools: [] }],
    });
    expect(off.status, off.text).toBe(201);
    await sign(off.json.id as string);
    const removed = await change({ op: "remove", kind: "mcp", id: "gh" });
    expect(removed.status, removed.text).toBe(201);
    expect(parse(read("mcp_servers.yaml")).servers.gh).toBeUndefined();
    expect(existsSync(extensionDir(home, "mcp", "gh"))).toBe(false);
  });
});

describe("5.3.7・D-218：プラグインの登録 → 入れる → 承認 → 役職の plugins", () => {
  it("登録・入れる・承認して、役職の plugins に付けられる", async () => {
    expect(
      (
        await change({
          op: "register",
          kind: "plugin",
          id: "review",
          entry: { git: GIT, commit: COMMIT },
        })
      ).status,
    ).toBe(201);
    const installed = await owner.post("/extensions/install", { kind: "plugin", id: "review" });
    expect(installed.status, installed.text).toBe(200);
    expect(installed.json.installed.components.commands).toBe(1);
    const sha = installed.json.installed.sha256 as string;
    expect(
      (await change({ op: "approve", kind: "plugin", id: "review", sha256: sha })).status,
    ).toBe(201);
    expect((await view()).plugins.find((p) => p.id === "review")?.state).toBe("ready");

    const role = await owner.post("/org/changes", {
      changes: [{ type: "role_update", role: "implementer", plugins: ["review"] }],
    });
    expect(role.status, role.text).toBe(201);
    await sign(role.json.id as string);
    expect(parse(read("roles.yaml")).roles.implementer.plugins).toEqual(["review"]);
  });

  it("拒否：http の git・短いコミットは、登録の変更として作れない（設定の検証）", async () => {
    const bad = await owner.post("/extensions/changes", {
      op: "register",
      kind: "plugin",
      id: "bad",
      entry: { git: "http://example.com/m.git", commit: "0123" },
    });
    expect(bad.status).toBe(422);
    expect(parse(read("plugins.yaml")).plugins.bad).toBeUndefined();
  });
});
