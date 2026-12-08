import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { templatesDir } from "../config/paths.ts";
import {
  DELETE_KEY,
  deleteYamlEntry,
  entriesAreFlow,
  OrgYamlError,
  upsertYamlEntry,
  upsertYamlTopMap,
} from "./yaml-edit.ts";

const GROUPS = `# 先頭のコメント
groups:
  dev:
    name: "開発部"
    # 中のコメント
    intake_member: "dev-a"
    ceiling:
      - { op: "github.repo.read", params: { repo: ["me/*"] } }
      # 並びの中のコメント
      - { op: "github.git.push" }

  # 部署のあいだのコメント
  sales:
    name: "営業部"   # 行の後ろのコメント
    ceiling: []
# 終わりのコメント
`;

const MEMBERS = `members:
  dev-a:   { name: "A", group: "dev", role: "implementer" }
  dev-b: { name: "B", group: "dev", role: "reviewer" }

  # [P6] 人間の社員
`;

/** 変えた行のほかが、そのまま残っているか（行の並びで比べる） */
function unchangedLines(before: string, after: string, changed: readonly string[]): void {
  const keep = before.split("\n").filter((l) => !changed.some((c) => l.includes(c)));
  const lines = after.split("\n");
  let i = 0;
  for (const line of keep) {
    const at = lines.indexOf(line, i);
    expect(at, `行「${line}」が残っていない`).toBeGreaterThanOrEqual(0);
    i = at + 1;
  }
}

describe("5.15 の7の7・D-97 の4：YAML は変える項目だけを書き換える", () => {
  it("部署の名前だけを変えると、コメント・ほかの行はそのまま", () => {
    const out = upsertYamlEntry(
      GROUPS,
      "groups.yaml",
      "groups",
      "sales",
      { name: "営業本部" },
      {
        flowEntry: false,
      },
    );
    expect(parse(out).groups.sales.name).toBe("営業本部");
    expect(out).toContain('name: "営業本部"   # 行の後ろのコメント');
    unchangedLines(GROUPS, out, ['"営業部"']);
  });

  it("ceiling を置き換えると、ブロックの並びのまま書き、ほかの部署は変えない", () => {
    const out = upsertYamlEntry(
      GROUPS,
      "groups.yaml",
      "groups",
      "dev",
      { ceiling: [{ op: "web.read" }, { op: "github.pr.merge", mode: "hold" }] },
      { flowEntry: false },
    );
    expect(parse(out).groups.dev.ceiling).toEqual([
      { op: "web.read" },
      { op: "github.pr.merge", mode: "hold" },
    ]);
    expect(out).toContain(
      '      - { op: "web.read" }\n      - { op: "github.pr.merge", mode: "hold" }\n',
    );
    expect(out).toContain("# 部署のあいだのコメント");
    expect(out).toContain("# 中のコメント");
  });

  it("ない項目を足し、DELETE_KEY で消す", () => {
    const out = upsertYamlEntry(
      GROUPS,
      "groups.yaml",
      "groups",
      "dev",
      { intake_member: DELETE_KEY, can_request: ["sales"] },
      { flowEntry: false },
    );
    const dev = parse(out).groups.dev;
    expect(dev.intake_member).toBeUndefined();
    expect(dev.can_request).toEqual(["sales"]);
    unchangedLines(GROUPS, out, ["intake_member"]);
  });

  it("新しい部署は、表の最後の項目のあとに、ブロックで足す（終わりのコメントは残す）", () => {
    const out = upsertYamlEntry(
      GROUPS,
      "groups.yaml",
      "groups",
      "marketing",
      { name: "マーケ部", can_request: [], ceiling: [{ op: "web.read" }] },
      { flowEntry: false },
    );
    expect(parse(out).groups.marketing).toEqual({
      name: "マーケ部",
      can_request: [],
      ceiling: [{ op: "web.read" }],
    });
    expect(out.indexOf("marketing:")).toBeLessThan(out.indexOf("# 終わりのコメント"));
    expect(out.startsWith(GROUPS.slice(0, GROUPS.indexOf("# 終わりのコメント")))).toBe(true);
  });

  it("1行の社員は1行で足し、1行の項目は値だけを書き直す", () => {
    expect(entriesAreFlow(MEMBERS, "members")).toBe(true);
    const hired = upsertYamlEntry(
      MEMBERS,
      "members.yaml",
      "members",
      "dev-c",
      { name: "C", group: "dev", role: "implementer" },
      { flowEntry: true },
    );
    expect(hired).toContain('  dev-c: { name: "C", group: "dev", role: "implementer" }\n');
    expect(hired.indexOf("dev-c")).toBeLessThan(hired.indexOf("# [P6]"));
    const moved = upsertYamlEntry(
      MEMBERS,
      "members.yaml",
      "members",
      "dev-a",
      { group: "sales" },
      {
        flowEntry: true,
      },
    );
    expect(parse(moved).members["dev-a"]).toEqual({
      name: "A",
      group: "sales",
      role: "implementer",
    });
    expect(moved).toContain("  dev-a:   {");
    expect(moved).toContain('  dev-b: { name: "B", group: "dev", role: "reviewer" }');
  });

  it("項目を消すと、その行だけが消える", () => {
    const out = deleteYamlEntry(MEMBERS, "members.yaml", "members", "dev-a");
    expect(out).toBe(
      MEMBERS.replace('  dev-a:   { name: "A", group: "dev", role: "implementer" }\n', ""),
    );
    const groups = deleteYamlEntry(GROUPS, "groups.yaml", "groups", "dev");
    expect(parse(groups).groups.dev).toBeUndefined();
    expect(groups).toContain("# 部署のあいだのコメント");
    expect(groups).toContain("# 先頭のコメント");
  });

  it("雛形の groups.yaml・roles.yaml・members.yaml に足しても、もとの行はすべて残る", () => {
    for (const [file, top, flow] of [
      ["groups.yaml", "groups", false],
      ["roles.yaml", "roles", false],
      ["members.yaml", "members", true],
    ] as const) {
      const text = readFileSync(`${templatesDir()}/${file}`, "utf8");
      const out = upsertYamlEntry(
        text,
        file,
        top,
        "new-one",
        { name: "新しい" },
        { flowEntry: flow },
      );
      unchangedLines(text, out, []);
      expect(parse(out)[top]["new-one"]).toEqual({ name: "新しい" });
    }
  });

  it("いちばん上の表が1行（{}）でも足せる", () => {
    const out = upsertYamlEntry(
      "members: {}\n",
      "members.yaml",
      "members",
      "a",
      { name: "A" },
      {
        flowEntry: true,
      },
    );
    expect(parse(out).members).toEqual({ a: { name: "A" } });
  });

  it("yaml として読めないファイルは、書き換えずに断る（拒否側）", () => {
    expect(() =>
      upsertYamlEntry(
        "groups:\n  dev: [\n",
        "groups.yaml",
        "groups",
        "dev",
        { name: "x" },
        {
          flowEntry: false,
        },
      ),
    ).toThrow(OrgYamlError);
  });

  it("値の文字列は JSON の形で書くので、改行や引用符を入れても YAML が壊れない", () => {
    const out = upsertYamlEntry(
      GROUPS,
      "groups.yaml",
      "groups",
      "sales",
      { name: 'a"b: #c' },
      {
        flowEntry: false,
      },
    );
    expect(parse(out).groups.sales.name).toBe('a"b: #c');
  });
});

describe("D-182：並びのあとにコメントが続く部署に、ない項目を足す", () => {
  const TRAILING = `groups:
  sales:
    name: "営業部"
    ceiling:
      - { op: "web.read" }

      # ▼ メール作成担当を置くとき
      - { op: "gmail.message.read" }
      # ▲

  # ▼ 次の部署
  design:
    name: "デザイン部"
    ceiling: []

  ceo:
    name: "CEO"
    ceiling: []
`;

  it("並びのあとの、深く字下げしたコメントのあとに足し、次の部署の前のコメント・次の部署は変えない", () => {
    const out = upsertYamlEntry(
      TRAILING,
      "groups.yaml",
      "groups",
      "sales",
      { require_review: true },
      { flowEntry: false },
    );
    expect(out).toBe(TRAILING.replace("      # ▲\n", "      # ▲\n    require_review: true\n"));
    expect(parse(out).groups.sales.require_review).toBe(true);
    expect(parse(out).groups.design).toEqual({ name: "デザイン部", ceiling: [] });
  });

  it("空白だけの行のあとに次の部署が来ても、その部署の最後の項目のすぐあとに足す", () => {
    const out = upsertYamlEntry(
      TRAILING,
      "groups.yaml",
      "groups",
      "design",
      { require_review: true },
      { flowEntry: false },
    );
    expect(out).toBe(
      TRAILING.replace(
        '    name: "デザイン部"\n    ceiling: []\n',
        '    name: "デザイン部"\n    ceiling: []\n    require_review: true\n',
      ),
    );
    expect(parse(out).groups.ceo).toEqual({ name: "CEO", ceiling: [] });
  });

  it("雛形の groups.yaml（後のフェーズのコメントを外したものも）の各部署に足しても、もとの行はすべて残る", () => {
    const template = readFileSync(`${templatesDir()}/groups.yaml`, "utf8");
    // 雛形の「▼」から「▲」までの行の先頭の「# 」を1つ外す（雛形のコメントに書いた手順）
    let inside = false;
    const uncommented = template
      .split("\n")
      .map((line) => {
        if (/^\s*# ▼/.test(line)) {
          inside = true;
          return line;
        }
        if (/^\s*# ▲/.test(line)) {
          inside = false;
          return line;
        }
        return inside ? line.replace(/^(\s*)# ?/, "$1") : line;
      })
      .join("\n");
    for (const text of [template, uncommented]) {
      for (const id of Object.keys(parse(text).groups)) {
        const out = upsertYamlEntry(
          text,
          "groups.yaml",
          "groups",
          id,
          { require_review: true },
          { flowEntry: false },
        );
        unchangedLines(text, out, []);
        const before = parse(text).groups;
        const after = parse(out).groups;
        expect(after[id]).toEqual({ ...before[id], require_review: true });
        for (const other of Object.keys(before).filter((g) => g !== id)) {
          expect(after[other]).toEqual(before[other]);
        }
      }
    }
  });
});

describe("D-288 の4：設定の表（wishes）の値だけを書き換える", () => {
  const WISHES = { collect: true, auto_review: false, review_count: 5, review_days: 3 };

  it("ブロックの表は、変えたキーの値だけを書き換え、ないキーは表の最後に足す。コメントとほかの行は残す", () => {
    const text = `# 先頭
ceo:
  org_changes: approve
wishes:
  # 集めるか
  collect: true   # 行のコメント
  review_count: 20
# 終わり
`;
    const out = upsertYamlTopMap(text, "aicoop.yaml", "wishes", WISHES);
    expect(parse(out).wishes).toEqual(WISHES);
    expect(parse(out).ceo).toEqual({ org_changes: "approve" });
    unchangedLines(text, out, ["review_count"]);
    expect(out).toContain("  collect: true   # 行のコメント");
    expect(out).toContain("  review_count: 5");
  });

  it("表がなければ、ファイルの最後にブロックで足す", () => {
    const text = "company:\n  id: c\n  name: C\n# 終わり\n";
    const out = upsertYamlTopMap(text, "aicoop.yaml", "wishes", WISHES);
    expect(out.startsWith(text)).toBe(true);
    expect(parse(out).wishes).toEqual(WISHES);
    expect(out.endsWith("  review_days: 3\n")).toBe(true);
  });

  it("最後に改行のないファイル・空のファイルにも足せる", () => {
    expect(parse(upsertYamlTopMap("a: 1", "aicoop.yaml", "wishes", WISHES))).toEqual({
      a: 1,
      wishes: WISHES,
    });
    expect(parse(upsertYamlTopMap("", "aicoop.yaml", "wishes", WISHES))).toEqual({
      wishes: WISHES,
    });
  });

  it("値のない表（wishes:）と1行の表（wishes: { ... }）も書ける", () => {
    const empty = "wishes:\nceo:\n  org_changes: approve\n";
    const a = upsertYamlTopMap(empty, "aicoop.yaml", "wishes", WISHES);
    expect(parse(a)).toEqual({ wishes: WISHES, ceo: { org_changes: "approve" } });
    const flow = "wishes: { collect: false, review_days: 30 }  # 1行\n";
    const b = upsertYamlTopMap(flow, "aicoop.yaml", "wishes", { review_count: 9 });
    expect(parse(b).wishes).toEqual({ collect: false, review_days: 30, review_count: 9 });
    expect(b).toContain("# 1行");
  });

  it("表でない値・読めない yaml は書き換えない（拒否側）", () => {
    for (const text of ["wishes: 3\n", "wishes: [1]\n", "a: [\n"]) {
      expect(() => upsertYamlTopMap(text, "aicoop.yaml", "wishes", WISHES)).toThrow(OrgYamlError);
    }
  });

  it("雛形の aicoop.yaml に書いても、ほかの行は変わらない", () => {
    const text = readFileSync(`${templatesDir()}/aicoop.yaml`, "utf8");
    const out = upsertYamlTopMap(text, "aicoop.yaml", "wishes", WISHES);
    const before = parse(text);
    const after = parse(out);
    expect(after.wishes).toEqual(WISHES);
    expect({ ...after, wishes: undefined }).toEqual({ ...before, wishes: undefined });
    unchangedLines(text, out, ["collect:", "auto_review:", "review_count:", "review_days:"]);
  });
});
