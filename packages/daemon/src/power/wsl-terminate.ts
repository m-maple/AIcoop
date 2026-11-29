/**
 * D-75：「AIcoop を終了」（5.14 の7）で制御サーバーが止まったあと、WSL2 のこのディストリだけを止める。
 *
 * - WSL2 の中（Linux で /proc/version に microsoft。NT-10 と同じ）で、`WSL_DISTRO_NAME` の形が正しく、
 *   `wsl.exe`（PATH か `/mnt/c/Windows/System32/wsl.exe`）があるときだけ止める
 * - 起こすのは `wsl.exe --terminate <ディストリ>` だけ。`--shutdown`（ほかのディストリ・Docker Desktop も
 *   止める）は使わない
 * - シェルを通さず、引数の配列で、切り離して（`detached`、入出力はつながない）起こす。ディストリの中の
 *   プロセスは自分が止まったあとまで残れないので、Windows の側の wsl.exe に頼む
 * - `WSL_INTEROP` は NT-12 のとおり、引き継いだソケットがなければ init のものに替える
 * - プロセスの起動は差し込む（テストで本物のディストリを止めない。startDaemon の既定は止めない）
 */
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isWslHost, wslInteropEnv } from "../notify/desktop.ts";
import { which } from "../setup/host.ts";

/** WSL から見た Windows の wsl.exe の場所（PATH に Windows のフォルダがないとき） */
export const WINDOWS_WSL = "/mnt/c/Windows/System32/wsl.exe";

/** ディストリの名前として受ける形（オプションに見えるもの・空白・区切りを入れない） */
const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface WslHost {
  readonly platform: NodeJS.Platform;
  /** WSL の中か（/proc/version に microsoft） */
  isWsl(): boolean;
  readonly env: NodeJS.ProcessEnv;
  which(command: string): string | null;
  exists(path: string): boolean;
}

export type DistroChoice =
  | { readonly kind: "wsl"; readonly command: string; readonly distro: string }
  | { readonly kind: "none"; readonly wsl: boolean };

export function selectDistroTerminator(host: WslHost): DistroChoice {
  if (host.platform !== "linux" || !host.isWsl()) return { kind: "none", wsl: false };
  const distro = host.env.WSL_DISTRO_NAME;
  if (distro === undefined || !DISTRO_NAME.test(distro)) return { kind: "none", wsl: true };
  const command = host.which("wsl.exe") ?? (host.exists(WINDOWS_WSL) ? WINDOWS_WSL : null);
  if (command === null) return { kind: "none", wsl: true };
  return { kind: "wsl", command, distro };
}

export function terminateCommand(
  choice: DistroChoice,
): { readonly command: string; readonly args: readonly string[] } | null {
  if (choice.kind !== "wsl") return null;
  return { command: choice.command, args: ["--terminate", choice.distro] };
}

/** 切り離して起こす（待たない）。起こせなければ投げてよい */
export type DetachedSpawn = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => void;

export interface DistroTerminator {
  /** 制御サーバーが WSL2 の中で動いているか */
  readonly wsl: boolean;
  /** 止めるディストリ。止めないなら null */
  readonly distro: string | null;
  /** 止めるコマンドを起こしたら true。止めない選択・起こせなかったときは false（投げない） */
  terminate(): boolean;
}

export const spawnDetached: DetachedSpawn = (command, args, env) => {
  const child = nodeSpawn(command, [...args], {
    detached: true,
    stdio: "ignore",
    shell: false,
    windowsHide: true,
    env,
  });
  // 起こせなかったとき（ENOENT など）に、プロセスを落とさない
  child.on("error", () => undefined);
  child.unref();
};

export function createDistroTerminator(opts: {
  readonly choice: DistroChoice;
  readonly spawn?: DetachedSpawn;
  /** 起こすときの環境変数のもと（既定は daemon のもの） */
  readonly env?: () => NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
}): DistroTerminator {
  const { choice } = opts;
  const spawn = opts.spawn ?? spawnDetached;
  const exists = opts.exists ?? existsSync;
  return {
    wsl: choice.kind === "wsl" || choice.wsl,
    distro: choice.kind === "wsl" ? choice.distro : null,
    terminate() {
      const cmd = terminateCommand(choice);
      if (cmd === null) return false;
      try {
        spawn(cmd.command, cmd.args, wslInteropEnv(opts.env?.() ?? process.env, exists));
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** 止めない（startDaemon の既定。テストで本物のディストリを止めない） */
export const NO_DISTRO_TERMINATOR: DistroTerminator = {
  wsl: false,
  distro: null,
  terminate: () => false,
};

/** この PC の本物（`aicoop daemon` が startDaemon に差し込む） */
export function defaultDistroTerminator(): DistroTerminator {
  return createDistroTerminator({
    choice: selectDistroTerminator({
      platform: process.platform,
      isWsl: isWslHost,
      env: process.env,
      which: (command) => which(command),
      exists: (path) => existsSync(path),
    }),
  });
}
