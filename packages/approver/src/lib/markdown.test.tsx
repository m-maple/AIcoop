import { render } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { Markdown } from "./markdown.tsx";

function show(text: string) {
  return render(<Markdown text={text} />).container;
}

describe("5.8 の11の1・D-101：社員の返事の Markdown の一部", () => {
  test("段落・改行・見出し・箇条書き・番号つき・引用・コード・太字・斜体・インラインのコード", () => {
    const el = show(
      [
        "# 見出し",
        "",
        "1行目",
        "2行目は **太字** と *斜体* と `code`",
        "",
        "- りんご",
        "- みかん",
        "",
        "3. 三",
        "4. 四",
        "",
        "> 引用",
        "",
        "```ts",
        "const a = 1 < 2;",
        "```",
      ].join("\n"),
    );
    expect(el.querySelector(".md-heading")?.textContent).toBe("見出し");
    expect(el.querySelectorAll("br")).toHaveLength(1);
    expect(el.querySelector("p:not(.md-heading) strong")?.textContent).toBe("太字");
    expect(el.querySelector("em")?.textContent).toBe("斜体");
    expect(el.querySelector("p code")?.textContent).toBe("code");
    expect([...el.querySelectorAll("ul li")].map((li) => li.textContent)).toEqual([
      "りんご",
      "みかん",
    ]);
    const ol = el.querySelector("ol");
    expect(ol?.getAttribute("start")).toBe("3");
    expect(ol?.querySelectorAll("li")).toHaveLength(2);
    expect(el.querySelector("blockquote")?.textContent).toBe("引用");
    expect(el.querySelector("pre code")?.textContent).toBe("const a = 1 < 2;");
  });

  test("http・https のリンクは新しいタブで開き、行き先の URL を見せる", () => {
    const el = show("[設計書](https://example.com/docs) と https://example.org/a を見て");
    const links = [...el.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://example.com/docs",
      "https://example.org/a",
    ]);
    for (const a of links) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    }
    expect(el.textContent).toContain("（https://example.com/docs）");
  });

  test("拒否：HTML は要素にならず、文字のまま出る", () => {
    const el = show('<script>alert(1)</script>\n<img src=x onerror="alert(2)">\n<b>太</b>');
    expect(el.querySelector("script")).toBeNull();
    expect(el.querySelector("img")).toBeNull();
    expect(el.querySelector("b")).toBeNull();
    expect(el.textContent).toContain("<script>alert(1)</script>");
    expect(el.textContent).toContain('<img src=x onerror="alert(2)">');
  });

  test("拒否：画像の Markdown は画像にしない。javascript: などのリンクはリンクにしない", () => {
    const el = show(
      "![追跡](https://evil.example/p.png)\n[押して](javascript:alert(1))\n[ファイル](file:///etc/passwd)\n[データ](data:text/html,x)",
    );
    expect(el.querySelector("img")).toBeNull();
    expect(el.querySelectorAll("a")).toHaveLength(0);
    expect(el.textContent).toContain("![追跡](https://evil.example/p.png)");
    expect(el.textContent).toContain("[押して](javascript:alert(1))");
  });

  test("拒否：見えない文字・向きを変える文字は印にする", () => {
    const el = show("請求書‮fdp.exe");
    expect(el.querySelector(".invisible-mark")?.textContent).toContain("U+202E");
  });

  test("閉じていないコードのかたまり・記号だけの行でも落ちない", () => {
    const el = show("```\nまだ閉じていない\n**\n* \n");
    expect(el.querySelector("pre code")?.textContent).toContain("まだ閉じていない");
  });
});
