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
