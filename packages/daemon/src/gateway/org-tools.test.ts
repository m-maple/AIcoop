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
