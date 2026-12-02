/**
 * 端末の画面から始める端末の登録（5.16 の6の1・2、D-145〜D-147）。PC のブラウザだけ。
 *
 * - `relay`（スマホ。`aicoop pair` と同じ）：QR コードを承認アプリの中で描き、スマホで読んでもらう
 * - `local`（この PC のブラウザ。`aicoop pair --local` と同じ）：登録の画面の URL を出し、新しいタブで開く
 *
 * どちらも：状態を数秒より短い間隔で読み、パスキーが作られたら確認コードを大きく出す。オーナーが
 * 「同じ」を押したときだけ有効にする（`POST /pairing/{kind}/{code}/activate`）。「違う」「やめる」・
 * 画面を離れたときは取り消す（届かなくても10分で失効する）。
 */
import type {
  DeviceView,
  LocalPairingStatusResponse,
  PairingKind,
  StartLocalPairingResponse,
} from "@aicoop/shared/api";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { toFailure } from "../lib/resource.ts";
import { Icon } from "./icons.tsx";
import { QrCode } from "./QrCode.tsx";
import { SafeText } from "./text.tsx";
import { ErrorBox, TimeText } from "./ui.tsx";

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "waiting"; readonly started: StartLocalPairingResponse }
  | { readonly kind: "done"; readonly device: DeviceView }
  | { readonly kind: "ended"; readonly message: string };

const WORDS = {
  relay: {
    start: "スマホを登録する（QR コードを出す）",
    where: "スマホ",
    same: "スマホと同じ",
  },
  local: {
    start: "このPCのパスキーを登録する",
    where: "登録の画面",
    same: "登録の画面と同じ",
  },
} as const;

/** 終わった登録の理由（CLI の endedMessage と同じ考え） */
function endedMessage(status: LocalPairingStatusResponse, where: string): string {
  if (status.status === "expired")
    return "コードの期限（10分）が切れました。端末は登録していません";
  switch (status.cancel_reason) {
    case "superseded":
      return "ほかの場所（CLI・ほかのタブ）で登録が始まったので、このコードは使えなくなりました";
    case "too_many_attempts":
      return "違うコードが何度も送られたので、このコードを無効にしました。端末は登録していません（ほかのだれかがコードを当てようとしたのかもしれません）";
    default:
      return `この登録は取り消されました。${where}の端末は登録していません`;
  }
}

/** 6桁を「123 456」の形にする */
function spaced(code: string): string {
  return code.replace(/(\d{3})(?=\d)/g, "$1 ");
}

export interface PairingPanelProps {
  readonly kind: PairingKind;
  /** 始められないときの理由（中継の設定・登録がまだなど。D-148）。null なら始められる */
  readonly blocked?: ReactNode;
  /** 有効にしたあと（端末の一覧を読み直す） */
  readonly onActivated: () => void;
  /** 始める前に出す説明 */
  readonly children?: ReactNode;
}

export function PairingPanel({ kind, blocked = null, onActivated, children }: PairingPanelProps) {
  const app = useApp();
  const words = WORDS[kind];
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [status, setStatus] = useState<LocalPairingStatusResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  /** 取り消すべき登録のコード（有効にした・終わったら null） */
  const open = useRef<string | null>(null);
  const api = app.api;

  // 画面を離れた・閉じたときは取り消す（D-146 の3）
  useEffect(() => {
    const cancelOpen = () => {
      const code = open.current;
      if (code === null) return;
      open.current = null;
      void api.cancelPairing(kind, code).catch(() => {});
    };
    window.addEventListener("pagehide", cancelOpen);
    return () => {
      window.removeEventListener("pagehide", cancelOpen);
      cancelOpen();
    };
  }, [api, kind]);

  // 状態を読む（D-146 の2）
  const code = phase.kind === "waiting" ? phase.started.code : null;
  useEffect(() => {
    if (code === null) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const s = await api.pairingStatus(kind, code);
        if (disposed) return;
        setStatus(s);
        if (s.status === "expired" || s.status === "cancelled") {
          open.current = null;
          setPhase({ kind: "ended", message: endedMessage(s, words.where) });
          return;
        }
      } catch {
        // 届かないときは続けて読む（表示は「届いていません」の帯に任せる）
      }
      if (!disposed) timer = setTimeout(() => void tick(), app.pairingPollMs);
    };
    void tick();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [api, kind, code, app.pairingPollMs, words.where]);

  const start = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const started = await api.startPairing(kind);
      open.current = started.code;
      setPhase({ kind: "waiting", started });
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (message: string) => {
    if (phase.kind !== "waiting") return;
    setBusy(true);
    setError(null);
    open.current = null;
    try {
      await api.cancelPairing(kind, phase.started.code);
    } catch {
      // 取り消せなくても、10分で失効する
    } finally {
      setBusy(false);
    }
    setPhase({ kind: "ended", message });
  };

  const activate = async () => {
    if (phase.kind !== "waiting") return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.activatePairing(kind, phase.started.code);
      open.current = null;
      setPhase({ kind: "done", device: res.device });
      onActivated();
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  const startButton = (label: string = words.start) => (
    <button
      type="button"
      className="button-primary"
      disabled={busy || !app.reachable || blocked !== null}
      onClick={() => void start()}
    >
      {label}
    </button>
  );

  if (phase.kind === "done") {
    return (
      <div className="pairing">
        <p className="notice notice-ok" role="status">
          <Icon name="check" className="notice-icon" />
          端末「
          <SafeText text={phase.device.name} />
          」を登録しました。
        </p>
        <p>
          {kind === "relay"
            ? "スマホの承認アプリで、パスキーでログインしてください。ホーム画面に追加すると、承認待ちの通知が届きます（iPhone はホーム画面に追加したときだけ）。"
            : "登録したブラウザで、パスキーでログインできます。"}
        </p>
        <div className="actions">
          {startButton(kind === "relay" ? "ほかのスマホも登録する" : undefined)}
        </div>
      </div>
    );
  }

  if (phase.kind === "waiting") {
    const { started } = phase;
    const registered = status?.status === "registered" && status.confirm_code !== null;
    const localUrl = `${started.url}?code=${encodeURIComponent(started.code)}`;
    return (
      <div className="pairing">
        {error !== null && <ErrorBox error={error} title="登録できませんでした" />}
        {registered ? (
          <section className="confirm-code" aria-labelledby={`confirm-${kind}`}>
            <h3 id={`confirm-${kind}`}>確認コード</h3>
            <p>
              {words.where}で、端末「
              <SafeText text={status.device_name ?? ""} />
              」のパスキーが作られました。
            </p>
            <p className="big-code">
              <span aria-hidden="true">{spaced(status.confirm_code ?? "")}</span>
              <span className="sr-only">{(status.confirm_code ?? "").split("").join(" ")}</span>
            </p>
            <p>
              {words.where}に出ている6桁の数字と同じなら「{words.same}
              」を押してください。押すまで、端末は使えません。
            </p>
            <p className="notice notice-warn">
              <Icon name="alert" className="notice-icon" />
              違うときは「違う（取り消す）」を押してください（ほかの
              {kind === "relay" ? "スマホ" : "ブラウザ"}
              から、だれかが登録しようとしています）。
            </p>
            <div className="actions">
              <button
                type="button"
                className="button-approve"
                disabled={busy}
                onClick={() => void activate()}
              >
                {words.same}
              </button>
              <button
                type="button"
                className="button-reject"
                disabled={busy}
                onClick={() =>
                  void cancel("確認コードが違ったので、取りやめました（端末は登録していません）")
                }
              >
                違う（取り消す）
              </button>
            </div>
          </section>
        ) : (
          <>
            {kind === "relay" ? (
              <div className="pairing-qr">
                <QrCode text={started.url} label="スマホの登録の QR コード" />
                <ol>
                  <li>
                    スマホのカメラで、この QR コードを読みます（中継の承認アプリが開きます）。
                  </li>
                  <li>
                    端末の名前を入れて、パスキーを作ります（指紋・顔・PIN などで本人確認します）。
                  </li>
                  <li>スマホに出た6桁の数字が、この画面に出ます。同じか確かめます。</li>
                </ol>
              </div>
            ) : (
              <ol>
                <li>
                  登録したいブラウザで、次の URL
                  を開きます（このブラウザなら「新しいタブで開く」）。
                  <p className="pairing-url">
                    <code>{localUrl}</code>
                  </p>
                  <a
                    className="button-link"
                    href={localUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    新しいタブで開く
                  </a>
                </li>
                <li>
                  端末の名前を入れて、パスキーを作ります（指紋・顔・PIN などで本人確認します）。
                </li>
                <li>登録の画面に出た6桁の数字が、この画面に出ます。同じか確かめます。</li>
              </ol>
            )}
            <dl className="meta">
              <dt>コード</dt>
              <dd>
                <code>{started.code}</code>（1回だけ使えます）
              </dd>
              <dt>期限</dt>
              <dd>
                <TimeText iso={started.expires_at} relative={false} />
              </dd>
              {kind === "relay" && (
                <>
                  <dt>読めないとき</dt>
                  <dd>
                    スマホでこの URL を開く：<code className="break">{started.url}</code>
                  </dd>
                </>
              )}
            </dl>
            <p className="muted" role="status">
              {words.where}での登録を待っています…
            </p>
            <div className="actions">
              <button
                type="button"
                className="button-small"
                disabled={busy}
                onClick={() => void cancel("取りやめました（端末は登録していません）")}
              >
                やめる
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="pairing">
      {phase.kind === "ended" && (
        <p className="notice notice-warn" role="status">
          <Icon name="alert" className="notice-icon" />
          {phase.message}
        </p>
      )}
      {error !== null && <ErrorBox error={error} title="登録を始められませんでした" />}
      {children}
      {blocked}
      <div className="actions">
        {startButton(phase.kind === "ended" ? `もう一度：${words.start}` : undefined)}
      </div>
    </div>
  );
}
