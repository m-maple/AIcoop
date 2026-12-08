/**
 * 5.19（D-225・D-228・D-229）：役職の tools に browser がある社員の実行だけに、箱の中のブラウザを渡す。
 * 偽の箱で、MCP の設定・管理設定（許可）・マウント・プロンプト・ダウンロードの置き場所を確かめる。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { IMAGE_METADATA_FILE, imageDir } from "@aicoop/box-gondolin";
import { afterEach, describe, expect, it } from "vitest";
import type { HostBrowser, HostBrowserResult } from "../browser/host.ts";
import { getTask, type Task } from "../db/tasks.ts";
import { DEFAULT_GROUPS, DEFAULT_MEMBERS, DEFAULT_ROLES } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { createTestRunEnv, type TestRunEnv } from "../testing/run-env.ts";
import { createStartRun } from "./execute.ts";

const startRun = createStartRun({ stopWaitMs: 2000 });

/** 調べもの部（srt）と開発部（vm）に、ブラウザを使う社員と使わない社員 */
const FILES = {
  groups: {
    ...DEFAULT_GROUPS,
    research: {
      name: "調査部",
      box: "srt",
      ceiling: [{ op: "web.read" }, { op: "web.send" }],
    },
    lab: { name: "実験室", box: "vm", ceiling: [{ op: "web.read" }] },
  },
  roles: {
    ...DEFAULT_ROLES,
    browsing: {
      name: "ブラウザ担当",
      allow: [
        { op: "web.read" },
        { op: "web.send", mode: "hold", params: { host: ["forms.example.com"] } },
      ],
      tools: ["browser"],
    },
    reading: { name: "読む担当", allow: [{ op: "web.read" }] },
  },
  members: {
    ...DEFAULT_MEMBERS,
    "research-browser": { name: "ブラウザAI", group: "research", role: "browsing" },
    "research-reader": { name: "読むAI", group: "research", role: "reading" },
    "lab-browser": { name: "実験AI", group: "lab", role: "browsing" },
  },
};

const HOST: HostBrowser = {
  node: "/usr/local/bin/node",
  launcher: "/opt/aicoop-src/packages/daemon/src/browser/browser-mcp.cjs",
  mcpCli: "/opt/aicoop-src/node_modules/.pnpm/m/node_modules/@playwright/mcp/cli.js",
  executablePath: "/srv/pw/chromium-1200/chrome-linux64/chrome",
  readDirs: [
    "/srv/pw/chromium-1200/chrome-linux64",
    "/opt/aicoop-src/node_modules/.pnpm/m/node_modules",
  ],
};

let t: TestRunEnv;
let srt: FakeBoxDriver;
function setup(browserHost: () => HostBrowserResult = () => ({ ok: true, browser: HOST })) {
  t = createTestRunEnv({ files: FILES });
  srt = new FakeBoxDriver(undefined, "srt");
  t.env = { ...t.env, drivers: { vm: t.driver, srt }, browserHost };
}
afterEach(() => t.cleanup());

interface Seen {
  mcp: { mcpServers: Record<string, unknown> };
  settings: { allowedMcpServers: unknown[] } | null;
  claudeMd: string;
}

const reporting: FakeClaude = async (claude) => {
  claude.emit(fakeEvents.init("sess"));
  await claude.reportResult("調べました");
  claude.emit(fakeEvents.result());
  return 0;
};

async function run(
  driver: FakeBoxDriver,
  memberId: string,
): Promise<{ seen: Seen; task: Task; runId: string }> {
  let seen: Seen | null = null;
  driver.claude = async (claude) => {
    const at = (flag: string) => claude.cmd[claude.cmd.indexOf(flag) + 1] as string;
    const vm = driver.kind === "vm";
    const host = (p: string) => (vm ? driver.lastBox.hostPath(p) : p);
    seen = {
      mcp: JSON.parse(readFileSync(host(at("--mcp-config")), "utf8")),
      settings: vm
        ? JSON.parse(readFileSync(host("/etc/claude-code/managed-settings.json"), "utf8"))
        : JSON.parse(readFileSync(at("--settings"), "utf8")),
      claudeMd: readFileSync(join(t.paths.memberHome(memberId), ".claude", "CLAUDE.md"), "utf8"),
    };
    return reporting(claude);
  };
  const queued = t.queueTask({ memberId, purpose: "フォームを調べる" });
  const outcome = await startRun(t.env, { taskId: queued.id, config: t.config }).done;
  const task = getTask(t.db, queued.id) as Task;
  expect([outcome.status, task.error]).toEqual(["done", null]);
  if (seen === null) throw new Error("claude が動かなかった");
  return { seen, task, runId: outcome.runId as string };
}

describe("5.19・D-225：srt の箱のブラウザ", () => {
  it("browser の役職の社員は、mcp.json に browser（stdio）があり、許可はそのコマンドちょうど", async () => {
    setup();
    const { seen, task, runId } = await run(srt, "research-browser");
    const configPath = join(t.paths.runEtc(runId), "browser.json");
    const command = [HOST.node, HOST.launcher, "--config", configPath];
    expect(seen.mcp.mcpServers.browser).toMatchObject({
      type: "stdio",
      command: HOST.node,
      args: command.slice(1),
    });
    expect(seen.settings?.allowedMcpServers).toContainEqual({ serverCommand: command });
    // D-229 の2：Chromium・Playwright MCP のフォルダは、読めるだけのマウント
    const spec = srt.lastBox.spec;
    for (const dir of HOST.readDirs) {
      expect(spec.mounts).toContainEqual({ hostPath: dir, guestPath: dir, readOnly: true });
    }
    // D-228：ダウンロードの置き場所（作業フォルダの browser/<task_id>/）を作る
    const out = join(t.paths.groupWork("research"), "browser", task.id);
    expect(existsSync(out)).toBe(true);
    expect(seen.claudeMd).toContain("## ブラウザ");
    expect(seen.claudeMd).toContain("mcp__browser__browser_navigate");
    expect(seen.claudeMd).toContain("`web.send`");
    // 5.2.3 の3：送り先のホストの制限もプロンプトに出る
    expect(seen.claudeMd).toContain("`forms.example.com`");
  });

  it("拒否側：browser のない役職の社員には、mcp.json・許可・マウント・プロンプトのどれにもブラウザが入らない", async () => {
    setup();
    const { seen } = await run(srt, "research-reader");
    expect(Object.keys(seen.mcp.mcpServers)).toEqual(["aicoop"]);
    expect(JSON.stringify(seen.settings)).not.toContain("serverCommand");
    for (const dir of HOST.readDirs) {
      expect(srt.lastBox.spec.mounts.map((m) => m.hostPath)).not.toContain(dir);
    }
    expect(seen.claudeMd).not.toContain("## ブラウザ");
    expect(seen.claudeMd).not.toContain("mcp__browser__");
  });

  it("拒否側：D-228：作業フォルダの browser がリンク（箱の中の者が置いたもの）なら、リンクの先に作らず、ブラウザを渡さない", async (ctx) => {
    setup();
    const outside = join(t.paths.home, "..", "outside-of-work");
    mkdirSync(outside, { recursive: true });
    const work = t.paths.groupWork("research");
    mkdirSync(work, { recursive: true });
    try {
      symlinkSync(
        outside,
        join(work, "browser"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
      throw e;
    }
    const { seen } = await run(srt, "research-browser");
    expect(readdirSync(outside)).toEqual([]);
    expect(lstatSync(join(work, "browser")).isSymbolicLink()).toBe(true);
    expect(Object.keys(seen.mcp.mcpServers)).toEqual(["aicoop"]);
    expect(JSON.stringify(seen.settings)).not.toContain("serverCommand");
    expect(seen.claudeMd).toContain("使えません");
    expect(seen.claudeMd).not.toContain("mcp__browser__");
  });

  it("D-293 の2：同じ部署のほかの実行が動いているときは、browser/<task_id> をホストで作らない（ブラウザは渡し、箱の中で作る）", async () => {
    setup();
    t.env = { ...t.env, concurrentRuns: () => ({ sameGroup: 1, sameMember: 0 }) };
    const { seen, task } = await run(srt, "research-browser");
    expect(existsSync(join(t.paths.groupWork("research"), "browser", task.id))).toBe(false);
    expect(seen.mcp.mcpServers.browser).toBeDefined();
    expect(seen.claudeMd).toContain("mcp__browser__browser_navigate");
  });

  it("D-293 の6 の拒否側：ほかに動いている実行の数を渡されないときも、ホストでは作らない", async () => {
    setup();
    const { concurrentRuns: _, ...env } = t.env;
    t.env = env;
    const { task } = await run(srt, "research-browser");
    expect(existsSync(join(t.paths.groupWork("research"), "browser", task.id))).toBe(false);
  });

  it("D-229 の2：ホストに Chromium がなければ、ブラウザを渡さずに、使えない理由をプロンプトに書く", async () => {
    setup(() => ({
      ok: false,
      reason: "この PC（制御サーバーが動く場所）に Chromium が見つからない",
    }));
    const { seen } = await run(srt, "research-browser");
    expect(Object.keys(seen.mcp.mcpServers)).toEqual(["aicoop"]);
    expect(JSON.stringify(seen.settings)).not.toContain("serverCommand");
    expect(seen.claudeMd).toContain("Chromium が見つからない");
    expect(seen.claudeMd).toContain("使えません");
    expect(seen.claudeMd).not.toContain("mcp__browser__");
  });
});

describe("5.19・D-229 の1：vm の箱のブラウザ", () => {
  function writeImage(browser: boolean) {
    const dir = imageDir(t.paths.home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, IMAGE_METADATA_FILE),
      JSON.stringify({ claudeCodeVersion: "2.1.3", packages: [], ...(browser && { browser }) }),
    );
  }

  it("イメージにブラウザがあれば、箱の中のパスの browser と、管理設定の許可を足す", async () => {
    setup();
    writeImage(true);
    const { seen, task } = await run(t.driver, "lab-browser");
    const command = [
      "/usr/bin/node",
      "/opt/aicoop/browser/browser-mcp.cjs",
      "--config",
      "/etc/aicoop/browser.json",
    ];
    expect(seen.mcp.mcpServers.browser).toEqual({
      type: "stdio",
      command: command[0],
      args: command.slice(1),
    });
    expect(seen.settings?.allowedMcpServers).toEqual([
      { serverUrl: "http://aicoop.internal/*" },
      { serverCommand: command },
    ]);
    expect(seen.claudeMd).toContain(`/work/browser/${task.id}/`);
    expect(existsSync(join(t.paths.groupWork("lab"), "browser", task.id))).toBe(true);
  });

  it("D-229 の1：前の版のイメージ（browser のないもの）では、ブラウザを渡さず、作り直しを知らせる", async () => {
    setup();
    writeImage(false);
    const { seen } = await run(t.driver, "lab-browser");
    expect(Object.keys(seen.mcp.mcpServers)).toEqual(["aicoop"]);
    expect(JSON.stringify(seen.settings)).not.toContain("serverCommand");
    expect(seen.claudeMd).toContain("aicoop image build");
  });
});
