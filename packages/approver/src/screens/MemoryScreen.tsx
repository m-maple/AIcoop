/**
 * D-88 の4：社員の記憶の画面（`aicoop memory show` と同じものを、読むだけで出す）。
 *
 * - `#/memory`：社員ごとの記憶の大きさ
 * - `#/memory/<member>`：ファイルの一覧・MEMORY.md・履歴。記録ごとに差分を開ける
 *
 * 記憶は AI 社員が書いたものなので、文字のまま出し（リンクにせず、HTML として読まない）、見えない文字は印にする。
 *
 * D-110：PC のブラウザでは「記憶を消す」と、履歴の記録ごとの「この時点に戻す」を置く。消す・戻すは履歴に残って
 * 戻せるので、署名ではなく軽い確かめの窓（はじめのフォーカスは「やめる」）だけで送る。社員が動いているあいだは
 * 押せない（読んだあとで動き出したら 409 を窓に出して、読み直す）。中継から開いたスマホには出さない。
 */
import type {
  GetMemoryCommitResponse,
  MemoryChangeResponse,
  MemoryCommitView,
} from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { Icon } from "../components/icons.tsx";
import { SafeText } from "../components/text.tsx";
import { BackLink, ErrorBox, LoadFailed, Loading, StaleNote, TimeText } from "../components/ui.tsx";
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
      <p className="lead">
        AI 社員が実行をまたいで残す、自分の仕事のやり方・学んだことです。索引の MEMORY.md
        の先頭が、次の実行のプロンプトに入ります。実行の前と後に履歴を残しています。社員の画面から、記憶を消す・履歴の時点に戻すことができます（消す・戻す前の中身も履歴に残るので、あとから戻せます）。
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

/** 確かめの窓で確かめている操作（D-110） */
type Change =
  | { readonly kind: "reset" }
  | { readonly kind: "restore"; readonly commit: MemoryCommitView };

const short = (commit: string) => commit.slice(0, 12);

function doneMessage(change: Change, result: MemoryChangeResponse): string {
  if (change.kind === "reset") {
    return result.after === null
      ? "変わりませんでした（記憶はもともと空でした）。"
      : "消しました。戻すときは、履歴の「オーナーが消す前の記憶」の「この時点に戻す」を押してください。";
  }
  return result.after === null
    ? "変わりませんでした（いまの中身と同じです）。"
    : `${short(change.commit.commit)} の時点に戻しました。前の中身に戻すときは、履歴の「オーナーが戻す前の記憶」の「この時点に戻す」を押してください。`;
}

export function MemoryMemberScreen({ member }: { readonly member: string }) {
  const app = useApp();
  const res = useResource(() => app.api.getMemory(member), { key: `memory:${member}` });
  const view = res.data;
  // D-110：消す・戻すは PC のブラウザだけ（中継から開いたスマホには出さない）
  const canChange = app.relay === null;
  const [change, setChange] = useState<Change | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const running = view?.running === true;
  const ask = (next: Change) => {
    setDone(null);
    setChange(next);
  };
  return (
    <>
      <BackLink href="#/memory">社員の記憶</BackLink>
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
          {canChange && (
            <section aria-label="記憶を消す・戻す" className="actions">
              <button
                type="button"
                className="button-small button-solid quiet-danger"
                disabled={running}
                onClick={() => ask({ kind: "reset" })}
              >
                記憶を消す
              </button>
              {running && (
                <p className="small muted">
                  この社員はいま動いています。終わってから消す・戻すことができます。
                </p>
              )}
            </section>
          )}
          {done !== null && (
            <p className="notice notice-info" role="status">
              <Icon name="check" className="notice-icon" />
              {done}
            </p>
          )}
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
                <HistoryItem
                  key={c.commit}
                  member={member}
                  commit={c}
                  {...(canChange && {
                    onRestore: () => ask({ kind: "restore", commit: c }),
                    restoreDisabled: running,
                  })}
                />
              ))}
            </ul>
          )}
        </>
      )}
      {change !== null && (
        <MemoryChangeDialog
          member={member}
          change={change}
          onCancel={() => setChange(null)}
          onDone={(message) => {
            setChange(null);
            setDone(message);
            void res.reload();
          }}
          onConflict={() => void res.reload()}
        />
      )}
    </>
  );
}

/** D-110：消す・戻すの確かめの窓（署名はしない。押したら送る） */
function MemoryChangeDialog({
  member,
  change,
  onCancel,
  onDone,
  onConflict,
}: {
  readonly member: string;
  readonly change: Change;
  readonly onCancel: () => void;
  readonly onDone: (message: string) => void;
  readonly onConflict: () => void;
}) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const result =
        change.kind === "reset"
          ? await app.api.resetMemory(member)
          : await app.api.restoreMemory(member, change.commit.commit);
      onDone(doneMessage(change, result));
    } catch (e) {
      const failure = toFailure(e);
      setError(failure);
      setBusy(false);
      // 読んだあとで社員が動き出した：画面の「動いている」を読み直す
      if (failure.status === 409) onConflict();
    }
  };
  const reset = change.kind === "reset";
  return (
    <ConfirmDialog
      title={reset ? `${member} の記憶を消しますか` : `${member} の記憶を、この時点に戻しますか`}
      confirmLabel={reset ? "消す" : "戻す"}
      tone={reset ? "danger" : "primary"}
      busy={busy}
      onConfirm={() => void confirm()}
      onCancel={onCancel}
    >
      {reset ? (
        <>
          <p>
            次の実行から、{member} は空の記憶で始めます（MEMORY.md
            を含め、記憶のフォルダの中をすべて消します）。
          </p>
          <p>
            消す前の中身は、履歴に「オーナーが消す前の記憶」として残すので、あとから「この時点に戻す」で戻せます。
          </p>
        </>
      ) : (
        <>
          <p>
            記録 <span className="mono">{short(change.commit.commit)}</span>（
            <TimeText iso={change.commit.time} />
            ）「
            <SafeText text={change.commit.message} />」
          </p>
          <p>
            次の実行から、この時点の記憶を使います。いまの中身は、履歴に「オーナーが戻す前の記憶」として残すので、あとから戻せます。
          </p>
        </>
      )}
      {error !== null && (
        <ErrorBox error={error} title={reset ? "消せませんでした" : "戻せませんでした"} />
      )}
    </ConfirmDialog>
  );
}

function HistoryItem({
  member,
  commit,
  onRestore,
  restoreDisabled = false,
}: {
  member: string;
  commit: MemoryCommitView;
  /** D-110：「この時点に戻す」（PC のブラウザだけ） */
  onRestore?: () => void;
  restoreDisabled?: boolean;
}) {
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
      {(patch === null || onRestore !== undefined) && (
        <p className="actions">
          {patch === null && (
            <button type="button" disabled={busy} onClick={open}>
              差分を見る
            </button>
          )}
          {onRestore !== undefined && (
            <button type="button" disabled={restoreDisabled} onClick={onRestore}>
              この時点に戻す
            </button>
          )}
        </p>
      )}
      {patch !== null && (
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
