/**
 * 5.16 の4・D-69・D-144：タスクの詳細の実行の記録（`GET /tasks/{id}/log?after=<行>`）。
 *
 * - 記録は箱の中の AI と外から来た文章を含むので、外から来た文章として囲み、ただの文字（React の文字）で
 *   出す。リンクにせず、HTML・Markdown として読まない。見えない文字は印にする（`Untrusted`・`SafeText`）
 * - `more` なら続けて読み、タスクが動いているあいだは2秒ごとに続きを読む（`done` で止める）
 * - 画面に置くのは2万行まで。超えたら古い行から捨てる
 * - 読み方（`useTaskLog`）は、仕事のセッションのやりとり（D-363）でも使う。行の種類（`kinds`。D-362）も持つ
 */
import type { TaskLogLineKind } from "@aicoop/shared/api";
import { useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { usePolling } from "../lib/polling.ts";
import { toFailure } from "../lib/resource.ts";
import { Untrusted } from "./text.tsx";
import { LoadFailed, Loading } from "./ui.tsx";

/** 動いているあいだに続きを読む間隔（D-69） */
export const LOG_POLL_MS = 2000;
/** 画面に置く行の上限（D-144） */
export const MAX_SHOWN_LOG_LINES = 20_000;
/** 1回の読み込みで、続け（more）て読む回数の上限（残りは次の回に） */
const MAX_PAGES_PER_TICK = 20;

export interface TaskLogState {
  /** まだ読めていなければ null */
  readonly lines: readonly string[] | null;
  /** 行と同じ数・同じ順の種類（D-362） */
  readonly kinds: readonly TaskLogLineKind[];
  /** 画面から外した古い行の数 */
  readonly dropped: number;
  /** タスクが終わり、行を出しきった */
  readonly done: boolean;
  readonly error: ApiFailure | null;
}

/**
 * タスクの実行の記録を読み、動いているあいだは2秒ごとに続きを読む（done で止める）。
 * `live: false`（待っている・利用枠や道具を待っているなど、記録が増えないとき）は1回だけ読み、true に
 * 戻ったらすぐ読んで2秒ごとに戻す（D-363 の4）
 */
export function useTaskLog(taskId: string, opts: { readonly live?: boolean } = {}): TaskLogState {
  const live = opts.live ?? true;
  const app = useApp();
  const [lines, setLines] = useState<readonly string[] | null>(null);
  const [kinds, setKinds] = useState<readonly TaskLogLineKind[]>([]);
  const [dropped, setDropped] = useState(0);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const next = useRef(0);
  const all = useRef<string[]>([]);
  const allKinds = useRef<TaskLogLineKind[]>([]);
  const finished = useRef(false);
  /** 読んでいるあいだ。同じ after で2回読んで、行を重ねて出さない（StrictMode・間隔の変わり目） */
  const loading = useRef(false);

  const load = async () => {
    // 終わったら、もう読まない（間隔が変わって呼ばれたときも）
    if (finished.current || loading.current) return;
    loading.current = true;
    try {
      for (let page = 0; page < MAX_PAGES_PER_TICK; page++) {
        const res = await app.api.taskLog(taskId, next.current);
        // 種類のない応答でも、行と数をそろえる（分からない行は other）
        const got = (res.kinds as readonly TaskLogLineKind[] | undefined) ?? [];
        res.lines.forEach((line, i) => {
          all.current.push(line);
          allKinds.current.push(got[i] ?? "other");
        });
        next.current = res.next;
        finished.current = res.done;
        if (!res.more) break;
      }
      const over = all.current.length - MAX_SHOWN_LOG_LINES;
      if (over > 0) {
        all.current = all.current.slice(over);
        allKinds.current = allKinds.current.slice(over);
        setDropped((d) => d + over);
      }
      setLines([...all.current]);
      setKinds([...allKinds.current]);
      setDone(finished.current);
      setError(null);
    } catch (e) {
      setError(toFailure(e));
    } finally {
      loading.current = false;
    }
  };

  usePolling(load, done || !live || app.pollMs === null ? null : LOG_POLL_MS, taskId);
  return { lines, kinds, dropped, done, error };
}

export function TaskLog({ taskId }: { readonly taskId: string }) {
  const { lines, dropped, done, error } = useTaskLog(taskId);
  return (
    <section aria-labelledby="log-heading" className="section">
      <h2 id="log-heading">実行の記録</h2>
      {error !== null && <LoadFailed error={error} what="実行の記録" />}
      {lines === null && error === null && <Loading what="実行の記録" />}
      {lines !== null && lines.length === 0 && (
        <p className="muted">実行の記録はまだありません。</p>
      )}
      {lines !== null && lines.length > 0 && (
        <>
          {dropped > 0 && (
            <p className="muted small">
              古い {dropped.toLocaleString("ja-JP")} 行は画面から外しました。すべては PC
              のターミナルで <code>aicoop logs {taskId}</code> で見られます。
            </p>
          )}
          {/* 制御サーバーが整えた文（aicoop logs と同じ。D-140）。画面の印ではない（D-200） */}
          <div className="task-log-lines">
            <Untrusted label="実行の記録" text={lines.join("\n")} source="AI 社員と外の人" mono />
          </div>
        </>
      )}
      {!done && lines !== null && (
        <p className="muted small">動いているあいだは、2秒ごとに続きを読みます。</p>
      )}
    </section>
  );
}
