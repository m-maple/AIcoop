import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imageDir } from "./image.ts";
import {
  acquireImageBuildLock,
  cleanupImageLeftovers,
  IMAGE_BUILD_LOCK_MAX_AGE_MS,
  imageBuildLockPath,
  readImageBuildLock,
} from "./image-lock.ts";

let home: string;
let tmp: string;
const ALIVE = new Set([111, 222]);
const isAlive = (pid: number) => ALIVE.has(pid);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aicoop-lock-test-"));
  tmp = mkdtempSync(join(tmpdir(), "aicoop-lock-tmp-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

describe("D-346 の3：images/.build.lock（ほかのプロセスと同時に作らない）", () => {
  it("取ると、pid と部署を書いたロックを作り、離すと消す", () => {
    const lock = acquireImageBuildLock(home, { pid: 111, group: "dev", isAlive });
    expect(lock.ok).toBe(true);
    const path = imageBuildLockPath(home);
    expect(path).toBe(join(home, "images", ".build.lock"));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: 111, group: "dev" });
    expect(readImageBuildLock(home, { isAlive })).toMatchObject({ pid: 111, group: "dev" });
    if (lock.ok) lock.release();
    expect(existsSync(path)).toBe(false);
    expect(readImageBuildLock(home, { isAlive })).toBeNull();
  });

  it("拒否：生きているプロセスが持っていれば取れず、持っているプロセスを返す（ロックはそのまま）", () => {
    const first = acquireImageBuildLock(home, { pid: 111, group: null, isAlive });
    expect(first.ok).toBe(true);
    const second = acquireImageBuildLock(home, { pid: 222, group: "dev", isAlive });
    expect(second).toEqual({
      ok: false,
      holder: expect.objectContaining({ pid: 111, group: null }),
    });
    expect(JSON.parse(readFileSync(imageBuildLockPath(home), "utf8")).pid).toBe(111);
  });

  it("書いた pid が生きていないロックは、消して取り直す", () => {
    acquireImageBuildLock(home, { pid: 999, group: null, isAlive: () => true });
    expect(readImageBuildLock(home, { isAlive })).toBeNull();
    const lock = acquireImageBuildLock(home, { pid: 111, group: null, isAlive });
    expect(lock.ok).toBe(true);
    expect(JSON.parse(readFileSync(imageBuildLockPath(home), "utf8")).pid).toBe(111);
  });

  it("6時間より古いロックは、pid が生きていても取り直す（pid が使い回されても止まり続けない）", () => {
    acquireImageBuildLock(home, { pid: 222, group: null, isAlive });
    const old = new Date(Date.now() - IMAGE_BUILD_LOCK_MAX_AGE_MS - 60_000);
    utimesSync(imageBuildLockPath(home), old, old);
    expect(readImageBuildLock(home, { isAlive })).toBeNull();
    expect(acquireImageBuildLock(home, { pid: 111, group: null, isAlive }).ok).toBe(true);
  });

  it("拒否：読めないロックは、新しいうち（書いている途中かもしれない）は持たれているとみなす。古ければ取り直す", () => {
    mkdirSync(join(home, "images"), { recursive: true });
    writeFileSync(imageBuildLockPath(home), "");
    expect(readImageBuildLock(home, { isAlive })).toMatchObject({ pid: null });
    expect(acquireImageBuildLock(home, { pid: 111, group: null, isAlive }).ok).toBe(false);
    const old = new Date(Date.now() - 60_000);
    utimesSync(imageBuildLockPath(home), old, old);
    expect(readImageBuildLock(home, { isAlive })).toBeNull();
    expect(acquireImageBuildLock(home, { pid: 111, group: null, isAlive }).ok).toBe(true);
  });

  it("拒否：離すとき、ほかのプロセスが取り直したロックは消さない", () => {
    const mine = acquireImageBuildLock(home, { pid: 111, group: null, isAlive });
    writeFileSync(imageBuildLockPath(home), JSON.stringify({ pid: 222, group: null }));
    if (mine.ok) mine.release();
    expect(JSON.parse(readFileSync(imageBuildLockPath(home), "utf8")).pid).toBe(222);
  });
});

describe("D-382 の5：前の起動のときのロックは古いとみなす（電源断・wsl --shutdown のあと、pid が使い回されても待ち続けない）", () => {
  // ロックのファイルの更新時刻（本物の時計）と比べる6時間の決まりに掛からないよう、本物の時計に合わせる
  const NOW = Date.now();
  const now = () => NOW;
  /** 2時間前に起動した */
  const bootTime = () => NOW - 2 * 60 * 60_000;
  const writeLock = (record: Record<string, unknown>) => {
    mkdirSync(join(home, "images"), { recursive: true });
    writeFileSync(imageBuildLockPath(home), JSON.stringify(record));
  };

  it("ロックに、起動ごとの ID（boot_id）を書く", () => {
    acquireImageBuildLock(home, { pid: 111, group: null, isAlive, now, bootId: () => "boot-a" });
    expect(JSON.parse(readFileSync(imageBuildLockPath(home), "utf8"))).toMatchObject({
      pid: 111,
      boot_id: "boot-a",
    });
  });

  it("拒否：boot_id が今と違うロックは、書いた pid が生きていても古い（読めば null、取り直せる）", () => {
    acquireImageBuildLock(home, { pid: 222, group: null, isAlive, now, bootId: () => "boot-a" });
    const after = { isAlive, now, bootTime, bootId: () => "boot-b" };
    expect(readImageBuildLock(home, after)).toBeNull();
    expect(acquireImageBuildLock(home, { ...after, pid: 111, group: null }).ok).toBe(true);
    expect(JSON.parse(readFileSync(imageBuildLockPath(home), "utf8"))).toMatchObject({
      pid: 111,
      boot_id: "boot-b",
    });
  });

  it("boot_id が同じなら、生きている pid のロックは持たれている", () => {
    acquireImageBuildLock(home, { pid: 222, group: "dev", isAlive, now, bootId: () => "boot-a" });
    expect(readImageBuildLock(home, { isAlive, now, bootTime, bootId: () => "boot-a" })).toEqual({
      pid: 222,
      group: "dev",
      startedAt: new Date(NOW).toISOString(),
    });
  });

  it("拒否：boot_id が分からないとき（macOS・前の版のロック）は、作り始めが起動より前のロックを古いとみなす", () => {
    writeLock({ pid: 222, group: null, started_at: new Date(NOW - 3 * 60 * 60_000).toISOString() });
    expect(readImageBuildLock(home, { isAlive, now, bootTime, bootId: () => "boot-b" })).toBeNull();
    expect(readImageBuildLock(home, { isAlive, now, bootTime, bootId: () => null })).toBeNull();
  });

  it("boot_id が分からなくても、作り始めが起動より後なら持たれている", () => {
    writeLock({ pid: 222, group: null, started_at: new Date(NOW - 30 * 60_000).toISOString() });
    expect(readImageBuildLock(home, { isAlive, now, bootTime, bootId: () => null })).toMatchObject({
      pid: 222,
    });
  });
});

describe("D-352 の7：止められて残った作りかけの後始末", () => {
  const dir = (path: string, file = "x") => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, file), file);
  };

  it("名前の pid が生きていない作りかけ（*.building-*）を消し、生きているものは残す", () => {
    const base = imageDir(home);
    dir(`${base}.building-999-aa11`);
    dir(`${imageDir(home, "dev")}.building-999-bb22`);
    dir(`${base}.building-111-cc33`);
    const done = cleanupImageLeftovers(home, { isAlive, tmpDir: tmp });
    expect(existsSync(`${base}.building-999-aa11`)).toBe(false);
    expect(existsSync(`${imageDir(home, "dev")}.building-999-bb22`)).toBe(false);
    expect(existsSync(`${base}.building-111-cc33`)).toBe(true);
    expect(done).toHaveLength(2);
  });

  it("入れ替えの途中で止まり、*.old-* だけが残って元の場所がなければ、元に戻す", () => {
    const base = imageDir(home);
    dir(`${base}.old-999-aa11`, "previous");
    dir(`${base}.building-999-aa11`, "half");
    cleanupImageLeftovers(home, { isAlive, tmpDir: tmp });
    expect(readFileSync(join(base, "previous"), "utf8")).toBe("previous");
    expect(existsSync(`${base}.old-999-aa11`)).toBe(false);
    expect(existsSync(`${base}.building-999-aa11`)).toBe(false);
  });

  it("元の場所があれば *.old-* は消す。拒否：生きている pid の *.old-* は触らない", () => {
    const dev = imageDir(home, "dev");
    dir(dev, "current");
    dir(`${dev}.old-999-aa11`, "previous");
    dir(`${dev}.old-222-bb22`, "previous");
    cleanupImageLeftovers(home, { isAlive, tmpDir: tmp });
    expect(readFileSync(join(dev, "current"), "utf8")).toBe("current");
    expect(existsSync(`${dev}.old-999-aa11`)).toBe(false);
    expect(existsSync(`${dev}.old-222-bb22`)).toBe(true);
  });

  it("一時フォルダ（aicoop-image-<pid>-*・aicoop-browser-bundle-<pid>-*）も、pid が生きていないものだけ消す。拒否：pid のない前の版の名前・ほかの名前は消さない", () => {
    dir(join(tmp, "aicoop-image-999-AbC123"));
    dir(join(tmp, "aicoop-browser-bundle-999-XyZ789"));
    dir(join(tmp, "aicoop-image-111-Live01"));
    dir(join(tmp, "aicoop-image-AbC123"));
    dir(join(tmp, "someone-else-999-x"));
    cleanupImageLeftovers(home, { isAlive, tmpDir: tmp });
    expect(existsSync(join(tmp, "aicoop-image-999-AbC123"))).toBe(false);
    expect(existsSync(join(tmp, "aicoop-browser-bundle-999-XyZ789"))).toBe(false);
    expect(existsSync(join(tmp, "aicoop-image-111-Live01"))).toBe(true);
    expect(existsSync(join(tmp, "aicoop-image-AbC123"))).toBe(true);
    expect(existsSync(join(tmp, "someone-else-999-x"))).toBe(true);
  });

  it("tmpDir: null なら、一時フォルダは見ない（制御サーバーの起動のとき）", () => {
    dir(join(tmp, "aicoop-image-999-AbC123"));
    dir(`${imageDir(home)}.building-999-aa11`);
    cleanupImageLeftovers(home, { isAlive, tmpDir: null });
    expect(existsSync(join(tmp, "aicoop-image-999-AbC123"))).toBe(true);
    expect(existsSync(`${imageDir(home)}.building-999-aa11`)).toBe(false);
  });

  it("拒否：イメージの置き場所のほかの名前（base・groups の部署・ロック）は消さない", () => {
    dir(imageDir(home));
    dir(imageDir(home, "dev"));
    acquireImageBuildLock(home, { pid: 999, group: null, isAlive: () => true });
    expect(cleanupImageLeftovers(home, { isAlive, tmpDir: tmp })).toEqual([]);
    expect(existsSync(imageDir(home))).toBe(true);
    expect(existsSync(imageDir(home, "dev"))).toBe(true);
    expect(existsSync(imageBuildLockPath(home))).toBe(true);
  });
});
