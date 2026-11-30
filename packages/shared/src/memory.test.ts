import { describe, expect, it } from "vitest";
import {
  excerptMemoryIndex,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  validateMemoryContent,
} from "./memory.ts";

const enc = new TextEncoder();

function excerpt(text: string, totalBytes?: number) {
  const bytes = enc.encode(text);
  return excerptMemoryIndex(bytes, totalBytes ?? bytes.byteLength);
}

describe("D-86 の4：MEMORY.md の先頭を「あなたの記憶」に入れる", () => {
  it("上限より短ければ、そのまま入れる（改行は LF にそろえる）", () => {
    expect(excerpt("# 索引\r\n- やり方は how.md\r\n")).toEqual({
      kind: "text",
      text: "# 索引\n- やり方は how.md",
      truncated: false,
    });
  });

  it("空・空白だけなら null（見出しごと省く）", () => {
    expect(excerpt("")).toEqual({ kind: "empty" });
    expect(excerpt(" \n\t\n")).toEqual({ kind: "empty" });
  });

  it("200行を超えたら、200行で切って、切ったことを書く", () => {
    const lines = Array.from({ length: MEMORY_INDEX_MAX_LINES + 50 }, (_, i) => `行${i + 1}`);
    const r = excerpt(lines.join("\n"));
    expect(r.kind).toBe("text");
    if (r.kind !== "text") return;
    expect(r.truncated).toBe(true);
    expect(r.text).toContain(`行${MEMORY_INDEX_MAX_LINES}\n`);
    expect(r.text).not.toContain(`行${MEMORY_INDEX_MAX_LINES + 1}\n`);
    expect(r.text).toMatch(/先頭の200行.*で切りました/);
  });

  it("16KB を超えたら、16KB で切る。文字の途中では切らない", () => {
    // 3バイトの文字を並べ、16384 が文字の境目に来ないようにする
    const text = `a${"あ".repeat(6000)}`;
    const total = enc.encode(text).byteLength;
    const r = excerpt(text, total);
    expect(r.kind).toBe("text");
    if (r.kind !== "text") return;
    expect(r.truncated).toBe(true);
    const body = r.text.split("\n\n（")[0] ?? "";
    expect(enc.encode(body).byteLength).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES);
    expect(body).not.toContain("�");
    expect(r.text).toContain(`全体は ${total} バイト`);
  });

  it("読んだのが先頭だけでも（全体の大きさを別に渡す）、切ったことを書く", () => {
    const head = "x".repeat(MEMORY_INDEX_MAX_BYTES + 1);
    const r = excerptMemoryIndex(enc.encode(head), 1_000_000);
    expect(r.kind).toBe("text");
    if (r.kind !== "text") return;
    expect(r.truncated).toBe(true);
    expect(r.text).toContain("全体は 1000000 バイト");
  });

  it("拒否側：UTF-8 として読めないものは、中身を入れない", () => {
    const r = excerptMemoryIndex(new Uint8Array([0x23, 0xff, 0xfe, 0x41]), 4);
    expect(r).toEqual({ kind: "unreadable", reason: "UTF-8 のテキストでない" });
  });

  it("拒否側：NUL を含むものは、中身を入れない", () => {
    expect(excerpt("a\u0000b")).toEqual({ kind: "unreadable", reason: "NUL を含む" });
  });

  it("タブと改行のほかの制御文字（端末の色の指定など）は取り除く", () => {
    const r = excerpt("a\u001b[31mb\tc\u007fd");
    expect(r).toEqual({ kind: "text", text: "a[31mb\tcd", truncated: false });
  });
});

describe("D-86 の3：CEO の save_memory の中身", () => {
  it("16KB までの UTF-8 の文字列を受ける", () => {
    expect(validateMemoryContent("# 索引\n- 週の計画は月曜\n")).toBeNull();
    expect(validateMemoryContent("あ".repeat(Math.floor(MEMORY_INDEX_MAX_BYTES / 3)))).toBeNull();
  });

  it("拒否側：文字列でない・16KB を超える・NUL・制御文字を含むものは断る", () => {
    expect(validateMemoryContent(1)).toMatch(/文字列/);
    expect(validateMemoryContent("a".repeat(MEMORY_INDEX_MAX_BYTES + 1))).toMatch(/16384/);
    expect(validateMemoryContent("a\u0000")).toMatch(/制御文字/);
    expect(validateMemoryContent("a\u001b[2J")).toMatch(/制御文字/);
    expect(validateMemoryContent("a‮b")).toMatch(/制御文字/);
  });
});
