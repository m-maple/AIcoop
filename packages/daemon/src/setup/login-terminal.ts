/**
 * D-105・D-106：準備の画面の「ログインの窓を開く」。WSL2 の中の制御サーバーが、Windows の側にターミナルの窓を開き、
 * その中で `aicoop login --pause`（GitHub は `aicoop login --github --pause`）を動かす。
 *
 * - 起こすのは `cmd.exe /d /c start wsl.exe -d <ディストリ> -u <ユーザー> --cd ~ -e aicoop login ... ` だけ
 * - ディストリは `WSL_DISTRO_NAME`（D-75 と同じ形）、ユーザーは制御サーバーのプロセスのユーザー。どちらも形が違えば開かない
 * - `cmd.exe` が読む引数は、どれも空白・引用符・`cmd.exe` の特別な文字（`&|<>^%"()!` など）を含まない形だけ。
 *   オーナーの入力は引数に入れない（道の本文は空）
 * - シェルを通さず引数の配列で、切り離して起こす（入出力はつながない）。窓の画面と入力は、制御サーバーに来ない
 *   （ログインは窓の中の公式の Claude Code・gh がする。トークン・URL・コードを受け取らない。D-77）
 * - `WSL_INTEROP` は NT-12 のとおり替える（D-75 と同じ）
 * - 同じ種類の窓は10秒に1つまで
 * - プロセスの起動は差し込む（テストで本物の窓を開かない。startDaemon の既定は開かない）
 */
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { posix } from "node:path";
import type { LoginTerminalResponse } from "@aicoop/shared/api";
import { isWslHost, wslInteropEnv } from "../notify/desktop.ts";
import { which as findCommand } from "./host.ts";

export type LoginTarget = "claude" | "github";

/** WSL から見た Windows の cmd.exe の場所（PATH に Windows のフォルダがないとき） */
export const WINDOWS_CMD = "/mnt/c/Windows/System32/cmd.exe";

/** ディストリの名前（D-75 と同じ） */
const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Linux のユーザー名（Debian・Ubuntu の既定の形） */
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
/** cmd.exe が読む引数として通す形（空白・引用符・cmd.exe の特別な文字を含まない） */
const SAFE_ARG = /^[A-Za-z0-9._~/:=-]+$/;
/** 同じ種類の窓を開き直せるまでの長さ */
export const LOGIN_TERMINAL_COOLDOWN_MS = 10_000;

export interface LoginTerminalHost {
  readonly platform: NodeJS.Platform;
  /** WSL の中か（/proc/version に microsoft） */
  isWsl(): boolean;
  readonly env: NodeJS.ProcessEnv;
  which(command: string): string | null;
  exists(path: string): boolean;
  /** 制御サーバーのプロセスのユーザー名（読めなければ null） */
  userName(): string | null;
  /** OS のホーム */
  readonly userHome: string;
  /** daemon.home */
  readonly home: string;
}

export type LoginTerminalChoice =
  | {
      readonly kind: "wsl";
      readonly command: string;
      readonly distro: string;
      readonly user: string;
      /** 既定（~/.aicoop）でなければ --home に渡す daemon.home */
      readonly home: string | null;
    }
  | { readonly kind: "none"; readonly wsl: boolean };

export function selectLoginTerminal(host: LoginTerminalHost): LoginTerminalChoice {
  if (host.platform !== "linux" || !host.isWsl()) return { kind: "none", wsl: false };
  const none = { kind: "none", wsl: true } as const;
  const distro = host.env.WSL_DISTRO_NAME;
  if (distro === undefined || !DISTRO_NAME.test(distro)) return none;
  const user = host.userName();
  if (user === null || !USER_NAME.test(user)) return none;
  const isDefaultHome =
    posix.resolve(host.home) === posix.resolve(posix.join(host.userHome, ".aicoop"));
  const home = isDefaultHome ? null : host.home;
  if (home !== null && (!SAFE_ARG.test(home) || !home.startsWith("/"))) return none;
  const command = host.which("cmd.exe") ?? (host.exists(WINDOWS_CMD) ? WINDOWS_CMD : null);
  if (command === null) return none;
  return { kind: "wsl", command, distro, user, home };
}

export interface LoginTerminalCommand {
  readonly command: string;
  readonly args: readonly string[];
  /** cmd.exe が「UNC のパスは使えない」と言わないよう、Windows のフォルダで起こす */
  readonly cwd: string;
}

export function loginTerminalCommand(
  choice: LoginTerminalChoice,
  target: LoginTarget,
): LoginTerminalCommand | null {
  if (choice.kind !== "wsl") return null;
  const args = [
    "/d",
    "/c",
    "start",
    "wsl.exe",
    "-d",
    choice.distro,
    "-u",
    choice.user,
    "--cd",
    "~",
    "-e",
    "aicoop",
    "login",
    ...(target === "github" ? ["--github"] : []),
    "--pause",
    ...(choice.home !== null ? ["--home", choice.home] : []),
  ];
  // 念のため、もう一度すべての引数を確かめる（拒否側）
  if (!args.every((a) => SAFE_ARG.test(a))) return null;
  return { command: choice.command, args, cwd: posix.dirname(choice.command) };
}

/** 切り離して起こす（待たない）。起こせなければ投げてよい */
export type LoginTerminalSpawn = (
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly cwd?: string },
) => void;

export type LoginTerminalResult =
  | { readonly kind: "opened"; readonly response: LoginTerminalResponse }
  | { readonly kind: "manual"; readonly response: LoginTerminalResponse }
  /** さっき同じ種類の窓を開いた（LOGIN_TERMINAL_COOLDOWN_MS の間） */
  | { readonly kind: "busy" };

export interface LoginTerminal {
  open(target: LoginTarget): LoginTerminalResult;
}

const LOGIN_COMMAND: Readonly<Record<LoginTarget, string>> = {
  claude: "aicoop login",
  github: "gh auth login",
};

function manual(target: LoginTarget, wsl: boolean): LoginTerminalResult {
  const where = wsl ? "WSL の Ubuntu のターミナル" : "ターミナル";
  return {
    kind: "manual",
    response: {
      opened: false,
      message: `${where}で ${LOGIN_COMMAND[target]} を実行してください`,
      command: LOGIN_COMMAND[target],
    },
  };
}

const OPENED_MESSAGE: Readonly<Record<LoginTarget, string>> = {
  claude:
    "ターミナルの窓を開きました。窓の中の案内に沿って、ブラウザで Claude のアカウントにログインしてください。終わると、この画面が自動で進みます",
  github:
    "ターミナルの窓を開きました。窓の中の案内に沿って、ブラウザで GitHub にログインしてください。終わると、この画面が自動で進みます",
};

export const spawnLoginTerminal: LoginTerminalSpawn = (command, args, options) => {
  const child = nodeSpawn(command, [...args], {
    detached: true,
    stdio: "ignore",
    shell: false,
    windowsHide: false,
    env: options.env,
    ...(options.cwd !== undefined && { cwd: options.cwd }),
  });
  // 起こせなかったとき（ENOENT など）に、プロセスを落とさない
  child.on("error", () => undefined);
  child.unref();
};

export function createLoginTerminal(opts: {
  readonly choice: LoginTerminalChoice;
  readonly spawn?: LoginTerminalSpawn;
  /** gh があるか（D-106 の3） */
  readonly which: (command: string) => string | null;
  /** 起こすときの環境変数のもと（既定は daemon のもの） */
  readonly env?: () => NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
  readonly now?: () => Date;
}): LoginTerminal {
  const { choice } = opts;
  const spawn = opts.spawn ?? spawnLoginTerminal;
  const exists = opts.exists ?? existsSync;
  const now = opts.now ?? (() => new Date());
  const last = new Map<LoginTarget, number>();
  return {
    open(target) {
      if (target === "github" && opts.which("gh") === null) {
        return {
          kind: "manual",
          response: {
            opened: false,
            message:
              "GitHub CLI（gh）が入っていません。WSL の Ubuntu のターミナルで sudo apt install gh を実行してから、もう一度押してください",
            command: "sudo apt install gh",
          },
        };
      }
      const cmd = loginTerminalCommand(choice, target);
      if (cmd === null) return manual(target, choice.kind === "wsl" || choice.wsl);
      const at = now().getTime();
      const before = last.get(target);
      if (before !== undefined && at - before < LOGIN_TERMINAL_COOLDOWN_MS && at >= before) {
        return { kind: "busy" };
      }
      try {
        spawn(cmd.command, cmd.args, {
          env: wslInteropEnv(opts.env?.() ?? process.env, exists),
          ...(exists(cmd.cwd) && { cwd: cmd.cwd }),
        });
      } catch {
        return manual(target, true);
      }
      last.set(target, at);
      return {
        kind: "opened",
        response: { opened: true, message: OPENED_MESSAGE[target], command: LOGIN_COMMAND[target] },
      };
    },
  };
}

/** 窓を開かない（startDaemon の既定。テストで本物の窓を開かない） */
export const NO_LOGIN_TERMINAL: LoginTerminal = {
  open: (target) => manual(target, false),
};

function currentUserName(): string | null {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}

/** この PC の本物（`aicoop daemon` が startDaemon に差し込む） */
export function defaultLoginTerminal(home: string): LoginTerminal {
  const which = (command: string) => findCommand(command);
  return createLoginTerminal({
    choice: selectLoginTerminal({
      platform: process.platform,
      isWsl: isWslHost,
      env: process.env,
      which,
      exists: (path) => existsSync(path),
      userName: currentUserName,
      userHome: homedir(),
      home,
    }),
    which,
  });
}
