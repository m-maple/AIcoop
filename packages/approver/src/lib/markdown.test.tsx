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

describe("5.8 の11の1・D-209：GFM（表・入れ子・取り消し線・チェックリスト・注）", () => {
  test("表を表として出す。見出しの行・セルの寄せ・セルの中の太字とコード", () => {
    const el = show(
      ["| 項目 | 時間 |", "|:---|---:|", "| **中央値** | `4分` |", "| 平均 | 8分 |"].join("\n"),
    );
    const table = el.querySelector(".md-table > table");
    expect(table).not.toBeNull();
    expect([...el.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
      "項目",
      "時間",
    ]);
    expect([...el.querySelectorAll("tbody td")].map((td) => td.textContent)).toEqual([
      "中央値",
      "4分",
      "平均",
      "8分",
    ]);
    expect(el.querySelector("tbody td strong")?.textContent).toBe("中央値");
    expect(el.querySelector("tbody td code")?.textContent).toBe("4分");
    const [left, right] = [...el.querySelectorAll("thead th")] as HTMLElement[];
    expect(left?.style.textAlign).toBe("left");
    expect(right?.style.textAlign).toBe("right");
    // 寄せのほかに style は写さない
    expect(el.querySelectorAll("[style]:not(th):not(td)")).toHaveLength(0);
  });

  test("入れ子の箇条書き・取り消し線（~~ だけ。~ 1つでは消さない）・チェックリスト（押せない）", () => {
    const el = show(
      ["- 親", "  - 子", "- [x] 済み", "- [ ] まだ", "", "~~古い~~ と 10~20 と 30~40"].join("\n"),
    );
    expect(el.querySelector("ul ul li")?.textContent).toBe("子");
    expect([...el.querySelectorAll("del")].map((d) => d.textContent)).toEqual(["古い"]);
    expect(el.textContent).toContain("10~20 と 30~40");
    const boxes = [...el.querySelectorAll("input")] as HTMLInputElement[];
    expect(boxes.map((b) => [b.type, b.checked, b.disabled])).toEqual([
      ["checkbox", true, true],
      ["checkbox", false, true],
    ]);
  });

  test("www. の自動リンクは http のリンクにする。メールアドレスはリンクにせず、そのまま出す", () => {
    const el = show("www.example.com と a@example.com");
    const links = [...el.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["http://www.example.com"]);
    expect(el.textContent).toContain("と a@example.com");
    expect(el.textContent).not.toContain("mailto:");
  });

  test("拒否：表のセルの中でも、HTML・画像・javascript: のリンクは要素にならず文字のまま", () => {
    const el = show(
      [
        "| a | b |",
        "|---|---|",
        "| <img src=x onerror=alert(1)> | ![t](https://evil.example/p.png) |",
        "| [押して](javascript:alert(1)) | <script>x</script> |",
      ].join("\n"),
    );
    expect(el.querySelector("table")).not.toBeNull();
    expect(el.querySelector("img")).toBeNull();
    expect(el.querySelector("script")).toBeNull();
    expect(el.querySelectorAll("a")).toHaveLength(0);
    const cells = [...el.querySelectorAll("tbody td")].map((td) => td.textContent);
    expect(cells).toEqual([
      "<img src=x onerror=alert(1)>",
      "![t](https://evil.example/p.png)",
      "[押して](javascript:alert(1))",
      "<script>x</script>",
    ]);
  });

  test("拒否：注は番号と「注」の一覧だけにし、ページの中へのリンク・id・戻る印を作らない", () => {
    const el = show("本文です[^1]\n\n[^1]: 注の中身");
    expect(el.querySelectorAll("a")).toHaveLength(0);
    expect(el.querySelectorAll("[id]")).toHaveLength(0);
    expect(el.querySelector("sup")?.textContent).toBe("1");
    expect(el.textContent).toContain("注の中身");
    expect(el.querySelector(".md-heading")?.textContent).toBe("注");
    expect(el.textContent).not.toContain("Footnotes");
    expect(el.textContent).not.toContain("↩");
  });

  test("拒否：見えない文字の印は、表のセル・リンク・コード・HTML の文字の中でも付く", () => {
    const rlo = "‮";
    const el = show(
      [
        "| a |",
        "|---|",
        `| 請求書${rlo}fdp.exe |`,
        "",
        `[リンク${rlo}](https://example.com/) と \`コード${rlo}\``,
        "",
        `<div>${rlo}</div>`,
      ].join("\n"),
    );
    expect(el.querySelector("td .invisible-mark")).not.toBeNull();
    expect(el.querySelector("a .invisible-mark")).not.toBeNull();
    expect(el.querySelector("code .invisible-mark")).not.toBeNull();
    expect(el.querySelectorAll(".invisible-mark")).toHaveLength(4);
  });
});
