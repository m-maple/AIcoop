/**
 * D-292 の5：社員の記憶の「実行のあと」の記録（D-87）を、その社員の実行がすべて終わってから1回する。
 *
 * 同じ社員の実行が同時に動くと、実行の終わりには、ほかの実行の箱がまだ記憶のフォルダに書いているかもしれない
 * （動いている箱が書けるフォルダを読まない）。そこで実行は記録せずに「記録待ち」の印だけを付け、順番待ちが
 * その社員の最後の実行を動いている実行から外したとき（次の見直しの前）に、印があれば1回記録する。近い時刻に
 * 終わった2つの実行の記録が、どちらも「ほかが動いている」で飛ぶことはない。
 */
import type { Logger } from "pino";
import type { MemoryHistory } from "./history.ts";

/** 実行の側から見た、記録待ちの印を付ける所（`RunEnvironment.memoryRecords`） */
export interface MemoryRecordQueue {
  /** その社員の「実行のあと」の記録を、その社員の実行がなくなるまで待たせる。`label` は記録の説明に入れる */
  defer(memberId: string, label: string): void;
}

export class PendingMemoryRecords implements MemoryRecordQueue {
  readonly #history: Pick<MemoryHistory, "record">;
  readonly #logger: Logger;
  /** 社員ごとの、記録待ちの実行の説明（タスクと実行の ID だけ） */
  readonly #pending = new Map<string, string[]>();

  constructor(history: Pick<MemoryHistory, "record">, logger: Logger) {
    this.#history = history;
    this.#logger = logger;
  }

  defer(memberId: string, label: string): void {
    const labels = this.#pending.get(memberId) ?? [];
    labels.push(label);
    this.#pending.set(memberId, labels);
  }

  /** 記録待ちの社員（テスト用） */
  pendingMembers(): string[] {
    return [...this.#pending.keys()];
  }

  /**
   * 順番待ちがその社員の実行を外した直後に呼ぶ。その社員の実行がまだ動いている（`busy`）か、印がなければ
   * 何もしない。そうでなければ、記録を並べてから（同じ社員の記録・消す・戻すは1つずつ）印を外す
   */
  settle(memberId: string, busy: boolean): Promise<void> | undefined {
    if (busy) return undefined;
    const labels = this.#pending.get(memberId);
    if (labels === undefined) return undefined;
    this.#pending.delete(memberId);
    const log = this.#logger.child({ member: memberId });
    // record は呼んだ時点で並ぶ（このあとに始まる実行の「実行の前」の記録より先に行う）
    return this.#history.record(memberId, `実行のあと（${labels.join("、")}）`).then(
      (r) => {
        if (r.status === "recorded") log.info({ commit: r.commit }, "社員の記憶を記録しました");
        else if (r.status === "too_large")
          log.warn("社員の記憶が大きすぎるので、履歴に残しませんでした（64 MiB か 5000 個まで）");
      },
      (error: unknown) => {
        log.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "社員の記憶を記録できませんでした",
        );
      },
    );
  }
}
