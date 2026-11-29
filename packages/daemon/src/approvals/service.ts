/**
 * オーナーのパスキーで承認する仕組み（5.8 の2・3）と、承認アプリの端末をまとめたもの。
 * ローカルAPI の道（`api/routes/approvals.ts`）から使う。状態（ペアリング・ログインのチャレンジ・
 * セッション・出してあった payload）は daemon のメモリの中にだけ持つ。
 */
import type { AuditActor } from "@aicoop/shared";
import type { DeviceView } from "@aicoop/shared/api";
import type { ApprovalContext } from "./context.ts";
import {
  type Device,
  DeviceError,
  getActiveDevice,
  listDevices,
  revokeDevice,
  toDeviceView,
} from "./devices.ts";
import { ApprovalFailure } from "./errors.ts";
import { createLocalLogin, type LocalLogin } from "./local-login.ts";
import { createLogin, type Login } from "./login.ts";
import { createPairing, type PairingManager, type PairingMode } from "./pairing.ts";
import { createSessionStore } from "./sessions.ts";
import { createSigner, type Signer } from "./sign.ts";
import type { ApprovalTargets } from "./types.ts";

export interface ApprovalServiceOptions extends ApprovalContext {
  /** 承認される対象（保留・一時権限など）。読むたびに呼ぶ */
  readonly targets: () => ApprovalTargets;
  /** スマホの端末の登録（`aicoop pair`。中継を使うとき。D-37） */
  readonly relayPairing?: Extract<PairingMode, { kind: "relay" }>;
  /** 端末を取り消したとき（中継に device_remove を送る） */
  readonly onDeviceRevoked?: (device: Device) => void;
  /**
   * aicoop.yaml の `approver.local_passkey`（5.8 の9、D-60）。true なら PC でもパスキーが要る。
   * 渡さなければ true（拒否側）
   */
  readonly localPasskey?: () => boolean;
}

export interface LoggedIn {
  readonly device: Device;
  readonly expiresAt: Date;
}

export interface ApprovalService {
  readonly pairing: PairingManager;
  /** スマホの端末の登録（中継を使うときだけ） */
  readonly relayPairing: PairingManager | null;
  readonly login: Login;
  /** PC のブラウザのパスキーなしのログイン（D-61） */
  readonly localLogin: LocalLogin;
  readonly signer: Signer;
  /** PC のブラウザでパスキーが要るか（`approver.local_passkey`） */
  passkeyRequired(): boolean;
  /**
   * クッキーの値から、PC のパスキーなしのセッションを返す（D-61）。パスキーが要る設定なら undefined。
   * 端末のセッションは返さない（それは sessionFor）
   */
  localSessionFor(token: string | undefined): { readonly expiresAt: Date } | undefined;
  /** クッキーの値から、ログイン中の端末（有効なものだけ）を返す */
  sessionFor(token: string | undefined): LoggedIn | undefined;
  logout(token: string): void;
  /**
   * スマホ（中継から来た、その端末）のセッション（D-38）。ログインで作り、端末ごとに1つだけ持つ。
   * クッキーの代わりに daemon のメモリに置く
   */
  startRelaySession(deviceId: string, token: string): void;
  relaySessionToken(deviceId: string): string | undefined;
  endRelaySession(deviceId: string): void;
  listDevices(): DeviceView[];
  /** 端末を取り消す。その端末のセッションと、出してあった payload もすぐ捨てる（T-12） */
  revokeDevice(id: string, by: AuditActor): DeviceView;
  /** 動いている afterApply を待つ（daemon を止めるとき） */
  drain(): Promise<void>;
}

export function createApprovalService(options: ApprovalServiceOptions): ApprovalService {
  const { db, logger } = options;
  const sessions = createSessionStore(options.now);
  const pairing = createPairing(options);
  const relayPairing =
    options.relayPairing === undefined ? null : createPairing(options, options.relayPairing);
  /** スマホの端末 → セッションのトークン */
  const relaySessions = new Map<string, string>();
  const login = createLogin(options, sessions);
  const passkeyRequired = () => options.localPasskey?.() ?? true;
  const localLogin = createLocalLogin({ now: options.now, passkeyRequired, sessions });
  const signer = createSigner(options, options.targets);

  return {
    pairing,
    relayPairing,
    login,
    localLogin,
    signer,
    passkeyRequired,
    localSessionFor(token) {
      const session = sessions.resolve(token);
      if (session === undefined || session.deviceId !== null) return undefined;
      if (passkeyRequired()) return undefined;
      return { expiresAt: session.expiresAt };
    },
    sessionFor(token) {
      const session = sessions.resolve(token);
      if (session === undefined || session.deviceId === null) return undefined;
      const device = getActiveDevice(db, session.deviceId);
      if (device === undefined) {
        sessions.removeDevice(session.deviceId);
        return undefined;
      }
      return { device, expiresAt: session.expiresAt };
    },
    logout(token) {
      sessions.remove(token);
    },
    startRelaySession(deviceId, token) {
      const old = relaySessions.get(deviceId);
      if (old !== undefined && old !== token) sessions.remove(old);
      relaySessions.set(deviceId, token);
    },
    relaySessionToken: (deviceId) => relaySessions.get(deviceId),
    endRelaySession(deviceId) {
      const token = relaySessions.get(deviceId);
      if (token !== undefined) sessions.remove(token);
      relaySessions.delete(deviceId);
    },
    listDevices: () => listDevices(db).map(toDeviceView),
    revokeDevice(id, by) {
      let device: Device;
      try {
        device = revokeDevice(db, id, by);
      } catch (error) {
        if (error instanceof DeviceError) {
          throw error.code === "not_found"
            ? new ApprovalFailure(404, "not_found", error.message)
            : new ApprovalFailure(409, "invalid_state", error.message);
        }
        throw error;
      }
      const removed = sessions.removeDevice(id);
      relaySessions.delete(id);
      signer.forgetDevice(id);
      try {
        options.onDeviceRevoked?.(device);
      } catch (error) {
        logger.warn({ err: error, device_id: id }, "中継に端末の取り消しを知らせられませんでした");
      }
      logger.info({ device_id: id, sessions: removed, by }, "端末を取り消しました");
      return toDeviceView(device);
    },
    drain: () => signer.drain(),
  };
}
