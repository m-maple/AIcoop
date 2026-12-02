import { describe, expect, it } from "vitest";
import {
  BACKGROUND_IDS,
  BACKGROUNDS,
  backgroundName,
  defaultBackgroundFor,
  isBackgroundId,
  resolveBackground,
} from "./backgrounds.ts";

describe("5.18 の1・D-196：背景の一覧", () => {
  it("7つの背景を、ID と日本語の名前で並べる（承認アプリの public/backgrounds/<ID>.svg と同じ ID）", () => {
    expect(BACKGROUNDS).toEqual([
      { id: "office", name: "社長室" },
      { id: "dev", name: "開発室" },
      { id: "sales", name: "営業室" },
      { id: "boardroom", name: "役員室" },
      { id: "studio", name: "アトリエ" },
      { id: "library", name: "資料室" },
      { id: "lounge", name: "ラウンジ" },
    ]);
    expect(BACKGROUND_IDS).toEqual(BACKGROUNDS.map((b) => b.id));
    expect(backgroundName("studio")).toBe("アトリエ");
  });

  it("拒否：一覧にない ID・形の違う値は背景の ID ではない", () => {
    expect(isBackgroundId("office")).toBe(true);
    for (const bad of ["", "Office", "beach", "office ", "../office", null, 1, undefined, {}]) {
      expect(isBackgroundId(bad)).toBe(false);
    }
  });
});

describe("5.18 の2・D-196：既定（D-194 の2 の backgroundFor と同じ決まり）", () => {
  it("社長室・ホーム（部署なし）と部署 ceo は社長室、executives は役員室", () => {
    expect(defaultBackgroundFor(null)).toBe("office");
    expect(defaultBackgroundFor("ceo", "CEO")).toBe("office");
    expect(defaultBackgroundFor("executives", "役員室")).toBe("boardroom");
  });

  it("ID か名前に dev・開発があれば開発、sales・営業があれば営業（大文字・小文字は区別しない）", () => {
    expect(defaultBackgroundFor("dev", "開発部")).toBe("dev");
    expect(defaultBackgroundFor("web-dev", "Web チーム")).toBe("dev");
    expect(defaultBackgroundFor("product", "開発二課")).toBe("dev");
    expect(defaultBackgroundFor("sales", "営業部")).toBe("sales");
    expect(defaultBackgroundFor("field", "第一営業")).toBe("sales");
    expect(defaultBackgroundFor("inside-sales")).toBe("sales");
    expect(defaultBackgroundFor("team-a", "DEV Team")).toBe("dev");
    expect(defaultBackgroundFor("team-b", "Sales")).toBe("sales");
  });

  it("ほかの部署は ID から決まる順（studio・library・lounge）。同じ ID ならいつも同じ", () => {
    const picks = ["growth", "design", "research", "support", "pr", "legal"].map((id) =>
      defaultBackgroundFor(id, "部署"),
    );
    for (const p of picks) expect(["studio", "library", "lounge"]).toContain(p);
    expect(new Set(picks).size).toBeGreaterThan(1);
    expect(defaultBackgroundFor("growth", "グロース部")).toBe(
      defaultBackgroundFor("growth", "別の名前"),
    );
  });
});

describe("5.18 の2・D-196：効く順はオーナーの選択 → CEO の割り当て → 既定", () => {
  it("オーナーの選択があれば、CEO の割り当てがあってもオーナーの選択", () => {
    expect(
      resolveBackground({ groupId: "dev", groupName: "開発部", owner: "lounge", ceo: "library" }),
    ).toEqual({ background: "lounge", source: "owner" });
  });

  it("オーナーの選択がなければ CEO の割り当て", () => {
    expect(
      resolveBackground({ groupId: "dev", groupName: "開発部", owner: null, ceo: "library" }),
    ).toEqual({ background: "library", source: "ceo" });
  });

  it("どちらもなければ既定", () => {
    expect(
      resolveBackground({ groupId: "dev", groupName: "開発部", owner: null, ceo: null }),
    ).toEqual({ background: "dev", source: "default" });
  });

  it("拒否：一覧にない値（state.db を書き換えたものなど）は無いものとして次に進む", () => {
    expect(
      resolveBackground({ groupId: "dev", groupName: "開発部", owner: "beach", ceo: "library" }),
    ).toEqual({ background: "library", source: "ceo" });
    expect(
      resolveBackground({ groupId: "ceo", groupName: "CEO", owner: "x", ceo: "<script>" }),
    ).toEqual({ background: "office", source: "default" });
  });
});
