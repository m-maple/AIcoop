/**
 * 5.16 の2・D-67・D-74〜D-76：設定の画面の「制御サーバー」の「止める」と、止めたあとの最後の画面。
 *
 * - 窓を開いたら `GET /status`（動いている箱とタスクの数）と `GET /shutdown`（WSL2 か・止めるディストリ）を読む。
 *   `GET /shutdown` が読めるまで「止める」は押せない
 * - `POST /shutdown` が通ったら（応答が来ないまま届かなくなったときも）、最後の画面にする（D-76）
 * - はじめのフォーカスは「やめる」（ConfirmDialog）
 */
import type { ShutdownInfoResponse, StatusResponse } from "@aicoop/shared/api";
import { useEffect, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { toFailure } from "../lib/resource.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Icon } from "./icons.tsx";
import { ReloadResult, RestartServerDialog, useReload } from "./RestartServer.tsx";
import { ErrorBox } from "./ui.tsx";

/** 止めたときの様子（最後の画面の、もう一度開く案内に使う） */
export interface ServerStopped {
  readonly wsl: boolean;
  /** あわせて止めた WSL のディストリ（止めないなら null） */
  readonly wsl_distro: string | null;
}

function restartHint(wsl: boolean): string {
  return wsl
    ? "起動するときは、スタートメニューの「AIcoop」から開いてください"
    : "起動するときは、ターミナルで aicoop open を実行してください";
}

/** 設定の画面の「制御サーバー」（D-67・D-114）：読み直す・起動し直す・止める */
export function ServerControlSection() {
  const [open, setOpen] = useState<"restart" | "stop" | null>(null);
  const [reloadState, reload] = useReload();
  return (
    <section aria-labelledby="server-heading">
      <h2 id="server-heading">制御サーバー</h2>
      <ul>
        <li>
          読み直す：設定のファイルを読み直します（<code>aicoop reload</code>{" "}
          と同じ）。エラーがあれば、前の設定のまま動きます。
        </li>
        <li>
          起動し直す：止めてから、新しい制御サーバーを起こします。この画面は待って、つなぎ直します。
        </li>
        <li>
          止める：制御サーバーを止めます（<code>aicoop stop</code> と同じ）。WSL2
          の中で動いているときは、メモリを空けるため、その WSL のディストリもあわせて止めます。
        </li>
      </ul>
      <p className="actions">
        <button type="button" disabled={reloadState.kind === "busy"} onClick={reload}>
          読み直す
        </button>
        <button type="button" onClick={() => setOpen("restart")}>
          起動し直す
        </button>
        <button type="button" className="button-danger" onClick={() => setOpen("stop")}>
          止める
        </button>
      </p>
      <ReloadResult state={reloadState} />
      {open === "restart" && <RestartServerDialog onCancel={() => setOpen(null)} />}
      {open === "stop" && <StopServerDialog onCancel={() => setOpen(null)} />}
    </section>
  );
}

function StopServerDialog({ onCancel }: { readonly onCancel: () => void }) {
  const app = useApp();
  const [info, setInfo] = useState<ShutdownInfoResponse | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    app.api.shutdownInfo().then(
      (res) => {
        if (live) setInfo(res);
      },
      (e: unknown) => {
        if (live) setError(toFailure(e));
      },
    );
    app.api.status().then(
      (res) => {
        if (live) setStatus(res);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [app.api]);

  const confirm = async () => {
    if (info === null) return;
    setBusy(true);
    setError(null);
    try {
      const res = await app.api.shutdown();
      app.serverStopped({ wsl: info.wsl, wsl_distro: res.wsl_distro });
    } catch (e) {
      const failure = toFailure(e);
      // 応答が来ないまま切れた：止まり始めたか、もう届かない。どちらでも使えないので、エラーにしない
      if (failure.code === "offline") {
        app.serverStopped({ wsl: info.wsl, wsl_distro: info.wsl_distro });
        return;
      }
      setError(failure);
      setBusy(false);
    }
  };

  const boxes = status?.boxes.running.length;
  const tasks = status === null ? undefined : status.tasks.starting + status.tasks.running;

  return (
    <ConfirmDialog
      title="制御サーバーを止めますか"
      confirmLabel="止める"
      tone="danger"
      busy={busy}
      confirmDisabled={info === null}
      onConfirm={() => void confirm()}
      onCancel={onCancel}
    >
      {info === null && error === null && (
        <p className="muted" role="status">
          確かめています…
        </p>
      )}
      {info !== null && (
        <>
          <ul>
            <li>
              {boxes === undefined || tasks === undefined
                ? "動いているタスクは止まります"
                : `動いている箱は ${boxes} 個、タスクは ${tasks} 件です。動いているタスクは止まります`}
              （次に起動したときに「失敗」になります）。
            </li>
            <li>
              もう一度起動するまで、決まった時刻のタスク（cron
              など）・スマホからの承認・部署間の依頼・人宛ての依頼は動きません。
            </li>
            <li>{restartHint(info.wsl)}。</li>
          </ul>
          {info.wsl_distro !== null && (
            <div className="notice notice-warn">
              <p>
                <Icon name="alert" className="notice-icon" />
                メモリを空けるため、WSL の「<strong>{info.wsl_distro}</strong>
                」もあわせて止めます。この「{info.wsl_distro}
                」で動かしているほかのもの（ターミナル・ほかのサーバーなど）も止まります。
              </p>
            </div>
          )}
        </>
      )}
      {error !== null && <ErrorBox error={error} title="止められません" />}
    </ConfirmDialog>
  );
}

/** 止めたあとの最後の画面（D-76）。制御サーバーはもう読まない */
export function ServerStoppedScreen({ done }: { readonly done: ServerStopped }) {
  return (
    <>
      <h1>制御サーバーを止めました</h1>
      <p role="status">止めました。{restartHint(done.wsl)}</p>
      {done.wsl_distro !== null && (
        <p className="muted">
          WSL の「{done.wsl_distro}」も、制御サーバーが止まったあとで止まります（数秒から1分ほど）。
        </p>
      )}
      <p className="muted">このタブは閉じてかまいません。</p>
    </>
  );
}
