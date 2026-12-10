/**
 * 5.8 の7 ホームの分類に要るもの（タスク・設定の警告・準備）を、画面をまたいで1か所で読み直す。
 * ナビゲーションのホームの件数と、ホームの画面の両方が使う。保留と申請は PendingProvider のものを使う。
 */
import type {
  ListTasksResponse,
  ListWorktreeAttentionResponse,
  SetupResponse,
  StatusResponse,
  TaskView,
} from "@aicoop/shared/api";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { ApiFailure } from "../api/client.ts";
import { type Board, classifyBoard, createSeenStore } from "./board.ts";
import { useApp } from "./context.tsx";
import { buildDecisions, type DecisionItem } from "./decisions.ts";
import { usePending } from "./pending.tsx";
import { type Resource, useResource } from "./resource.ts";

/** 終わっていないタスク（ここは件数が少ないので、上限まで読む） */
const ACTIVE = ["queued", "starting", "running", "waiting_limit", "blocked_host_tool"] as const;
/** 終わったもの（新しい順に100件。7日・24時間より古いものは分類で外す） */
const ENDED = ["done", "done_without_report", "failed", "timeout"] as const;

export interface BoardValue {
  readonly board: Board;
  /** まだ1つも読めていない */
  readonly loading: boolean;
  /**
   * 分類の材料（保留・申請・タスク・稼働状況）がすべて読めた（5.8 の8の1：通知の比べ始め）。
   * 準備の確認は数秒ごとには読まない（見えていないと読まない）ので、待たない
   */
  readonly complete: boolean;
  readonly staleSince: number | null;
  readonly errors: readonly { readonly what: string; readonly error: ApiFailure }[];
  readonly status: Resource<StatusResponse>;
  readonly setup: Resource<SetupResponse>;
  /** 作業ツリーの手当て（D-334・D-335） */
  readonly worktrees: Resource<ListWorktreeAttentionResponse>;
  /** 5.8 の14「決めること」（D-330〜D-336） */
  readonly decisions: readonly DecisionItem[];
  /** 決めることの件数（まだ読めていなければ null。D-337） */
  readonly decisionCount: number | null;
  /** 終わっていないタスク（右の詳細の「いま動いている仕事」。5.8 の10の4） */
  readonly activeTasks: readonly TaskView[];
  /**
   * 終わっていないタスクと終わったタスクの一覧が、どちらも読めている（読めないうちは activeTasks が空でも
   * 「何も動いていない」とは言えない。5.8 の15・D-322 の4）
   */
  readonly tasksRead: boolean;
  /** 失敗などを「確認した」（この端末だけ） */
  readonly markSeen: (taskId: string) => void;
  /** タスクの一覧を読み直す（CEO に任せたあとなど） */
  readonly reload: () => Promise<void>;
}

const BoardContext = createContext<BoardValue | null>(null);

function failures(
  list: readonly [string, Resource<unknown>][],
): { what: string; error: ApiFailure }[] {
  const out: { what: string; error: ApiFailure }[] = [];
  for (const [what, r] of list) {
    if (r.error !== undefined && r.error.code !== "offline") out.push({ what, error: r.error });
  }
  return out;
}

export function BoardProvider({ children }: { readonly children: ReactNode }) {
  const app = useApp();
  const pending = usePending();
  const active = useResource<ListTasksResponse>(
    () => app.api.listTasks({ statuses: ACTIVE, limit: 500 }),
    { key: "board:active", pollWhenHidden: true },
  );
  const ended = useResource<ListTasksResponse>(
    () => app.api.listTasks({ statuses: ENDED, limit: 100 }),
    { key: "board:ended", pollWhenHidden: true },
  );
  const status = useResource(() => app.api.status(), {
    key: "board:status",
    pollWhenHidden: true,
  });
  // 準備の確認はディスクを見るので、数秒ごとには読まない（ホーム・決めることを開いたときに読み直す）
  const setup = useResource(() => app.api.setup(), { key: "board:setup", poll: false });
  // D-334：作業ツリーの手当て。古い制御サーバーには道がない（404 なら空）
  const worktrees = useResource(
    async (): Promise<ListWorktreeAttentionResponse> => {
      try {
        return await app.api.listWorktreeAttention();
      } catch (error) {
        if (error instanceof ApiFailure && error.status === 404) return { worktrees: [] };
        throw error;
      }
    },
    { key: "board:worktrees", pollWhenHidden: true },
  );

  const seenStore = useMemo(() => createSeenStore(app.storage, app.now), [app.storage, app.now]);
  const [seenVersion, setSeenVersion] = useState(0);
  const markSeen = useCallback(
    (taskId: string) => {
      seenStore.add(taskId);
      setSeenVersion((v) => v + 1);
    },
    [seenStore],
  );

  const now = app.now();
  // biome-ignore lint/correctness/useExhaustiveDependencies: seenVersion が変わったら読み直す
  const seen = useMemo(() => seenStore.read(), [seenStore, seenVersion]);
  const board = classifyBoard({
    holds: pending.holds.data?.holds ?? [],
    grants: pending.grants.data?.grants ?? [],
    toolPins: pending.toolPins.data?.tool_pins ?? [],
    orgProposals: pending.orgProposals.data?.proposals ?? [],
    tasks: [...(active.data?.tasks ?? []), ...(ended.data?.tasks ?? [])],
    worktrees: worktrees.data?.worktrees ?? [],
    warnings: status.data?.warnings.length ?? 0,
    // 読めない（スマホ・PC のブラウザでない）ときは、準備の項目を出さない
    setupReady: setup.data?.ready ?? null,
    seen,
    now,
  });

  const relay = app.relay !== null;
  const decisions = buildDecisions({
    holds: pending.holds.data?.holds ?? [],
    grants: pending.grants.data?.grants ?? [],
    toolPins: pending.toolPins.data?.tool_pins ?? [],
    orgProposals: pending.orgProposals.data?.proposals ?? [],
    // D-336：スマホ（中継）では準備の確認を並べない
    setup: relay ? null : (setup.data ?? null),
    worktrees: worktrees.data?.worktrees ?? [],
    relay,
    seen,
    now,
  });

  const stales = [pending.holds, pending.grants, pending.toolPins, active, ended, status]
    .map((r) => r.staleSince)
    .filter((s): s is number => s !== null);
  const value: BoardValue = {
    board,
    loading: active.data === undefined && ended.data === undefined && pending.ownerCount === null,
    complete:
      pending.holds.data !== undefined &&
      pending.grants.data !== undefined &&
      pending.toolPins.data !== undefined &&
      active.data !== undefined &&
      ended.data !== undefined &&
      status.data !== undefined,
    staleSince: stales.length > 0 ? Math.min(...stales) : null,
    errors: [
      ...pending.errors,
      ...failures([
        ["終わっていないタスク", active],
        ["終わったタスク", ended],
        ["稼働状況", status],
        ["作業ツリーの手当て", worktrees],
      ]),
    ],
    status,
    setup,
    worktrees,
    decisions,
    decisionCount: pending.ownerCount === null ? null : decisions.length,
    activeTasks: active.data?.tasks ?? [],
    tasksRead: active.data !== undefined && ended.data !== undefined,
    markSeen,
    reload: async () => {
      await Promise.all([active.reload(), ended.reload(), worktrees.reload()]);
    },
  };
  return <BoardContext.Provider value={value}>{children}</BoardContext.Provider>;
}

export function useBoard(): BoardValue {
  const value = useContext(BoardContext);
  if (value === null) throw new Error("BoardProvider がありません");
  return value;
}
