import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  contentDir,
  createViewVerifier,
  extensionDir,
  listInstalled,
  removeExtensionFiles,
  saveInstalled,
  verifyExtension,
} from "./store.ts";
import { type ExtensionSource, hashExtensionTree, NPM_TREE_LIMITS } from "./tree.ts";

let home: string;
const SOURCE: ExtensionSource = { kind: "mcp", npm: "a@1.0.0" };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aicoop-ext-store-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** 入れたものを作る（npm を動かさずに、フォルダを置く） */
async function install(text = "x"): Promise<string> {
  const staging = join(home, "staging");
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, "index.js"), text);
  const { sha256, files, bytes } = await hashExtensionTree(staging, SOURCE, NPM_TREE_LIMITS);
  saveInstalled(home, "mcp", "gh", staging, {
    source: SOURCE,
    sha256,
    files,
    bytes,
    installed_at: "2026-12-07T00:00:00.000Z",
    bins: ["gh"],
  });
  return sha256;
}

describe("5.3.10・D-215：入れた拡張の置き場所と、使う前の確かめ", async () => {
  it("中身はハッシュの名前のフォルダに置き、一覧に出る", async () => {
    const sha = await install();
    expect(existsSync(join(contentDir(home, "mcp", "gh", sha), "index.js"))).toBe(true);
    expect(contentDir(home, "mcp", "gh", sha)).toBe(join(home, "extensions", "mcp", "gh", sha));
    expect(listInstalled(home, "mcp", "gh").map((m) => m.sha256)).toEqual([sha]);
  });

  it("承認したハッシュと中身が同じなら使える（ready）", async () => {
    const sha = await install();
    expect(await verifyExtension(home, "mcp", "gh", SOURCE, sha)).toMatchObject({
      state: "ready",
      dir: contentDir(home, "mcp", "gh", sha),
    });
  });

  it("拒否：sha256 がない（承認していない）・入れていない・中身が変わった・版を書き換えただけのものは使わない", async () => {
    const sha = await install();
    expect((await verifyExtension(home, "mcp", "gh", SOURCE, null)).state).toBe("unapproved");
    expect((await verifyExtension(home, "mcp", "other", SOURCE, sha)).state).toBe("not_installed");
    expect(
      (await verifyExtension(home, "mcp", "gh", { kind: "mcp", npm: "a@1.0.1" }, sha)).state,
    ).toBe("changed");
    writeFileSync(join(contentDir(home, "mcp", "gh", sha), "index.js"), "evil");
    expect((await verifyExtension(home, "mcp", "gh", SOURCE, sha)).state).toBe("changed");
  });

  it("拒否：ID・ハッシュの形が違うものからパスを作らない", async () => {
    expect(() => contentDir(home, "mcp", "../x", "a".repeat(64))).toThrow();
    expect(() => contentDir(home, "mcp", "gh", "../../x")).toThrow();
    expect((await verifyExtension(home, "mcp", "gh", SOURCE, "ZZ")).state).toBe("unapproved");
  });

  it("消すと、その ID のフォルダごとなくなる", async () => {
    await install();
    removeExtensionFiles(home, "mcp", "gh");
    expect(existsSync(extensionDir(home, "mcp", "gh"))).toBe(false);
    expect(listInstalled(home, "mcp", "gh")).toEqual([]);
  });
});

describe("D-215 の6：表示（GET /extensions）の確かめは、覚え（大きさ・更新時刻など）を使い、毎回全体を読まない", () => {
  /** 取ってきたフォルダをハッシュして置く（入れるときと同じ）。ハッシュしたときの覚えも返す */
  async function installTree(text = "x") {
    const staging = join(home, "staging");
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "index.js"), text);
    const tree = await hashExtensionTree(staging, SOURCE, NPM_TREE_LIMITS);
    saveInstalled(home, "mcp", "gh", staging, {
      source: SOURCE,
      sha256: tree.sha256,
      files: tree.files,
      bytes: tree.bytes,
      installed_at: "2026-12-07T00:00:00.000Z",
      bins: ["gh"],
    });
    return tree;
  }

  /** 中身を読む（ハッシュする）回数を数える */
  function countingHash() {
    const calls: string[] = [];
    const hash: typeof hashExtensionTree = async (dir, source, limits) => {
      calls.push(dir);
      return hashExtensionTree(dir, source, limits);
    };
    return { calls, hash };
  }

  it("入れたときの覚えがあり、そのあと変わっていなければ、中身を読まずに ready", async () => {
    const tree = await installTree();
    const { calls, hash } = countingHash();
    const verifier = createViewVerifier(home, hash);
    verifier.remember("mcp", "gh", SOURCE, tree.sha256, tree.fingerprint);
    expect(await verifier.state("mcp", "gh", SOURCE, tree.sha256)).toEqual({
      state: "ready",
      dir: contentDir(home, "mcp", "gh", tree.sha256),
    });
    expect((await verifier.state("mcp", "gh", SOURCE, tree.sha256)).state).toBe("ready");
    expect(calls).toEqual([]);
  });

  it("覚えがない（daemon を起こし直したあと）ときは1度だけ全体を読み、そのあとは読まない", async () => {
    const tree = await installTree();
    const { calls, hash } = countingHash();
    const verifier = createViewVerifier(home, hash);
    expect((await verifier.state("mcp", "gh", SOURCE, tree.sha256)).state).toBe("ready");
    expect((await verifier.state("mcp", "gh", SOURCE, tree.sha256)).state).toBe("ready");
    expect(calls).toHaveLength(1);
  });

  it("拒否：中身を書き換えると、読み直して changed にする（覚えのまま ready にしない）", async () => {
    const tree = await installTree();
    const { calls, hash } = countingHash();
    const verifier = createViewVerifier(home, hash);
    verifier.remember("mcp", "gh", SOURCE, tree.sha256, tree.fingerprint);
    writeFileSync(join(contentDir(home, "mcp", "gh", tree.sha256), "index.js"), "evil!!");
    expect((await verifier.state("mcp", "gh", SOURCE, tree.sha256)).state).toBe("changed");
    expect((await verifier.state("mcp", "gh", SOURCE, tree.sha256)).state).toBe("changed");
    expect(calls).toHaveLength(1);
  });

  it("拒否：版を書き換えた（取ってくる元が違う）ものは、覚えがあっても ready にしない", async () => {
    const tree = await installTree();
    const verifier = createViewVerifier(home);
    verifier.remember("mcp", "gh", SOURCE, tree.sha256, tree.fingerprint);
    const other: ExtensionSource = { kind: "mcp", npm: "a@1.0.1" };
    expect((await verifier.state("mcp", "gh", other, tree.sha256)).state).toBe("changed");
  });

  it("拒否：入れ直しで、同じハッシュのフォルダがすでにあり取ってきたほうを捨てたときは、取ってきたほうの覚えで確かめたことにしない", async () => {
    const first = await installTree("x");
    // 前から置いてあるフォルダが、そのあと書き換えられていた
    writeFileSync(join(contentDir(home, "mcp", "gh", first.sha256), "index.js"), "evil");
    const again = await installTree("x");
    expect(again.sha256).toBe(first.sha256);
    const verifier = createViewVerifier(home);
    verifier.remember("mcp", "gh", SOURCE, again.sha256, again.fingerprint);
    expect((await verifier.state("mcp", "gh", SOURCE, again.sha256)).state).toBe("changed");
  });

  it("拒否：表示の覚えがあっても、実行・承認の前の確かめ（verifyExtension）は毎回ハッシュし直す（大きさ・更新時刻を戻した書き換えも見つける）", async () => {
    const tree = await installTree("abc");
    const file = join(contentDir(home, "mcp", "gh", tree.sha256), "index.js");
    const st = statSync(file);
    writeFileSync(file, "xyz");
    utimesSync(file, st.atime, st.mtime);
    expect((await verifyExtension(home, "mcp", "gh", SOURCE, tree.sha256)).state).toBe("changed");
  });
});
