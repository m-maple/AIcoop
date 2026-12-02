import { describe, expect, test } from "vitest";
import { BACKGROUNDS, backgroundFor, sceneOf } from "./scene.ts";

describe("D-194：背景の絵の既定の割り当て（backgroundFor）", () => {
  test("社長室・ホーム（部署がない）と、部署 ceo は社長室の絵", () => {
    expect(backgroundFor(null)).toBe("office");
    expect(backgroundFor("ceo", "CEO")).toBe("office");
  });

  test("役員室（executives）は役員室の絵", () => {
    expect(backgroundFor("executives", "役員室")).toBe("boardroom");
  });

  test("ID か名前に dev・開発があれば開発、sales・営業があれば営業の絵", () => {
    expect(backgroundFor("dev", "開発部")).toBe("dev");
    expect(backgroundFor("web-dev", "Web チーム")).toBe("dev");
    expect(backgroundFor("product", "開発二課")).toBe("dev");
    expect(backgroundFor("sales", "営業部")).toBe("sales");
    expect(backgroundFor("field", "第一営業")).toBe("sales");
    expect(backgroundFor("inside-sales")).toBe("sales");
  });

  test("ほかの部署は、ID から決まる順（studio・library・lounge）。同じ ID ならいつも同じ絵", () => {
    const picks = ["growth", "design", "research", "support", "pr", "legal"].map((id) =>
      backgroundFor(id, "部署"),
    );
    for (const p of picks) expect(["studio", "library", "lounge"]).toContain(p);
    // 3つの絵のどれにも散らばる（1つに寄らない）
    expect(new Set(picks).size).toBeGreaterThan(1);
    expect(backgroundFor("growth", "グロース部")).toBe(backgroundFor("growth", "別の名前"));
  });

  test("名前の大文字・小文字は区別しない（DEV・Sales）", () => {
    expect(backgroundFor("team-a", "DEV Team")).toBe("dev");
    expect(backgroundFor("team-b", "Sales")).toBe("sales");
  });

  test("絵は7つで、どれも public/backgrounds/<ID>.svg に置く", () => {
    expect([...BACKGROUNDS].sort()).toEqual(
      ["boardroom", "dev", "library", "lounge", "office", "sales", "studio"].sort(),
    );
  });
});

describe("D-194：会話の相手から部屋の絵を決める（sceneOf）", () => {
  const groups = [
    { id: "ceo", name: "CEO" },
    { id: "executives", name: "役員室" },
    { id: "dev", name: "開発部" },
    { id: "sales", name: "営業部" },
  ];
  const members = [
    { member_id: "ceo", group_id: "ceo" },
    { member_id: "mgr-dev", group_id: "executives" },
    { member_id: "dev-implementer", group_id: "dev" },
  ];

  test("会話でない画面（相手なし）は社長室の絵", () => {
    expect(sceneOf(null, { groups, members })).toBe("office");
  });

  test("部署の部屋はその部署の絵、1対1は相手の社員の部署の絵（CEO は社長室、部長は役員室）", () => {
    expect(sceneOf({ kind: "group", id: "sales" }, { groups, members })).toBe("sales");
    expect(sceneOf({ kind: "member", id: "dev-implementer" }, { groups, members })).toBe("dev");
    expect(sceneOf({ kind: "member", id: "ceo" }, { groups, members })).toBe("office");
    expect(sceneOf({ kind: "member", id: "mgr-dev" }, { groups, members })).toBe("boardroom");
  });

  test("相手の一覧がまだない・知らない相手は社長室の絵", () => {
    expect(sceneOf({ kind: "member", id: "dev-implementer" }, undefined)).toBe("office");
    expect(sceneOf({ kind: "member", id: "nobody" }, { groups, members })).toBe("office");
  });
});
