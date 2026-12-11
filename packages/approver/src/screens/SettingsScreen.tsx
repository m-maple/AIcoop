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
import { CONFIG_FILE_PATH_PATTERN } from "@aicoop/shared/api";
import { useEffect, useId, useRef, useState } from "react";
import { AutoApproveSettings } from "../components/AutoApprove.tsx";
import { BackgroundSettings } from "../components/BackgroundSettings.tsx";
import {
  ConfigFileEditorPane,
  ConfigFileEditorReview,
  useConfigFileEditor,
} from "../components/ConfigFileEditor.tsx";
import { ExtensionsSettings } from "../components/ExtensionsSettings.tsx";
import { IssueList } from "../components/IssueList.tsx";
import { Icon } from "../components/icons.tsx";
import { LaunchSettings } from "../components/LaunchSettings.tsx";
import { ModelEndpointsSettings } from "../components/ModelEndpointsSettings.tsx";
import { QueueSettings } from "../components/QueueSettings.tsx";
import { ServicesSettings } from "../components/ServicesSettings.tsx";
import { ServerControlSection } from "../components/StopServer.tsx";
import { TicketLimitsSettings } from "../components/TicketLimitsSettings.tsx";
import { SafeText } from "../components/text.tsx";
import { LoadFailed, Loading, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { useRepair, useRepairRecheck } from "../lib/repair.tsx";
import { useResource } from "../lib/resource.ts";
import { signPhrase } from "../lib/sign-words.ts";
import { formatBytes } from "../lib/summary.ts";

export function SettingsScreen({ file }: { readonly file?: string }) {
  const app = useApp();
  const repair = useRepair();
  const recheck = useRepairRecheck();
  const files = useResource(() => app.api.listConfigFiles(), { key: "config-files", poll: false });
  // D-203：いまの設定の警告（読めなければ出さない。修理モードのエラーは上の欄で出す）
  const status = useResource(() => app.api.status(), { key: "settings:status", poll: false });
  const warnings = status.data?.warnings ?? [];
  const [newPath, setNewPath] = useState("");
  const [newPathError, setNewPathError] = useState<string | null>(null);
  const newPathId = useId();
  const editor = useConfigFileEditor({
    onSettled: () => {
      void files.reload();
      // D-136・D-137：修理モードなら、エラーが残っているか・動き始めたかを確かめ直す
      void recheck();
    },
  });
  const { editing, open } = editor;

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
    editor.startNew(path);
  };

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
          <ConfigFileEditorPane editor={editor} />
        </div>
      </div>

      <ConfigFileEditorReview editor={editor} />
      {/* 5.3.10・D-220：手元の MCP サーバーとプラグイン（PC のブラウザだけ） */}
      {repair === null && <ExtensionsSettings />}
      {/* 5.4.9・D-260・D-266：モデルの接続先（PC のブラウザだけ） */}
      {repair === null && <ModelEndpointsSettings />}
      {/* 5.2.3・D-268〜D-274：サービス（HTTP の API。PC のブラウザだけ） */}
      {repair === null && <ServicesSettings />}
      {/* 5.14 の4の9・D-280：依頼の上限（PC のブラウザだけ） */}
      {repair === null && <TicketLimitsSettings />}
      {/* 5.14 の4の10・D-298：同時に動かす数と順番待ち（PC のブラウザだけ） */}
      {repair === null && <QueueSettings />}
      {/* 5.14 の4の11・D-343：起動したときに開く（PC のブラウザだけ） */}
      {repair === null && <LaunchSettings />}
      {/* 5.14 の4の12・D-375：承認を自動にする（PC のブラウザだけ。止めるのはスマホの決めることからも） */}
      {repair === null && <AutoApproveSettings />}
      <BackgroundSettings />
      {/* 5.16 の2・D-67：制御サーバー（PC のブラウザだけ。スマホは中継から 404） */}
      {app.relay === null && <ServerControlSection />}
    </>
  );
}
