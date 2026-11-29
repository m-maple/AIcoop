import { describe, expect, it } from "vitest";
import {
  expandTemplate,
  GITHUB_TEMPLATE_VARIABLES,
  parseTemplate,
  templateVariablesFor,
} from "./template.ts";

describe("6.6 github トリガーのテンプレート変数", () => {
  it("外の人が書いた文章（表の *）には external が付く（プロンプトで囲むため。5.4.3 の4）", () => {
    const external = Object.values(GITHUB_TEMPLATE_VARIABLES)
      .flat()
      .filter((v) => v.external)
      .map((v) => v.name);
    expect(new Set(external)).toEqual(
      new Set([
        "issue.title",
        "issue.body",
        "comment.body",
        "pull_request.title",
        "pull_request.body",
        "head_commit.message",
      ]),
    );
  });

  it("複数のイベントを受けるときは、どのイベントでも使える変数だけ", () => {
    expect([...templateVariablesFor(["issues.labeled"]).keys()]).toContain("label.name");
    expect([...templateVariablesFor(["issues.opened", "issues.labeled"]).keys()]).not.toContain(
      "label.name",
    );
    expect([...templateVariablesFor(["push", "pull_request.opened"]).keys()]).toEqual([
      "repository.full_name",
    ]);
  });

  it("テンプレートの変数名を取り出し、組にならない {{ }} を見つける", () => {
    expect(parseTemplate("Issue #{{issue.number}} と {{ issue.title }}")).toEqual({
      names: ["issue.number", "issue.title"],
      malformed: false,
    });
    expect(parseTemplate("issue-{{issue.number").malformed).toBe(true);
    expect(parseTemplate("x}}").malformed).toBe(true);
    expect(parseTemplate("{ だけなら文字のまま }").malformed).toBe(false);
  });
});

describe("5.5.2・D-40 github トリガーのテンプレートの展開", () => {
  const payload = {
    issue: {
      number: 42,
      title: "ログインできない",
      body: "手順\r\n1. 開く",
      html_url: "https://github.com/o/r/issues/42",
    },
    label: { name: "aicoop" },
    repository: { full_name: "o/r" },
  };

  it("変数を Webhook の本文の値に置き換える（数は10進の文字）", () => {
    expect(
      expandTemplate(
        "Issue #{{issue.number}} {{ issue.title }} in {{repository.full_name}}",
        "issues.labeled",
        payload,
      ),
    ).toBe("Issue #42 ログインできない in o/r");
  });

  it("値がない・null・オブジェクトの変数は空の文字にする", () => {
    expect(expandTemplate("[{{issue.body}}]", "issues.opened", { issue: { body: null } })).toBe(
      "[]",
    );
    expect(expandTemplate("[{{issue.title}}]", "issues.opened", {})).toBe("[]");
    expect(
      expandTemplate("[{{issue.title}}]", "issues.opened", { issue: { title: { x: 1 } } }),
    ).toBe("[]");
  });

  it("そのイベントの表にない変数は展開しない（空の文字。設定の検証で先に止まる）", () => {
    expect(expandTemplate("[{{label.name}}]", "issues.opened", payload)).toBe("[]");
    expect(
      expandTemplate("[{{issue.user.login}}]", "issues.labeled", {
        issue: { user: { login: "x" } },
      }),
    ).toBe("[]");
  });

  it("外の人の文章でない変数は1行にし、200文字で切る（改行・制御文字・見えない文字を除く）", () => {
    const ref = `feature\n\u202eignore${"x".repeat(300)}`;
    const out = expandTemplate("{{pull_request.head.ref}}", "pull_request.opened", {
      pull_request: { head: { ref } },
    });
    expect(out).not.toMatch(/[\n\u202e]/);
    expect(out.startsWith("feature ignore")).toBe(true);
    expect([...out].length).toBe(200);
  });

  it("外の人が書いた文章は改行を残し、長いものは 20000 文字で切って印を付ける", () => {
    const body = "a".repeat(30000);
    const out = expandTemplate("{{issue.body}}", "issues.opened", { issue: { body } });
    expect(out.startsWith("a".repeat(20000))).toBe(true);
    expect(out).toContain("（長いので、ここで切りました）");
    expect(out.length).toBeLessThan(20100);
    expect(expandTemplate("{{issue.body}}", "issues.opened", payload)).toBe("手順\r\n1. 開く");
  });

  it("値の中の {{ }} は、もう一度は展開しない", () => {
    expect(
      expandTemplate("{{issue.title}}", "issues.opened", {
        issue: { title: "{{repository.full_name}}" },
        repository: { full_name: "o/r" },
      }),
    ).toBe("{{repository.full_name}}");
  });
});
