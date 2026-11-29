/**
 * 5.14 の7・D-74〜D-76：「AIcoop を終了」の確かめの窓と、終えたあとの最後の画面。
 *
 * - 窓を開いたら `GET /quit` を読み、WSL2 か・止めるディストリを出す。読めるまで「終了する」は押せない
 * - `POST /quit` が通ったら（応答が来ないまま届かなくなったときも）、最後の画面にする（D-76）
 * - はじめのフォーカスは「やめる」（ConfirmDialog）
 */
import type { QuitInfoResponse } from "@aicoop/shared/api";
import { useEffect, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { toFailure } from "../lib/resource.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { ErrorBox } from "./ui.tsx";

/** 終えたときの様子（最後の画面の、もう一度開く案内に使う） */
export interface QuitDone {
  readonly wsl: boolean;
  readonly wsl_distro: string | null;
}

export function QuitDialog({
  onCancel,
  onQuit,
}: {
  readonly onCancel: () => void;
  readonly onQuit: (done: QuitDone) => void;
}) {
  const { api } = useApp();
  const [info, setInfo] = useState<QuitInfoResponse | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api.quitInfo().then(
      (res) => {
        if (live) setInfo(res);
      },
      (e: unknown) => {
        if (live) setError(toFailure(e));
      },
    );
    return () => {
      live = false;
    };
  }, [api]);

  const confirm = async () => {
    if (info === null) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.quit();
      onQuit({ wsl: res.wsl, wsl_distro: res.wsl_distro });
    } catch (e) {
      const failure = toFailure(e);
      // 応答が来ないまま切れた：止まり始めたか、もう届かない。どちらでも AIcoop は使えないので、エラーにしない
      if (failure.code === "offline") {
        onQuit({ wsl: info.wsl, wsl_distro: info.wsl_distro });
        return;
      }
      setError(failure);
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title="AIcoop を終了しますか"
      confirmLabel="終了する"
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
          <p>制御サーバーを止めます。</p>
          <ul>
            <li>動いているタスクは止まります（次に起動したときに「失敗」になります）。</li>
            <li>
              もう一度起動するまで、決まった時刻のタスク（cron
              など）・スマホからの承認・部署間の依頼・人宛ての依頼は動きません。
            </li>
            <li>{restartHint(info.wsl)}</li>
          </ul>
          {info.wsl_distro !== null && (
            <div className="notice notice-warn">
              <p>
                <span aria-hidden="true">⚠ </span>
                メモリを空けるため、WSL の「<strong>{info.wsl_distro}</strong>
                」（Ubuntu など）もあわせて止めます。この「{info.wsl_distro}
                」で動かしているほかのもの（ターミナル・ほかのサーバーなど）も止まります。
              </p>
            </div>
          )}
        </>
      )}
      {error !== null && <ErrorBox error={error} title="終了できません" />}
    </ConfirmDialog>
  );
}

function restartHint(wsl: boolean): string {
  return wsl
    ? "もう一度使うときはスタートメニューの「AIcoop」から開いてください。"
    : "もう一度使うときは、ターミナルで aicoop open を実行してください。";
}

/** 終えたあとの最後の画面（D-76）。制御サーバーはもう読まない */
export function QuitDoneScreen({ done }: { readonly done: QuitDone }) {
  return (
    <>
      <h1>AIcoop を終了しました</h1>
      <p role="status">AIcoop を終了しました。{restartHint(done.wsl)}</p>
      {done.wsl_distro !== null && (
        <p className="muted">
          WSL の「{done.wsl_distro}」も、制御サーバーが止まったあとで止まります（数秒から1分ほど）。
        </p>
      )}
      <p className="muted">このタブは閉じてかまいません。</p>
    </>
  );
}
