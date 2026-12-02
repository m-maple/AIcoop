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

describe("D-199 の1：API の割り当て（効いている背景）→ 既定", () => {
  const assigned = [
    { group_id: "dev", background: "library" },
    { group_id: "ceo", background: "lounge" },
  ] as const;

  test("割り当てのある部署は、効いている背景（オーナーの選択か CEO の割り当て）", () => {
    expect(backgroundFor("dev", "開発部", assigned)).toBe("library");
  });

  test("ホーム・社長室（部署なし）と部署 ceo は、部署 ceo の背景", () => {
    expect(backgroundFor(null, undefined, assigned)).toBe("lounge");
    expect(backgroundFor("ceo", "CEO", assigned)).toBe("lounge");
  });

  test("割り当ての一覧にない部署・一覧がまだないときは既定", () => {
    expect(backgroundFor("sales", "営業部", assigned)).toBe("sales");
    expect(backgroundFor("dev", "開発部", undefined)).toBe("dev");
  });

  test("拒否：一覧にない背景の ID は使わずに既定（CSS のクラス名に知らない文字を入れない）", () => {
    const bad = [{ group_id: "dev", background: 'office" onload="x' }];
    expect(backgroundFor("dev", "開発部", bad)).toBe("dev");
  });

  test("会話の相手から決めるときも、割り当てを使う", () => {
    const dir = {
      groups: [{ id: "dev", name: "開発部" }],
      members: [{ member_id: "dev-implementer", group_id: "dev" }],
    };
    expect(sceneOf({ kind: "group", id: "dev" }, dir, assigned)).toBe("library");
    expect(sceneOf({ kind: "member", id: "dev-implementer" }, dir, assigned)).toBe("library");
    expect(sceneOf(null, dir, assigned)).toBe("lounge");
    expect(sceneOf(null, undefined, assigned)).toBe("lounge");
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
