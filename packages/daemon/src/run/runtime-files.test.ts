import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { newId } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostBrowser } from "../browser/host.ts";
import { SRT_BROWSER_ENV, srtBrowserRun, vmBrowserRun } from "../browser/run.ts";
import { type AicoopPaths, aicoopPaths } from "../paths.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { managedSettings, mcpConfig } from "./managed-settings.ts";
import { GUEST_PATHS, vmMounts } from "./mounts.ts";
import {
  prepareRuntimeDir,
  prepareSrtRuntimeDir,
  removeRuntimeDir,
  removeStaleRuntimeDirs,
  writeHomeClaudeFiles,
} from "./runtime-files.ts";

let tmp: TempDir;
let paths: AicoopPaths;

beforeEach(() => {
  tmp = tempDir();
  paths = aicoopPaths(join(tmp.path, ".aicoop"));
});
afterEach(() => tmp.cleanup());

describe("5.4.4 の1・5.4.3 の1：ホームの .claude/ に CLAUDE.md と空の settings.json を書く", () => {
  it("毎回上書きする", () => {
    const home = paths.memberHome("dev-implementer");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "古い");
    writeHomeClaudeFiles(home, "# 会社の方針\n\n新しい\n");
    expect(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8")).toBe(
      "# 会社の方針\n\n新しい\n",
    );
    expect(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"))).toEqual({});
  });
});

describe("5.1.7・5.3.6・5.3.8：実行ごとのフォルダ runtime/<run_id>/", () => {
  it("etc/mcp.json（道具ゲートだけ）と managed/managed-settings.json を書く", () => {
    const runId = newId("run");
    prepareRuntimeDir(paths, runId, [], { gatewayToken: "tok-123" });
    expect(JSON.parse(readFileSync(join(paths.runEtc(runId), "mcp.json"), "utf8"))).toEqual(
      mcpConfig("tok-123"),
    );
    expect(
      JSON.parse(readFileSync(join(paths.runManaged(runId), "managed-settings.json"), "utf8")),
    ).toEqual(managedSettings());
    expect(lstatSync(paths.runSkills(runId)).isDirectory()).toBe(true);
  });

  it("役職の skills だけを ~/.aicoop/skills/ から複製する", () => {
    write(join(paths.skillsDir, "git-workflow", "SKILL.md"), "git の手順");
    write(join(paths.skillsDir, "git-workflow", "refs", "a.md"), "参考");
    write(join(paths.skillsDir, "other", "SKILL.md"), "ほかの役職の");
    const runId = newId("run");

    const result = prepareRuntimeDir(paths, runId, ["git-workflow"], { gatewayToken: "t" });

    expect(result).toEqual({ copied: ["git-workflow"], missing: [], skipped: [] });
    expect(readdirSync(paths.runSkills(runId))).toEqual(["git-workflow"]);
    expect(readFileSync(join(paths.runSkills(runId), "git-workflow", "SKILL.md"), "utf8")).toBe(
      "git の手順",
    );
    expect(existsSync(join(paths.runSkills(runId), "git-workflow", "refs", "a.md"))).toBe(true);
  });

  it("無いスキルは複製せずに知らせる。スキルの中のリンクは複製しない（ホストのファイルを箱へ持ち込まない）", (ctx) => {
    write(join(paths.skillsDir, "s", "SKILL.md"), "x");
    write(join(tmp.path, "host-secret.txt"), "ホストの秘密");
    try {
      symlinkSync(join(tmp.path, "host-secret.txt"), join(paths.skillsDir, "s", "leak.txt"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
      throw e;
    }
    const runId = newId("run");

    const result = prepareRuntimeDir(paths, runId, ["s", "missing"], { gatewayToken: "t" });

    expect(result).toEqual({ copied: ["s"], missing: ["missing"], skipped: [] });
    expect(readdirSync(join(paths.runSkills(runId), "s"))).toEqual(["SKILL.md"]);
  });

  it("5.3.6・SK-1：ハードリンク（ほかの場所にも名前のあるファイル。secrets.json など）は複製せず、知らせる", () => {
    write(join(paths.skillsDir, "s", "SKILL.md"), "x");
    write(paths.secrets, '{"version":1,"secrets":{}}');
    linkSync(paths.secrets, join(paths.skillsDir, "s", "secrets-copy.json"));
    const runId = newId("run");

    const result = prepareRuntimeDir(paths, runId, ["s"], { gatewayToken: "t" });

    expect(result.copied).toEqual(["s"]);
    expect(result.skipped).toEqual(["s/secrets-copy.json"]);
    expect(readdirSync(join(paths.runSkills(runId), "s"))).toEqual(["SKILL.md"]);
  });

  it("実行の終わりに消す", () => {
    const runId = newId("run");
    prepareRuntimeDir(paths, runId, [], { gatewayToken: "t" });
    removeRuntimeDir(paths, runId);
    expect(existsSync(paths.runDir(runId))).toBe(false);
    // 何度呼んでもよい
    removeRuntimeDir(paths, runId);
  });
});

describe("6.1・8.6：制御サーバーが落ちて残った runtime/<run_id>/ を、起動のときに消す", () => {
  it("実行のフォルダ（r_...）だけを消し、ほかのもの（daemon.json・api_token など）は触らない", () => {
    const a = newId("run");
    const b = newId("run");
    prepareRuntimeDir(paths, a, [], { gatewayToken: "t" });
    prepareRuntimeDir(paths, b, [], { gatewayToken: "t" });
    write(join(paths.runtimeDir, "daemon.json"), "{}");
    write(join(paths.runtimeDir, "api_token"), "x");
    write(join(paths.runtimeDir, "notes", "keep"), "x");

    expect(removeStaleRuntimeDirs(paths).sort()).toEqual([a, b].sort());
    expect(readdirSync(paths.runtimeDir).sort()).toEqual(["api_token", "daemon.json", "notes"]);
  });

  it("D-51：srt の箱の一時フォルダ（srt-XXXXXX）も消す。似た名前のものは触らない", () => {
    write(join(paths.runtimeDir, "srt-Ab12Cd", "tmp", "x"), "x");
    write(join(paths.runtimeDir, "srt-keep-me", "x"), "x");
    write(join(paths.runtimeDir, "srt-", "x"), "x");
    expect(removeStaleRuntimeDirs(paths)).toEqual(["srt-Ab12Cd"]);
    expect(readdirSync(paths.runtimeDir).sort()).toEqual(["srt-", "srt-keep-me"]);
  });

  it("runtime/ がなくてもよい", () => {
    expect(removeStaleRuntimeDirs(paths)).toEqual([]);
  });
});

describe("5.19・D-209：ブラウザを使う実行の mcp.json・管理設定・browser.json", () => {
  const host: HostBrowser = {
    node: "/usr/local/bin/node",
    launcher: "/home/owner/AIcoop/packages/daemon/src/browser/browser-mcp.cjs",
    mcpCli: "/home/owner/AIcoop/node_modules/.pnpm/x/node_modules/@playwright/mcp/cli.js",
    executablePath: "/home/owner/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome",
    readDirs: ["/home/owner/.cache/ms-playwright/chromium-1200/chrome-linux64"],
  };

  it("vm：mcp.json に stdio の browser を足し、管理設定の許可にそのコマンドと引数ちょうどを1つ足す", () => {
    const runId = newId("run");
    const browser = vmBrowserRun({ workDir: "/work", taskId: "t_01", etcDir: "/etc/aicoop" });
    prepareRuntimeDir(paths, runId, [], { gatewayToken: "tok-123", browser });
    const mcp = JSON.parse(readFileSync(join(paths.runEtc(runId), "mcp.json"), "utf8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["aicoop", "browser"]);
    expect(mcp.mcpServers.browser).toEqual({
      type: "stdio",
      command: "/usr/bin/node",
      args: ["/opt/aicoop/browser/browser-mcp.cjs", "--config", "/etc/aicoop/browser.json"],
    });
    const managed = JSON.parse(
      readFileSync(join(paths.runManaged(runId), "managed-settings.json"), "utf8"),
    );
    expect(managed.allowedMcpServers).toEqual([
      { serverUrl: "http://aicoop.internal/*" },
      {
        serverCommand: [
          "/usr/bin/node",
          "/opt/aicoop/browser/browser-mcp.cjs",
          "--config",
          "/etc/aicoop/browser.json",
        ],
      },
    ]);
    expect(managed.allowManagedMcpServersOnly).toBe(true);
    const config = JSON.parse(readFileSync(join(paths.runEtc(runId), "browser.json"), "utf8"));
    expect(config).toMatchObject({
      version: 1,
      proxy: null,
      ca_file: "/etc/gondolin/mitm/ca.crt",
      playwright: {
        outputDir: "/work/browser/t_01",
        webmcp: false,
        allowUnrestrictedFileAccess: false,
        browser: { isolated: true, launchOptions: { headless: true, chromiumSandbox: false } },
      },
    });
  });

  it("D-209 の1：ブラウザのない実行では、mcp.json・管理設定に browser が入らず、browser.json も書かない", () => {
    const runId = newId("run");
    prepareRuntimeDir(paths, runId, [], { gatewayToken: "tok-123" });
    const text = readFileSync(join(paths.runEtc(runId), "mcp.json"), "utf8");
    expect(text).not.toContain("browser");
    expect(
      readFileSync(join(paths.runManaged(runId), "managed-settings.json"), "utf8"),
    ).not.toContain("serverCommand");
    expect(existsSync(join(paths.runEtc(runId), "browser.json"))).toBe(false);
    const srtRun = newId("run");
    prepareSrtRuntimeDir(paths, srtRun, [], {
      gatewayPort: 45678,
      gatewayToken: "tok_123",
      homeDir: paths.memberHome("x"),
    });
    expect(readFileSync(join(paths.runEtc(srtRun), "mcp.json"), "utf8")).not.toContain("browser");
    expect(readFileSync(join(paths.runEtc(srtRun), "settings.json"), "utf8")).not.toContain(
      "serverCommand",
    );
  });

  it("srt：ホストのパスのまま、プロキシと CA の場所を env で渡し、settings.json の許可にコマンドを足す", () => {
    const runId = newId("run");
    const work = paths.groupWork("design");
    const browser = srtBrowserRun({
      host,
      workDir: work,
      taskId: "t_02",
      etcDir: paths.runEtc(runId),
    });
    const result = prepareSrtRuntimeDir(paths, runId, [], {
      gatewayPort: 45678,
      gatewayToken: "tok_123",
      homeDir: paths.memberHome("design-image"),
      browser,
    });
    const mcp = JSON.parse(readFileSync(result.mcpConfigPath, "utf8"));
    const configPath = join(paths.runEtc(runId), "browser.json");
    expect(mcp.mcpServers.browser).toEqual({
      type: "stdio",
      command: host.node,
      args: [host.launcher, "--config", configPath],
      env: SRT_BROWSER_ENV,
    });
    // Claude Code が展開する `${VAR:-}` の形（D-210 の1）
    expect(SRT_BROWSER_ENV).toEqual({
      AICOOP_BROWSER_PROXY: ["$", "{HTTPS_PROXY:-}"].join(""),
      AICOOP_BROWSER_CA: ["$", "{NODE_EXTRA_CA_CERTS:-}"].join(""),
    });
    const settings = JSON.parse(readFileSync(result.settingsPath, "utf8"));
    expect(settings.allowedMcpServers).toEqual([
      { serverUrl: "http://127.0.0.1:45678/*" },
      { serverCommand: [host.node, host.launcher, "--config", configPath] },
    ]);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    expect(config).toMatchObject({
      proxy: "env",
      ca_file: null,
      mcp_cli: host.mcpCli,
      playwright: { browser: { launchOptions: { executablePath: host.executablePath } } },
    });
    expect(config.playwright.outputDir.replaceAll("\\", "/")).toBe(
      `${work.replaceAll("\\", "/")}/browser/t_02`,
    );
    if (process.platform !== "win32") {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }
  });
});

describe("5.1.7 の4・5.4.2：srt の箱の runtime/<run_id>/etc/", () => {
  it("mcp.json（127.0.0.1:<ポート>）と settings.json を 0600 で書き、スキルはホームの .claude/skills/ へ複製する", () => {
    write(join(paths.skillsDir, "drawing", "SKILL.md"), "描き方");
    const runId = newId("run");
    const home = paths.memberHome("design-image");
    const result = prepareSrtRuntimeDir(paths, runId, ["drawing", "nothing"], {
      gatewayPort: 45678,
      gatewayToken: "tok_123",
      homeDir: home,
    });
    expect(result.mcpConfigPath).toBe(join(paths.runEtc(runId), "mcp.json"));
    expect(result.settingsPath).toBe(join(paths.runEtc(runId), "settings.json"));
    expect(JSON.parse(readFileSync(result.mcpConfigPath, "utf8"))).toEqual({
      mcpServers: {
        aicoop: {
          type: "http",
          url: "http://127.0.0.1:45678/mcp",
          headers: { Authorization: "Bearer tok_123" },
        },
      },
    });
    expect(JSON.parse(readFileSync(result.settingsPath, "utf8")).allowedMcpServers).toEqual([
      { serverUrl: "http://127.0.0.1:45678/*" },
    ]);
    expect(readFileSync(join(home, ".claude", "skills", "drawing", "SKILL.md"), "utf8")).toBe(
      "描き方",
    );
    expect(result.missing).toEqual(["nothing"]);
    // vm の箱のためのもの（管理設定・スキルのマウント元）は作らない
    expect(existsSync(paths.runManaged(runId))).toBe(false);
    expect(existsSync(paths.runSkills(runId))).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(result.mcpConfigPath).mode & 0o777).toBe(0o600);
      expect(statSync(result.settingsPath).mode & 0o777).toBe(0o600);
    }
  });
});

describe("5.1.7：箱のマウントの表", () => {
  it("作業フォルダ・ホーム・その社員の記憶（D-86）は書き込み可、設定・スキル・管理設定は読み取り専用", () => {
    const runId = newId("run");
    expect(vmMounts(paths, { runId, groupId: "dev", memberId: "dev-implementer" })).toEqual([
      { hostPath: paths.groupWork("dev"), guestPath: "/work", readOnly: false },
      { hostPath: paths.memberHome("dev-implementer"), guestPath: "/home/agent", readOnly: false },
      { hostPath: paths.memberMemory("dev-implementer"), guestPath: "/memory", readOnly: false },
      { hostPath: paths.runEtc(runId), guestPath: "/etc/aicoop", readOnly: true },
      {
        hostPath: paths.runSkills(runId),
        guestPath: "/home/agent/.claude/skills",
        readOnly: true,
      },
      { hostPath: paths.runManaged(runId), guestPath: "/etc/claude-code", readOnly: true },
    ]);
    expect(GUEST_PATHS.mcpConfig).toBe("/etc/aicoop/mcp.json");
  });
});

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}
