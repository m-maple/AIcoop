import type { ConversationDirectoryResponse } from "@aicoop/shared/api";
import { describe, expect, test } from "vitest";
import { DIRECTORY } from "../testing/fixtures.ts";
import { orgMapOf } from "./org-map.ts";

function names(lane: ReturnType<typeof orgMapOf>[number]) {
  return lane.groups.map((g) => [g.name, g.members.map((m) => m.name)]);
}

describe("5.8 の13・D-208：会社の構造の図の並び", () => {
  test("部署を箱の種類の列（vm・srt・none の順）に分け、社員をその部署に入れる（設定の順）", () => {
    const lanes = orgMapOf(DIRECTORY, new Set());
    expect(lanes.map((l) => l.id)).toEqual(["vm", "srt", "none"]);
    const [vm, srt, none] = lanes;
    expect(vm && names(vm)).toEqual([["役員室", ["開発部長AI"]]]);
    expect(srt && names(srt)).toEqual([
      ["開発部", ["実装AI", "レビューAI"]],
      ["営業部", ["調査AI"]],
    ]);
    expect(none && names(none)).toEqual([["CEO", ["CEO AI"]]]);
  });

  test("部長には担当の部署の名前、いま箱で動いている社員には作業中を付ける", () => {
    const lanes = orgMapOf(DIRECTORY, new Set(["dev-implementer"]));
    const members = lanes.flatMap((l) => l.groups.flatMap((g) => g.members));
    const byId = new Map(members.map((m) => [m.id, m]));
    expect(byId.get("mgr-dev")?.managesName).toBe("開発部");
    expect(byId.get("dev-implementer")?.working).toBe(true);
    expect(byId.get("dev-reviewer")?.working).toBe(false);
    expect(byId.get("mgr-dev")?.runnable).toBe(false);
  });

  test("CEO だけの会社：vm・srt の列は空のまま出す", () => {
    const ceoOnly: ConversationDirectoryResponse = {
      groups: DIRECTORY.groups.filter((g) => g.id === "ceo"),
      members: DIRECTORY.members.filter((m) => m.ceo),
      ceo_member_id: "ceo",
    };
    const lanes = orgMapOf(ceoOnly, new Set());
    expect(lanes.map((l) => [l.id, l.groups.length])).toEqual([
      ["vm", 0],
      ["srt", 0],
      ["none", 1],
    ]);
  });

  test("拒否側：知らない箱の種類の部署は vm・srt・none のどれにも入れず、種類の分からない箱の列に出す（D-208 の4）", () => {
    const odd = {
      ...DIRECTORY,
      groups: [
        ...DIRECTORY.groups,
        { id: "lab", name: "研究部", box: "kata", intake_member: null, room: true },
      ],
    } as unknown as ConversationDirectoryResponse;
    const lanes = orgMapOf(odd, new Set());
    expect(lanes.map((l) => l.id)).toEqual(["vm", "srt", "none", "unknown"]);
    const known = lanes.filter((l) => l.id !== "unknown").flatMap((l) => l.groups.map((g) => g.id));
    expect(known).not.toContain("lab");
    const unknown = lanes.find((l) => l.id === "unknown");
    expect(unknown?.groups.map((g) => [g.id, g.box])).toEqual([["lab", "kata"]]);
  });

  test("拒否側：部署の見つからない社員は、どの部署の枠にも入れず、種類の分からない箱の列に出す", () => {
    const stray: ConversationDirectoryResponse = {
      ...DIRECTORY,
      members: [
        ...DIRECTORY.members,
        {
          member_id: "ghost",
          name: "迷子AI",
          role_id: "implementer",
          role_name: "実装",
          group_id: "gone",
          manages: null,
          ceo: false,
          runnable: false,
          message: null,
          setup_step: null,
          permissions: [],
          config_files: [],
        },
      ],
    };
    const lanes = orgMapOf(stray, new Set());
    const inGroups = lanes.flatMap((l) => l.groups.flatMap((g) => g.members.map((m) => m.id)));
    expect(inGroups).not.toContain("ghost");
    const unknown = lanes.find((l) => l.id === "unknown");
    expect(unknown?.groups).toEqual([]);
    expect(unknown?.orphans.map((m) => m.id)).toEqual(["ghost"]);
  });
});
