import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ExtensionSource,
  ExtensionTreeError,
  hashExtensionTree,
  NPM_TREE_LIMITS,
  PLUGIN_TREE_LIMITS,
} from "./tree.ts";

const POSIX = process.platform !== "win32";
const NPM: ExtensionSource = { kind: "mcp", npm: "a@1.0.0" };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicoop-tree-"));
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib", "index.js"), "console.log(1)\n");
  writeFileSync(join(dir, "README.md"), "# a\n");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("D-215 の3：拡張の中身のハッシュ", () => {
  it("同じ中身・同じ取ってくる元なら同じハッシュ。ファイルの数と大きさを数える", () => {
    const a = hashExtensionTree(dir, NPM, NPM_TREE_LIMITS);
    const b = hashExtensionTree(dir, NPM, NPM_TREE_LIMITS);
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toEqual(a);
    expect(a.files).toBe(2);
    expect(a.bytes).toBe("console.log(1)\n".length + "# a\n".length);
  });

  it("中身が1文字変わる・ファイルが増える・名前が変わると、ハッシュが変わる", () => {
    const before = hashExtensionTree(dir, NPM, NPM_TREE_LIMITS).sha256;
    writeFileSync(join(dir, "lib", "index.js"), "console.log(2)\n");
    const changed = hashExtensionTree(dir, NPM, NPM_TREE_LIMITS).sha256;
    expect(changed).not.toBe(before);
    writeFileSync(join(dir, "lib", "extra.js"), "");
    expect(hashExtensionTree(dir, NPM, NPM_TREE_LIMITS).sha256).not.toBe(changed);
  });

  it("取ってくる元（版）が違えば、同じ中身でもハッシュが変わる（版を書き換えただけでは使わない）", () => {
    const a = hashExtensionTree(dir, NPM, NPM_TREE_LIMITS).sha256;
    const b = hashExtensionTree(dir, { kind: "mcp", npm: "a@1.0.1" }, NPM_TREE_LIMITS).sha256;
    expect(b).not.toBe(a);
  });

  it.skipIf(!POSIX)("実行できるかもハッシュに入る", () => {
    const before = hashExtensionTree(dir, NPM, NPM_TREE_LIMITS).sha256;
    chmodSync(join(dir, "lib", "index.js"), 0o755);
    expect(hashExtensionTree(dir, NPM, NPM_TREE_LIMITS).sha256).not.toBe(before);
  });

  it.skipIf(!POSIX)(
    "npm のフォルダの中を指すシンボリックリンクは、指す先の文字ごとハッシュに入れる",
    () => {
      mkdirSync(join(dir, ".bin"));
      symlinkSync("../lib/index.js", join(dir, ".bin", "a"));
      const h = hashExtensionTree(dir, NPM, NPM_TREE_LIMITS);
      expect(h.files).toBe(2);
    },
  );

  it.skipIf(!POSIX)("拒否：フォルダの外・絶対パスを指すシンボリックリンク（npm）", () => {
    for (const target of ["../../etc/passwd", "/etc/passwd", "../.."]) {
      const link = join(dir, "lib", "evil");
      rmSync(link, { force: true });
      symlinkSync(target, link);
      expect(() => hashExtensionTree(dir, NPM, NPM_TREE_LIMITS), target).toThrow(
        ExtensionTreeError,
      );
    }
  });

  it.skipIf(!POSIX)("拒否：プラグインは、中を指すシンボリックリンクも入れない", () => {
    symlinkSync("README.md", join(dir, "link"));
    expect(() =>
      hashExtensionTree(
        dir,
        { kind: "plugin", git: "https://example.com/m.git", commit: "0".repeat(40), plugin: "p" },
        PLUGIN_TREE_LIMITS,
      ),
    ).toThrow(/シンボリックリンク/);
  });

  it("拒否：数・大きさの上限を超えたもの", () => {
    expect(() =>
      hashExtensionTree(dir, NPM, { symlinks: "forbid", maxEntries: 2, maxBytes: 1_000_000 }),
    ).toThrow(/多すぎ/);
    expect(() =>
      hashExtensionTree(dir, NPM, { symlinks: "forbid", maxEntries: 100, maxBytes: 4 }),
    ).toThrow(/大きすぎ/);
  });
});
