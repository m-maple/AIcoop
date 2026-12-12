/**
 * 制御サーバーの本体（`@aicoop/daemon` の `startDaemon`）と、1件の実行（`startRun`）をつなぐ、ただ1つの場所。
 *
 * テストでは `CliDeps.loadDaemonEntry` を差し替えて、偽物の本体を使う。
 * シグナル（Ctrl+C）は CLI が受けて `stop()` を呼ぶので、`startDaemon` の `handleSignals` は使わない。
 */
import type {
  DaemonHandle,
  DesktopNotifier,
  DistroTerminator,
  GhCli,
  LoginTerminal,
  StartDaemonOptions,
  StartRun,
  WslKeepAlive,
} from "@aicoop/daemon";
import type { ConfigIssue } from "@aicoop/shared";
import { BIN_PATH } from "../self.ts";

export type { DaemonHandle, StartDaemonOptions };

/** 設定にエラーがあれば、`issues` を持つ `DaemonStartError` を投げる */
export type StartDaemon = (options: StartDaemonOptions) => Promise<DaemonHandle>;

export interface DaemonEntry {
  readonly startDaemon: StartDaemon;
  readonly startRun: StartRun;
  /** この PC の OS の通知（5.8 の8の2）。なければ通知を出さない（テストの偽の本体） */
  readonly desktopNotifier?: () => DesktopNotifier;
  /** GitHub CLI のログイン（D-81）。なければ gh を使わない（テストの偽の本体） */
  readonly ghCli?: () => GhCli;
  /** 承認アプリの「止める」のあとで WSL のディストリを止める（D-75）。なければ止めない（テストの偽の本体） */
  readonly distroTerminator?: () => DistroTerminator;
  /** 準備の画面の「ログインの窓を開く」（D-105）。なければ開かない（テストの偽の本体） */
  readonly loginTerminal?: (home: string) => LoginTerminal;
  /**
   * WSL2 のディストリを、制御サーバーが動いているあいだ開いたままにするもの（D-398）。なければ起こさない
   * （テストの偽の本体）
   */
  readonly wslKeepAlive?: (home: string) => WslKeepAlive;
}

/** 本体を読み込めなかったときの知らせ（aicoop daemon・aicoop start） */
export const DAEMON_MISSING = "制御サーバーの本体を読み込めませんでした";
export const DAEMON_MISSING_HINTS: readonly string[] = [
  "リポジトリの直下で pnpm install を実行してから、もう一度試してください",
];

export async function loadDaemonEntry(): Promise<DaemonEntry | null> {
  try {
    const {
      startDaemon,
      startRun,
      defaultDesktopNotifier,
      defaultDistroTerminator,
      defaultLoginTerminal,
      defaultWslKeepAlive,
      createGhCli,
    } = await import("@aicoop/daemon");
    return {
      startDaemon,
      startRun,
      desktopNotifier: defaultDesktopNotifier,
      ghCli: () => createGhCli(),
      distroTerminator: defaultDistroTerminator,
      loginTerminal: defaultLoginTerminal,
      // aicoop start が裏で aicoop daemon を起こすときと同じ Node.js と aicoop.ts で、aicoop keepalive を起こす
      wslKeepAlive: (home) => defaultWslKeepAlive(home, [process.execPath, BIN_PATH]),
    };
  } catch {
    return null;
  }
}

/** startDaemon が投げた「設定にエラーがある」の issues を取り出す */
export function configIssuesOf(error: unknown): readonly ConfigIssue[] | undefined {
  if (typeof error !== "object" || error === null || !("issues" in error)) return undefined;
  const issues = (error as { issues: unknown }).issues;
  return Array.isArray(issues) && issues.length > 0 ? (issues as ConfigIssue[]) : undefined;
}
