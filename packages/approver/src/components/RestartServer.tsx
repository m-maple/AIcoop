/**
 * 5.16 の2・D-111〜D-114：設定の画面の「制御サーバー」の「読み直す」「起動し直す」と、起動し直すあいだの画面。
 *
 * - 「読み直す」は確かめの窓を出さずに `POST /reload` を送り、結果（警告・エラーの一覧）を出す（D-111）
 * - 「起動し直す」は、動いている箱とタスクの数を出した確かめの窓のあとで `POST /restart` を送る（D-112）
 * - 送ったら、ナビゲーションのない画面で `GET /auth/me` を読み続ける。200 は前の制御サーバー、届かないのは起動中、
 *   401 は新しい制御サーバー（前のセッションを知らない）。応答のトークンがあればそれでログインしてホームへ、
 *   なければログインの画面へ（D-114）
 * - 新しい制御サーバーのポートが違うときは、別のオリジンは読めないので、待たずにリンクを出す
 */
import type {
  ConfigIssue,
  ReloadResponse,
  RestartResponse,
  StatusResponse,
} from "@aicoop/shared/api";
import { useEffect, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { useRepairRecheck } from "../lib/repair.tsx";
import { toFailure } from "../lib/resource.ts";
import { navigate } from "../lib/router.ts";
import { LocalOpenSteps } from "../screens/LocalLoginScreen.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { IssueList } from "./IssueList.tsx";
import { Icon } from "./icons.tsx";
import { ErrorBox } from "./ui.tsx";

/** D-114：新しい制御サーバーを待つ長さ */
export const RESTART_WAIT_MS = 2 * 60 * 1000;

/** いま開いている承認アプリのポート */
export function currentPort(): number {
  const { port, protocol } = window.location;
  if (port !== "") return Number(port);
  return protocol === "https:" ? 443 : 80;
}

export type ReloadState =
  | { readonly kind: "idle" }
  | { readonly kind: "busy" }
  | { readonly kind: "done"; readonly warnings: readonly ConfigIssue[] }
  | { readonly kind: "failed"; readonly error: ApiFailure };

/** 「読み直す」（D-111）：確かめの窓を出さずに送る。状態と、送る関数 */
export function useReload(): [ReloadState, () => void] {
  const app = useApp();
  const recheck = useRepairRecheck();
  const [state, setState] = useState<ReloadState>({ kind: "idle" });
  const reload = async () => {
    setState({ kind: "busy" });
    try {
      const res: ReloadResponse = await app.api.reload();
      setState({ kind: "done", warnings: res.warnings });
      // D-137：修理モードなら、読み直しが通ったので動き始めた（ふつうの画面に戻る）
      void recheck();
    } catch (e) {
      setState({ kind: "failed", error: toFailure(e) });
    }
  };
  return [state, () => void reload()];
}

/** 「読み直す」の結果（警告・エラーの一覧） */
export function ReloadResult({ state }: { readonly state: ReloadState }) {
  return (
    <>
      {state.kind === "done" && (
        <div className="notice notice-info" role="status">
          <p>
            <Icon name="check" className="notice-icon" />
            読み直しました
            {state.warnings.length === 0
              ? "（警告はありません）。"
              : `。警告が ${state.warnings.length} 件あります。`}
          </p>
          <IssueList issues={state.warnings} />
        </div>
      )}
      {state.kind === "failed" && (
        <>
          <ErrorBox error={state.error} title="読み直せませんでした" />
          {state.error.issues !== undefined && <IssueList issues={state.error.issues} />}
        </>
      )}
    </>
  );
}

/** 「起動し直す」の確かめの窓（D-112・D-114） */
export function RestartServerDialog({ onCancel }: { readonly onCancel: () => void }) {
  const app = useApp();
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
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
    setBusy(true);
    setError(null);
    try {
      app.serverRestarting(await app.api.restart());
    } catch (e) {
      setError(toFailure(e));
      setBusy(false);
    }
  };

  const boxes = status?.boxes.running.length;
  const tasks = status === null ? undefined : status.tasks.starting + status.tasks.running;
  return (
    <ConfirmDialog
      title="制御サーバーを起動し直しますか"
      confirmLabel="起動し直す"
      tone="danger"
      busy={busy}
      onConfirm={() => void confirm()}
      onCancel={onCancel}
    >
      <ul>
        <li>
          {boxes === undefined || tasks === undefined
            ? "動いているタスクは止まります"
            : `動いている箱は ${boxes} 個、タスクは ${tasks} 件です。動いているタスクは止まります`}
          （起動し直したあとで「失敗」になります）。
        </li>
        <li>
          設定のファイルを読み直して、新しい制御サーバーを起こします。設定にエラーがあれば、止めずにそのままにします。
        </li>
        <li>起動し直すあいだ、この画面は新しい制御サーバーを待って、つなぎ直します。</li>
      </ul>
      {error !== null && (
        <>
          <ErrorBox error={error} title="起動し直せません" />
          {error.issues !== undefined && <IssueList issues={error.issues} />}
        </>
      )}
    </ConfirmDialog>
  );
}

type WaitState =
  | { readonly kind: "waiting" }
  | { readonly kind: "timeout" }
  | { readonly kind: "login_failed"; readonly error: ApiFailure };

/** 起動し直すあいだの画面（D-114）。新しい制御サーバーに届いたらログインし直す */
export function ServerRestartingScreen({
  restart,
  onFinished,
}: {
  readonly restart: RestartResponse;
  readonly onFinished: () => void;
}) {
  const app = useApp();
  const [state, setState] = useState<WaitState>({ kind: "waiting" });
  const moved = restart.port !== currentPort();
  // 待つあいだに届く・届かないで context が作り直されても、待ち続ける（最新のものを ref で読む）
  const latest = useRef({ app, onFinished });
  latest.current = { app, onFinished };

  useEffect(() => {
    if (moved) return;
    let live = true;
    const { api, now, restartPollMs } = latest.current.app;
    const onLoggedIn = (session: Parameters<typeof app.onLoggedIn>[0]) =>
      latest.current.app.onLoggedIn(session);
    const endSession = (reason: string) => latest.current.app.endSession(reason);
    const onFinished = () => latest.current.onFinished();
    const deadline = now() + RESTART_WAIT_MS;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    void (async () => {
      while (live) {
        await sleep(restartPollMs);
        if (!live) return;
        let fresh = false;
        try {
          await api.me();
        } catch (e) {
          fresh = toFailure(e).status === 401;
        }
        if (!live) return;
        if (fresh) {
          if (restart.login_token === null) {
            endSession("制御サーバーを起動し直しました。もう一度ログインしてください");
            onFinished();
            return;
          }
          try {
            onLoggedIn(await api.localLogin({ token: restart.login_token }));
            onFinished();
            navigate({ name: "home" });
          } catch (e) {
            if (live) setState({ kind: "login_failed", error: toFailure(e) });
          }
          return;
        }
        if (now() >= deadline) {
          setState({ kind: "timeout" });
          return;
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [restart, moved]);

  if (moved) {
    const { protocol, hostname, pathname } = window.location;
    const href = `${protocol}//${hostname}:${restart.port}${pathname}${
      restart.login_token === null ? "" : `#/local-login?token=${restart.login_token}`
    }`;
    return (
      <>
        <h1>制御サーバーを起動し直しています</h1>
        <p>
          新しい制御サーバーは、ポート {restart.port} で待ち受けます（aicoop.yaml の daemon.port
          を変えたため）。数秒待ってから、次のリンクで開いてください。
        </p>
        <p>
          <a href={href}>新しいポート {restart.port} の承認アプリを開く</a>
        </p>
        {restart.login_token !== null && (
          <p className="muted small">このリンクでのログインは、1回だけ・2分以内に使えます。</p>
        )}
      </>
    );
  }
  return (
    <>
      <h1>制御サーバーを起動し直しています</h1>
      {state.kind === "waiting" && (
        <p className="muted" role="status">
          新しい制御サーバーを待っています…（動いていたタスクを止めてから起動するので、少しかかることがあります）
        </p>
      )}
      {state.kind === "timeout" && (
        <>
          <div className="notice notice-warn" role="alert">
            <p>
              <Icon name="alert" className="notice-icon" />
              2分待っても新しい制御サーバーに届きません。起動し直せなかったかもしれません。ログ（logs/daemon-console.log）を確かめてから、開き直してください。
            </p>
          </div>
          <LocalOpenSteps />
        </>
      )}
      {state.kind === "login_failed" && (
        <>
          <ErrorBox error={state.error} title="ログインし直せませんでした" />
          <LocalOpenSteps />
        </>
      )}
    </>
  );
}
