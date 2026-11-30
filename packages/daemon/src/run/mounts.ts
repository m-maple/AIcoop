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
  mcpConfig: "/etc/aicoop/mcp.json",
  /** AI 社員専用の Claude のログインのハードリンク（D-78・D-89。箱の中では書けるが名前を付け替えられない。D-90） */
  credentials: "/home/agent/.claude/.credentials.json",
} as const;

/**
 * srt の箱の「マウント」（5.1.7 の4）。ホストのパスをそのまま使うので、ホストと箱の中は同じパス。
 * 書き込めるのは作業フォルダとホームだけ。その実行の etc（mcp.json・settings.json）は読めるだけ。
 * スキル・管理設定はマウントしない（スキルはホームへ複製、管理設定は `--settings`）
 */
export function srtMounts(
  paths: AicoopPaths,
  run: { readonly runId: string; readonly groupId: string; readonly memberId: string },
): Mount[] {
  const same = (path: string, readOnly: boolean): Mount => ({
    hostPath: path,
    guestPath: path,
    readOnly,
  });
  return [
    same(paths.groupWork(run.groupId), false),
    same(paths.memberHome(run.memberId), false),
    same(paths.runEtc(run.runId), true),
  ];
}

export function vmMounts(
  paths: AicoopPaths,
  run: { readonly runId: string; readonly groupId: string; readonly memberId: string },
): Mount[] {
  return [
    { hostPath: paths.groupWork(run.groupId), guestPath: GUEST_PATHS.work, readOnly: false },
    { hostPath: paths.memberHome(run.memberId), guestPath: GUEST_PATHS.home, readOnly: false },
    { hostPath: paths.runEtc(run.runId), guestPath: GUEST_PATHS.etc, readOnly: true },
    { hostPath: paths.runSkills(run.runId), guestPath: GUEST_PATHS.skills, readOnly: true },
    { hostPath: paths.runManaged(run.runId), guestPath: GUEST_PATHS.managed, readOnly: true },
  ];
}
