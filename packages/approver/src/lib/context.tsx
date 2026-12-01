/**
 * 画面が共通に使うもの（API・パスキー・時計・ログインの状態・届いているか）。
 * テストでは偽の fetch・時計を渡す。
 */
import type { MeResponse, RestartResponse } from "@aicoop/shared/api";
import { createContext, useContext } from "react";
import type { ApiClient } from "../api/client.ts";
import type { ServerStopped } from "../components/StopServer.tsx";
import type { SnapshotCache } from "./cache.ts";
import type { OpenEvents } from "./conversation-events.ts";
import type { BrowserNotifier } from "./notify.ts";
import type { Passkeys } from "./passkeys.ts";
import type { RelayClient } from "./relay.ts";

export interface AppDeps {
  readonly fetch: typeof fetch;
  readonly passkeys: Passkeys;
  readonly storage: Storage | null;
  readonly now: () => number;
  /** 既定はブラウザのタイムゾーン（テストで決めるときだけ） */
  readonly timeZone?: string | undefined;
  /** 読み直しの間隔。null なら読み直さない（テスト） */
  readonly pollMs: number | null;
  /** 見えていないあいだの読み直しの間隔（5.8 の8の1）。既定は読み直さない */
  readonly hiddenPollMs?: number | null;
  /** ブラウザの通知（5.8 の8の1）。既定は通知に対応していないもの */
  readonly notifier?: BrowserNotifier;
  /** 中継から開いたスマホの承認アプリ（D-37・D-38）。PC のブラウザでは null */
  readonly relay?: RelayClient | null;
  /** 会話の SSE を開く（5.8 の11の5）。既定はつながない（テスト） */
  readonly openEvents?: OpenEvents | null;
  /** 幅の広い画面か（5.8 の10、D-100。`matchMedia("(min-width: 1024px)")`）。既定は狭い画面 */
  readonly wideMedia?: (() => WideMedia | null) | null;
  /** 起動し直すあいだに新しい制御サーバーを見に行く間隔（ミリ秒。既定 1000。D-114） */
  readonly restartPollMs?: number;
  /** 端末の画面で始めた登録の状態を読む間隔（ミリ秒。既定 1000。D-146） */
  readonly pairingPollMs?: number;
}

/** `MediaQueryList` のうち使うところ */
export interface WideMedia {
  readonly matches: boolean;
  addEventListener(type: "change", listener: () => void): void;
  removeEventListener(type: "change", listener: () => void): void;
}

/** ログインしているもの。PC のパスキーなしのセッション（5.8 の9）なら device は null */
export type Session = MeResponse;

export interface AppContextValue {
  readonly api: ApiClient;
  readonly passkeys: Passkeys;
  readonly now: () => number;
  readonly timeZone: string | undefined;
  readonly pollMs: number | null;
  readonly hiddenPollMs: number | null;
  readonly notifier: BrowserNotifier;
  /** 中継から開いたスマホの承認アプリなら、そのつなぎ方（PC のブラウザでは null） */
  readonly relay: RelayClient | null;
  /** 会話の SSE を開く（スマホ・テストでは null） */
  readonly openEvents: OpenEvents | null;
  /** PC の形（3列。5.8 の10）で出しているか */
  readonly wide: boolean;
  readonly cache: SnapshotCache;
  /** この端末のストレージ（読み書きできなければ null） */
  readonly storage: Storage | null;
  /** 制御サーバーに届いているか（最後の呼び出しで） */
  readonly reachable: boolean;
  /** ログインしている端末（届かず確かめられないときは null） */
  readonly session: Session | null;
  /**
   * PC のパスキーなしのセッションか（5.8 の9、D-60）。承認・設定の変更は、パスキーの署名のかわりに
   * 確かめの窓で確定する。言い方からパスキーを除く
   */
  readonly passkeyless: boolean;
  readonly onLoggedIn: (session: Session) => void;
  readonly logout: () => Promise<void>;
  /** この端末を取り消したときなど：控えを消してログインの画面へ */
  readonly endSession: (reason: string) => void;
  /** 設定の画面の「止める」で制御サーバーを止めたあと：最後の画面だけにする（5.16 の2、D-76） */
  readonly serverStopped: (done: ServerStopped) => void;
  /** 設定の画面の「起動し直す」のあと：新しい制御サーバーを待つ画面にする（5.16 の2、D-114） */
  readonly serverRestarting: (restart: RestartResponse) => void;
  /** 起動し直すあいだに新しい制御サーバーを見に行く間隔（ミリ秒。D-114） */
  readonly restartPollMs: number;
  /** 端末の画面で始めた登録の状態を読む間隔（ミリ秒。D-146） */
  readonly pairingPollMs: number;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (value === null) throw new Error("AppContext がありません");
  return value;
}
