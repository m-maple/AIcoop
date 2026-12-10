/**
 * 既定のブラウザで承認アプリの URL を開くコマンド（5.14 の1、D-342）。
 *
 * - 開くのは `http://localhost:<ポート>/app/` で始まり、そのあとが英数字と `/#?=._~-` だけの URL に限る
 *   （ポートは先頭が0でない1〜65535）。ほかの形は、どの OS のコマンドにも渡さない（拒否側）
 * - macOS：`open`
 * - WSL（/proc/version に microsoft）：`wslview`（wslu）。なければ Windows の `cmd.exe /d /c start <URL>`
 *   （PATH の cmd.exe、なければ /mnt/c/Windows/System32/cmd.exe）。cmd.exe は URL を読むので、上の文字だけにしている
 * - Linux：`xdg-open`（画面（`DISPLAY`・`WAYLAND_DISPLAY`）があるときだけ）
 * - そのほか（Windows で直接動かしたときなど）：開かない
 *
 * シェルは通さず、URL は引数1つとして渡す。開くのは既定のブラウザで、決まったブラウザは選ばない。
 */
import { posix } from "node:path";
import type { CliContext } from "./context.ts";

/** WSL から見た Windows の cmd.exe の場所（PATH に Windows のフォルダがないとき。D-105 と同じ） */
export const WINDOWS_CMD = "/mnt/c/Windows/System32/cmd.exe";

/** D-342 の1：開いてよい URL。`$` は入力の終わりだけに一致する（m を付けない） */
const APP_URL = /^http:\/\/localhost:([1-9][0-9]{0,4})\/app\/[A-Za-z0-9/#?=._~-]*$/;

export function isOpenableAppUrl(url: string): boolean {
  const m = APP_URL.exec(url);
  return m !== null && Number(m[1]) <= 65535;
}

export interface BrowserCommand {
  readonly argv: readonly string[];
  /** 起こす場所（cmd.exe が「UNC のパスは使えない」と言わないよう、Windows のフォルダで） */
  readonly cwd?: string;
  /** Windows のプログラム（`WSL_INTEROP` を替える。D-342 の2） */
  readonly windowsInterop?: true;
}

function hasDisplay(ctx: CliContext): boolean {
  return Boolean(ctx.env.DISPLAY) || Boolean(ctx.env.WAYLAND_DISPLAY);
}

export function browserCommand(ctx: CliContext, url: string): BrowserCommand | null {
  if (!isOpenableAppUrl(url)) return null;
  const { deps, platform } = ctx;
  if (platform === "darwin") return deps.which("open") === null ? null : { argv: ["open", url] };
  if (platform !== "linux") return null;
  if (deps.isWsl()) {
    if (deps.which("wslview") !== null) return { argv: ["wslview", url] };
    const cmd = deps.which("cmd.exe") ?? (deps.isFile(WINDOWS_CMD) ? WINDOWS_CMD : null);
    if (cmd === null) return null;
    return {
      argv: [cmd, "/d", "/c", "start", url],
      cwd: posix.dirname(cmd),
      windowsInterop: true,
    };
  }
  if (!hasDisplay(ctx)) return null;
  return deps.which("xdg-open") === null ? null : { argv: ["xdg-open", url] };
}

/** この PC でブラウザを開けそうか（トークンを受け取る前に確かめる。D-340 の4） */
export function canOpenBrowser(ctx: CliContext, port: number): boolean {
  return browserCommand(ctx, `http://localhost:${port}/app/`) !== null;
}

/** 開けたら true。開けなくても投げない（URL を出してあるので、失敗にしない） */
export async function openInBrowser(ctx: CliContext, url: string): Promise<boolean> {
  const command = browserCommand(ctx, url);
  if (command === null) return false;
  const { argv, ...options } = command;
  try {
    return await ctx.deps.launchDetached(argv, options);
  } catch {
    return false;
  }
}
