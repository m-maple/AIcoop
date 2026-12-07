import { describe, expect, it } from "vitest";
import { BOX_ENV, claudeArgv, claudeExecEnv, isSafeSessionId } from "./claude-command.ts";

describe("5.4.2：claude -p の起動のしかた（vm の箱）", () => {
  it("引数は設計書のとおり（--resume なし）", () => {
    expect(
      claudeArgv({ prompt: "# 今回のタスク\n…", model: "sonnet", maxTurns: 100, resume: null }),
    ).toEqual([
      "claude",
      "-p",
      "# 今回のタスク\n…",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "sonnet",
      "--max-turns",
      "100",
      "--mcp-config",
      "/etc/aicoop/mcp.json",
      "--strict-mcp-config",
      "--dangerously-skip-permissions",
    ]);
  });

  it("D-242：役職で外した道具がなければ --disallowedTools を付けない（WebSearch も使える）", () => {
    const argv = claudeArgv({ prompt: "p", model: "sonnet", maxTurns: 1, resume: null });
    expect(argv).not.toContain("--disallowedTools");
    expect(argv).not.toContain("WebSearch");
    expect(
      claudeArgv({ prompt: "p", model: "sonnet", maxTurns: 1, resume: null, disallowedTools: [] }),
    ).not.toContain("--disallowedTools");
  });

  it("D-241：役職の claude_tools で外した道具を、--disallowedTools に並べる（--dangerously-skip-permissions の前）", () => {
    const argv = claudeArgv({
      prompt: "p",
      model: "sonnet",
      maxTurns: 1,
      resume: null,
      disallowedTools: ["WebSearch", "Bash", "Monitor", "PowerShell"],
    });
    const i = argv.indexOf("--disallowedTools");
    expect(argv.slice(i, i + 6)).toEqual([
      "--disallowedTools",
      "WebSearch",
      "Bash",
      "Monitor",
      "PowerShell",
      "--dangerously-skip-permissions",
    ]);
  });

  it("拒否：知らない道具の名前・オプションに見えるものは --disallowedTools に渡さない", () => {
    for (const name of [
      "--settings=/x",
      "",
      "Bash(rm:*)",
      "websearch",
      "mcp__aicoop__report_result",
    ]) {
      expect(
        () =>
          claudeArgv({
            prompt: "p",
            model: "sonnet",
            maxTurns: 1,
            resume: null,
            disallowedTools: [name],
          }),
        name,
      ).toThrow();
    }
  });

  it("5.4.5 の4：続きから始めるときだけ --resume <session_id> を付ける", () => {
    const argv = claudeArgv({
      prompt: "p",
      model: "opus",
      maxTurns: 5,
      resume: "0b1c2d3e-aaaa-bbbb-cccc-1234567890ab",
    });
    expect(argv.slice(-2)).toEqual(["--resume", "0b1c2d3e-aaaa-bbbb-cccc-1234567890ab"]);
  });

  it("5.4.5 の7・D-248：仕事のセッションから分けるときは --resume <元> --fork-session を付ける", () => {
    const argv = claudeArgv({
      prompt: "p",
      model: "opus",
      maxTurns: 5,
      resume: "0b1c2d3e-aaaa-bbbb-cccc-1234567890ab",
      forkSession: true,
    });
    expect(argv.slice(-3)).toEqual([
      "--resume",
      "0b1c2d3e-aaaa-bbbb-cccc-1234567890ab",
      "--fork-session",
    ]);
    // 分けないときは付けない
    expect(
      claudeArgv({ prompt: "p", model: "opus", maxTurns: 5, resume: "abc", forkSession: false }),
    ).not.toContain("--fork-session");
  });

  it("D-241・D-248：役職で外した道具と --fork-session を一緒に渡すと、--disallowedTools <道具…> と --resume <元> --fork-session の両方が残る", () => {
    const argv = claudeArgv({
      prompt: "p",
      model: "opus",
      maxTurns: 5,
      resume: "0b1c2d3e-aaaa-bbbb-cccc-1234567890ab",
      forkSession: true,
      disallowedTools: ["WebSearch", "Bash"],
    });
    const i = argv.indexOf("--disallowedTools");
    expect(argv.slice(i, i + 4)).toEqual([
      "--disallowedTools",
      "WebSearch",
      "Bash",
      "--dangerously-skip-permissions",
    ]);
    expect(argv.slice(-3)).toEqual([
      "--resume",
      "0b1c2d3e-aaaa-bbbb-cccc-1234567890ab",
      "--fork-session",
    ]);
  });

  it("拒否（D-248）：--resume のない --fork-session は作らない", () => {
    expect(() =>
      claudeArgv({ prompt: "p", model: "opus", maxTurns: 5, resume: null, forkSession: true }),
    ).toThrow(/fork/);
  });

  it("D-218 の4：役職のプラグインは --plugin-dir で1つずつ渡す（ないときは付けない）", () => {
    const argv = claudeArgv({
      prompt: "p",
      model: "sonnet",
      maxTurns: 1,
      resume: null,
      pluginDirs: ["/etc/aicoop/plugins/review", "/etc/aicoop/plugins/draft"],
    });
    const at = argv.indexOf("--plugin-dir");
    expect(argv.slice(at, at + 4)).toEqual([
      "--plugin-dir",
      "/etc/aicoop/plugins/review",
      "--plugin-dir",
      "/etc/aicoop/plugins/draft",
    ]);
    expect(claudeArgv({ prompt: "p", model: "sonnet", maxTurns: 1, resume: null })).not.toContain(
      "--plugin-dir",
    );
  });

  it("拒否：プラグインのフォルダは絶対パスだけ（オプションに見えるもの・相対パスは渡さない）", () => {
    for (const dir of ["plugins/x", "--settings=/x", "", "/etc/aicoop/plugins/../x"]) {
      expect(
        () =>
          claudeArgv({
            prompt: "p",
            model: "sonnet",
            maxTurns: 1,
            resume: null,
            pluginDirs: [dir],
          }),
        dir,
      ).toThrow();
    }
  });

  it("オプションに見えるセッションID・モデルは使わない（引数の取り違えを防ぐ）", () => {
    expect(() =>
      claudeArgv({ prompt: "p", model: "sonnet", maxTurns: 5, resume: "--settings=/x" }),
    ).toThrow();
    expect(() => claudeArgv({ prompt: "p", model: "-x", maxTurns: 5, resume: null })).toThrow();
    expect(() => claudeArgv({ prompt: "p", model: "sonnet", maxTurns: 0, resume: null })).toThrow();
  });

  it("環境変数：HOME=/home/agent と不要な通信を止める設定。Claude のトークンは環境変数で渡さない（D-78）", () => {
    expect(BOX_ENV).toEqual({
      HOME: "/home/agent",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      IS_SANDBOX: "1",
    });
    expect(claudeExecEnv()).toEqual({
      HOME: "/home/agent",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      IS_SANDBOX: "1",
    });
  });

  it("vm の箱の中の claude は root で動く。--dangerously-skip-permissions は root では断られるので、箱の中であることを IS_SANDBOX=1 で伝える（P1 の結合テストで、本物の Claude Code が起動しなかった不具合）", () => {
    expect(claudeArgv({ prompt: "p", model: "sonnet", maxTurns: 1, resume: null })).toContain(
      "--dangerously-skip-permissions",
    );
    expect(claudeExecEnv().IS_SANDBOX).toBe("1");
  });
});

describe("セッションIDの形（箱の中から来る値なので確かめる）", () => {
  it("UUID の形は使える", () => {
    expect(isSafeSessionId("0b1c2d3e-aaaa-bbbb-cccc-1234567890ab")).toBe(true);
  });
  it("- で始まるもの・空白・区切り文字・長すぎるものは使わない", () => {
    for (const bad of ["", "-x", "a b", "a/b", "a\nb", "x".repeat(129), "../x"]) {
      expect(isSafeSessionId(bad)).toBe(false);
    }
  });
});
