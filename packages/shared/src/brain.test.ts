import { describe, expect, it } from "vitest";
import {
  brainKey,
  brainText,
  isBrainKey,
  isClaudeModelName,
  memberBrain,
  roleBrain,
  usesClaudeQuota,
} from "./brain.ts";
import type { CompanyConfig } from "./config/company.ts";
import type { RoleConfig } from "./config/schema.ts";

const role = (over: Partial<RoleConfig> = {}): RoleConfig => ({
  name: "R",
  model: "sonnet",
  max_turns: 100,
  allow: [],
  tools: [],
  skills: [],
  plugins: [],
  can_request_humans: false,
  claude_tools: {},
  ...over,
});

const config = {
  aicoop: {
    model_endpoints: Object.assign(Object.create(null), {
      strata: { name: "Strata", url: "http://127.0.0.1:8080", format: "anthropic_messages" },
      bare: { url: "http://127.0.0.1:11434", format: "anthropic_messages" },
    }),
  },
  roles: {
    local: role({ endpoint: "strata", model: "qwen3" }),
    claude: role(),
    missing: role({ endpoint: "gone", model: "qwen3" }),
  },
  members: {
    l: { kind: "ai", name: "L", group: "g", role: "local" },
    c: { kind: "ai", name: "C", group: "g", role: "claude" },
    m: { kind: "ai", name: "M", group: "g", role: "missing" },
    h: { kind: "human", name: "H", company_id: "c_x", public_key: "k" },
  },
} as unknown as CompanyConfig;

describe("5.4.9・D-260：社員の頭", () => {
  it("役職の endpoint がなければ Claude、あれば接続先", () => {
    expect(roleBrain(config, role())).toEqual({ kind: "claude" });
    const brain = roleBrain(config, role({ endpoint: "strata" }));
    expect(brain.kind).toBe("endpoint");
    if (brain.kind === "endpoint") {
      expect(brain.id).toBe("strata");
      expect(brain.endpoint?.url).toBe("http://127.0.0.1:8080");
    }
  });

  it("登録していない接続先は endpoint が undefined（Claude には倒さない）", () => {
    const brain = roleBrain(config, role({ endpoint: "gone" }));
    expect(brain).toEqual({ kind: "endpoint", id: "gone", endpoint: undefined });
    expect(roleBrain(config, role({ endpoint: "constructor" }))).toEqual({
      kind: "endpoint",
      id: "constructor",
      endpoint: undefined,
    });
  });

  it("D-263 の3：sessions.brain の形（claude か endpoint:<ID>）。ほかは読めないものとする", () => {
    expect(brainKey({ kind: "claude" })).toBe("claude");
    expect(brainKey({ kind: "endpoint", id: "strata", endpoint: undefined })).toBe(
      "endpoint:strata",
    );
    expect(isBrainKey("claude")).toBe(true);
    expect(isBrainKey("endpoint:strata")).toBe(true);
    for (const v of ["", "Claude", "endpoint:", "endpoint:Strata", "endpoint:a b", null, 1]) {
      expect(isBrainKey(v)).toBe(false);
    }
  });

  it("D-263 の2：Claude の利用枠を使うのは、頭が Claude の社員と、分からない社員", () => {
    expect(usesClaudeQuota(config, "l")).toBe(false);
    expect(usesClaudeQuota(config, "m")).toBe(false);
    expect(usesClaudeQuota(config, "c")).toBe(true);
    expect(usesClaudeQuota(config, "h")).toBe(true);
    expect(usesClaudeQuota(config, "nobody")).toBe(true);
    expect(memberBrain(config, "nobody")).toBeNull();
  });

  it("D-200：頭を言葉で出す（接続先の名前がなければ ID）", () => {
    expect(brainText(config, role({ model: "opus" }))).toBe("Claude（opus）");
    expect(brainText(config, role({ endpoint: "strata", model: "qwen3" }))).toBe("Strata（qwen3）");
    expect(brainText(config, role({ endpoint: "bare", model: "llama" }))).toBe("bare（llama）");
  });

  it("W-005：Claude のモデルの名前に見えるもの", () => {
    for (const m of [
      "sonnet",
      "opus",
      "haiku",
      "Sonnet",
      "opus[1m]",
      "claude-sonnet-4-5",
      "default",
    ]) {
      expect(isClaudeModelName(m)).toBe(true);
    }
    for (const m of ["qwen3-coder-30b", "llama3.1:8b", "gpt-oss-20b", "sonnet-like"]) {
      expect(isClaudeModelName(m)).toBe(false);
    }
  });
});
