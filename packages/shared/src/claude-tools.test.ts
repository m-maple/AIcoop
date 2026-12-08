import { describe, expect, it } from "vitest";
import {
  CEO_CLAUDE_TOOL_GROUPS,
  CLAUDE_TOOL_GROUPS,
  CLAUDE_TOOL_NAMES,
  ceoAllowedClaudeTools,
  ceoDeniedClaudeTools,
  claudeToolsForBrain,
  disabledClaudeToolGroups,
  disabledClaudeToolNames,
  isClaudeToolGroupEnabled,
  normalizeClaudeTools,
  readWithoutEditConflict,
} from "./claude-tools.ts";

describe("D-261 の4：頭が接続先のモデルの役職は、Web 検索をいつも外す", () => {
  it("役職の設定で使えるにしていても、接続先なら WebSearch を外す（ほかのまとまりはそのまま）", () => {
    for (const config of [{}, { web_search: true }, { bash: false }]) {
      const local = claudeToolsForBrain(config, "endpoint");
      expect(disabledClaudeToolNames(local)).toContain("WebSearch");
      expect(isClaudeToolGroupEnabled(local, "bash")).toBe(
        isClaudeToolGroupEnabled(config, "bash"),
      );
    }
  });

  it("頭が Claude なら、役職の設定のまま（既定は Web 検索を使える。D-242）", () => {
    expect(disabledClaudeToolNames(claudeToolsForBrain({}, "claude"))).toEqual([]);
    expect(claudeToolsForBrain({ web_search: false }, "claude")).toEqual({ web_search: false });
  });
});

describe("D-241：Claude Code の組み込みの道具のまとまり", () => {
  it("まとまりは web_search・web_fetch・bash・read・edit・agent の6つ", () => {
    expect([...CLAUDE_TOOL_GROUPS]).toEqual([
      "web_search",
      "web_fetch",
      "bash",
      "read",
      "edit",
      "agent",
    ]);
  });

  it("まとまりが指す道具の名前は、公式の道具の一覧の名前（前の版の名前も含める）", () => {
    expect(CLAUDE_TOOL_NAMES).toEqual({
      web_search: ["WebSearch"],
      web_fetch: ["WebFetch"],
      bash: ["Bash", "Monitor", "PowerShell"],
      read: ["Read", "Glob", "Grep", "LSP", "LS", "NotebookRead"],
      edit: ["Edit", "Write", "NotebookEdit", "MultiEdit"],
      agent: ["Agent", "Task", "Workflow"],
    });
  });

  it("同じ道具の名前が2つのまとまりに入っていない", () => {
    const names = Object.values(CLAUDE_TOOL_NAMES).flat();
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("D-241：外す道具（--disallowedTools と permissions.deny に並べるもの）", () => {
  it("claude_tools を書かなければ、何も外さない（WebSearch も使える。D-242）", () => {
    expect(disabledClaudeToolNames({})).toEqual([]);
    expect(disabledClaudeToolGroups({})).toEqual([]);
    for (const g of CLAUDE_TOOL_GROUPS) expect(isClaudeToolGroupEnabled({}, g)).toBe(true);
  });

  it("true と書いたまとまりは外さない", () => {
    expect(disabledClaudeToolNames({ web_search: true, bash: true })).toEqual([]);
  });

  it("web_search: false で外れるのは WebSearch だけ", () => {
    expect(disabledClaudeToolNames({ web_search: false })).toEqual(["WebSearch"]);
    expect(isClaudeToolGroupEnabled({ web_search: false }, "web_search")).toBe(false);
  });

  it("bash: false は、コマンドを動かす道具（Monitor・PowerShell）もまとめて外す", () => {
    expect(disabledClaudeToolNames({ bash: false })).toEqual(["Bash", "Monitor", "PowerShell"]);
  });

  it("read: false は、ファイルを探す道具（Glob・Grep・LSP）もまとめて外す", () => {
    expect(disabledClaudeToolNames({ read: false })).toEqual([
      "Read",
      "Glob",
      "Grep",
      "LSP",
      "LS",
      "NotebookRead",
    ]);
  });

  it("いくつ外しても、並びはまとまりの順（書いた順によらない）", () => {
    expect(disabledClaudeToolGroups({ agent: false, web_search: false, edit: false })).toEqual([
      "web_search",
      "edit",
      "agent",
    ]);
    expect(disabledClaudeToolNames({ agent: false, web_fetch: false })).toEqual([
      "WebFetch",
      "Agent",
      "Task",
      "Workflow",
    ]);
  });
});

describe("D-243：CEO の Claude Code の道具", () => {
  it("CEO が付け外しできるのは web_search だけ", () => {
    expect([...CEO_CLAUDE_TOOL_GROUPS]).toEqual(["web_search"]);
  });

  it("web_search がオン（既定）なら、WebSearch を許し、ほかのまとまりの道具はすべて禁止する（WebFetch を含む）", () => {
    expect(ceoAllowedClaudeTools({})).toEqual(["WebSearch"]);
    const denied = ceoDeniedClaudeTools({});
    expect(denied).not.toContain("WebSearch");
    for (const group of ["web_fetch", "bash", "read", "edit", "agent"] as const) {
      for (const name of CLAUDE_TOOL_NAMES[group]) expect(denied).toContain(name);
    }
  });

  it("web_search: false なら、WebSearch も禁止し、何も許さない", () => {
    expect(ceoAllowedClaudeTools({ web_search: false })).toEqual([]);
    expect(ceoDeniedClaudeTools({ web_search: false })).toContain("WebSearch");
  });

  it("CEO に bash・read・edit・agent・web_fetch を true と書いても、禁止のまま（設定の検証でも E-013）", () => {
    const on = { bash: true, read: true, edit: true, agent: true, web_fetch: true };
    expect(ceoAllowedClaudeTools(on)).toEqual(["WebSearch"]);
    const denied = ceoDeniedClaudeTools(on);
    for (const name of [
      "Bash",
      "Monitor",
      "Read",
      "Grep",
      "Glob",
      "Edit",
      "Write",
      "Agent",
      "Task",
      "WebFetch",
    ]) {
      expect(denied).toContain(name);
    }
  });
});

describe("D-241・D-244：claude_tools の正規化（意味の変わらない true を落とす）", () => {
  it("true の項目を落とし、false だけをまとまりの順に並べる", () => {
    expect(normalizeClaudeTools({})).toEqual({});
    expect(normalizeClaudeTools({ web_search: true, bash: true })).toEqual({});
    const out = normalizeClaudeTools({ agent: false, web_search: true, bash: false });
    expect(out).toEqual({ bash: false, agent: false });
    expect(Object.keys(out)).toEqual(["bash", "agent"]);
  });

  it("拒否：役職 ceo では、web_search のほかのまとまりは true でも落とさない（設定の検証で E-013 にする。D-243）", () => {
    expect(normalizeClaudeTools({ web_search: true, bash: true }, { ceo: true })).toEqual({
      bash: true,
    });
    expect(normalizeClaudeTools({ web_search: false, read: false }, { ceo: true })).toEqual({
      web_search: false,
      read: false,
    });
  });
});

describe("D-241 の6：read を外すと edit も実質止まる", () => {
  it("read が false で、edit が false でない（書いていないか true）ときだけ、食い違いとみなす", () => {
    expect(readWithoutEditConflict({ read: false })).toBe(true);
    expect(readWithoutEditConflict({ read: false, edit: true })).toBe(true);
    expect(readWithoutEditConflict({ read: false, edit: false })).toBe(false);
    expect(readWithoutEditConflict({ edit: false })).toBe(false);
    expect(readWithoutEditConflict({})).toBe(false);
  });
});
