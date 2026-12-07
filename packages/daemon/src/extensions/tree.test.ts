import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ExtensionSource,
  ExtensionTreeError,
  fingerprintExtensionTree,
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
  it("同じ中身・同じ取ってくる元なら同じハッシュ。ファイルの数と大きさを数える", async () => {
    const a = await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS);
    const b = await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS);
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toEqual(a);
    expect(a.files).toBe(2);
    expect(a.bytes).toBe("console.log(1)\n".length + "# a\n".length);
  });

  it("中身が1文字変わる・ファイルが増える・名前が変わると、ハッシュが変わる", async () => {
    const before = (await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS)).sha256;
    writeFileSync(join(dir, "lib", "index.js"), "console.log(2)\n");
    const changed = (await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS)).sha256;
    expect(changed).not.toBe(before);
    writeFileSync(join(dir, "lib", "extra.js"), "");
    expect((await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS)).sha256).not.toBe(changed);
  });

  it("取ってくる元（版）が違えば、同じ中身でもハッシュが変わる（版を書き換えただけでは使わない）", async () => {
    const a = (await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS)).sha256;
    const b = (await hashExtensionTree(dir, { kind: "mcp", npm: "a@1.0.1" }, NPM_TREE_LIMITS))
      .sha256;
    expect(b).not.toBe(a);
  });

  it.skipIf(!POSIX)("実行できるかもハッシュに入る", async () => {
    const before = (await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS)).sha256;
    chmodSync(join(dir, "lib", "index.js"), 0o755);
    expect((await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS)).sha256).not.toBe(before);
  });

  it.skipIf(!POSIX)(
    "npm のフォルダの中を指すシンボリックリンクは、指す先の文字ごとハッシュに入れる",
    async () => {
      mkdirSync(join(dir, ".bin"));
      symlinkSync("../lib/index.js", join(dir, ".bin", "a"));
      const h = await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS);
      expect(h.files).toBe(2);
    },
  );

  it.skipIf(!POSIX)("拒否：フォルダの外・絶対パスを指すシンボリックリンク（npm）", async () => {
    for (const target of ["../../etc/passwd", "/etc/passwd", "../.."]) {
      const link = join(dir, "lib", "evil");
      rmSync(link, { force: true });
      symlinkSync(target, link);
      await expect(hashExtensionTree(dir, NPM, NPM_TREE_LIMITS), target).rejects.toThrow(
        ExtensionTreeError,
      );
    }
  });

  it.skipIf(!POSIX)("拒否：プラグインは、中を指すシンボリックリンクも入れない", async () => {
    symlinkSync("README.md", join(dir, "link"));
    await expect(
      hashExtensionTree(
        dir,
        { kind: "plugin", git: "https://example.com/m.git", commit: "0".repeat(40), plugin: "p" },
        PLUGIN_TREE_LIMITS,
      ),
    ).rejects.toThrow(/シンボリックリンク/);
  });

  it("拒否：数・大きさの上限を超えたもの", async () => {
    await expect(
      hashExtensionTree(dir, NPM, { symlinks: "forbid", maxEntries: 2, maxBytes: 1_000_000 }),
    ).rejects.toThrow(/多すぎ/);
    await expect(
      hashExtensionTree(dir, NPM, { symlinks: "forbid", maxEntries: 100, maxBytes: 4 }),
    ).rejects.toThrow(/大きすぎ/);
  });
});

describe("D-215 の6：ハッシュは非同期（ファイルはストリームで読む）", () => {
  it("ファイルを読んでいるあいだも、ほかの処理（イベントループ）を止めない", async () => {
    for (let i = 0; i < 8; i++) {
      writeFileSync(join(dir, `big-${i}.bin`), Buffer.alloc(1024 * 1024, i));
    }
    let done = false;
    let ranWhileHashing = false;
    setImmediate(() => {
      ranWhileHashing = !done;
    });
    const tree = await Promise.resolve(hashExtensionTree(dir, NPM, NPM_TREE_LIMITS)).then((t) => {
      done = true;
      return t;
    });
    expect(ranWhileHashing).toBe(true);
    expect(tree.files).toBe(10);
  });
});

describe("D-215 の6：中身を読まない確かめ（覚え。表示だけに使う）", () => {
  it("ハッシュしたときの覚えは、中身を読まない確かめと同じ。同じフォルダなら何度でも同じ", async () => {
    const tree = await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS);
    expect(tree.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await fingerprintExtensionTree(dir, NPM_TREE_LIMITS)).toBe(tree.fingerprint);
    expect(await fingerprintExtensionTree(dir, NPM_TREE_LIMITS)).toBe(tree.fingerprint);
  });

  it("拒否：ファイルを書き換える・足す・消すと、覚えと合わない", async () => {
    const before = await fingerprintExtensionTree(dir, NPM_TREE_LIMITS);
    writeFileSync(join(dir, "README.md"), "# changed\n");
    const changed = await fingerprintExtensionTree(dir, NPM_TREE_LIMITS);
    expect(changed).not.toBe(before);
    writeFileSync(join(dir, "extra.js"), "");
    const added = await fingerprintExtensionTree(dir, NPM_TREE_LIMITS);
    expect(added).not.toBe(changed);
    rmSync(join(dir, "extra.js"));
    expect(await fingerprintExtensionTree(dir, NPM_TREE_LIMITS)).not.toBe(added);
  });

  it("拒否：中身が同じでも、写した別のファイルは、覚えと合わない（入れ直しで取ってきたほうを捨てたとき）", async () => {
    const copy = `${dir}-copy`;
    try {
      cpSync(dir, copy, { recursive: true, preserveTimestamps: true });
      expect((await hashExtensionTree(copy, NPM, NPM_TREE_LIMITS)).sha256).toBe(
        (await hashExtensionTree(dir, NPM, NPM_TREE_LIMITS)).sha256,
      );
      expect(await fingerprintExtensionTree(copy, NPM_TREE_LIMITS)).not.toBe(
        await fingerprintExtensionTree(dir, NPM_TREE_LIMITS),
      );
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
