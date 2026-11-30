/**
 * D-88 の4：社員の記憶の画面（`aicoop memory show` と同じものを、読むだけで出す）。
 *
 * - `#/memory`：社員ごとの記憶の大きさ
 * - `#/memory/<member>`：ファイルの一覧・MEMORY.md・履歴。記録ごとに差分を開ける
 *
 * 記憶は AI 社員が書いたものなので、文字のまま出し（リンクにせず、HTML として読まない）、見えない文字は印にする。
 * 消す・戻すのボタンはまだない（それまでは CLI の aicoop memory reset・restore。development.md の未完了）。
 */
import type { GetMemoryCommitResponse, MemoryCommitView } from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { SafeText } from "../components/text.tsx";
import { ErrorBox, LoadFailed, Loading, StaleNote, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { toFailure, useResource } from "../lib/resource.ts";

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

export function MemoryScreen() {
  const app = useApp();
  const res = useResource(() => app.api.listMemory(), { key: "memory" });
  const members = res.data?.members;
  return (
    <>
      <h1>社員の記憶</h1>
      <p>
        AI 社員が実行をまたいで残す、自分の仕事のやり方・学んだことです。索引の MEMORY.md
        の先頭が、次の実行のプロンプトに入ります。実行の前と後に履歴を残しています。消す・戻すは、いまは
        PC のターミナルで aicoop memory reset・aicoop memory restore を使ってください。
      </p>
      <StaleNote since={res.staleSince} />
      {members === undefined ? (
        res.error !== undefined ? (
          <LoadFailed error={res.error} what="社員の記憶" />
        ) : (
          <Loading what="社員の記憶" />
        )
      ) : members.length === 0 ? (
        <p className="empty">AI の社員がいません。</p>
      ) : (
        <ul className="task-list" aria-label="社員の記憶の一覧">
          {members.map((m) => (
            <li key={m.member_id} className="task-item">
              <p className="task-head">
                <a href={`#/memory/${m.member_id}`}>
                  <strong className="mono">{m.member_id}</strong>
                </a>
                {!m.in_config && <span className="muted small">（設定にいない社員）</span>}
                {m.running && <span className="muted small">（いま動いています）</span>}
              </p>
              <p className="small muted">
                {m.exists ? `${m.files} 個のファイル・${size(m.bytes)}` : "まだ記憶はありません"}
              </p>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function MemoryMemberScreen({ member }: { readonly member: string }) {
  const app = useApp();
  const res = useResource(() => app.api.getMemory(member), { key: `memory:${member}` });
  const view = res.data;
  return (
    <>
      <p>
        <a href="#/memory">← 社員の記憶</a>
      </p>
      <h1>
        <span className="mono">{member}</span> の記憶
      </h1>
      <StaleNote since={res.staleSince} />
      {view === undefined ? (
        res.error !== undefined ? (
          <LoadFailed error={res.error} what="記憶" />
        ) : (
          <Loading what="記憶" />
        )
      ) : (
        <>
          <p className="small muted">
            場所：<span className="mono">{view.dir}</span>
            {view.running && "（いま動いています）"}
          </p>
          {!view.exists ? (
            <p className="empty">まだ記憶はありません（初めての実行で作られます）。</p>
          ) : (
            <>
              <h2>MEMORY.md</h2>
              <p className="small muted">
                次の実行の「あなたの記憶」に、先頭の200行・16KB までが入ります。
              </p>
              {view.index === null ? (
                <p className="empty">ありません。</p>
              ) : (
                <>
                  {view.index.text !== null && (
                    <figure aria-label="MEMORY.md の中身">
                      <pre className="data">
                        <SafeText text={view.index.text} />
                      </pre>
                    </figure>
                  )}
                  {view.index.note !== null && (
                    <p className="notice notice-warn">
                      <SafeText text={view.index.note} />
                    </p>
                  )}
                </>
              )}

              <h2>ファイル</h2>
              {view.entries.length === 0 ? (
                <p className="empty">空です。</p>
              ) : (
                <ul aria-label="記憶のファイル">
                  {view.entries.map((e) => (
                    <li key={e.path}>
                      <span className="mono">
                        <SafeText text={e.path} />
                      </span>{" "}
                      <span className="small muted">
                        {e.kind === "file"
                          ? size(e.bytes)
                          : e.kind === "dir"
                            ? "フォルダ"
                            : e.kind === "link"
                              ? "リンク（辿りません）"
                              : "ふつうでないファイル"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {view.entries_truncated && <p className="small muted">（500個で切りました）</p>}
            </>
          )}

          <h2>履歴</h2>
          {view.history === null ? (
            <p className="notice notice-warn">
              git がないので、履歴を残せません（Ubuntu で sudo apt install git
              を実行してください）。
            </p>
          ) : view.history.length === 0 ? (
            <p className="empty">まだありません。</p>
          ) : (
            <ul className="task-list" aria-label="記憶の履歴">
              {view.history.map((c) => (
                <HistoryItem key={c.commit} member={member} commit={c} />
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );
}

function HistoryItem({ member, commit }: { member: string; commit: MemoryCommitView }) {
  const app = useApp();
  const [patch, setPatch] = useState<GetMemoryCommitResponse | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      setPatch(await app.api.getMemoryCommit(member, commit.commit));
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="task-item">
      <p className="task-head">
        <span className="mono">{commit.commit.slice(0, 12)}</span>{" "}
        <SafeText text={commit.message} />
      </p>
      <p className="small muted">
        <TimeText iso={commit.time} />
        {commit.files.length > 0 && (
          <>
            {" ・ "}
            {commit.files.map((f, i) => (
              <span key={f.path}>
                {i > 0 && "、"}
                <SafeText text={f.path} />
                {f.added !== null && ` +${f.added} -${f.deleted}`}
              </span>
            ))}
          </>
        )}
      </p>
      {error !== null && <ErrorBox error={error} title="差分を読めませんでした" />}
      {patch === null ? (
        <p className="actions">
          <button type="button" disabled={busy} onClick={open}>
            差分を見る
          </button>
        </p>
      ) : (
        <>
          <figure aria-label={`記録 ${commit.commit.slice(0, 12)} の差分`}>
            <pre className="data mono">
              <SafeText text={patch.patch} />
            </pre>
          </figure>
          {patch.truncated && <p className="small muted">（256 KiB で切りました）</p>}
        </>
      )}
    </li>
  );
}
