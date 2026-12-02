/**
 * 5.8 の4 (6) 端末：一覧・取り消し（確かめてから。T-12）・「この端末」の印。
 * PC のブラウザでは、スマホの登録（QR コード）・このPCのパスキーの登録・中継の状態と登録もする
 * （5.16 の6、D-145〜D-148）。スマホ（中継から開いたもの）には出さない（D-149）。
 * D-201・D-203：スマホの登録をいちばん上に置き（サイドバーのいちばん上から1回で来られる）、端末は行の一覧にする。
 */
import type { DeviceView, RelayResponse } from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { Icon } from "../components/icons.tsx";
import { PairingPanel } from "../components/PairingPanel.tsx";
import { RelayPanel, relayBlocker } from "../components/RelayPanel.tsx";
import { SafeText } from "../components/text.tsx";
import {
  ErrorBox,
  LoadFailed,
  Loading,
  StaleNote,
  StatusText,
  TimeText,
} from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { type Resource, toFailure, useResource } from "../lib/resource.ts";
import { revealedString } from "../lib/visible.ts";

export function DevicesScreen() {
  const app = useApp();
  const res = useResource(() => app.api.devices(), { key: "devices" });
  // スマホ（中継から開いたもの）は、登録と中継の道を使えない（D-149）
  const pc = app.relay === null;
  // 中継の状態は、スマホの登録の欄と中継の欄の両方で使う（スマホでは読まない）
  const relay = useResource(() => (pc ? app.api.relay() : Promise.resolve(null)), {
    key: "relay",
  });
  const [target, setTarget] = useState<DeviceView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const me = app.session?.device?.id ?? null;

  const revoke = async (device: DeviceView) => {
    setBusy(true);
    setError(null);
    try {
      await app.api.revokeDevice(device.id);
      setTarget(null);
      if (device.id === me) {
        app.endSession("この端末を取り消しました。この端末のパスキーでは、もうログインできません");
        return;
      }
      await res.reload();
    } catch (e) {
      setError(toFailure(e));
      setTarget(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>端末</h1>
      <p className="lead">
        承認アプリを使える端末（パスキー）です。なくした端末・使わない端末は取り消してください。
      </p>
      {pc && <PhonePairing relay={relay} onActivated={() => void res.reload()} />}
      <section aria-labelledby="devices-heading" className="section">
        <h2 id="devices-heading">登録した端末</h2>
        <StaleNote since={res.staleSince} />
        {error !== null && <ErrorBox error={error} title="取り消せませんでした" />}
        {res.data === undefined ? (
          res.error !== undefined ? (
            <LoadFailed error={res.error} what="端末の一覧" />
          ) : (
            <Loading what="端末の一覧" />
          )
        ) : (
          <ul className="rows" aria-label="端末の一覧">
            {res.data.devices.map((d) => {
              const name = revealedString(d.name);
              const revoked = d.revoked_at !== null;
              return (
                <li key={d.id} className={revoked ? "is-revoked" : undefined}>
                  <div className="row">
                    <span className="row-kind">
                      <StatusText
                        status={
                          revoked
                            ? { label: "取り消し済み", tone: "muted" }
                            : d.id === me
                              ? { label: "この端末", tone: "ok" }
                              : { label: "使える", tone: "wait" }
                        }
                      />
                    </span>
                    <span className="row-main">
                      <span className="row-title">
                        <SafeText text={d.name} />
                      </span>
                      <span className="row-sub">
                        {d.kind === "pc" ? "PC" : "スマホ"}・<span className="mono">{d.id}</span>
                        ・登録 <TimeText iso={d.created_at} />
                        {d.revoked_at !== null && (
                          <>
                            ・取り消し <TimeText iso={d.revoked_at} />
                          </>
                        )}
                      </span>
                    </span>
                    <span className="row-end">
                      {!revoked && (
                        <button
                          type="button"
                          className="button-small button-quiet quiet-danger"
                          disabled={busy || !app.reachable}
                          onClick={() => setTarget(d)}
                        >
                          「{name}」を取り消す…
                        </button>
                      )}
                    </span>
                    <span />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {pc ? (
        <>
          <section className="section" aria-labelledby="local-pair-heading">
            <h2 id="local-pair-heading">このPCのブラウザを登録する</h2>
            <PairingPanel kind="local" onActivated={() => void res.reload()}>
              <p>
                この PC のブラウザにパスキーを作ります（<code>aicoop pair --local</code>{" "}
                と同じ）。パスキーがあると、パスキーで承認できます。ほかのブラウザ（Chrome と Edge
                など）も登録できます。
              </p>
            </PairingPanel>
          </section>
          <section className="section" aria-labelledby="relay-heading">
            <h2 id="relay-heading">中継</h2>
            <RelayPanel res={relay} />
          </section>
        </>
      ) : (
        <p className="notice notice-info">
          スマホの登録と中継は、PC の承認アプリの端末の画面でできます（PC のターミナルでは{" "}
          <code>aicoop pair</code>）。
        </p>
      )}

      {target !== null && (
        <ConfirmDialog
          title={`「${revealedString(target.name)}」を取り消しますか？`}
          confirmLabel="取り消す"
          tone="danger"
          busy={busy}
          onCancel={() => setTarget(null)}
          onConfirm={() => void revoke(target)}
        >
          <p>
            取り消すと、この端末のパスキーでは、ログインも承認もできなくなります。元に戻せません（使うには登録し直します）。
          </p>
          {target.id === me && (
            <p className="notice notice-warn">
              <Icon name="alert" className="notice-icon" />
              この端末です。取り消すと、すぐにログアウトします。
            </p>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}

/** スマホを登録する（5.16 の6の1、D-146・D-148）。いちばん上に置く */
function PhonePairing({
  relay,
  onActivated,
}: {
  readonly relay: Resource<RelayResponse | null>;
  readonly onActivated: () => void;
}) {
  const blocker = relayBlocker(relay.data?.relay);
  const disconnected = relay.data?.relay.registered === true && !relay.data.relay.connected;
  return (
    <section className="section section-first" aria-labelledby="phone-pair-heading">
      <h2 id="phone-pair-heading">スマホを登録する</h2>
      <PairingPanel
        kind="relay"
        onActivated={onActivated}
        blocked={
          blocker === null ? null : (
            <p className="notice notice-warn" role="note">
              <Icon name="alert" className="notice-icon" />
              {blocker}
            </p>
          )
        }
      >
        <p>
          スマホから承認・確認ができるようにします（<code>aicoop pair</code>{" "}
          と同じ）。ボタンを押すと QR コードが出るので、スマホのカメラで読んでください。
        </p>
        {disconnected && (
          <p className="notice notice-warn" role="note">
            <Icon name="alert" className="notice-icon" />
            いま中継につながっていません。つながるまで、スマホの登録は進みません。
          </p>
        )}
      </PairingPanel>
    </section>
  );
}
