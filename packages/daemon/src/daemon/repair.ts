/**
 * 修理モード（5.16 の3、D-68・D-135〜D-138）の部品：
 *
 * - `readRepairBasics`：設定にエラーがあるときに使う会社の基本（ID・名前・時間帯・ポート・PC のパスキー）。
 *   `aicoop.yaml` を単独で読み、項目ごとに 6.2 の型に合うものだけを使う（D-135 の2）
 * - `fixSecretsPermission`：E-008 を直す（`secrets.json` を 0600 にする。D-138）
 */
import { chmodSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPANY_ID_PATTERN, isIanaTimeZone } from "@aicoop/shared";
import { parse as parseYaml } from "yaml";

/** `aicoop.yaml` が読めないときのポート（D-68） */
export const REPAIR_DEFAULT_PORT = 7070;
/** `aicoop.yaml` が読めないときの時間帯（6.2 の既定） */
export const REPAIR_DEFAULT_TIMEZONE = "Asia/Tokyo";
/** 会社の名前が分からないときの表示 */
export const REPAIR_UNKNOWN_COMPANY_NAME = "（設定にエラーがあります）";
/** 会社の ID が分からないときに、承認の payload に入れるもの（PC の承認だけ。中継にはつながない） */
export const REPAIR_UNKNOWN_COMPANY_ID = "c_00000000000000000000000000";

export interface RepairBasics {
  /** 会社の ID。分からなければ null（D-135 の2） */
  readonly companyId: string | null;
  readonly companyName: string | null;
  readonly timezone: string;
  readonly port: number;
  /** `approver.local_passkey`。読めなければ null（端末で決める） */
  readonly localPasskey: boolean | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 修理モードの会社の基本を読む。`aicoop.yaml` が読めない・YAML でない・項目の型が合わないときは、
 * その項目だけを「分からない」（既定）にする。例外では落とさない
 */
export function readRepairBasics(home: string): RepairBasics {
  let file: Record<string, unknown> = {};
  let readable = false;
  try {
    const parsed: unknown = parseYaml(readFileSync(join(home, "aicoop.yaml"), "utf8"));
    if (isRecord(parsed)) {
      file = parsed;
      readable = true;
    }
  } catch {
    // 読めなければ、すべて既定
  }
  const company = isRecord(file.company) ? file.company : {};
  const daemon = isRecord(file.daemon) ? file.daemon : {};
  const approver = isRecord(file.approver) ? file.approver : {};

  const id = company.id;
  const name = company.name;
  const timezone = file.timezone;
  const port = daemon.port;
  const localPasskey = approver.local_passkey;
  return {
    companyId: typeof id === "string" && COMPANY_ID_PATTERN.test(id) ? id : null,
    companyName: typeof name === "string" && name.trim() !== "" ? name.trim() : null,
    timezone:
      typeof timezone === "string" && isIanaTimeZone(timezone) ? timezone : REPAIR_DEFAULT_TIMEZONE,
    port:
      typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535
        ? port
        : REPAIR_DEFAULT_PORT,
    // 書いていなければ 6.2 の既定（false）。書いてあって型が違えば、分からない（端末で決める）
    localPasskey: !readable
      ? null
      : typeof localPasskey === "boolean"
        ? localPasskey
        : localPasskey === undefined && (file.approver === undefined || isRecord(file.approver))
          ? false
          : null,
  };
}

export type FixSecretsResult =
  | { readonly ok: true; readonly before: string }
  | { readonly ok: false; readonly message: string };

/**
 * E-008（D-138 の2）：`secrets.json` が、ふつうのファイルで、このプロセスと同じ持ち主のときだけ、権限を 0600 にする。
 * シンボリックリンク・ほかの持ち主・ないとき・Windows では変えない（拒否側）
 */
export function fixSecretsPermission(
  path: string,
  platform: NodeJS.Platform = process.platform,
): FixSecretsResult {
  if (platform === "win32") {
    return {
      ok: false,
      message: "Windows では secrets.json の権限を確かめません（直す必要はありません）",
    };
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return { ok: false, message: "secrets.json がありません" };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      ok: false,
      message:
        "secrets.json がふつうのファイルではない（シンボリックリンクなど）ので、権限を変えません。ターミナルで確かめてください",
    };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) {
    return {
      ok: false,
      message:
        "secrets.json の持ち主が、制御サーバーを動かしている利用者と違うので、権限を変えません。ターミナルで確かめてください",
    };
  }
  const before = (stat.mode & 0o777).toString(8).padStart(4, "0");
  chmodSync(path, 0o600);
  return { ok: true, before };
}
