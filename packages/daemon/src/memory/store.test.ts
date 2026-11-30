import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MEMORY_INDEX_MAX_BYTES } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it, type TestContext } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import {
  clearMemoryDir,
  ensureMemoryDir,
  listMemory,
  MemoryDirError,
  memoryExceeds,
  readMemoryIndex,
  writeMemoryIndex,
} from "./store.ts";

let tmp: TempDir;
let mem: string;
/** 記憶のフォルダの外の、読まれても消えてもならない場所（リンクの先） */
let outside: string;

beforeEach(() => {
  tmp = tempDir();
  mem = join(tmp.path, "members", "alice", "memory");
  outside = join(tmp.path, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secrets.json"), "ホストの秘密");
});

afterEach(() => tmp.cleanup());

/** シンボリックリンクを作る。作れない環境（権限のない Windows）では、そのテストを飛ばす */
function link(ctx: TestContext, target: string, path: string, type: "dir" | "file"): void {
  try {
    symlinkSync(target, path, process.platform === "win32" && type === "dir" ? "junction" : type);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
    throw e;
  }
}

describe("D-86 の1：記憶のフォルダを用意する", () => {
  it("なければ作る（POSIX では 0700）。中身があればそのまま残す", () => {
    ensureMemoryDir(mem);
    expect(statSync(mem).isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(statSync(mem).mode & 0o777).toBe(0o700);
    writeFileSync(join(mem, "MEMORY.md"), "前の実行の記憶");
    ensureMemoryDir(mem);
    expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("前の実行の記憶");
  });

  it("拒否側：フォルダがリンクなら止める（リンクの先に手を出さない）", (ctx) => {
    mkdirSync(join(mem, ".."), { recursive: true });
    link(ctx, outside, mem, "dir");
    expect(() => ensureMemoryDir(mem)).toThrow(MemoryDirError);
    expect(readFileSync(join(outside, "secrets.json"), "utf8")).toBe("ホストの秘密");
  });

  it("拒否側：フォルダがファイルなら止める", () => {
    mkdirSync(join(mem, ".."), { recursive: true });
    writeFileSync(mem, "x");
    expect(() => ensureMemoryDir(mem)).toThrow(MemoryDirError);
  });
});

describe("D-86 の5：MEMORY.md を読む", () => {
  it("先頭を上限と少しまで読み、全体の大きさを返す", () => {
    ensureMemoryDir(mem);
    writeFileSync(join(mem, "MEMORY.md"), "x".repeat(MEMORY_INDEX_MAX_BYTES * 3));
    const r = readMemoryIndex(mem);
    expect(r.kind).toBe("read");
    if (r.kind !== "read") return;
    expect(r.head.byteLength).toBe(MEMORY_INDEX_MAX_BYTES + 4);
    expect(r.totalBytes).toBe(MEMORY_INDEX_MAX_BYTES * 3);
  });

  it("なければ missing", () => {
    expect(readMemoryIndex(mem).kind).toBe("missing");
    ensureMemoryDir(mem);
    expect(readMemoryIndex(mem).kind).toBe("missing");
  });

  it("拒否側：MEMORY.md がリンクなら、リンクの先を読まない", (ctx) => {
    ensureMemoryDir(mem);
    link(ctx, join(outside, "secrets.json"), join(mem, "MEMORY.md"), "file");
    const r = readMemoryIndex(mem);
    expect(r).toEqual({ kind: "refused", note: "MEMORY.md はリンクなので読みませんでした" });
  });

  it("拒否側：記憶のフォルダがリンクなら、中を読まない", (ctx) => {
    mkdirSync(join(mem, ".."), { recursive: true });
    writeFileSync(join(outside, "MEMORY.md"), "ホストのファイル");
    link(ctx, outside, mem, "dir");
    expect(readMemoryIndex(mem).kind).toBe("refused");
  });

  it("拒否側：MEMORY.md がフォルダなら読まない", () => {
    mkdirSync(join(mem, "MEMORY.md"), { recursive: true });
    expect(readMemoryIndex(mem).kind).toBe("refused");
  });
});

describe("D-88 の3：記憶のフォルダの一覧", () => {
  it("リンクを辿らずに、名前の順に並べる（上限で切る）", (ctx) => {
    ensureMemoryDir(mem);
    writeFileSync(join(mem, "MEMORY.md"), "abc");
    mkdirSync(join(mem, "topics"));
    writeFileSync(join(mem, "topics", "git.md"), "12345");
    link(ctx, outside, join(mem, "outside"), "dir");
    const all = listMemory(mem, 100);
    expect(all.entries).toEqual([
      { path: "MEMORY.md", kind: "file", bytes: 3 },
      { path: "outside", kind: "link", bytes: 0 },
      { path: "topics", kind: "dir", bytes: 0 },
      { path: "topics/git.md", kind: "file", bytes: 5 },
    ]);
    expect(all.totalBytes).toBe(8);
    expect(all.truncated).toBe(false);
    const cut = listMemory(mem, 2);
    expect(cut.entries).toHaveLength(2);
    expect(cut.truncated).toBe(true);
  });
});

describe("D-87 の4：記録する大きさの上限", () => {
  it("合計のバイト数か個数が上限を超えたら true", () => {
    ensureMemoryDir(mem);
    writeFileSync(join(mem, "a.md"), "x".repeat(100));
    writeFileSync(join(mem, "b.md"), "x".repeat(100));
    expect(memoryExceeds(mem, { maxBytes: 1000, maxEntries: 10 })).toBe(false);
    expect(memoryExceeds(mem, { maxBytes: 150, maxEntries: 10 })).toBe(true);
    expect(memoryExceeds(mem, { maxBytes: 1000, maxEntries: 1 })).toBe(true);
  });

  it("リンクの先の大きさは数えない", (ctx) => {
    ensureMemoryDir(mem);
    writeFileSync(join(outside, "big"), "x".repeat(1000));
    link(ctx, outside, join(mem, "outside"), "dir");
    expect(memoryExceeds(mem, { maxBytes: 500, maxEntries: 10 })).toBe(false);
  });
});

describe("D-88：記憶を消す", () => {
  it("中身を全部消し、フォルダは残す。リンクの先は消さない", (ctx) => {
    ensureMemoryDir(mem);
    writeFileSync(join(mem, "MEMORY.md"), "abc");
    mkdirSync(join(mem, "topics"));
    writeFileSync(join(mem, "topics", "x.md"), "x");
    link(ctx, outside, join(mem, "outside"), "dir");
    clearMemoryDir(mem);
    expect(existsSync(mem)).toBe(true);
    expect(listMemory(mem, 10).entries).toEqual([]);
    expect(readFileSync(join(outside, "secrets.json"), "utf8")).toBe("ホストの秘密");
  });
});

describe("D-86 の3：CEO の save_memory で MEMORY.md を書き換える", () => {
  it("丸ごと書き換える（改行は LF にそろえる）", () => {
    writeMemoryIndex(mem, "1行目\r\n2行目");
    expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("1行目\n2行目");
    writeMemoryIndex(mem, "新しい記憶");
    expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("新しい記憶");
  });

  it("拒否側：MEMORY.md がリンクでも、リンクの先は書き換えない（名前を置き換える）", (ctx) => {
    ensureMemoryDir(mem);
    link(ctx, join(outside, "secrets.json"), join(mem, "MEMORY.md"), "file");
    writeMemoryIndex(mem, "CEO の記憶");
    expect(readFileSync(join(outside, "secrets.json"), "utf8")).toBe("ホストの秘密");
    expect(lstatSync(join(mem, "MEMORY.md")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("CEO の記憶");
  });
});
