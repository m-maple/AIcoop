import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  contentDir,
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
function install(text = "x"): string {
  const staging = join(home, "staging");
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, "index.js"), text);
  const { sha256, files, bytes } = hashExtensionTree(staging, SOURCE, NPM_TREE_LIMITS);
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

describe("5.3.10・D-215：入れた拡張の置き場所と、使う前の確かめ", () => {
  it("中身はハッシュの名前のフォルダに置き、一覧に出る", () => {
    const sha = install();
    expect(existsSync(join(contentDir(home, "mcp", "gh", sha), "index.js"))).toBe(true);
    expect(contentDir(home, "mcp", "gh", sha)).toBe(join(home, "extensions", "mcp", "gh", sha));
    expect(listInstalled(home, "mcp", "gh").map((m) => m.sha256)).toEqual([sha]);
  });

  it("承認したハッシュと中身が同じなら使える（ready）", () => {
    const sha = install();
    expect(verifyExtension(home, "mcp", "gh", SOURCE, sha)).toEqual({
      state: "ready",
      dir: contentDir(home, "mcp", "gh", sha),
    });
  });

  it("拒否：sha256 がない（承認していない）・入れていない・中身が変わった・版を書き換えただけのものは使わない", () => {
    const sha = install();
    expect(verifyExtension(home, "mcp", "gh", SOURCE, null).state).toBe("unapproved");
    expect(verifyExtension(home, "mcp", "other", SOURCE, sha).state).toBe("not_installed");
    expect(verifyExtension(home, "mcp", "gh", { kind: "mcp", npm: "a@1.0.1" }, sha).state).toBe(
      "changed",
    );
    writeFileSync(join(contentDir(home, "mcp", "gh", sha), "index.js"), "evil");
    expect(verifyExtension(home, "mcp", "gh", SOURCE, sha).state).toBe("changed");
  });

  it("拒否：ID・ハッシュの形が違うものからパスを作らない", () => {
    expect(() => contentDir(home, "mcp", "../x", "a".repeat(64))).toThrow();
    expect(() => contentDir(home, "mcp", "gh", "../../x")).toThrow();
    expect(verifyExtension(home, "mcp", "gh", SOURCE, "ZZ").state).toBe("unapproved");
  });

  it("消すと、その ID のフォルダごとなくなる", () => {
    install();
    removeExtensionFiles(home, "mcp", "gh");
    expect(existsSync(extensionDir(home, "mcp", "gh"))).toBe(false);
    expect(listInstalled(home, "mcp", "gh")).toEqual([]);
  });
});
