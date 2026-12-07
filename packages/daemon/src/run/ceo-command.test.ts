import { describe, expect, it } from "vitest";
import {
  CEO_ALLOWED_TOOLS,
  CEO_DENIED_TOOLS,
  ceoClaudeArgv,
  ceoExecEnv,
  ceoMcpConfig,
  ceoSettings,
} from "./ceo-command.ts";

const input = {
  prompt: "# 今回のタスク\n目的: 週の計画",
  model: "opus",
  maxTurns: 100,
  resume: null,
  mcpConfigPath: "/home/o/.aicoop/runtime/r_1/etc/mcp.json",
  settingsPath: "/home/o/.aicoop/runtime/r_1/etc/ceo-settings.json",
};

/** 5.11 の2 で禁止する道具 */
const DESIGN_DENIED = ["Bash", "Read", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];

describe("5.11 の2：CEO の Claude Code の起動のしかた", () => {
  it("--mcp-config（実行ごとのファイル）・--strict-mcp-config・--settings・--allowedTools mcp__aicoop__* を付ける", () => {
    const argv = ceoClaudeArgv(input);
    expect(argv.slice(0, 3)).toEqual(["claude", "-p", input.prompt]);
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(after("--output-format")).toBe("stream-json");
    expect(argv).toContain("--verbose");
    expect(after("--model")).toBe("opus");
    expect(after("--max-turns")).toBe("100");
    expect(after("--mcp-config")).toBe(input.mcpConfigPath);
    expect(argv).toContain("--strict-mcp-config");
    expect(after("--settings")).toBe(input.settingsPath);
    expect(after("--allowedTools")).toBe("mcp__aicoop__*");
    expect(CEO_ALLOWED_TOOLS).toBe("mcp__aicoop__*");
  });

  it("拒否：--dangerously-skip-permissions は決して付けない（--resume のときも）", () => {
    for (const resume of [null, "sess-1"]) {
      const argv = ceoClaudeArgv({ ...input, resume });
      expect(argv.some((a) => a.includes("dangerously"))).toBe(false);
      expect(argv).not.toContain("--permission-mode");
    }
  });

  it("CE-2：--disallowedTools にも、5.11 の2 の道具（とファイルを読む道具）を並べる", () => {
    const argv = ceoClaudeArgv(input);
    const from = argv.indexOf("--disallowedTools") + 1;
    const denied = argv.slice(from);
    for (const tool of [...DESIGN_DENIED, "Glob", "Grep", "Task"]) expect(denied).toContain(tool);
  });

  it("5.4.5：セッションがあれば --resume を付ける", () => {
    const argv = ceoClaudeArgv({ ...input, resume: "sess-1" });
    expect(argv.slice(-2)).toEqual(["--resume", "sess-1"]);
  });

  it("5.4.5 の7・D-233：CEO も、分けるときは --resume <元> --fork-session。拒否：--resume のない --fork-session", () => {
    const argv = ceoClaudeArgv({ ...input, resume: "sess-1", forkSession: true });
    expect(argv.slice(-3)).toEqual(["--resume", "sess-1", "--fork-session"]);
    expect(argv.some((a) => a.includes("dangerously"))).toBe(false);
    expect(ceoClaudeArgv({ ...input, resume: "sess-1" })).not.toContain("--fork-session");
    expect(() => ceoClaudeArgv({ ...input, resume: null, forkSession: true })).toThrow(/fork/);
  });

  it("拒否：オプションに見えるモデル名・セッションID・設定のパスは渡さない", () => {
    expect(() => ceoClaudeArgv({ ...input, model: "--dangerously-skip-permissions" })).toThrow();
    expect(() => ceoClaudeArgv({ ...input, resume: "--dangerously-skip-permissions" })).toThrow();
    expect(() => ceoClaudeArgv({ ...input, settingsPath: "--settings" })).toThrow();
    expect(() => ceoClaudeArgv({ ...input, mcpConfigPath: "" })).toThrow();
    expect(() => ceoClaudeArgv({ ...input, maxTurns: 0 })).toThrow();
  });
});

describe("5.11 の2・5.3.8 の1：ceo-settings.json", () => {
  it("Bash・Read・Edit・Write・NotebookEdit・WebFetch・WebSearch を禁止し、道具ゲートの道具だけを許す", () => {
    const settings = ceoSettings(43123) as {
      permissions: { allow: string[]; deny: string[] };
    };
    for (const tool of DESIGN_DENIED) expect(settings.permissions.deny).toContain(tool);
    expect(CEO_DENIED_TOOLS).toEqual(expect.arrayContaining(DESIGN_DENIED));
    expect(settings.permissions.allow).toEqual(["mcp__aicoop__*"]);
  });

  it("管理設定と同じく、プラグイン・フック・ほかの MCP を止める。MCP はその実行の道具ゲートだけ", () => {
    expect(ceoSettings(43123)).toMatchObject({
      strictKnownMarketplaces: [],
      allowedMcpServers: [{ serverUrl: "http://127.0.0.1:43123/*" }],
      allowManagedMcpServersOnly: true,
      enableAllProjectMcpServers: false,
      disableAllHooks: true,
      env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    });
  });

  it("拒否：ポートの形が違えば作らない", () => {
    expect(() => ceoSettings(0)).toThrow();
    expect(() => ceoSettings(70000)).toThrow();
  });
});

describe("5.3.1 の4：CEO の --mcp-config は、その実行の道具ゲート（CEO 専用のポート）1つだけ", () => {
  it("127.0.0.1:<ポート>/mcp を、その実行のトークンつきで渡す", () => {
    expect(ceoMcpConfig(43123, "tok_abc-1")).toEqual({
      mcpServers: {
        aicoop: {
          type: "http",
          url: "http://127.0.0.1:43123/mcp",
          headers: { Authorization: "Bearer tok_abc-1" },
        },
      },
    });
  });

  it("拒否：トークンに JSON・ヘッダーを壊す文字があれば作らない", () => {
    expect(() => ceoMcpConfig(43123, 'a"b')).toThrow();
    expect(() => ceoMcpConfig(43123, "a\r\nX: y")).toThrow();
  });
});

describe("CE-4：CEO の環境変数", () => {
  it("HOME と Claude Code の設定の場所を CEO のホームにする。ログインのトークンは環境変数で渡さない（D-78）", () => {
    const env = ceoExecEnv("/h/.aicoop/data/members/ceo/home/");
    expect(env).toMatchObject({
      HOME: "/h/.aicoop/data/members/ceo/home/",
      CLAUDE_CONFIG_DIR: "/h/.aicoop/data/members/ceo/home/.claude",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("拒否：箱の中であるふり（IS_SANDBOX）はしない", () => {
    expect(ceoExecEnv("/h")).not.toHaveProperty("IS_SANDBOX");
  });
});
