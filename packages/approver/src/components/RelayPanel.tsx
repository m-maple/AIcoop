/**
 * 端末の画面の「中継」（5.16 の6の3、D-148）。`aicoop relay status` と `aicoop relay register` と同じ。
 * PC のブラウザだけ（中継から来たものは 404。D-145）。
 *
 * - 合言葉はパスワードの欄で受け、送ったら（うまくいってもいかなくても）欄を空にする
 * - Webhook の URL は登録したあとに出す（`aicoop relay register` と同じ案内）
 */
import type { RelayResponse, RelayView } from "@aicoop/shared/api";
import { type FormEvent, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import type { Resource } from "../lib/resource.ts";
import { toFailure } from "../lib/resource.ts";
import { Icon } from "./icons.tsx";
import { SafeText } from "./text.tsx";
import { ErrorBox, LoadFailed, Loading, StatusText } from "./ui.tsx";

/** 中継の状態から、スマホの登録を始められないときの理由（D-148）。始められれば null */
export function relayBlocker(relay: RelayView | undefined | null): string | null {
  if (relay === undefined || relay === null)
    return "中継の状態を読めていないので、まだ始められません";
  if (!relay.configured) {
    return "中継を使う設定になっていません。設定の画面で aicoop.yaml の relay.url に中継の URL（https://…）を書いてから、下の「中継」で会社を登録してください";
  }
  if (!relay.registered) return "先に、下の「中継」で会社を登録してください";
  return null;
}

export function RelayPanel({ res }: { readonly res: Resource<RelayResponse | null> }) {
  const app = useApp();
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [registered, setRegistered] = useState(false);

  const register = async (e: FormEvent) => {
    e.preventDefault();
    const value = secret;
    // 合言葉を画面に残さない（D-148）
    setSecret("");
    setBusy(true);
    setError(null);
    try {
      await app.api.registerRelay(value === "" ? {} : { registration_secret: value });
      setRegistered(true);
      await res.reload();
    } catch (err) {
      setError(toFailure(err));
    } finally {
      setBusy(false);
    }
  };

  if (res.data === undefined || res.data === null) {
    return res.error !== undefined ? (
      <LoadFailed error={res.error} what="中継の状態" />
    ) : (
      <Loading what="中継の状態" />
    );
  }
  const relay = res.data.relay;

  if (!relay.configured) {
    return (
      <>
        <p>
          中継は使っていません（aicoop.yaml の relay.url が空です。PC の localhost
          だけで使います）。
        </p>
        <p>
          スマホから使うには、<a href="#/settings">設定の画面</a>で <code>aicoop.yaml</code> の{" "}
          <code>relay.url</code> に中継の
          URL（https://…）を書いて保存してから、ここで会社を登録します。
        </p>
      </>
    );
  }

  return (
    <>
      <dl className="meta" aria-label="中継の状態">
        <dt>中継</dt>
        <dd>
          <code className="break">
            <SafeText text={relay.url} />
          </code>
        </dd>
        <dt>登録</dt>
        <dd>
          <StatusText
            status={
              relay.registered ? { label: "済み", tone: "ok" } : { label: "まだ", tone: "wait" }
            }
          />
        </dd>
        <dt>接続</dt>
        <dd>
          {/* D-200：点と言葉（記号は使わない） */}
          <StatusText
            status={
              relay.connected
                ? { label: "つながっています", tone: "ok" }
                : { label: "つながっていません", tone: "bad" }
            }
          />
        </dd>
        {relay.hook_url !== null && (
          <>
            <dt>Webhook の URL</dt>
            <dd>
              <code className="break">
                <SafeText text={relay.hook_url} />
              </code>
            </dd>
          </>
        )}
      </dl>
      {registered && relay.registered && (
        <p className="notice notice-ok" role="status">
          <Icon name="check" className="notice-icon" />
          中継に会社を登録しました。上の「スマホを登録する」で、スマホを登録できます。
        </p>
      )}
      {relay.registered && !relay.connected && (
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          中継につながっていません。つながるまで、スマホの登録・スマホからの承認・GitHub の Webhook
          は届きません（PC がインターネットにつながっているか、中継の URL
          が合っているかを確かめてください）。
        </p>
      )}
      {relay.hook_url !== null && (
        <details>
          <summary>GitHub の Webhook（github トリガー）を使うとき</summary>
          <p>リポジトリの Settings → Webhooks に、次を登録してください。</p>
          <ul>
            <li>Payload URL：上の Webhook の URL</li>
            <li>Content type：application/json</li>
            <li>
              Secret：自分で決めた長い乱数。同じものを、資格の画面で <code>github-webhook</code>{" "}
              として登録します
            </li>
          </ul>
          <p className="muted small">
            Payload URL のトークンを知る人は、中継に Webhook を送れます。署名は PC が確かめます。
          </p>
        </details>
      )}
      {!relay.registered && (
        <form className="form" onSubmit={(e) => void register(e)} noValidate>
          <p>
            この中継に会社を登録します（<code>aicoop relay register</code> と同じ）。
          </p>
          <label>
            登録の合言葉（中継が求めるときだけ）
            <input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              autoComplete="off"
              maxLength={512}
              spellCheck={false}
            />
          </label>
          <button type="submit" className="button-primary" disabled={busy || !app.reachable}>
            中継に登録する
          </button>
        </form>
      )}
      {error !== null && <ErrorBox error={error} title="中継に登録できませんでした" />}
    </>
  );
}
