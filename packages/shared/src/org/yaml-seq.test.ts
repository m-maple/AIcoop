import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { templatesDir } from "../config/paths.ts";
import { DELETE_KEY, deleteYamlSeqEntry, upsertYamlSeqEntry } from "./yaml-edit.ts";

const TRIGGERS = `# 先頭のコメント
triggers:
  # 朝の仕事
  - id: "morning"
    type: cron
    enabled: false
    schedule: "0 8 * * 1-5"   # 平日
    member: "sales-researcher"
    thread: "morning"
    task:
      purpose: "ニュースを調べる"
      context: |
        自社の業界：会計ソフト
        前回のまとめは /work/news/
      done_when: "md がある"

  # 2つめ
  - { id: "hold", type: on_hold_resolved, member: "sales-mailer" }
# 終わりのコメント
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

const read = (text: string) => parse(text).triggers as Array<Record<string, unknown>>;

describe("5.15 の7の7・D-131：triggers.yaml は並びの項目だけを書き換える", () => {
  it("有効と無効の切り替えは enabled の行だけが変わる", () => {
    const out = upsertYamlSeqEntry(TRIGGERS, "triggers.yaml", "triggers", "morning", {
      enabled: true,
    });
    expect(read(out)[0]?.enabled).toBe(true);
    expect(out.replace("enabled: true", "enabled: false")).toBe(TRIGGERS);
  });

  it("task は丸ごとブロックで書き直し、ほかの行・コメントはそのまま", () => {
    const task = { purpose: "新しい目的", context: "1行目\n2行目", done_when: "済んだ" };
    const out = upsertYamlSeqEntry(TRIGGERS, "triggers.yaml", "triggers", "morning", { task });
    expect(read(out)[0]?.task).toEqual(task);
    unchangedLines(TRIGGERS, out, [
      "purpose:",
      "context:",
      "自社の業界",
      "前回のまとめ",
      "done_when",
    ]);
    expect(out).toContain('    task:\n      purpose: "新しい目的"\n');
  });

  it("キーを消す（DELETE_KEY）と、その行だけが消える", () => {
    const out = upsertYamlSeqEntry(TRIGGERS, "triggers.yaml", "triggers", "morning", {
      thread: DELETE_KEY,
    });
    expect(read(out)[0]?.thread).toBeUndefined();
    expect(out.replace(/\n/g, "")).toBe(
      TRIGGERS.replace('    thread: "morning"\n', "").replace(/\n/g, ""),
    );
  });

  it("1行で書いた項目は、その値を書き直す", () => {
    const out = upsertYamlSeqEntry(TRIGGERS, "triggers.yaml", "triggers", "hold", {
      enabled: false,
    });
    expect(read(out)[1]).toEqual({
      id: "hold",
      type: "on_hold_resolved",
      member: "sales-mailer",
      enabled: false,
    });
    unchangedLines(TRIGGERS, out, ['id: "hold"']);
  });

  it("新しいトリガーは並びの最後の項目のあと（終わりのコメントより前）にブロックで足す", () => {
    const out = upsertYamlSeqEntry(TRIGGERS, "triggers.yaml", "triggers", "weekly", {
      type: "cron",
      schedule: "0 9 * * 1",
      member: "dev-a",
      task: { purpose: "週の計画", done_when: "済" },
    });
    const list = read(out);
    expect(list.map((t) => t.id)).toEqual(["morning", "hold", "weekly"]);
    expect(list[2]).toEqual({
      id: "weekly",
      type: "cron",
      schedule: "0 9 * * 1",
      member: "dev-a",
      task: { purpose: "週の計画", done_when: "済" },
    });
    unchangedLines(TRIGGERS, out, []);
    expect(out.indexOf('id: "weekly"')).toBeLessThan(out.indexOf("# 終わりのコメント"));
    expect(out).toContain('  - id: "weekly"\n    type: "cron"\n');
  });

  it("消すときは、その項目の行だけを消す", () => {
    const out = deleteYamlSeqEntry(TRIGGERS, "triggers.yaml", "triggers", "morning");
    expect(read(out).map((t) => t.id)).toEqual(["hold"]);
    expect(out).toContain("# 先頭のコメント");
    expect(out).toContain("# 終わりのコメント");
    expect(out).toContain("  # 2つめ");
    expect(out).not.toContain("自社の業界");
  });

  it("最後の1つを消したら triggers: [] にする（コメントは残す）", () => {
    const once = deleteYamlSeqEntry(TRIGGERS, "triggers.yaml", "triggers", "morning");
    const out = deleteYamlSeqEntry(once, "triggers.yaml", "triggers", "hold");
    expect(parse(out)).toEqual({ triggers: [] });
    expect(out).toContain("# 先頭のコメント");
    expect(out).toContain("# 終わりのコメント");
  });

  it("雛形の triggers.yaml（並びが1行の [] とコメント）に足しても、コメントは残る", () => {
    const text = readFileSync(join(templatesDir(), "ceo-only", "triggers.yaml"), "utf8");
    const out = upsertYamlSeqEntry(text, "triggers.yaml", "triggers", "a", {
      type: "on_hold_resolved",
      member: "ceo",
    });
    expect(read(out)).toEqual([{ id: "a", type: "on_hold_resolved", member: "ceo" }]);
    expect(out).toContain("# triggers.yaml");
  });

  it("サンプルの雛形の triggers.yaml に足しても、例のコメントの前に入る", () => {
    const text = readFileSync(join(templatesDir(), "triggers.yaml"), "utf8");
    const out = upsertYamlSeqEntry(text, "triggers.yaml", "triggers", "b", {
      type: "on_hold_resolved",
      member: "sales-mailer",
    });
    expect(read(out).map((t) => t.id)).toEqual(["sales-morning-news", "b"]);
    expect(out.indexOf('id: "b"')).toBeLessThan(out.indexOf("▼ [P3]"));
    unchangedLines(text, out, []);
  });

  it("ない項目を消しても、そのまま", () => {
    expect(deleteYamlSeqEntry(TRIGGERS, "triggers.yaml", "triggers", "none")).toBe(TRIGGERS);
  });
});
