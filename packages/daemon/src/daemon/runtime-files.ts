/**
 * `runtime/` に置く、daemon が動いているあいだだけのファイル（6.1、9.2）。
 *
 * - `daemon.json`：CLI が daemon を見つけるための pid・ポート（`DaemonInfo`）と、
 *   プロセスの印（`process_identity`。Linux だけ。D-207）
 * - `api_token`：ローカルAPI のトークン（0600。起動ごとに作り直す）
 * - `daemon.lock`：同じ home で2つの daemon が同時に起動しないための鍵（1行目は pid、2行目はプロセスの印）。
 *   `daemon.json` は待ち受けを始めてから書くので、それより前の二重起動はこの鍵で防ぐ
 *
 * pid は使い回される（WSL2 を起動し直すと、起動の順が同じなので前と同じ pid になりやすい）。
 * そこで、pid が動いていても、書いたときの印といまの印が違えば、残ったものとして片付ける（8.6 の6、D-207）
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type { DaemonInfo } from "../api/contract.ts";

function errorCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string"
    ? e.code
    : undefined;
}

/** 本人だけが読み書きできるファイル（0600）を、書きかけを見せずに置き換える */
export function writePrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** `daemon.json` に書くもの。プロセスの印は `DaemonInfo`（`GET /status` に出る）の外に置く（D-207 の1） */
export interface DaemonRecord {
  readonly info: DaemonInfo;
  /** 書いた daemon のプロセスの印。前の版が書いたもの・Linux 以外では null */
  readonly processIdentity: string | null;
}

/** `daemon.json` の中身（印があれば `process_identity` に足す） */
export function daemonInfoFileContent(info: DaemonInfo, processIdentity: string | null): string {
  const record = processIdentity === null ? info : { ...info, process_identity: processIdentity };
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** `daemon.json` を、プロセスの印とともに読む。なければ・読めなければ null */
export function readDaemonRecord(path: string): DaemonRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const v = parsed as Record<string, unknown>;
  if (typeof v.pid !== "number" || typeof v.port !== "number") return null;
  return {
    info: {
      pid: v.pid,
      port: v.port,
      started_at: typeof v.started_at === "string" ? v.started_at : "",
      home: typeof v.home === "string" ? v.home : "",
      version: typeof v.version === "string" ? v.version : "",
    },
    processIdentity:
      typeof v.process_identity === "string" && v.process_identity !== ""
        ? v.process_identity
        : null,
  };
}

/** `daemon.json` を読む。なければ・読めなければ null */
export function readDaemonInfo(path: string): DaemonInfo | null {
  return readDaemonRecord(path)?.info ?? null;
}

/** その pid のプロセスが動いているか（権限がなくて確かめられないものは、動いているとみなす） */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errorCode(e) === "EPERM";
  }
}

/** pid のプロセスの印を読むもの。読めなければ null（D-207 の1） */
export type ProcessIdentityReader = (pid: number) => string | null;

const BOOT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** `/proc/<pid>/stat` の、名前（2番目）のあとの項目のうち、開始時刻（22番目）の位置 */
const STARTTIME_AFTER_COMM = 22 - 3;

/**
 * boot_id と `/proc/<pid>/stat` から、プロセスの印 `linux:<boot_id>:<開始時刻>` を作る（D-207 の1）。
 * 開始時刻は起動してからのクロックの数なので、起動をまたぐと同じ値になりうる。boot_id と合わせて見分ける。
 * 形が違えば null
 */
export function processIdentityFrom(bootId: string, stat: string): string | null {
  const boot = bootId.trim();
  if (!BOOT_ID_PATTERN.test(boot)) return null;
  // 名前（括弧の中）には空白や ) が入りうるので、最後の ) のあとから数える
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const start = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[STARTTIME_AFTER_COMM];
  if (start === undefined || !/^\d+$/.test(start)) return null;
  return `linux:${boot}:${start}`;
}

/** この PC で、pid のプロセスの印を読む。Linux だけ。読めなければ（動いていない・Linux 以外）null */
export function readProcessIdentity(pid: number): string | null {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    return processIdentityFrom(
      readFileSync("/proc/sys/kernel/random/boot_id", "utf8"),
      readFileSync(`/proc/${pid}/stat`, "utf8"),
    );
  } catch {
    return null;
  }
}

/**
 * `daemon.json`・鍵に書いたプロセスが、まだ動いているか（8.6 の6、D-207 の2・3）。
 * pid が動いていても、書いたときの印といまの印が違えば、使い回された pid なので動いていない。
 * 印を書いていない（前の版・Linux 以外）か、いまの印を読めなければ、pid が動いている限り動いているとみなす（拒否側）
 */
export function isRecordedProcessAlive(
  pid: number,
  recordedIdentity: string | null,
  readIdentity: ProcessIdentityReader = readProcessIdentity,
): boolean {
  if (!isProcessAlive(pid)) return false;
  if (recordedIdentity === null) return true;
  const current = readIdentity(pid);
  return current === null || current === recordedIdentity;
}

/**
 * 鍵（`daemon.lock`・`wsl-keepalive.lock`）の持ち主が動いていれば、その pid。鍵がない・読めない形・持ち主が
 * 動いていない・印が違う（使い回された pid。D-207 の2）なら null。鍵には触らない（D-399 の2・3）
 */
export function liveLockOwner(
  path: string,
  readIdentity: ProcessIdentityReader = readProcessIdentity,
): number | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const [pidLine, identityLine] = text.trim().split("\n");
  const pidText = pidLine?.trim() ?? "";
  if (!/^[1-9][0-9]{0,9}$/.test(pidText)) return null;
  const pid = Number(pidText);
  return isRecordedProcessAlive(pid, identityLine?.trim() || null, readIdentity) ? pid : null;
}

export interface DaemonLock {
  /** 鍵を外す（中身が自分の書いたもののときだけ消す） */
  release(): void;
}

export type AcquireLockResult =
  | { readonly ok: true; readonly lock: DaemonLock }
  | { readonly ok: false; readonly pid: number };

/**
 * 鍵を取る。ほかの動いているプロセス（同じプロセスの別の daemon も）が持っていれば取れない。
 * 持ち主のプロセスが動いていない古い鍵（pid が使い回されて、印が違うものを含む。D-207）は、消してから取り直す。
 * 中身は、1行目が pid、2行目がプロセスの印（読めなければ pid だけ）
 */
export function acquireDaemonLock(
  path: string,
  readIdentity: ProcessIdentityReader = readProcessIdentity,
): AcquireLockResult {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const myIdentity = readIdentity(process.pid);
  const mine = myIdentity === null ? String(process.pid) : `${process.pid}\n${myIdentity}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, mine);
      } finally {
        closeSync(fd);
      }
      return {
        ok: true,
        lock: {
          release() {
            try {
              if (readFileSync(path, "utf8").trim() === mine) rmSync(path, { force: true });
            } catch {
              // すでにない
            }
          },
        },
      };
    } catch (e) {
      if (errorCode(e) !== "EEXIST") throw e;
    }
    let owner = Number.NaN;
    let ownerIdentity: string | null = null;
    try {
      const [pidLine, identityLine] = readFileSync(path, "utf8").trim().split("\n");
      owner = Number(pidLine?.trim());
      ownerIdentity = identityLine?.trim() || null;
    } catch {
      // 読めなければ古いものとして扱う
    }
    if (isRecordedProcessAlive(owner, ownerIdentity, readIdentity))
      return { ok: false, pid: owner };
    rmSync(path, { force: true });
  }
  return { ok: false, pid: Number.NaN };
}
