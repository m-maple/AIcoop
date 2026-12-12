import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../testing/state-db.ts";
import {
  acquireDaemonLock,
  isRecordedProcessAlive,
  liveLockOwner,
  type ProcessIdentityReader,
  processIdentityFrom,
  readProcessIdentity,
} from "./runtime-files.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function lockPath(): string {
  const dir = tempDir();
  cleanups.push(() => dir.cleanup());
  return join(dir.path, "runtime", "daemon.lock");
}

const BOOT = "0f6d3c1e-2b9a-4c7e-9d51-6a8f0b2c4e7d";
const OTHER_BOOT = "8c2e5a90-1d4f-4b3a-a6e7-3f9c0d1b2a58";

/** `/proc/<pid>/stat` の形（22番目が開始時刻） */
function stat(pid: number, comm: string, start: number): string {
  const rest = Array.from({ length: 49 }, (_, i) => (i === 19 ? String(start) : String(i + 3)));
  rest[0] = "S";
  return `${pid} (${comm}) ${rest.join(" ")}\n`;
}

/** どの pid にも同じ印を返す（テスト用） */
const constantIdentity =
  (identity: string | null): ProcessIdentityReader =>
  () =>
    identity;

describe("プロセスの印（8.6 の6、D-207）", () => {
  it("D-207 の1：boot_id と /proc/<pid>/stat の22番目（開始時刻）から linux:<boot_id>:<開始時刻> を作る", () => {
    expect(processIdentityFrom(`${BOOT}\n`, stat(509, "node", 1234))).toBe(`linux:${BOOT}:1234`);
  });

  it("D-207 の1：プロセスの名前に空白や ) があっても、最後の ) のあとから数える", () => {
    expect(processIdentityFrom(BOOT, stat(509, "a) b (c", 98765))).toBe(`linux:${BOOT}:98765`);
  });

  it.each([
    ["boot_id の形が違う", "not-a-boot-id", stat(509, "node", 1)],
    ["boot_id が空", "", stat(509, "node", 1)],
    ["stat に ) がない", BOOT, "509 node S 1 2 3"],
    ["stat の項目が足りない", BOOT, "509 (node) S 1 2 3"],
    ["開始時刻が数字でない", BOOT, stat(509, "node", 777).replace(" 777 ", " x ")],
  ])("D-207 の3：読めない形（%s）なら印なし（null）", (_name, bootId, statText) => {
    expect(processIdentityFrom(bootId, statText)).toBeNull();
  });

  it.runIf(process.platform === "linux")(
    "D-207 の1（Linux）：このプロセスの印を読める。何度読んでも同じで、別のプロセスとは違う",
    async () => {
      const mine = readProcessIdentity(process.pid);
      expect(mine).toMatch(/^linux:[0-9a-f-]{36}:\d+$/);
      expect(readProcessIdentity(process.pid)).toBe(mine);

      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        stdio: "ignore",
      });
      cleanups.push(() => child.kill());
      await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
      const pid = child.pid ?? -1;
      const theirs = readProcessIdentity(pid);
      expect(theirs).toMatch(/^linux:[0-9a-f-]{36}:\d+$/);
      expect(theirs).not.toBe(mine);
      // 同じ起動なので boot_id は同じ
      expect(theirs?.split(":")[1]).toBe(mine?.split(":")[1]);
    },
  );

  it.runIf(process.platform !== "linux")("D-207 の1：Linux 以外では印を書かない（null）", () => {
    expect(readProcessIdentity(process.pid)).toBeNull();
  });

  it("D-207 の3：動いていない pid・形の悪い pid の印は null", () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(readProcessIdentity(dead)).toBeNull();
    expect(readProcessIdentity(0)).toBeNull();
    expect(readProcessIdentity(-1)).toBeNull();
    expect(readProcessIdentity(Number.NaN)).toBeNull();
  });
});

describe("書いたプロセスがまだ動いているか（isRecordedProcessAlive、D-207 の2・3）", () => {
  it("D-207 の2：pid が動いていても、いまの印が書いたときの印と違えば、動いていない（使い回された pid）", () => {
    const now = constantIdentity(`linux:${BOOT}:200`);
    expect(isRecordedProcessAlive(process.pid, `linux:${OTHER_BOOT}:200`, now)).toBe(false);
    expect(isRecordedProcessAlive(process.pid, `linux:${BOOT}:100`, now)).toBe(false);
  });

  it("印が同じなら、動いている", () => {
    const now = constantIdentity(`linux:${BOOT}:200`);
    expect(isRecordedProcessAlive(process.pid, `linux:${BOOT}:200`, now)).toBe(true);
  });

  it("拒否：D-207 の3：印を書いていなければ（前の版・Linux 以外）、pid が動いている限り動いているとみなす", () => {
    const now = constantIdentity(`linux:${BOOT}:200`);
    expect(isRecordedProcessAlive(process.pid, null, now)).toBe(true);
  });

  it("拒否：D-207 の3：いまの印を読めなければ、pid が動いている限り動いているとみなす", () => {
    expect(
      isRecordedProcessAlive(process.pid, `linux:${OTHER_BOOT}:1`, constantIdentity(null)),
    ).toBe(true);
  });

  it("pid が動いていなければ、印にかかわらず動いていない", () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const now = constantIdentity(`linux:${BOOT}:200`);
    expect(isRecordedProcessAlive(dead, `linux:${BOOT}:200`, now)).toBe(false);
    expect(isRecordedProcessAlive(dead, null, now)).toBe(false);
  });
});

describe("daemon.lock（acquireDaemonLock、D-207）", () => {
  it("D-207 の1：鍵の1行目に pid、2行目に印を書く。印がなければ pid だけ", () => {
    const withIdentity = lockPath();
    const a = acquireDaemonLock(withIdentity, constantIdentity(`linux:${BOOT}:200`));
    expect(a.ok).toBe(true);
    expect(readFileSync(withIdentity, "utf8")).toBe(`${process.pid}\nlinux:${BOOT}:200`);

    const without = lockPath();
    const b = acquireDaemonLock(without, constantIdentity(null));
    expect(b.ok).toBe(true);
    expect(readFileSync(without, "utf8")).toBe(String(process.pid));
  });

  it("D-207 の2：残った鍵の pid が自分と同じでも、印が違えば（WSL2 を起動し直した）、古い鍵として消して取る", () => {
    const path = lockPath();
    acquireDaemonLock(path, constantIdentity(`linux:${OTHER_BOOT}:200`));
    // 前の起動の鍵（同じ pid・違う boot_id）が残った
    const acquired = acquireDaemonLock(path, constantIdentity(`linux:${BOOT}:200`));
    expect(acquired.ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(`${process.pid}\nlinux:${BOOT}:200`);
  });

  it("拒否：同じプロセスの中で2つ目を取ろうとしても（印が同じ）、取れない", () => {
    const path = lockPath();
    const reader = constantIdentity(`linux:${BOOT}:200`);
    expect(acquireDaemonLock(path, reader).ok).toBe(true);
    expect(acquireDaemonLock(path, reader)).toEqual({ ok: false, pid: process.pid });
  });

  it("拒否：D-207 の3：前の版の鍵（pid だけ）で、その pid が動いていれば取れない", () => {
    const path = lockPath();
    acquireDaemonLock(path, constantIdentity(null));
    writeFileSync(path, String(process.pid));
    expect(acquireDaemonLock(path, constantIdentity(`linux:${BOOT}:200`))).toEqual({
      ok: false,
      pid: process.pid,
    });
  });

  it("拒否：D-207 の3：いまの印を読めなければ、pid が動いている限り取れない", () => {
    const path = lockPath();
    acquireDaemonLock(path, constantIdentity(`linux:${OTHER_BOOT}:200`));
    expect(acquireDaemonLock(path, constantIdentity(null))).toEqual({
      ok: false,
      pid: process.pid,
    });
  });

  it("外すときは、中身が自分の書いたものと同じときだけ消す", () => {
    const path = lockPath();
    const acquired = acquireDaemonLock(path, constantIdentity(`linux:${BOOT}:200`));
    if (!acquired.ok) throw new Error("取れなかった");
    writeFileSync(path, `${process.pid}\nlinux:${OTHER_BOOT}:200`);
    acquired.lock.release();
    expect(readFileSync(path, "utf8")).toBe(`${process.pid}\nlinux:${OTHER_BOOT}:200`);
  });
});

describe("鍵の持ち主が動いているか（liveLockOwner。D-399 の2・3）", () => {
  it("持ち主が動いていて、印が同じなら、その pid を返す", () => {
    const path = lockPath();
    const reader = constantIdentity(`linux:${BOOT}:200`);
    acquireDaemonLock(path, reader);
    expect(liveLockOwner(path, reader)).toBe(process.pid);
  });

  it("前の版の鍵（pid だけ）で、その pid が動いていれば、その pid を返す", () => {
    const path = lockPath();
    acquireDaemonLock(path, constantIdentity(null));
    expect(liveLockOwner(path, constantIdentity(`linux:${BOOT}:200`))).toBe(process.pid);
  });

  it("拒否：鍵がない・読めない形・持ち主が動いていない・印が違う（使い回された pid）なら null", () => {
    const missing = lockPath();
    expect(liveLockOwner(missing, constantIdentity(null))).toBeNull();

    const garbage = lockPath();
    acquireDaemonLock(garbage, constantIdentity(null));
    for (const text of ["", "abc", "-1", "0", "1.5", "12abc", "\n"]) {
      writeFileSync(garbage, text);
      expect(liveLockOwner(garbage, constantIdentity(null)), JSON.stringify(text)).toBeNull();
    }

    const dead = lockPath();
    acquireDaemonLock(dead, constantIdentity(null));
    writeFileSync(dead, String(spawnSync(process.execPath, ["-e", ""]).pid));
    expect(liveLockOwner(dead, constantIdentity(null))).toBeNull();

    const reused = lockPath();
    acquireDaemonLock(reused, constantIdentity(`linux:${OTHER_BOOT}:200`));
    expect(liveLockOwner(reused, constantIdentity(`linux:${BOOT}:200`))).toBeNull();
  });
});
