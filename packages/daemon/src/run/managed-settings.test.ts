import { describe, expect, it } from "vitest";
import {
  browserAllowEntry,
  GATEWAY_MCP_URL,
  managedSettings,
  mcpConfig,
} from "./managed-settings.ts";
import { srtClaudeSettings } from "./srt-command.ts";

describe("5.3.8：vm の箱の Claude Code の管理設定（V-8）", () => {
  const settings = managedSettings() as Record<string, unknown>;

  it("マーケットプレイスの追加をすべて禁止する（プラグインを持ち込めない。5.3.7）", () => {
    expect(settings.strictKnownMarketplaces).toEqual([]);
  });

  it("MCP サーバーは道具ゲートだけを許す（管理設定の許可リストだけを使う）", () => {
    expect(settings.allowedMcpServers).toEqual([{ serverUrl: "http://aicoop.internal/*" }]);
    expect(settings.allowManagedMcpServersOnly).toBe(true);
    expect(settings.enableAllProjectMcpServers).toBe(false);
  });

  it("フックをすべて止める", () => {
    expect(settings.disableAllHooks).toBe(true);
  });

  it("D-219：プラグインのフックも止める（管理設定のフックだけを許す）", () => {
    expect(settings.allowManagedHooksOnly).toBe(true);
  });

  it("不要な通信（テレメトリ・エラー報告など）を止める", () => {
    expect(settings.env).toEqual({
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
    });
  });

  it("T-3：WebSearch を禁止する（Anthropic の側で動き、資格プロキシの判定を通らずに外へ文字列を出せる）", () => {
    expect(settings.permissions).toEqual({ deny: ["WebSearch"] });
  });

  it("決めたキーのほかは書かない（知らないキーで設定を緩めない）", () => {
    expect(Object.keys(settings).sort()).toEqual(
      [
        "allowManagedHooksOnly",
        "allowManagedMcpServersOnly",
        "allowedMcpServers",
        "disableAllHooks",
        "enableAllProjectMcpServers",
        "env",
        "permissions",
        "strictKnownMarketplaces",
      ].sort(),
    );
  });

  it("呼ぶたびに新しいオブジェクトを返す（書き換えても次の実行に残らない）", () => {
    const a = managedSettings() as { env: Record<string, string> };
    a.env.DISABLE_TELEMETRY = "0";
    expect((managedSettings() as { env: Record<string, string> }).env.DISABLE_TELEMETRY).toBe("1");
  });
});

describe("5.3.1 の5：--mcp-config に渡す MCP の設定は、道具ゲート1つだけ", () => {
  it("aicoop という名前の Streamable HTTP のサーバー1つ。その実行のゲートのトークンを Authorization ヘッダーで渡す", () => {
    expect(mcpConfig("tok-123")).toEqual({
      mcpServers: {
        aicoop: {
          type: "http",
          url: "http://aicoop.internal/mcp",
          headers: { Authorization: "Bearer tok-123" },
        },
      },
    });
    expect(GATEWAY_MCP_URL).toBe("http://aicoop.internal/mcp");
  });
});

describe("5.3.8・D-225 の2：ブラウザの stdio の MCP サーバーの許可", () => {
  it("許可は、そのコマンドと引数ちょうどの serverCommand を1つ足すだけ（ほかの stdio のサーバーは許さない）", () => {
    const command = ["/usr/bin/node", "/opt/aicoop/browser/browser-mcp.cjs", "--config", "/x"];
    expect(managedSettings(command).allowedMcpServers).toEqual([
      { serverUrl: "http://aicoop.internal/*" },
      { serverCommand: command },
    ]);
    expect(managedSettings(command).allowManagedMcpServersOnly).toBe(true);
  });

  it("拒否側：空・1つだけ・改行や NUL のあるコマンドは書かない", () => {
    for (const bad of [
      [],
      ["/usr/bin/node"],
      ["/usr/bin/node", ""],
      ["node", "a\nb"],
      ["n\u0000", "x"],
    ]) {
      expect(() => browserAllowEntry(bad), JSON.stringify(bad)).toThrow();
    }
    expect(browserAllowEntry(undefined)).toEqual([]);
  });

  it("D-225 の3：ブラウザを使う実行では、browser_run_code_unsafe を permissions.deny でも禁じる（vm・srt とも）", () => {
    const command = ["/usr/bin/node", "/opt/aicoop/browser/browser-mcp.cjs", "--config", "/x"];
    const deny = ["WebSearch", "mcp__browser__browser_run_code_unsafe"];
    expect(managedSettings(command).permissions).toEqual({ deny });
    expect(srtClaudeSettings(41234, command).permissions).toEqual({ deny });
    // ブラウザのない実行は今までどおり
    expect(managedSettings().permissions).toEqual({ deny: ["WebSearch"] });
    expect(srtClaudeSettings(41234).permissions).toEqual({ deny: ["WebSearch"] });
  });
});
