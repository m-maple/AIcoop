/**
 * 承認まわり（ペアリング・ログイン・承認の署名）が使う、daemon の中身。
 */
import type { Logger } from "pino";
import type { StateDb } from "../db/open.ts";
import { ApprovalFailure, invalidInput } from "./errors.ts";
import { appOrigin, type RelyingParty, RP_ID, relayRelyingParty } from "./webauthn.ts";

export interface ApprovalContext {
  readonly db: StateDb;
  readonly logger: Logger;
  readonly now: () => Date;
  /** daemon が待ち受けているポート（オリジン `http://localhost:<port>` に使う） */
  readonly port: () => number;
  /** aicoop.yaml の company（payload の company_id、パスキーの RP の名前） */
  readonly company: () => { readonly id: string; readonly name: string };
  /** aicoop.yaml の relay.url（スマホの端末のパスキーの RP。D-37）。なければ中継を使わない */
  readonly relayUrl?: () => string;
}

/**
 * 端末の種類ごとの、パスキーの RP（D-37）。PC の端末は localhost、スマホの端末は中継のドメイン。
 * 中継の設定がなければ、スマホの端末のパスキーは確かめられない（409）
 */
export function relyingPartyFor(ctx: ApprovalContext, kind: "phone" | "pc"): RelyingParty {
  if (kind === "pc") return { id: RP_ID, origin: appOrigin(ctx.port()) };
  const rp = relayRelyingParty(ctx.relayUrl?.() ?? "");
  if (rp === null) {
    throw new ApprovalFailure(
      409,
      "invalid_state",
      "中継（aicoop.yaml の relay.url）が設定されていないので、スマホの端末は使えません",
    );
  }
  return rp;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SAFE_KEY = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * 本文が JSON のオブジェクトで、キーが `allowed` だけであることを確かめる（知らないキーは誤り）。
 * 誤りの文には、形の安全なキーの名前だけを出す
 */
export function objectBody(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    const named = extra.filter((k) => SAFE_KEY.test(k)).slice(0, 5);
    throw invalidInput(
      `知らないキーが ${extra.length}個 あります${named.length > 0 ? `（${named.join("、")}）` : ""}。書けるのは ${allowed.join("・")} です`,
    );
  }
  return body;
}
