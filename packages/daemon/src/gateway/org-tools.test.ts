import { describe, expect, it } from "vitest";
import type { CeoToolsContext } from "./ceo-tools.ts";
import { proposeOrgChangeTool } from "./org-tools.ts";

describe("D-183：CEO の propose_org_change で、部署の「必ず部長を通す」を書ける", () => {
  const tool = proposeOrgChangeTool({} as CeoToolsContext);
  // biome-ignore lint/suspicious/noExplicitAny: 道具の入力の形（JSON Schema）を読むため
  const schema = tool.inputSchema as any;

  it("変更の項目に require_review（真偽値）があり、説明に group_create・group_update の項目として書いてある", () => {
    expect(schema.properties.changes.items.properties.require_review).toEqual({
      type: "boolean",
      description: expect.stringContaining("必ず部長を通す"),
    });
    expect(schema.properties.changes.description).toMatch(
      /group_create \{[^}]*require_review\?[^}]*\}/,
    );
    expect(tool.description).toContain("必ず部長を通す");
  });
});

describe("5.11 の7・D-237 の3：propose_org_change の答えで、効いたか承認を待つかを返す", () => {
  const base = {
    id: "o_01JABCDEFGHJKMNPQRSTVWXYZ0",
    reason: "r",
    changes: [],
    summary: { alerts: ["⚠ x"], items: [], permissions: [], warnings: [] },
    task_id: "t_x",
    run_id: null,
    conversation_id: null,
    created_at: "2026-12-08T00:00:00.000Z",
    expires_at: "2026-12-11T00:00:00.000Z",
    decided_at: null,
    decided_by: null,
    applied_paths: [],
    reverted_at: null,
    reverted_by: null,
  };
  const call = (proposal: Record<string, unknown>) => {
    const tool = proposeOrgChangeTool({
      active: () => true,
      taskId: "t_x",
      memberId: "ceo",
      runId: () => null,
      org: () => ({ propose: () => ({ ok: true, proposal }) }),
    } as unknown as CeoToolsContext);
    // biome-ignore lint/suspicious/noExplicitAny: 道具の答えを読むため
    return tool.call({ reason: "r", changes: [{ type: "fire", member: "x" }] }) as any;
  };

  it("承認なしで効いた案は status: applied・approval: none と「承認なしで効きました」を返す", () => {
    const r = call({ ...base, status: "applied", approval: "none", approval_reasons: [] });
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({
      ok: true,
      proposal_id: base.id,
      status: "applied",
      approval: "none",
      approval_reasons: [],
      alerts: ["⚠ x"],
    });
    expect(r.value.message).toContain("部署の上限の中なので、承認なしで効きました");
    expect(r.value.message).toContain("元に戻す");
  });

  it("承認を待つ案は status: pending_owner・approval: owner と理由を返し、効いたとは書かない", () => {
    const r = call({
      ...base,
      status: "pending_owner",
      approval: "owner",
      approval_reasons: ["部署「dev」の上限（ceiling）を変える"],
    });
    expect(r.value).toMatchObject({
      status: "pending_owner",
      approval: "owner",
      approval_reasons: ["部署「dev」の上限（ceiling）を変える"],
    });
    expect(r.value.message).toContain("オーナーが承認するまで、何も変わりません");
    expect(r.value.message).not.toContain("効きました");
  });

  it("書けなかった案（stale）は、何も変わっていないと返す", () => {
    const r = call({ ...base, status: "stale", approval: "none", approval_reasons: [] });
    expect(r.value.status).toBe("stale");
    expect(r.value.message).toContain("何も変わっていません");
  });

  it("道具の説明に、上限の中の案はすぐ効きうることと、答えの status で分かることを書く", () => {
    const tool = proposeOrgChangeTool({} as CeoToolsContext);
    expect(tool.description).toContain(
      "部署の上限の中の案は、オーナーの設定によっては承認なしですぐ効きます",
    );
    expect(tool.description).toContain("答えの status");
  });

  it("D-240 の8・13：道具の説明に、守られた社員が使う役職を変える案は承認を待つことと、claude_tools は上限の中であることを書く", () => {
    const tool = proposeOrgChangeTool({} as CeoToolsContext);
    expect(tool.description).toContain("CEO・部長・役員室（executives）の社員が使う役職を変える");
    expect(tool.description).toContain(
      "役職の claude_tools（Claude Code の道具の付け外し）は、上限の中として承認なしで効きます",
    );
  });
});

describe("D-296 の6：CEO の propose_org_change で、役職の max_sessions・部署の max_runs を書ける", () => {
  const tool = proposeOrgChangeTool({} as CeoToolsContext);
  // biome-ignore lint/suspicious/noExplicitAny: 道具の入力の形（JSON Schema）を読むため
  const schema = tool.inputSchema as any;

  it("変更の項目に max_sessions・max_runs（1〜8 の整数）があり、説明に role_* と group_* の項目として書いてある", () => {
    const props = schema.properties.changes.items.properties;
    for (const key of ["max_sessions", "max_runs"]) {
      expect(props[key]).toMatchObject({ type: "integer", minimum: 1, maximum: 8 });
      expect(props[key].description).toContain("1〜8");
    }
    expect(props.max_sessions.description).toContain("max_runs を超えた分は同時に動かない");
    expect(props.max_runs.description).toContain("オーナーの承認を待つ");
    const described = schema.properties.changes.description;
    expect(described).toMatch(/group_create \{[^}]*max_runs\?[^}]*\}/);
    expect(described).toMatch(/role_create \{[^}]*max_sessions\?[^}]*\}/);
  });

  it("道具の説明に、max_runs を変える案は承認を待ち、max_sessions は承認なしで効く（max_runs を超えた分は効かない）と書く", () => {
    expect(tool.description).toContain("max_runs（部署で同時に動かす数）・worktrees");
    expect(tool.description).toContain(
      "役職の max_sessions（同時に動かせるセッションの数）も承認なしで効きます",
    );
    expect(tool.description).toContain("部署の max_runs を超えた分は同時に動きません");
  });
});

describe("D-307 の3：CEO の propose_org_change で、部署の worktrees（スレッドごとの作業ツリー）を書ける", () => {
  const tool = proposeOrgChangeTool({} as CeoToolsContext);
  // biome-ignore lint/suspicious/noExplicitAny: 道具の入力の形（JSON Schema）を読むため
  const schema = tool.inputSchema as any;

  it("変更の項目に worktrees（真偽値）があり、group_* の項目として書いてあり、承認を待つと説明する", () => {
    const props = schema.properties.changes.items.properties;
    expect(props.worktrees).toMatchObject({ type: "boolean" });
    expect(props.worktrees.description).toContain("オーナーの承認を待つ");
    expect(props.worktrees.description).toContain("max_runs が2以上");
    const described = schema.properties.changes.description;
    expect(described).toMatch(/group_create \{[^}]*worktrees\?[^}]*\}/);
    expect(tool.description).toContain("worktrees（スレッドごとの作業ツリー）");
  });
});

describe("D-244：CEO の propose_org_change で、役職の claude_tools（Claude Code の道具の付け外し）を書ける", () => {
  const tool = proposeOrgChangeTool({} as CeoToolsContext);
  // biome-ignore lint/suspicious/noExplicitAny: 道具の入力の形（JSON Schema）を読むため
  const schema = tool.inputSchema as any;

  it("変更の項目に claude_tools（6つのまとまりの真偽値だけ）があり、説明に role_create・role_update の項目として書いてある", () => {
    const prop = schema.properties.changes.items.properties.claude_tools;
    expect(prop.type).toBe("object");
    expect(prop.additionalProperties).toBe(false);
    expect(Object.keys(prop.properties)).toEqual([
      "web_search",
      "web_fetch",
      "bash",
      "read",
      "edit",
      "agent",
    ]);
    for (const p of Object.values(prop.properties)) expect(p).toMatchObject({ type: "boolean" });
    expect(prop.description).toContain("false");
    expect(schema.properties.changes.description).toMatch(
      /role_create \{[^}]*claude_tools\?[^}]*\}/,
    );
  });
});
