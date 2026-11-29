/**
 * 中継の、PC の側の鍵と資格（`~/.aicoop/state/relay.json`、0600。D-39）。
 *
 * - `pc_private_key`：PC の X25519 秘密鍵（端末どうしの暗号。5.9 の3）。公開鍵はペアリングの QR コードで渡す
 * - `company_token`：中継に PC としてつなぐトークン（`aicoop relay register` で受け取る。5.9 の2）
 * - `hook_token`：Webhook の URL に入れるトークン（中継はハッシュだけを持つ）
 *
 * GitHub の Webhook の秘密は、github トリガー（D-40）の資格 `github-webhook`（secrets.json）に置く（ここには置かない）
 *
 * secrets.json（サービスの資格。箱の中の仮の札と差し替えるもの）には入れない。資格の画面・中継に出さない。
 * ログ・エラーメッセージに中身を出さない。
 */
import { existsSync, readFileSync } from "node:fs";
import { isRelayPublicKey, relayPublicKeyOf } from "@aicoop/shared/relay";
import { writePrivateFile } from "../daemon/runtime-files.ts";

export interface RelayState {
  readonly version: 1;
  /** 登録した中継の URL（aicoop.yaml の relay.url と同じでなければ使わない） */
  readonly url: string;
  readonly company_id: string;
  readonly company_token: string;
  readonly pc_private_key: string;
  readonly hook_token: string;
  readonly registered_at: string;
}

export class RelayStateError extends Error {
  override name = "RelayStateError";
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** 読む。なければ null。壊れていれば RelayStateError（中身は出さない） */
export function readRelayState(path: string): RelayState | null {
  if (!existsSync(path)) return null;
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RelayStateError(`${path} を JSON として読めません`);
  }
  const s = v as Partial<RelayState> | null;
  const ok =
    s !== null &&
    typeof s === "object" &&
    s.version === 1 &&
    typeof s.url === "string" &&
    typeof s.company_id === "string" &&
    typeof s.company_token === "string" &&
    TOKEN.test(s.company_token) &&
    typeof s.pc_private_key === "string" &&
    TOKEN.test(s.pc_private_key) &&
    typeof s.hook_token === "string" &&
    TOKEN.test(s.hook_token) &&
    typeof s.registered_at === "string";
  if (!ok) throw new RelayStateError(`${path} の形が違います`);
  // 秘密鍵から公開鍵を作れること
  if (!isRelayPublicKey(relayPublicKeyOf(s.pc_private_key as string))) {
    throw new RelayStateError(`${path} の鍵が使えません`);
  }
  return s as RelayState;
}

export function writeRelayState(path: string, state: RelayState): void {
  writePrivateFile(path, `${JSON.stringify(state, null, 2)}\n`);
}
