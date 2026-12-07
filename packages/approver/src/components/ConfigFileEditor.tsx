/**
 * 設定のファイル1つを開いて編集し、確かめて、差分を見て署名して保存する部品（5.14 の4）。
 * 設定の画面（SettingsScreen）と、会話の画面の「この相手の設定」（5.8 の11の11、D-231）が使う。
 *
 * 流れ：ファイルを開く → テキストで編集 → 「確かめる」（daemon が、変えたファイルを重ねた設定の全体を検証する。
 * エラーなら保存できない、警告は見せてそのまま保存できる）→ 差分を見て、署名して保存する。
 */
import {
  type ApprovalAssertResponse,
  type ConfigIssue,
  type CreateConfigChangeResponse,
  UNDELETABLE_CONFIG_FILES,
} from "@aicoop/shared/api";
import { useId, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { toFailure } from "../lib/resource.ts";
import { ConfigChangeReview } from "./ChangeReview.tsx";
import { IssueList } from "./IssueList.tsx";
import { Icon } from "./icons.tsx";
import { SafeText } from "./text.tsx";
import { ErrorBox, Loading } from "./ui.tsx";

export interface Editing {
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

export interface ConfigFileEditor {
  readonly editing: Editing | null;
  readonly opening: { readonly path: string; readonly error: ApiFailure | null } | null;
  readonly check: Check;
  readonly saved: boolean;
  readonly changed: boolean;
  readonly locked: boolean;
  /** いまあるファイルを開く */
  readonly open: (path: string) => Promise<void>;
  /** まだないファイルを、空の中身から作り始める */
  readonly startNew: (path: string) => void;
  readonly close: () => void;
  readonly setDraft: (draft: string) => void;
  readonly runCheck: () => Promise<void>;
  readonly runDelete: () => Promise<void>;
  readonly backToEdit: () => void;
  readonly onSettled: (response: ApprovalAssertResponse | null) => void;
}

/** `onSettled`：変更が決まった（保存された・却下された・期限が切れた）あとに呼ぶ */
export function useConfigFileEditor(options?: {
  readonly onSettled?: (response: ApprovalAssertResponse | null) => void;
}): ConfigFileEditor {
  const app = useApp();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [opening, setOpening] = useState<{ path: string; error: ApiFailure | null } | null>(null);
  const [check, setCheck] = useState<Check>({ kind: "none" });
  const [saved, setSaved] = useState(false);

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

  const startNew = (path: string) => {
    setCheck({ kind: "none" });
    setSaved(false);
    setOpening(null);
    setEditing({ path, base: null, original: "", draft: "" });
  };

  const createChange = async (
    file:
      | { path: string; content: string; base_sha256: string | null }
      | { path: string; delete: true; base_sha256: string },
  ) => {
    setCheck({ kind: "checking" });
    try {
      const change = await app.api.createConfigChange({ files: [file] });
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

  const runCheck = async () => {
    if (editing === null) return;
    await createChange({ path: editing.path, content: editing.draft, base_sha256: editing.base });
  };

  // D-152：開いているファイルを消す変更を作る（いまの中身の SHA-256 を送る）
  const runDelete = async () => {
    if (editing === null || editing.base === null) return;
    await createChange({ path: editing.path, delete: true, base_sha256: editing.base });
  };

  const onSettled = (response: ApprovalAssertResponse | null) => {
    if (response?.subject_status === "applied") setSaved(true);
    options?.onSettled?.(response);
  };

  return {
    editing,
    opening,
    check,
    saved,
    changed: editing !== null && editing.draft !== editing.original,
    locked: check.kind === "change" || check.kind === "checking" || saved,
    open,
    startNew,
    close: () => {
      setEditing(null);
      setOpening(null);
      setCheck({ kind: "none" });
    },
    setDraft: (draft) => {
      if (editing === null) return;
      setEditing({ ...editing, draft });
      setCheck({ kind: "none" });
    },
    runCheck,
    runDelete,
    backToEdit: () => setCheck({ kind: "none" }),
    onSettled,
  };
}

/** 開いているファイルの編集の欄（読み込み中・開けなかったときの知らせも出す） */
export function ConfigFileEditorPane({ editor }: { readonly editor: ConfigFileEditor }) {
  const { editing, opening, check, saved, changed, locked } = editor;
  const headingId = useId();
  const editorId = useId();
  return (
    <>
      {opening !== null &&
        (opening.error === null ? (
          <Loading what={`${opening.path} の中身`} />
        ) : (
          <ErrorBox error={opening.error} title={`${opening.path} を開けませんでした`} />
        ))}

      {editing !== null && (
        <section aria-labelledby={headingId}>
          <h2 id={headingId}>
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
            onChange={(e) => editor.setDraft(e.target.value)}
          />
          <div className="actions">
            <button
              type="button"
              className="button-primary"
              disabled={!changed || locked}
              onClick={() => void editor.runCheck()}
            >
              確かめる
            </button>
            {editing !== null && check.kind !== "change" && (
              <button
                type="button"
                className="button-quiet"
                disabled={check.kind === "checking"}
                onClick={editor.close}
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
                  onClick={() => void editor.runDelete()}
                >
                  このファイルを消す変更を作る
                </button>
              )}
            {check.kind === "change" && !saved && (
              <button
                type="button"
                onClick={editor.backToEdit}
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
    </>
  );
}

/** 「確かめる」で作った変更の差分と、署名して保存するところ */
export function ConfigFileEditorReview({ editor }: { readonly editor: ConfigFileEditor }) {
  const { check } = editor;
  return (
    <>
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
          onSettled={editor.onSettled}
        />
      )}
    </>
  );
}
