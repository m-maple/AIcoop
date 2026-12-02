/**
 * スマホのプッシュ通知（5.8 の5）。中継から開いた承認アプリのホームに出す（PC の通知の代わり）。
 * 許可は、オーナーがボタンを押したときだけ求める。
 */
import { useState } from "react";
import { useApp } from "../lib/context.tsx";
import { type PushState, pushPermission, subscribeToPush } from "../lib/push.ts";
import { Icon } from "./icons.tsx";

export function PushPanel({ initial }: { readonly initial?: PushState }) {
  const app = useApp();
  const [state, setState] = useState<PushState>(() => initial ?? pushPermission());
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const subscribe = async () => {
    if (app.relay === null) return;
    setBusy(true);
    setProblem(null);
    try {
      const sub = await subscribeToPush();
      if (sub === null) {
        setState(pushPermission());
        return;
      }
      await app.relay.subscribePush(sub);
      setState("granted");
      setDone(true);
    } catch {
      setProblem(
        "通知を受け取る設定ができませんでした。PC と中継につながっているか確かめてください",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="push-heading" className="section">
      <h2 id="push-heading">このスマホへの通知</h2>
      <p className="muted small">
        承認待ちが増えたら、中継からプッシュ通知で「承認待ちが N
        件あります」とだけ知らせます（中身は出しません）。iPhone
        では、ホーム画面に追加した承認アプリでだけ届きます。
      </p>
      {state === "unsupported" && (
        <p className="small">このブラウザはプッシュ通知に対応していません。</p>
      )}
      {state === "denied" && (
        <p className="small">
          このブラウザの設定で、通知がブロックされています。設定から通知を「許可」に変えてください。
        </p>
      )}
      {(state === "default" || (state === "granted" && !done)) && (
        <button type="button" disabled={busy} onClick={() => void subscribe()}>
          {state === "granted"
            ? "このスマホで通知を受け取る（登録し直す）"
            : "このスマホで通知を受け取る"}
        </button>
      )}
      {done && (
        <p className="small" role="status">
          通知はオンです（このスマホ）。
        </p>
      )}
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          <Icon name="alert" className="notice-icon" />
          {problem}
        </p>
      )}
    </section>
  );
}
