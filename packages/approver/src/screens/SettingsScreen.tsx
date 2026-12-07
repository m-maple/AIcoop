/**
 * 5.8 の4 (10) 設定・5.14 の4：設定のファイル（6.1 の yaml・prompts の md・スキル・プリセット。D-151）を一覧し、
 * 中身を書き換える・新しく作る・消す（D-152。必須のファイルは消すボタンを出さない。D-153）。
 *
 * 流れ：ファイルを開く → テキストで編集 → 「確かめる」（daemon が、変えたファイルを重ねた設定の全体を検証する。
 * エラーなら保存できない、警告は見せてそのまま保存できる）→ 差分を見て、パスキーで署名して保存する。
 *
 * - PC のブラウザだけ（5.14 の6。daemon は Bearer・中継からは受けない）
 * - 一覧に出ないファイル（secrets.json・state.db など）は、この画面では開けない。新しいファイルのパスも、
 *   daemon と同じパターン（CONFIG_FILE_PATH_PATTERN）で確かめてから送る
 * - D-203：いちばん上に、いまの設定の警告と、そのファイルを開くボタン。`#/settings?file=<パス>` で開くと、
 *   そのファイルを開いた状態にする（一覧にあるファイルだけ。道の値の形はルーターが確かめる）
 * - D-201：ファイルは行の一覧。幅の広い画面では、開いたファイルの編集を一覧の右に並べる
 */
import {
  type ApprovalAssertResponse,
  CONFIG_FILE_PATH_PATTERN,
  type ConfigIssue,
  type CreateConfigChangeResponse,
  UNDELETABLE_CONFIG_FILES,
} from "@aicoop/shared/api";
import { useEffect, useId, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { BackgroundSettings } from "../components/BackgroundSettings.tsx";
import { ConfigChangeReview } from "../components/ChangeReview.tsx";
import { ExtensionsSettings } from "../components/ExtensionsSettings.tsx";
import { IssueList } from "../components/IssueList.tsx";
import { Icon } from "../components/icons.tsx";
import { ServerControlSection } from "../components/StopServer.tsx";
import { SafeText } from "../components/text.tsx";
import { ErrorBox, LoadFailed, Loading, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { useRepair, useRepairRecheck } from "../lib/repair.tsx";
import { toFailure, useResource } from "../lib/resource.ts";
import { signPhrase } from "../lib/sign-words.ts";
import { formatBytes } from "../lib/summary.ts";

interface Editing {
  readonly path: string;
  /** もとにした中身の SHA-256（新しいファイルなら null） */
  readonly base: string | null;
  readonly original: string;
  readonly draft: string;
}

type Check =
  | { readonly kind: "none" }
  | { readonly kind: "checking" }
  | { readonly kind: "invalid"; readonly message: string; readonly issues: readonly ConfigIssue[] }
  | { readonly kind: "failed"; readonly error: ApiFailure }
  | { readonly kind: "change"; readonly change: CreateConfigChangeResponse };

export function SettingsScreen({ file }: { readonly file?: string }) {
  const app = useApp();
  const repair = useRepair();
  const recheck = useRepairRecheck();
  const files = useResource(() => app.api.listConfigFiles(), { key: "config-files", poll: false });
  // D-203：いまの設定の警告（読めなければ出さない。修理モードのエラーは上の欄で出す）
  const status = useResource(() => app.api.status(), { key: "settings:status", poll: false });
  const warnings = status.data?.warnings ?? [];
  const [editing, setEditing] = useState<Editing | null>(null);
  const [opening, setOpening] = useState<{ path: string; error: ApiFailure | null } | null>(null);
  const [check, setCheck] = useState<Check>({ kind: "none" });
  const [saved, setSaved] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [newPathError, setNewPathError] = useState<string | null>(null);
  const newPathId = useId();
  const editorId = useId();

  const open = async (path: string) => {
    setCheck({ kind: "none" });
    setSaved(false);
    setEditing(null);
    setOpening({ path, error: null });
    try {
      const got = await app.api.getConfigFile(path);
      setEditing({ path, base: got.sha256, original: got.content, draft: got.content });
      setOpening(null);
    } catch (e) {
      setOpening({ path, error: toFailure(e) });
    }
  };

  // D-203：道で指定されたファイルを、一覧を読めたら1回だけ開く（一覧にないものは開かない・作り始めない）
  const openedFromRoute = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 道の値と一覧が変わったときだけ開く
  useEffect(() => {
    if (file === undefined || files.data === undefined || openedFromRoute.current === file) return;
    openedFromRoute.current = file;
    if (files.data.files.some((f) => f.path === file)) void open(file);
  }, [file, files.data]);
  const listed = (path: string | undefined): path is string =>
    path !== undefined && (files.data?.files.some((f) => f.path === path) ?? false);

  const startNew = () => {
    const path = newPath.trim();
    if (!CONFIG_FILE_PATH_PATTERN.test(path)) {
      setNewPathError(
        "このパスは、設定の画面では作れません（6.1 の yaml・services/<名前>.yaml・prompts/ の下の .md・skills/<スキル>/ の下のテキストのファイル（.md・.txt・.json・.yaml・.py・.sh・.js・.ts）・host_tools/comfyui/presets/<名前>.json だけ。secrets.json・state.db・.. を含むパスは扱えません）",
      );
      return;
    }
    setNewPathError(null);
    if (files.data?.files.some((f) => f.path === path)) {
      void open(path);
      return;
    }
    setCheck({ kind: "none" });
    setSaved(false);
    setOpening(null);
    setEditing({ path, base: null, original: "", draft: "" });
  };

  const runCheck = async () => {
    if (editing === null) return;
    setCheck({ kind: "checking" });
    try {
      const change = await app.api.createConfigChange({
        files: [{ path: editing.path, content: editing.draft, base_sha256: editing.base }],
      });
      setCheck({ kind: "change", change });
    } catch (e) {
      const failure = toFailure(e);
      if (failure.code === "config_invalid") {
        setCheck({ kind: "invalid", message: failure.message, issues: failure.issues ?? [] });
      } else {
        setCheck({ kind: "failed", error: failure });
      }
    }
  };

  // D-152：開いているファイルを消す変更を作る（いまの中身の SHA-256 を送る）
  const runDelete = async () => {
    if (editing === null || editing.base === null) return;
    setCheck({ kind: "checking" });
    try {
      const change = await app.api.createConfigChange({
        files: [{ path: editing.path, delete: true, base_sha256: editing.base }],
      });
      setCheck({ kind: "change", change });
    } catch (e) {
      const failure = toFailure(e);
      if (failure.code === "config_invalid") {
        setCheck({ kind: "invalid", message: failure.message, issues: failure.issues ?? [] });
      } else {
        setCheck({ kind: "failed", error: failure });
      }
    }
  };

  const onSettled = (response: ApprovalAssertResponse | null) => {
    if (response?.subject_status === "applied") setSaved(true);
    void files.reload();
    // D-136・D-137：修理モードなら、エラーが残っているか・動き始めたかを確かめ直す
    void recheck();
  };

  const changed = editing !== null && editing.draft !== editing.original;
  const locked = check.kind === "change" || check.kind === "checking" || saved;

  return (
    <>
      <h1>設定</h1>
      {repair !== null && (
        <>
          <p className="notice notice-warn">
            <Icon name="alert" className="notice-icon" />
            修理モードです。エラーが残っていても保存できます（エラーがすべてなくなるまで、AI
            社員は動きません）。保存して読み直しが通ったら、起動し直さずに動き始めます。
          </p>
          <IssueList
            issues={repair.errors}
            errorNote="直すまで、AI 社員は動きません"
            title="いまの設定のエラー"
          />
        </>
      )}
      <p className="lead">
        設定のファイル（<code>~/.aicoop</code> の yaml、<code>prompts/</code> の md、
        <code>skills/</code> のスキル、ComfyUI のプリセット）を書き換え・作り・消します。
        保存の前に設定の全体を確かめ、差分を見てから、
        {signPhrase(app.passkeyless)}して保存します。 保存したら、設定を読み直します（
        <code>aicoop reload</code> と同じ）。
      </p>

      {warnings.length > 0 && (
        <section aria-labelledby="config-warnings-heading" className="section section-first">
          <h2 id="config-warnings-heading">いまの設定の警告（{warnings.length}件）</h2>
          <ul className="rows">
            {warnings.map((w, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
              <li key={i}>
                <div className="row">
                  <span className="row-kind row-warn">{w.code}</span>
                  <span className="row-main">
                    <span className="row-title">
                      <SafeText text={w.message} />
                    </span>
                    {w.source !== undefined && (
                      <span className="row-sub mono">
                        <SafeText text={w.source} />
                        {w.path !== undefined && w.path !== "" && (
                          <>
                            （<SafeText text={w.path} />）
                          </>
                        )}
                      </span>
                    )}
                  </span>
                  <span className="row-end">
                    {listed(w.source) && (
                      <button
                        type="button"
                        className="button-small button-solid"
                        aria-label={`${w.source} を開く`}
                        onClick={() => void open(w.source as string)}
                      >
                        <Icon name="file" size={14} />
                        開く
                      </button>
                    )}
                  </span>
                  <span />
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className={editing !== null ? "settings-layout has-editor" : "settings-layout"}>
        <section aria-labelledby="files-heading" className="settings-files">
          <h2 id="files-heading">ファイル</h2>
          {files.data === undefined ? (
            files.error !== undefined ? (
              <LoadFailed error={files.error} what="設定のファイルの一覧" />
            ) : (
              <Loading what="設定のファイルの一覧" />
            )
          ) : (
            <ul className="file-list">
              {files.data.files.map((f) => (
                <li key={f.path}>
                  <button
                    type="button"
                    className="file-item"
                    aria-label={f.path}
                    aria-current={editing?.path === f.path ? "true" : undefined}
                    onClick={() => void open(f.path)}
                  >
                    <span className="file-path mono">{f.path}</span>
                    <span className="file-meta">
                      {formatBytes(f.size)}・<TimeText iso={f.modified_at} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="field new-file">
            <label htmlFor={newPathId}>新しいファイルのパス</label>
            <div className="input-row">
              <input
                id={newPathId}
                type="text"
                value={newPath}
                placeholder="例：prompts/members/dev-implementer.md"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setNewPath(e.target.value)}
              />
              <button type="button" className="button-solid" onClick={startNew}>
                新しいファイルを作る
              </button>
            </div>
            {newPathError !== null && (
              <p className="notice notice-error" role="alert">
                {newPathError}
              </p>
            )}
          </div>
        </section>
        <div className="settings-editor">
          {opening !== null &&
            (opening.error === null ? (
              <Loading what={`${opening.path} の中身`} />
            ) : (
              <ErrorBox error={opening.error} title={`${opening.path} を開けませんでした`} />
            ))}

          {editing !== null && (
            <section aria-labelledby="editor-heading">
              <h2 id="editor-heading">
                <code>
                  <SafeText text={editing.path} />
                </code>
                {editing.base === null && <span className="muted">（新しいファイル）</span>}
              </h2>
              <label htmlFor={editorId}>{editing.path} の中身</label>
              <textarea
                id={editorId}
                className="editor"
                value={editing.draft}
                rows={20}
                spellCheck={false}
                readOnly={locked}
                onChange={(e) => {
                  setEditing({ ...editing, draft: e.target.value });
                  setCheck({ kind: "none" });
                }}
              />
              <div className="actions">
                <button
                  type="button"
                  className="button-primary"
                  disabled={!changed || locked}
                  onClick={() => void runCheck()}
                >
                  確かめる
                </button>
                {editing !== null && check.kind !== "change" && (
                  <button
                    type="button"
                    className="button-quiet"
                    disabled={check.kind === "checking"}
                    onClick={() => {
                      setEditing(null);
                      setCheck({ kind: "none" });
                    }}
                  >
                    閉じる
                  </button>
                )}
                {editing.base !== null &&
                  !UNDELETABLE_CONFIG_FILES.includes(editing.path) &&
                  check.kind !== "change" && (
                    <button
                      type="button"
                      className="button-quiet quiet-danger"
                      disabled={changed || locked}
                      title={changed ? "編集を戻してから消してください" : undefined}
                      onClick={() => void runDelete()}
                    >
                      このファイルを消す変更を作る
                    </button>
                  )}
                {check.kind === "change" && !saved && (
                  <button
                    type="button"
                    onClick={() => setCheck({ kind: "none" })}
                    title="この変更は使わずに、編集に戻ります（作った変更は10分で消えます）"
                  >
                    編集に戻る
                  </button>
                )}
              </div>
              {editing.base !== null && UNDELETABLE_CONFIG_FILES.includes(editing.path) && (
                <p className="muted small">このファイルは必須のファイルなので消せません（6.1）。</p>
              )}
              {check.kind === "checking" && (
                <p className="muted" role="status">
                  設定の全体を確かめています…
                </p>
              )}
              {check.kind === "invalid" && (
                <>
                  <p className="notice notice-error">
                    <Icon name="alert" className="notice-icon" />
                    {check.message}
                  </p>
                  <IssueList issues={check.issues} />
                </>
              )}
              {check.kind === "failed" && (
                <ErrorBox error={check.error} title="確かめられませんでした" />
              )}
            </section>
          )}
        </div>
      </div>

      {check.kind === "change" && (check.change.errors?.length ?? 0) > 0 && (
        <div className="notice notice-warn" role="status">
          <p>
            <Icon name="alert" className="notice-icon" />
            保存しても、まだエラーが残ります（修理モードのままです）。
          </p>
          <IssueList issues={check.change.errors ?? []} errorNote="保存したあとも残ります" />
        </div>
      )}
      {check.kind === "change" && (
        <ConfigChangeReview
          key={check.change.id}
          id={check.change.id}
          summary={check.change.summary}
          warnings={check.change.warnings}
          expiresAt={check.change.expires_at}
          onSettled={onSettled}
        />
      )}
      {/* 5.3.10・D-220：手元の MCP サーバーとプラグイン（PC のブラウザだけ） */}
      {repair === null && <ExtensionsSettings />}
      <BackgroundSettings />
      {/* 5.16 の2・D-67：制御サーバー（PC のブラウザだけ。スマホは中継から 404） */}
      {app.relay === null && <ServerControlSection />}
    </>
  );
}
