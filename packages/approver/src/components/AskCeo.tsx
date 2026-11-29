/**
 * 5.8 の7・D-34：「CEOに聞いて自動で進める」のボタン（ホームの対応待ちのタスクと、タスクの詳細）。
 *
 * - CEO がいる（`GET /status` の `ceo` が null でない）ときだけ出す
 * - 押したら `POST /tasks/{id}/ask-ceo`。CEO に渡す文は daemon が決める（元のタスクの ID だけ）
 * - 任せたら、CEO のタスクへのリンクを出し、ホームの分類を読み直す（元のタスクは対応待ちから外れる）
 */
import type { TaskView } from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useBoard } from "../lib/board-data.tsx";
import { useApp } from "../lib/context.tsx";
import { toFailure } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { ErrorBox } from "./ui.tsx";

export function AskCeoButton({ taskId }: { readonly taskId: string }) {
  const app = useApp();
  const board = useBoard();
  const [busy, setBusy] = useState(false);
  const [handed, setHanded] = useState<{ task: TaskView; created: boolean } | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const ceo = board.status.data?.ceo ?? null;
  if (ceo === null) return null;

  if (handed !== null) {
    return (
      <p className="small" role="status">
        <span aria-hidden="true">→ </span>
        {handed.created ? "CEO に任せました：" : "すでに CEO に任せています："}
        <a href={hrefOf({ name: "task", id: handed.task.id })}>CEO のタスク {handed.task.id}</a>
      </p>
    );
  }

  const ask = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await app.api.askCeo(taskId);
      setHanded(res);
      void board.reload();
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="button-small"
        disabled={busy || !app.reachable}
        onClick={() => void ask()}
      >
        CEOに聞いて自動で進める
      </button>
      {error !== null && <ErrorBox error={error} title="CEO に任せられませんでした" />}
    </>
  );
}

/** CEO に任せた（「CEOに聞いて自動で進める」で作った）CEO のタスクなら、元のタスクの ID */
export function askedFor(task: TaskView): string | null {
  return task.trigger_kind === "manual" && task.source_task_id !== null
    ? task.source_task_id
    : null;
}

/** CEO のタスクのカード・詳細に出す、元のタスクへのリンク */
export function AskedForNote({ task }: { readonly task: TaskView }) {
  const source = askedFor(task);
  if (source === null) return null;
  return (
    <p className="small">
      <span aria-hidden="true">↩ </span>
      うまくいかなかったタスク <a href={hrefOf({ name: "task", id: source })}>{source}</a> を、CEO
      に任せたものです。
    </p>
  );
}
