/**
 * 設定の画面の「起動したときに開く」（5.14 の4の11、D-343）の中身。道は `api/routes/launch-settings.ts`。
 *
 * - `get`：`aicoop.yaml` の `approver.open_on_start`（`aicoop start`・ログオン時の自動起動のあとで承認アプリを
 *   開くか。D-341）の、読み込んだ設定の値
 * - `createChange`：`approver.open_on_start` だけを書き換える設定の変更（`config_change`。署名を待つ）を作る。
 *   ブロックの表なら値の文字だけを置き換え、なければ表の最後に足す（`local_passkey`・コメント・ほかの行は変えない）。
 *   書いたあとで読み直し、意図した値になったことを確かめる（でなければ書かない）
 */
import { type CompanyConfig, OrgYamlError, upsertYamlTopMap } from "@aicoop/shared";
import type { CreateConfigChangeResponse, LaunchSettingsView } from "@aicoop/shared/api";
import { invalidInput } from "../approvals/errors.ts";
import { readConfigFile } from "./files.ts";
import type { Settings } from "./service.ts";

const FILE = "aicoop.yaml";

export interface LaunchSettingsDeps {
  /** `~/.aicoop` */
  readonly home: string;
  readonly config: () => CompanyConfig;
  readonly settings: Pick<Settings, "proposeConfigChange">;
}

export interface LaunchSettingsService {
  get(): LaunchSettingsView;
  /** 本文（`POST /launch-settings/changes`）を確かめてから、設定の変更を作る */
  createChange(body: unknown): CreateConfigChangeResponse;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 本文を確かめる：`{ open_on_start: true | false }` だけ。知らないキー・真偽値でない値は断る */
export function parseLaunchSettings(body: unknown): LaunchSettingsView {
  if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
  const unknown = Object.keys(body).filter((k) => k !== "open_on_start");
  if (unknown.length > 0) throw invalidInput(`知らないキーがあります：${unknown.join("・")}`);
  const value = body.open_on_start;
  if (typeof value !== "boolean") {
    throw invalidInput("起動したときに開くか（open_on_start）は true か false にしてください");
  }
  return { open_on_start: value };
}

/** `aicoop.yaml` の `approver.open_on_start` だけを書き換えた中身（D-343 の2） */
export function setOpenOnStart(text: string, value: boolean): string {
  try {
    return upsertYamlTopMap(text, FILE, "approver", { open_on_start: value });
  } catch (error) {
    if (error instanceof OrgYamlError) throw invalidInput(error.message);
    throw error;
  }
}

export function createLaunchSettingsService(deps: LaunchSettingsDeps): LaunchSettingsService {
  return {
    get() {
      return { open_on_start: deps.config().aicoop.approver.open_on_start };
    },

    createChange(body) {
      const { open_on_start } = parseLaunchSettings(body);
      const got = readConfigFile(deps.home, FILE);
      const content = setOpenOnStart(got.content, open_on_start);
      if (content === got.content) {
        throw invalidInput("いまの値と同じです（変えるところがありません）");
      }
      return deps.settings.proposeConfigChange([{ path: FILE, content, base_sha256: got.sha256 }]);
    },
  };
}
