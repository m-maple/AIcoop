/**
 * daemon が使う srt の箱のドライバー（D-50・D-51）。
 * 箱からは `daemon.home` とオーナーのホームを読めなくし、箱の一時フォルダは `daemon.home` の `runtime/` に作る
 * （ほかの箱の一時フォルダは読めない）。
 */
import { homedir } from "node:os";
import { createSrtDriver } from "@aicoop/box-srt";
import type { BoxDriver } from "@aicoop/shared";
import { type AicoopPaths, aicoopPaths } from "../paths.ts";

export function srtDriverOptions(
  paths: Pick<AicoopPaths, "home" | "runtimeDir">,
  ownerHome: string = homedir(),
): { denyRead: string[]; tmpParent: string } {
  return { denyRead: [...new Set([paths.home, ownerHome])], tmpParent: paths.runtimeDir };
}

/**
 * `daemon.home`（`~/.aicoop`）を受け取って、srt の箱のドライバーを作る。
 * `onProxyError` は、資格プロキシ（D-54）の判定・外への送信で例外が起きたときに呼ぶ（ログ用）
 */
export function createDaemonSrtDriver(
  home: string,
  onProxyError?: (error: unknown) => void,
): BoxDriver {
  return createSrtDriver({
    ...srtDriverOptions(aicoopPaths(home)),
    ...(onProxyError === undefined ? {} : { onProxyError }),
  });
}
