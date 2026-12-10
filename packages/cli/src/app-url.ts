/**
 * 承認アプリを開く URL（5.14 の2の3・6、D-61・D-340 の3）。`aicoop open` と、起動したあとで開く `aicoop start` が使う。
 * 端末の登録はしない。
 *
 * - パスキーなし（`approver.local_passkey: false`。既定）：`POST /auth/local/token` で1回限りのトークンを受け取り、
 *   `<appUrl>#/local-login?token=<トークン>`（フラグメントなのでサーバーに送られない）
 * - パスキーが要る設定（409）か、トークンの道がない古い制御サーバー（404）で、有効な端末
 *   （GET /devices の revoked_at が null）があれば `<appUrl>`（パスキーでログインする）
 * - そうでなければ null（端末の登録から始める）
 */
import type { ListDevicesResponse, LocalLoginTokenResponse } from "@aicoop/daemon";
import { ApiRequestError, apiFailure, type DaemonClient } from "./api/client.ts";
import { CliError } from "./errors.ts";
import { EXIT } from "./exit-codes.ts";

/** パスキーなしのログインのトークン（32バイト、base64url。D-61） */
const LOCAL_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * パスキーなし（D-61）なら、1回限りのトークンを入れた承認アプリの URL。
 * パスキーが要る設定（409）か、トークンの道がない古い制御サーバー（404）なら null（パスキーの流れにする）
 */
async function localLoginUrl(
  client: DaemonClient,
  appUrl: string,
  home: string,
): Promise<string | null> {
  let issued: LocalLoginTokenResponse;
  try {
    issued = await client.post<LocalLoginTokenResponse>("/auth/local/token", {});
  } catch (e) {
    if (e instanceof ApiRequestError && (e.status === 409 || e.status === 404)) return null;
    throw apiFailure(e, home);
  }
  if (typeof issued?.token !== "string" || !LOCAL_TOKEN.test(issued.token)) {
    throw new CliError(
      EXIT.failure,
      "制御サーバーから届いたログインのトークンが読めないので、承認アプリを開きませんでした",
      ["aicoop stop のあと、もう一度開いてください"],
    );
  }
  return `${appUrl}#/local-login?token=${issued.token}`;
}

/** 登録せずに開ける URL。端末の登録が要るなら null。API が失敗すれば CliError */
export async function appEntryUrl(
  client: DaemonClient,
  appUrl: string,
  home: string,
): Promise<string | null> {
  const local = await localLoginUrl(client, appUrl, home);
  if (local !== null) return local;
  let devices: ListDevicesResponse["devices"];
  try {
    devices = (await client.get<ListDevicesResponse>("/devices")).devices;
  } catch (e) {
    throw apiFailure(e, home);
  }
  return devices.some((d) => d.revoked_at === null) ? appUrl : null;
}
