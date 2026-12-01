/**
 * 修理モード（5.16 の3、D-68・D-139）：`GET /status` の `mode` で、制御サーバーが修理モードかを知る。
 *
 * - ログインしたあとに `GET /status` を読み直し続け、`mode: "repair"` なら修理モードの画面にする
 * - はじめて読み終えるまでは、どちらの画面も出さない（修理モードで、動かない道を読みに行かないため）
 * - 読めないとき（古い制御サーバー・届かない）は、ふつうの画面（今までと同じ）
 * - 読み直しが通ったら（設定の画面の保存・「読み直す」・「権限を直す」）、`recheck` ですぐに確かめ直す
 */
import type { ConfigIssue, StatusResponse } from "@aicoop/shared/api";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useApp } from "./context.tsx";
import { useResource } from "./resource.ts";

export interface RepairState {
  /** 修理モードの設定のエラー */
  readonly errors: readonly ConfigIssue[];
  readonly status: StatusResponse;
  /** すぐに GET /status を読み直す（読み直しが通ったあと） */
  readonly recheck: () => Promise<void>;
}

/** 修理モードのときだけ値がある。ふつうは null。修理の画面の外では recheck だけを使う */
interface RepairContextValue {
  readonly repair: RepairState | null;
  readonly recheck: () => Promise<void>;
}

const RepairContext = createContext<RepairContextValue>({
  repair: null,
  recheck: async () => {},
});

/** 修理モードなら、そのようす（ふつうは null） */
export function useRepair(): RepairState | null {
  return useContext(RepairContext).repair;
}

/** 読み直しが通ったあとに、修理モードを確かめ直す（ふつうのときは何もしないのと同じ） */
export function useRepairRecheck(): () => Promise<void> {
  return useContext(RepairContext).recheck;
}

/** ログインしたあとの外枠に置く。修理モードかどうかで、children に渡すものを変える */
export function RepairGate({
  children,
}: {
  readonly children: (repair: RepairState | null) => ReactNode;
}) {
  const app = useApp();
  const status = useResource(() => app.api.status(), {
    key: "repair-status",
    // タブが裏にあっても、はじめの1回と長い間隔の読み直しはする（ふつうの画面の通知を止めないため）
    pollWhenHidden: true,
  });
  const data = status.data;
  const reload = status.reload;
  const loading = status.loading;
  const value = useMemo<RepairContextValue>(() => {
    const repair =
      data !== undefined && data.mode === "repair"
        ? { errors: data.config_errors ?? [], status: data, recheck: reload }
        : null;
    return { repair, recheck: reload };
  }, [data, reload]);
  return (
    <RepairContext.Provider value={value}>
      {loading ? (
        <p className="muted" role="status">
          制御サーバーのようすを確かめています…
        </p>
      ) : (
        children(value.repair)
      )}
    </RepairContext.Provider>
  );
}
