/**
 * 承認アプリのパスキーでのログイン（9.2 の `/auth/login/options`・`/auth/login/verify`）。
 *
 * - options は、有効な端末のパスキーだけを allowCredentials に入れる。UV 必須。チャレンジは2分で失効し、
 *   1回限り（確かめる前に消す。失敗しても使い回させない）
 * - 確かめるもの：チャレンジ・オリジン・RP ID・署名・カウンターの増加・UV（`verifyAssertion`）
 * - 通ったら、署名カウンターを保存し（ほかで先に使われていたら拒否）、セッションを作る
 */

import type { LoginOptionsResponse } from "@aicoop/shared/api";
import { generateAuthenticationOptions } from "@simplewebauthn/server";
import { writeTransaction } from "../db/open.ts";
import { type ApprovalContext, objectBody, relyingPartyFor } from "./context.ts";
import {
  activeDeviceByCredential,
  activeDevices,
  advanceSignCount,
  type Device,
} from "./devices.ts";
import { ApprovalFailure, approvalError } from "./errors.ts";
import type { SessionStore } from "./sessions.ts";
import { readCredentialResponse, verifyAssertion } from "./webauthn.ts";

export const LOGIN_CHALLENGE_TTL_MS = 2 * 60 * 1000;
/** 同時に出しておけるログインのチャレンジの数（超えたら古いものから捨てる） */
export const MAX_LOGIN_CHALLENGES = 16;

const FAILED = "パスキーでログインできませんでした。もう一度ログインからやり直してください";

export interface LoginResult {
  readonly device: Device;
  readonly token: string;
  readonly expiresAt: Date;
}

export interface Login {
  /**
   * `viaRelay` があれば、スマホ（中継から来た、その端末）のログイン：その端末のパスキーだけを、
   * 中継のドメインの RP で出す（D-37・D-38）。なければ PC のブラウザ（localhost の端末だけ）
   */
  options(viaRelay?: { readonly deviceId: string }): Promise<LoginOptionsResponse>;
  verify(body: unknown, viaRelay?: { readonly deviceId: string }): Promise<LoginResult>;
}

export function createLogin(ctx: ApprovalContext, sessions: SessionStore): Login {
  const { db, now, logger } = ctx;
  /** チャレンジ → 期限（ミリ秒）と、出した相手（スマホならその端末、PC のブラウザなら null）。入れた順 */
  const challenges = new Map<string, { expires: number; deviceId: string | null }>();

  const prune = () => {
    const t = now().getTime();
    for (const [c, v] of challenges) if (v.expires < t) challenges.delete(c);
  };

  return {
    async options(viaRelay) {
      const all = activeDevices(db);
      // PC のブラウザは PC の端末だけ、スマホはその端末だけ（ほかの RP のパスキーを出さない）
      const devices =
        viaRelay === undefined
          ? all.filter((d) => d.kind === "pc")
          : all.filter((d) => d.id === viaRelay.deviceId && d.kind === "phone");
      if (devices.length === 0) {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          "登録された端末がありません。PC で aicoop pair --local を実行して、この端末を登録してください",
        );
      }
      prune();
      while (challenges.size >= MAX_LOGIN_CHALLENGES) {
        const oldest = challenges.keys().next().value;
        if (oldest === undefined) break;
        challenges.delete(oldest);
      }
      const rp = relyingPartyFor(ctx, viaRelay === undefined ? "pc" : "phone");
      const options = await generateAuthenticationOptions({
        rpID: rp.id,
        allowCredentials: devices.map((d) => ({ id: d.webauthnCredentialId })),
        userVerification: "required",
        timeout: LOGIN_CHALLENGE_TTL_MS,
      });
      challenges.set(options.challenge, {
        expires: now().getTime() + LOGIN_CHALLENGE_TTL_MS,
        deviceId: viaRelay?.deviceId ?? null,
      });
      return { options: options as unknown as LoginOptionsResponse["options"] };
    },

    async verify(raw, viaRelay) {
      const body = objectBody(raw, ["response"]);
      const { id, clientData } = readCredentialResponse(body.response, "authentication", FAILED);
      // チャレンジは1回限り：確かめる前に消す
      const issued = challenges.get(clientData.challenge);
      challenges.delete(clientData.challenge);
      if (issued === undefined || issued.expires < now().getTime()) {
        throw approvalError("signature_invalid", FAILED);
      }
      // 出した相手と同じところから（PC のブラウザに出したものをスマホで使わせない。逆も）
      if (issued.deviceId !== (viaRelay?.deviceId ?? null)) {
        throw approvalError("signature_invalid", FAILED);
      }
      const device = activeDeviceByCredential(db, id);
      if (device === undefined) throw approvalError("signature_invalid", FAILED);
      if (viaRelay === undefined ? device.kind !== "pc" : device.id !== viaRelay.deviceId) {
        throw approvalError("signature_invalid", FAILED);
      }
      const rp = relyingPartyFor(ctx, device.kind);
      const { newCounter } = await verifyAssertion(
        body.response,
        {
          challenge: clientData.challenge,
          origin: rp.origin,
          rpId: rp.id,
          credential: {
            id: device.webauthnCredentialId,
            publicKey: device.webauthnPublicKey,
            counter: device.signCount,
          },
        },
        FAILED,
      );
      writeTransaction(db, () => {
        if (!advanceSignCount(db, device.id, device.signCount, newCounter)) {
          throw approvalError("signature_invalid", FAILED);
        }
      });
      const session = sessions.create(device.id);
      logger.info({ device_id: device.id }, "承認アプリにパスキーでログインしました");
      return { device: { ...device, signCount: newCounter }, ...session };
    },
  };
}
