/**
 * `aicoop keepalive`（9.1、D-399）：WSL2 の中で、この home の制御サーバーが動いているあいだ待ち、いなくなって
 * 30秒たったら終わる。ディストリを開いたままにする Windows の `wsl.exe` の中で動く（D-398・D-400）。
 *
 * - WSL2 でない・設定がないときは、何もせず（フォルダも作らず）0 で終わる
 * - `runtime/wsl-keepalive.lock` で1つにする（生きた持ち主がいれば、すぐ 0 で終わる）
 * - 設定・資格・state.db は読まない。標準エラーが端末でなければ何も出さない
 */
import { acquireDaemonLock, aicoopPaths, liveLockOwner } from "@aicoop/daemon";
import type { CommandInput } from "../command.ts";
import { EXIT } from "../exit-codes.ts";
import { isInitialized } from "../home.ts";
import { interruption } from "./common.ts";

/** 制御サーバーが動いているかを見る間隔 */
export const KEEPALIVE_POLL_MS = 1_000;
/** 制御サーバーがいないことがこの回数続いたら終わる（30秒。起動し直すあいだを待つ。D-399 の3） */
export const KEEPALIVE_GRACE_TICKS = 30;

export async function run(input: CommandInput): Promise<number> {
  const { home, err, ctx } = input;
  const say = (text: string) => {
    if (err.isTTY) err.line(text);
  };
  if (ctx.platform !== "linux" || !ctx.deps.isWsl()) {
    say("WSL2 の中ではないので、何もしません");
    return EXIT.ok;
  }
  if (!isInitialized(home)) {
    say(`設定がないので、何もしません（${home} に aicoop.yaml がありません）`);
    return EXIT.ok;
  }
  const paths = aicoopPaths(home);
  const acquired = acquireDaemonLock(paths.wslKeepAliveLock);
  if (!acquired.ok) {
    say(
      `WSL のディストリを開いたままにするものは、すでに動いています（pid ${Number.isNaN(acquired.pid) ? "不明" : acquired.pid}）`,
    );
    return EXIT.ok;
  }

  const stop = interruption(ctx);
  try {
    say("WSL のディストリを開いたままにしています（制御サーバーがいなくなって30秒で終わります）");
    let misses = 0;
    for (;;) {
      misses = liveLockOwner(paths.daemonLock) === null ? misses + 1 : 0;
      if (misses >= KEEPALIVE_GRACE_TICKS) {
        say("制御サーバーがいなくなったので終わります");
        return EXIT.ok;
      }
      await stop.sleep(KEEPALIVE_POLL_MS);
      if (stop.interrupted) return EXIT.interrupted;
    }
  } finally {
    stop.dispose();
    acquired.lock.release();
  }
}
