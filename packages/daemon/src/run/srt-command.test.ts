import { describe, expect, it } from "vitest";
import { srtClaudeArgv, srtClaudeSettings, srtExecEnv } from "./srt-command.ts";

const input = {
  prompt: "絵を描く",
  model: "sonnet",
  maxTurns: 50,
  resume: null,
  mcpConfigPath: "/home/o/.aicoop/runtime/r_1/etc/mcp.json",
  settingsPath: "/home/o/.aicoop/runtime/r_1/etc/settings.json",
};

describe("5.4.2：srt の箱の起動のしかた", () => {
  it("mcp.json と settings.json はホストのパス。--dangerously-skip-permissions を付ける", () => {
    const argv = srtClaudeArgv(input);
    const at = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(argv[0]).toBe("claude");
    expect(at("-p")).toBe("絵を描く");
    expect(at("--mcp-config")).toBe(input.mcpConfigPath);
    expect(at("--settings")).toBe(input.settingsPath);
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--dangerously-skip-permissions");
    // D-242：役職で外した道具がなければ --disallowedTools を付けない（WebSearch も使える）
    expect(argv).not.toContain("--disallowedTools");
    expect(argv).not.toContain("/etc/aicoop/mcp.json");
    expect(argv).not.toContain("--resume");
    expect(srtClaudeArgv({ ...input, resume: "abc-123" }).slice(-2)).toEqual([
      "--resume",
      "abc-123",
    ]);
  });

  it("5.4.5 の7・D-248：分けるときは --resume <元> --fork-session。拒否：--resume のない --fork-session", () => {
    expect(srtClaudeArgv({ ...input, resume: "abc-123", forkSession: true }).slice(-3)).toEqual([
      "--resume",
      "abc-123",
      "--fork-session",
    ]);
    expect(srtClaudeArgv({ ...input, resume: "abc-123" })).not.toContain("--fork-session");
    expect(() => srtClaudeArgv({ ...input, resume: null, forkSession: true })).toThrow(/fork/);
  });

  it("D-241・D-248：役職で外した道具と --fork-session を一緒に渡すと、--disallowedTools <道具…> と --resume <元> --fork-session の両方が残る", () => {
    const argv = srtClaudeArgv({
      ...input,
      resume: "abc-123",
      forkSession: true,
      disallowedTools: ["WebSearch", "WebFetch"],
    });
    const i = argv.indexOf("--disallowedTools");
    expect(argv.slice(i, i + 4)).toEqual([
      "--disallowedTools",
      "WebSearch",
      "WebFetch",
      "--dangerously-skip-permissions",
    ]);
    expect(argv.slice(-3)).toEqual(["--resume", "abc-123", "--fork-session"]);
  });

  it("D-241：役職の claude_tools で外した道具を --disallowedTools に並べる", () => {
    const argv = srtClaudeArgv({ ...input, disallowedTools: ["WebSearch", "WebFetch"] });
    const i = argv.indexOf("--disallowedTools");
    expect(argv.slice(i, i + 4)).toEqual([
      "--disallowedTools",
      "WebSearch",
      "WebFetch",
      "--dangerously-skip-permissions",
    ]);
  });

  it("拒否：設定のパス・モデル・セッションIDが不正なら起動しない", () => {
    expect(() => srtClaudeArgv({ ...input, settingsPath: "--evil" })).toThrow(/パス/);
    expect(() => srtClaudeArgv({ ...input, mcpConfigPath: "" })).toThrow(/パス/);
    expect(() => srtClaudeArgv({ ...input, model: "x; rm" })).toThrow(/モデル/);
    expect(() => srtClaudeArgv({ ...input, resume: "../x" })).toThrow(/セッション/);
  });
});

describe("5.3.8 の1：srt の箱の --settings", () => {
  it("MCP は道具ゲート（127.0.0.1:<ポート>）だけ。プラグイン・フックを止め、役職で外した道具を禁止する", () => {
    expect(srtClaudeSettings(41234)).toMatchObject({
      strictKnownMarketplaces: [],
      allowedMcpServers: [{ serverUrl: "http://127.0.0.1:41234/*" }],
      allowManagedMcpServersOnly: true,
      enableAllProjectMcpServers: false,
      disableAllHooks: true,
      permissions: { deny: [] },
    });
    expect(srtClaudeSettings(41234, undefined, ["WebSearch"])).toMatchObject({
      permissions: { deny: ["WebSearch"] },
    });
    expect(() => srtClaudeSettings(0)).toThrow(/ポート/);
  });

  it("D-241・D-225：ブラウザと claude_tools を重ねると、外した道具とブラウザの禁止の両方を deny に並べ、ブラウザのコマンドを許す", () => {
    const command = ["/usr/bin/node", "/opt/aicoop/browser/browser-mcp.cjs", "--config", "/x.json"];
    const settings = srtClaudeSettings(41234, command, ["WebSearch", "Agent", "Task", "Workflow"]);
    expect(settings).toMatchObject({
      allowedMcpServers: [{ serverUrl: "http://127.0.0.1:41234/*" }, { serverCommand: command }],
      permissions: {
        deny: ["WebSearch", "Agent", "Task", "Workflow", "mcp__browser__browser_run_code_unsafe"],
      },
    });
    // 拒否：知らない道具の名前・規則の形は、ブラウザと重ねても書かない
    expect(() => srtClaudeSettings(41234, command, ["Bash(rm *)"])).toThrow(/道具の名前/);
  });

  it("環境変数：HOME は社員のホーム、IS_SANDBOX は付けない", () => {
    const env = srtExecEnv("/home/o/.aicoop/data/members/m/home");
    expect(env.HOME).toBe("/home/o/.aicoop/data/members/m/home");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/home/o/.aicoop/data/members/m/home/.claude");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(env).not.toHaveProperty("IS_SANDBOX");
  });
});
