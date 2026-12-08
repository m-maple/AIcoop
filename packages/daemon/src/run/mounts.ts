/**
 * vm の箱のマウント（5.1.7 の2の表）と、箱の中のパス。
 *
 * 実行をまたいで残るのは、部署の作業フォルダと社員のホームだけ。
 * 実行ごとに作る設定・スキル・管理設定は読み取り専用にする（箱の中から書き換えさせない）。
 * ほかの部署の作業フォルダ・ほかの社員のホームはマウントしない（5.1.1、5.1.3 の3）。
 */
import type { Mount } from "@aicoop/shared";
import type { AicoopPaths } from "../paths.ts";

/** 箱の中のパス（5.1.7 の3：どの部署・どの社員でも同じ） */
export const GUEST_PATHS = {
  work: "/work",
  home: "/home/agent",
  etc: "/etc/aicoop",
  skills: "/home/agent/.claude/skills",
  managed: "/etc/claude-code",
  /** 社員の記憶のフォルダ（D-86。実行をまたいで残る） */
  memory: "/memory",
  mcpConfig: "/etc/aicoop/mcp.json",
  /** AI 社員専用の Claude のログインのハードリンク（D-78・D-89。箱の中では書けるが名前を付け替えられない。D-90） */
  credentials: "/home/agent/.claude/.credentials.json",
} as const;

/**
 * srt の箱の「マウント」（5.1.7 の4）。ホストのパスをそのまま使うので、ホストと箱の中は同じパス。
 * 書き込めるのは作業フォルダとホームと、その社員の記憶のフォルダ（D-86）だけ。その実行の etc（mcp.json・
 * settings.json）は読めるだけ。ほかの社員の記憶は入れない（読めない）。
 * スキル・管理設定はマウントしない（スキルはホームへ複製、管理設定は `--settings`）
 */
export function srtMounts(
  paths: AicoopPaths,
  run: {
    readonly runId: string;
    readonly groupId: string;
    readonly memberId: string;
    /** D-292：この実行の枠（書かなければ1） */
    readonly slot?: number;
  },
): Mount[] {
  const same = (path: string, readOnly: boolean): Mount => ({
    hostPath: path,
    guestPath: path,
    readOnly,
  });
  return [
    same(paths.groupWork(run.groupId), false),
    same(paths.memberHome(run.memberId, run.slot ?? 1), false),
    same(paths.memberMemory(run.memberId), false),
    same(paths.runEtc(run.runId), true),
  ];
}

export function vmMounts(
  paths: AicoopPaths,
  run: {
    readonly runId: string;
    readonly groupId: string;
    readonly memberId: string;
    /** D-292：この実行の枠（書かなければ1） */
    readonly slot?: number;
  },
): Mount[] {
  return [
    { hostPath: paths.groupWork(run.groupId), guestPath: GUEST_PATHS.work, readOnly: false },
    {
      hostPath: paths.memberHome(run.memberId, run.slot ?? 1),
      guestPath: GUEST_PATHS.home,
      readOnly: false,
    },
    // D-86：その社員の記憶だけ（ほかの社員の記憶はマウントしない）
    { hostPath: paths.memberMemory(run.memberId), guestPath: GUEST_PATHS.memory, readOnly: false },
    { hostPath: paths.runEtc(run.runId), guestPath: GUEST_PATHS.etc, readOnly: true },
    { hostPath: paths.runSkills(run.runId), guestPath: GUEST_PATHS.skills, readOnly: true },
    { hostPath: paths.runManaged(run.runId), guestPath: GUEST_PATHS.managed, readOnly: true },
  ];
}
