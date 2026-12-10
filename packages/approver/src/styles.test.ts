import { describe, expect, it } from "vitest";

// 承認アプリの型は DOM だけ（node の型を入れない）。テストは node で動くので、fs をその場で読む。
// Vite の `?raw` は、テストでは CSS を空にする決まり（vitest の css）に当たって中身が読めない
const fsModule = "node:fs";
const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as {
  readFileSync: (path: string, encoding: "utf8") => string;
};
const { dirname } = import.meta as unknown as { readonly dirname: string };
const raw = readFileSync(`${dirname}/styles.css`, "utf8");

/** コメントを除いた CSS（説明の文に出てくる名前で取り違えない） */
const css = raw.replace(/\/\*[\s\S]*?\*\//g, "");

function ruleBody(selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1];
}

describe("5.8 の10の7（D-345）：画面共有越しにちらつかない見た目", () => {
  it("D-345 の1：どの面にも、後ろをぼかす backdrop-filter を使わない", () => {
    expect(css).not.toMatch(/backdrop-filter/);
  });

  it("D-345 の2：左右の列（.glass）は、絵がうっすら見えるだけの、ほぼ不透明な紙の色にする", () => {
    expect(ruleBody(".glass")).toContain("var(--glass-solid)");
  });

  it("D-345 の2：真ん中の面（.desk-main）は、薄い白の面のまま（絵が透けて見える）", () => {
    expect(ruleBody(".desk-main")).toContain("var(--sheet-page)");
  });
});
