import { describe, expect, it } from "vitest";
import {
  CLAUDE_TOKEN_MASK,
  isUnpassedAnthropicHost,
  maskClaudeTokens,
  parseClaudeAuthStatus,
} from "./claude-login.ts";

describe("D-79：素通しでない Anthropic のホストは、暗号を解く前に断る", () => {
  const passthrough = ["api.anthropic.com"];

  it("トークンの更新先（platform.claude.com）・claude.ai・claude.com・anthropic.com とその下は断る", () => {
    for (const host of [
      "platform.claude.com",
      "claude.ai",
      "claude.com",
      "anthropic.com",
      "console.anthropic.com",
      "statsig.anthropic.com",
      "x.y.claude.ai",
    ]) {
      expect(isUnpassedAnthropicHost(host, passthrough), host).toBe(true);
    }
  });

  it("大文字・末尾の点・ポートつきでも断る（拒否側に倒す）", () => {
    expect(isUnpassedAnthropicHost("Platform.Claude.COM", passthrough)).toBe(true);
    expect(isUnpassedAnthropicHost("platform.claude.com.", passthrough)).toBe(true);
    expect(isUnpassedAnthropicHost("platform.claude.com:443", passthrough)).toBe(true);
    expect(isUnpassedAnthropicHost("[claude.ai]", passthrough)).toBe(true);
  });

  it("素通しの宛先（api.anthropic.com）は断らない", () => {
    expect(isUnpassedAnthropicHost("api.anthropic.com", passthrough)).toBe(false);
    expect(isUnpassedAnthropicHost("API.anthropic.com:443", passthrough)).toBe(false);
  });

  it("素通しの宛先でなければ api.anthropic.com も断る", () => {
    expect(isUnpassedAnthropicHost("api.anthropic.com", [])).toBe(true);
  });

  it("名前が似ているだけのほかのホストは断らない（判定は資格プロキシに任せる）", () => {
    for (const host of [
      "notclaude.ai",
      "claude.ai.example.com",
      "anthropic.co",
      "api.github.com",
    ]) {
      expect(isUnpassedAnthropicHost(host, passthrough), host).toBe(false);
    }
  });
});

describe("D-77：claude auth status --json の読み方", () => {
  it("loggedIn が true で authMethod が claude.ai なら、ログインあり", () => {
    const out = JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "owner@example.com",
      orgName: "Example",
    });
    expect(parseClaudeAuthStatus(out)).toEqual({ state: "logged_in" });
  });

  it("結果に email などの個人の情報を持ち出さない", () => {
    const out = JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "owner@example.com",
    });
    expect(JSON.stringify(parseClaudeAuthStatus(out))).not.toContain("owner@example.com");
  });

  it("loggedIn が false ならログインなし", () => {
    expect(parseClaudeAuthStatus('{"loggedIn": false, "authMethod": "none"}')).toEqual({
      state: "logged_out",
    });
  });

  it("サブスクでないログイン（API キー・Console など）は済みにしない", () => {
    expect(parseClaudeAuthStatus('{"loggedIn": true, "authMethod": "api_key"}')).toEqual({
      state: "other_method",
      method: "api_key",
    });
    expect(parseClaudeAuthStatus('{"loggedIn": true}')).toEqual({
      state: "other_method",
      method: null,
    });
  });

  it("形の分からない出力は読めないものとする（拒否側）", () => {
    for (const out of [
      "",
      "Login method: Claude Max account",
      "[]",
      "null",
      '{"loggedIn":"true"}',
    ]) {
      expect(parseClaudeAuthStatus(out).state, out).toBe("unreadable");
    }
  });

  it("authMethod の知らない値は、そのまま出さず短く切る（画面に出すため）", () => {
    const status = parseClaudeAuthStatus(
      JSON.stringify({ loggedIn: true, authMethod: `x‮${"a".repeat(200)}` }),
    );
    expect(status.state).toBe("other_method");
    if (status.state !== "other_method") return;
    expect(status.method).not.toContain("‮");
    expect((status.method ?? "").length).toBeLessThanOrEqual(40);
  });
});

describe("D-79：ログの中の Claude のトークンの形の文字列を伏せる", () => {
  it("アクセストークン・更新のトークン・setup-token の形を伏せる", () => {
    const text =
      'a sk-ant-oat01-AbCdEf0123456789_-xyz b {"refreshToken":"sk-ant-ort01-ZZZZZZZZZZZZZZZZ"} c';
    const out = maskClaudeTokens(text);
    expect(out).not.toContain("AbCdEf0123456789");
    expect(out).not.toContain("ZZZZZZZZZZZZZZZZ");
    expect(out).toContain(CLAUDE_TOKEN_MASK);
    expect(out.startsWith("a ")).toBe(true);
  });

  it("API キーの形（sk-ant-api03-…）も伏せる", () => {
    expect(maskClaudeTokens("sk-ant-api03-abcdefghijklmnop")).toBe(CLAUDE_TOKEN_MASK);
  });

  it("トークンの形でないものはそのまま", () => {
    expect(maskClaudeTokens("sk-ant- と書いた説明")).toBe("sk-ant- と書いた説明");
    expect(maskClaudeTokens("ふつうの文")).toBe("ふつうの文");
  });
});
