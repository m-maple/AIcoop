/**
 * D-398：WSL2 のディストリを、制御サーバーが動いているあいだ開いたままにする。
 *
 * WSL は、ディストリにつないだ Windows の `wsl.exe` が1つもなくなると、中でプロセスが動いていても、数秒でその
 * ディストリを止める。制御サーバーは、それを起こした `wsl.exe` より長く動くので、Windows の側から
 * `wsl.exe` を1つつないだままにする。その中では `aicoop keepalive`（D-399）が動き、制御サーバーがいなくなると
 * 終わる。
 *
 * - 起こすのは `wsl.exe -d <ディストリ> -u <ユーザー> --cd ~ --exec <node> <aicoop.ts> keepalive --home <home>`
 *   だけ（D-403）。`wsl.exe` は D-75 と同じ探し方で見つけたものをじかに起こす。interop で切り離して起こした
 *   `wsl.exe` は窓を出さず、起こしたセッションが終わっても残る。`conhost.exe --headless` を通すと、入出力が
 *   ないのですぐに終わり、何も起こさなかった（オーナーの PC で確かめた）
 * - ディストリ・ユーザー・パスは、どれも決まった形のときだけ（D-75・D-105 と同じ）。シェルを通さず、引数の配列で、
 *   切り離して起こす
 * - `WSL_INTEROP` は、init のもの（`/run/WSL/1_interop`）があればいつもそれにする（制御サーバーを起こした
 *   セッションの wsl.exe が終わっても、そのセッションに頼らない）
 * - 鍵（`runtime/wsl-keepalive.lock`）を持つ生きた `aicoop keepalive` があれば起こさない（1つだけ）
 * - プロセスの起動は差し込む（テストで本物の wsl.exe を起こさない。startDaemon の既定は起こさない）
 */
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { posix } from "node:path";
import { liveLockOwner } from "../daemon/runtime-files.ts";
import { isWslHost } from "../notify/desktop.ts";
import { aicoopPaths } from "../paths.ts";
import { which } from "../setup/host.ts";
import { WINDOWS_WSL } from "./wsl-terminate.ts";

/** WSL の init の interop のソケット（どのセッションが終わっても残る） */
const INIT_INTEROP = "/run/WSL/1_interop";
/** ディストリの名前（D-75 と同じ） */
const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Linux のユーザー名（D-105 と同じ） */
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
/** wsl.exe が読む引数として通す形（D-105 と同じ。空白・引用符・特別な文字を含まない） */
const SAFE_ARG = /^[A-Za-z0-9._~/:=-]+$/;

/** 確かめる間隔（WSL が止める8秒より短く） */
export const KEEPALIVE_CHECK_MS = 2_000;
/** 起こしてから、起こし直すまで（立ち上がりの途中） */
export const KEEPALIVE_RESPAWN_MS = 15_000;
/** 続けて現れなかったあとに、起こし直す間隔 */
export const KEEPALIVE_SLOW_RESPAWN_MS = 5 * 60_000;
/** この回数続けて現れなければ、警告を書いて間を空ける */
export const KEEPALIVE_MAX_MISSES = 3;

export interface KeepAliveHost {
  readonly platform: NodeJS.Platform;
  /** WSL の中か（/proc/version に microsoft） */
  isWsl(): boolean;
  readonly env: NodeJS.ProcessEnv;
  which(command: string): string | null;
  exists(path: string): boolean;
  /** 制御サーバーのプロセスのユーザー名（読めなければ null） */
  userName(): string | null;
}

export type KeepAliveChoice =
  | {
      readonly kind: "wsl";
      /** wsl.exe（WSL から見たパス。D-403） */
      readonly command: string;
      readonly args: readonly string[];
      /** 起こす場所（Windows のフォルダ。wsl.exe のあるフォルダ） */
      readonly cwd: string;
    }
  /** 起こさない。`wsl` は WSL2 の中か、`reason` は WSL2 なのに起こせない理由（ログに書く） */
  | { readonly kind: "none"; readonly wsl: boolean; readonly reason: string | null };

const absoluteSafe = (path: string | undefined): path is string =>
  path?.startsWith("/") === true && SAFE_ARG.test(path);

/**
 * 起こすものを決める。`self` は制御サーバーと同じ Node.js と aicoop.ts（`aicoop start` が裏で起こすときと同じ）、
 * `home` は daemon.home
 */
export function selectWslKeepAlive(
  host: KeepAliveHost,
  opts: { readonly home: string; readonly self: readonly string[] },
): KeepAliveChoice {
  if (host.platform !== "linux" || !host.isWsl()) return { kind: "none", wsl: false, reason: null };
  const none = (reason: string): KeepAliveChoice => ({ kind: "none", wsl: true, reason });
  const distro = host.env.WSL_DISTRO_NAME;
  if (distro === undefined || !DISTRO_NAME.test(distro)) {
    return none("WSL_DISTRO_NAME（ディストリの名前）が読めないか、形が違います");
  }
  const user = host.userName();
  if (user === null || !USER_NAME.test(user)) {
    return none("制御サーバーのユーザー名が読めないか、形が違います");
  }
  const [node, script, ...rest] = opts.self;
  if (rest.length > 0 || !absoluteSafe(node) || !absoluteSafe(script) || !absoluteSafe(opts.home)) {
    return none(
      "Node.js・aicoop・設定の置き場所のパスに、wsl.exe に渡せない文字（空白・引用符など）があります",
    );
  }
  // D-75 と同じ探し方。conhost.exe は通さない（D-403）
  const wsl = host.which("wsl.exe") ?? (host.exists(WINDOWS_WSL) ? WINDOWS_WSL : null);
  if (wsl === null) return none("Windows の wsl.exe が見つかりません");
  const args = [
    "-d",
    distro,
    "-u",
    user,
    "--cd",
    "~",
    "--exec",
    node,
    script,
    "keepalive",
    "--home",
    opts.home,
  ];
  // 念のため、もう一度すべての引数を確かめる（拒否側）
  if (!args.every((a) => SAFE_ARG.test(a))) return none("wsl.exe に渡せない引数があります");
  // UNC のパスで起こさないよう、wsl.exe のある Windows のフォルダ（ふつうは System32）で起こす
  return { kind: "wsl", command: wsl, args, cwd: posix.dirname(wsl) };
}

/**
 * 起こすときの環境変数（D-398 の4）。init の interop のソケットがあれば、引き継いだものが生きていても
 * いつもそれにする（制御サーバーを起こしたセッションに頼らない）。なければ引き継いだもの
 */
export function keepAliveSpawnEnv(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): NodeJS.ProcessEnv {
  return exists(INIT_INTEROP) ? { ...env, WSL_INTEROP: INIT_INTEROP } : env;
}

/** 切り離して起こす（待たない）。起こせなければ投げてよい */
export type KeepAliveSpawn = (
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly cwd?: string },
) => void;

/**
 * 起こすときの Node.js の設定（D-403 の3）。シェルなし・切り離し・入出力なし。オーナーの PC で、この形で
 * `wsl.exe` をじかに起こすと効いた
 */
export function keepAliveSpawnOptions(options: Parameters<KeepAliveSpawn>[2]): SpawnOptions {
  return {
    detached: true,
    stdio: "ignore",
    shell: false,
    windowsHide: true,
    env: options.env,
    ...(options.cwd !== undefined && { cwd: options.cwd }),
  };
}

export const spawnKeepAlive: KeepAliveSpawn = (command, args, options) => {
  const child = nodeSpawn(command, [...args], keepAliveSpawnOptions(options));
  // 起こせなかったとき（ENOENT など）に、プロセスを落とさない
  child.on("error", () => undefined);
  child.unref();
};

/** 制御サーバーのログ（pino の Logger が満たす形） */
export interface KeepAliveLog {
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
}

export interface WslKeepAlive {
  /** 確かめて、要れば起こす（D-398 の5。制御サーバーが2秒ごとに呼ぶ）。投げない */
  check(log: KeepAliveLog): void;
}

export function createWslKeepAlive(opts: {
  readonly choice: KeepAliveChoice;
  /** 鍵を持つ生きた `aicoop keepalive` の pid（なければ null） */
  readonly holder: () => number | null;
  readonly spawn?: KeepAliveSpawn;
  /** 起こすときの環境変数のもと（既定は daemon のもの） */
  readonly env?: () => NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
  /** いまの時刻（ミリ秒） */
  readonly now?: () => number;
}): WslKeepAlive {
  const { choice } = opts;
  const spawn = opts.spawn ?? spawnKeepAlive;
  const exists = opts.exists ?? existsSync;
  const now = opts.now ?? Date.now;
  /** 最後に見つけた持ち主（ログを1回にする） */
  let seen: number | null = null;
  let lastSpawnAt: number | null = null;
  /** 起こしたが、まだ現れていない */
  let pending = false;
  /** 続けて現れなかった回数 */
  let misses = 0;
  let warnedChoice = false;
  let warnedSpawn = false;
  return {
    check(log) {
      try {
        if (choice.kind === "none") {
          if (choice.wsl && !warnedChoice) {
            warnedChoice = true;
            log.warn(
              {},
              `WSL のディストリを開いたままにできません（${choice.reason ?? "理由が分かりません"}）。ほかに開いている wsl.exe がなくなると、ディストリと一緒に制御サーバーも止まります（D-398）`,
            );
          }
          return;
        }
        const pid = opts.holder();
        if (pid !== null) {
          if (seen !== pid) {
            seen = pid;
            log.info({ pid }, "WSL のディストリを開いたままにしています（D-398）");
          }
          pending = false;
          misses = 0;
          // 現れたものが終わったら、待たずに起こし直す（15秒あけるのは、起こしてまだ現れないあいだだけ）
          lastSpawnAt = null;
          return;
        }
        seen = null;
        const t = now();
        if (pending && lastSpawnAt !== null && t - lastSpawnAt >= KEEPALIVE_RESPAWN_MS) {
          pending = false;
          misses++;
          if (misses === KEEPALIVE_MAX_MISSES) {
            log.warn(
              { tries: misses },
              "WSL のディストリを開いたままにする wsl.exe を起こしても、現れません。5分ごとに起こし直します（WSL の interop が切られていないか確かめてください。D-398・D-401）",
            );
          }
        }
        const spacing =
          misses >= KEEPALIVE_MAX_MISSES ? KEEPALIVE_SLOW_RESPAWN_MS : KEEPALIVE_RESPAWN_MS;
        if (lastSpawnAt !== null && t - lastSpawnAt < spacing) return;
        lastSpawnAt = t;
        try {
          spawn(choice.command, choice.args, {
            env: keepAliveSpawnEnv(opts.env?.() ?? process.env, exists),
            ...(exists(choice.cwd) && { cwd: choice.cwd }),
          });
        } catch (error) {
          if (!warnedSpawn) {
            warnedSpawn = true;
            log.warn(
              { err: error instanceof Error ? error.message : String(error) },
              "WSL のディストリを開いたままにする wsl.exe を起こせませんでした（D-398）",
            );
          }
          return;
        }
        warnedSpawn = false;
        pending = true;
        log.info({}, "WSL のディストリを開いたままにする wsl.exe を起こしました（D-398）");
      } catch {
        // 確かめの失敗で、制御サーバーを止めない
      }
    },
  };
}

function currentUserName(): string | null {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}

/**
 * この PC の本物（`aicoop daemon` が startDaemon に差し込む）。`self` は制御サーバーと同じ Node.js と aicoop.ts
 */
export function defaultWslKeepAlive(home: string, self: readonly string[]): WslKeepAlive {
  const lock = aicoopPaths(home).wslKeepAliveLock;
  return createWslKeepAlive({
    choice: selectWslKeepAlive(
      {
        platform: process.platform,
        isWsl: isWslHost,
        env: process.env,
        which: (command) => which(command),
        exists: (path) => existsSync(path),
        userName: currentUserName,
      },
      { home, self },
    ),
    holder: () => liveLockOwner(lock),
  });
}
