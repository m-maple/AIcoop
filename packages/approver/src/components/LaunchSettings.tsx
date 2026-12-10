/**
 * 5.14 の4の11・D-343：設定の画面の「起動したときに開く」。
 *
 * - `aicoop.yaml` の `approver.open_on_start`（`aicoop start`・ログオン時の自動起動のあとで、承認アプリを
 *   ブラウザで開くか。D-340・D-341）のいまの値を行で出す
 * - 切り替えのボタン1つで `aicoop.yaml` の設定の変更（署名）を作る。設定の画面と同じ確かめの欄
 *   （ConfigChangeReview）で差分を見て決める
 *
 * 起動したときに開くの道のない制御サーバー（404）・スマホ（中継は 404）では出さない。
 */
import type {
  ApprovalAssertResponse,
  CreateConfigChangeResponse,
  LaunchSettingsView,
} from "@aicoop/shared/api";
import { useId, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { toFailure, useResource } from "../lib/resource.ts";
import { ConfigChangeReview } from "./ChangeReview.tsx";
import { Row } from "./Row.tsx";
import { ErrorBox } from "./ui.tsx";
import "./ExtensionsSettings.css";

const TITLE = "起動したときに開く";

export function LaunchSettings() {
  const app = useApp();
  const headingId = useId();
  const res = useResource(() => app.api.launchSettings(), { key: "launch-settings", poll: false });
  const [change, setChange] = useState<CreateConfigChangeResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);

  // 道のない制御サーバー・スマホ（中継は 404）では出さない
  if (app.relay !== null) return null;
  if (res.data === undefined) {
    if (res.error?.status === 404) return null;
    if (res.error !== undefined) {
      return (
        <section aria-labelledby={headingId}>
          <h2 id={headingId}>{TITLE}</h2>
          <ErrorBox error={res.error} title="起動したときに開くかを読めませんでした" />
        </section>
      );
    }
    return null;
  }
  const open = res.data.open_on_start;

  const submit = async (req: LaunchSettingsView) => {
    setBusy(true);
    setError(null);
    try {
      setChange(await app.api.createLaunchSettingsChange(req));
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  const onSettled = (_response: ApprovalAssertResponse | null) => {
    setChange(null);
    void res.reload();
  };

  return (
    <section aria-labelledby={headingId} className="ext-settings">
      <h2 id={headingId}>{TITLE}</h2>
      <p>
        制御サーバーを起動したとき（Windows にログインしたときの自動起動と、aicoop
        start）に、この承認アプリを既定のブラウザで開くかを決めます。すでに動いているときは開きません。
      </p>

      {error !== null && <ErrorBox error={error} title="変更を作れませんでした" />}

      <div className="ext-head">
        <h3>いまの値</h3>
        <button
          type="button"
          className="button-small"
          disabled={busy || change !== null}
          onClick={() => void submit({ open_on_start: !open })}
        >
          {open ? "開かないようにする" : "開くようにする"}
        </button>
      </div>
      <ul className="rows">
        <li>
          <Row
            title="起動したら承認アプリを開く"
            sub="開くのは、この PC の既定のブラウザです（aicoop.yaml の approver.open_on_start）"
            end={<span>{open ? "開く" : "開かない"}</span>}
          />
        </li>
      </ul>

      {change !== null && (
        <ConfigChangeReview
          key={change.id}
          id={change.id}
          summary={change.summary}
          warnings={change.warnings}
          expiresAt={change.expires_at}
          onSettled={onSettled}
        />
      )}
    </section>
  );
}
