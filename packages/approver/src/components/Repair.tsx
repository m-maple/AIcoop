/**
 * 修理モード（5.16 の3、D-68・D-138・D-139）の知らせと画面。
 *
 * - `RepairBanner`：どの画面の上にも出す知らせ（「設定にエラーがあるので、AI社員は動いていません」・エラーの数・
 *   設定の画面へのリンク）
 * - `RepairScreen`：設定の画面・端末の画面のほかの道で出す画面（エラーの一覧・E-008 の「権限を直す」・
 *   「読み直す」・直し方）
 */
import type { RepairSecretsPermissionResponse } from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import type { RepairState } from "../lib/repair.tsx";
import { toFailure } from "../lib/resource.ts";
import { IssueList } from "./IssueList.tsx";
import { Icon } from "./icons.tsx";
import { ReloadResult, useReload } from "./RestartServer.tsx";
import { ErrorBox } from "./ui.tsx";

export const REPAIR_HEADLINE = "設定にエラーがあるので、AI社員は動いていません。";

/** どの画面の上にも出す知らせ（D-139 の2） */
export function RepairBanner({ repair }: { readonly repair: RepairState }) {
  const count = repair.errors.filter((i) => i.code.startsWith("E-")).length;
  return (
    <div className="banner banner-repair" role="alert">
      <p>
        <Icon name="alert" className="notice-icon" />
        <strong>{REPAIR_HEADLINE}</strong>
        制御サーバーは修理モードで動いています（エラー {count} 件）。
        <a href="#/settings">設定の画面で直す</a>
        {" ・ "}
        <a href="#/home">エラーの一覧</a>
      </p>
    </div>
  );
}

/** 修理の画面（D-139 の2）。設定の画面・端末の画面のほかの道で出す */
export function RepairScreen({ repair }: { readonly repair: RepairState }) {
  const [reloadState, reload] = useReload();
  const needsPermission = repair.errors.some((i) => i.code === "E-008");
  return (
    <>
      <h1>修理モード</h1>
      <p>
        設定のファイルにエラーがあるので、制御サーバーは修理モードで動いています。AI
        社員・トリガー・CEO・会話は動かしていません。下のエラーを直して保存すると、起動し直さずに、ふつうに動き始めます。
      </p>
      <IssueList
        issues={repair.errors}
        errorNote="直すまで、AI 社員は動きません"
        title="設定のエラー"
      />
      {needsPermission && <FixPermission repair={repair} />}
      <section aria-labelledby="repair-how-heading">
        <h2 id="repair-how-heading">直し方</h2>
        <ol>
          <li>
            <a href="#/settings">設定の画面</a>
            で、エラーのあるファイルを開いて直し、保存します。エラーがいくつかのファイルにあるときは、1つずつ保存できます（保存しても、エラーが残っているあいだは修理モードのままです）。
          </li>
          <li>
            ファイルをエディタで直したときは、下の「読み直す」を押します（
            <code>aicoop reload</code> と同じ）。
          </li>
        </ol>
        <p className="actions">
          <button
            type="button"
            className="button-primary"
            disabled={reloadState.kind === "busy"}
            onClick={reload}
          >
            読み直す
          </button>
        </p>
        <ReloadResult state={reloadState} />
      </section>
    </>
  );
}

type FixState =
  | { readonly kind: "idle" }
  | { readonly kind: "busy" }
  | { readonly kind: "done"; readonly result: RepairSecretsPermissionResponse }
  | { readonly kind: "failed"; readonly error: ApiFailure };

/** E-008：secrets.json の権限を 0600 に直す（D-138） */
function FixPermission({ repair }: { readonly repair: RepairState }) {
  const app = useApp();
  const [state, setState] = useState<FixState>({ kind: "idle" });
  const fix = async () => {
    setState({ kind: "busy" });
    try {
      const result = await app.api.fixSecretsPermission();
      setState({ kind: "done", result });
      await repair.recheck();
    } catch (e) {
      setState({ kind: "failed", error: toFailure(e) });
    }
  };
  return (
    <section aria-labelledby="repair-permission-heading">
      <h2 id="repair-permission-heading">資格のファイルの権限（E-008）</h2>
      <p>
        <code>secrets.json</code>{" "}
        は、本物の資格が入っているので、自分だけが読み書きできる権限（0600）にします。押すと権限を直し、設定を読み直します。
      </p>
      <p className="actions">
        <button
          type="button"
          className="button-primary"
          disabled={state.kind === "busy"}
          onClick={() => void fix()}
        >
          権限を直す
        </button>
      </p>
      {state.kind === "done" && (
        <div className="notice notice-ok" role="status">
          <p>
            <Icon name="check" className="notice-icon" />
            権限を 0600 に直しました。
            {state.result.mode === "normal"
              ? "エラーがなくなったので、動き始めました。"
              : `ほかのエラーが ${state.result.issues.length} 件残っています。`}
          </p>
        </div>
      )}
      {state.kind === "failed" && <ErrorBox error={state.error} title="権限を直せませんでした" />}
    </section>
  );
}
