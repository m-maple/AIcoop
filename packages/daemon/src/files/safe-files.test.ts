import {
  closeSync,
  existsSync,
  mkdirSync,
  readSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { copyRegularFile, openSameFile, walkToFileStat } from "./safe-files.ts";

let tmp: TempDir;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

function readAll(fd: number): string {
  const buffer = Buffer.alloc(1024);
  const n = readSync(fd, buffer, 0, buffer.length, 0);
  return buffer.subarray(0, n).toString("utf8");
}

// SEC-4（セキュリティレビュー H-2・H-3）：1区切りずつ確かめたあと、開くまでのあいだに、箱の中から
// ファイルや途中のフォルダを差し替えられても、確かめたものと違うものは読まない・写さない
describe("SEC-4：開いたものが、確かめたものと同じときだけ使う", () => {
  it("確かめたものと同じなら開ける", () => {
    const work = join(tmp.path, "work");
    mkdirSync(join(work, "d"), { recursive: true });
    writeFileSync(join(work, "d", "a.txt"), "本物");
    const found = walkToFileStat(work, ["d", "a.txt"]);
    if ("note" in found) throw new Error(found.note);
    const fd = openSameFile(found.path, found.stats);
    if (fd === null) throw new Error("開けませんでした");
    try {
      expect(readAll(fd)).toBe("本物");
    } finally {
      closeSync(fd);
    }
  });

  it("拒否：確かめたあとで、別のファイルに差し替わっていたら開かない・写さない", () => {
    const work = join(tmp.path, "work");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "a.txt"), "本物");
    const found = walkToFileStat(work, ["a.txt"]);
    if ("note" in found) throw new Error(found.note);
    writeFileSync(join(tmp.path, "outside.txt"), "外の秘密");
    renameSync(join(tmp.path, "outside.txt"), join(work, "a.txt"));

    expect(openSameFile(found.path, found.stats)).toBeNull();
    const to = join(tmp.path, "copied.txt");
    expect(copyRegularFile(found.path, to, 1024, found.stats)).toBeNull();
    expect(existsSync(to)).toBe(false);
  });

  it("拒否：確かめたあとで、途中のフォルダが外へのリンクに差し替わっていたら開かない・写さない", () => {
    const work = join(tmp.path, "work");
    const outside = join(tmp.path, "dot-aicoop");
    mkdirSync(join(work, "d"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(work, "d", "secrets.json"), "偽物");
    writeFileSync(join(outside, "secrets.json"), '{"token":"外の秘密"}');
    const found = walkToFileStat(work, ["d", "secrets.json"]);
    if ("note" in found) throw new Error(found.note);
    renameSync(join(work, "d"), join(work, "d.real"));
    // Windows でも作れるフォルダのリンク（POSIX では type は無視される）
    symlinkSync(outside, join(work, "d"), "junction");

    expect(openSameFile(found.path, found.stats)).toBeNull();
    const to = join(tmp.path, "copied.txt");
    expect(copyRegularFile(found.path, to, 1024, found.stats)).toBeNull();
    expect(existsSync(to)).toBe(false);
  });

  it("拒否：確かめるときにリンクを通るなら、ファイルの情報を返さない", () => {
    const work = join(tmp.path, "work");
    const outside = join(tmp.path, "outside");
    mkdirSync(work, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "x.txt"), "外");
    symlinkSync(outside, join(work, "link"), "junction");
    expect(walkToFileStat(work, ["link", "x.txt"])).toEqual({
      note: "リンクなので読みませんでした",
    });
  });
});
