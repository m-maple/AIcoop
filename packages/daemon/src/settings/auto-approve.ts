/**
 * 設定の画面の「承認を自動にする」（5.14 の4の12、5.8 の16、D-375）の中身。道は `api/routes/auto-approve.ts`。
 *
 * - `get`：いまの設定・直近24時間の数・上限で止めているか・自動で承認したもの（自動の承認の `view`）
 * - `createChange`：`aicoop.yaml` の `auto_approve` の4つの値だけを書き換える設定の変更（`config_change`。
 *   署名を待つ）を作る。ブロックの表なら値の文字だけを置き換え、ないキーは表の最後に、表がなければファイルの
 *   最後に足す（コメント・ほかの行は変えない）。書いたあとで読み直し、意図した値になったことを確かめる
 * - `stop`：署名なしで4つとも false にして、その場で書いて読み直す（権限を狭めるだけ。D-375 の4）。
 *   もう止まっていれば何も書かない
 */
import { OrgYamlError, upsertYamlTopMap } from "@aicoop/shared";
import {
  AUTO_APPROVE_KINDS,
  type AutoApproveSettings,
  type AutoApproveView,
  type CreateConfigChangeResponse,
} from "@aicoop/shared/api";
import { invalidInput } from "../approvals/errors.ts";
import { readConfigFile } from "./files.ts";
import type { Settings } from "./service.ts";

const FILE = "aicoop.yaml";

const ALL_OFF: AutoApproveSettings = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
};

export interface AutoApproveSettingsDeps {
  /** `~/.aicoop` */
  readonly home: string;
  /** 自動の承認のいまの姿（`AutoApprover.view`） */
  readonly view: () => AutoApproveView;
  readonly settings: Pick<Settings, "proposeConfigChange" | "applyUnsigned">;
}

export interface AutoApproveSettingsService {
  get(): AutoApproveView;
  /** 本文（`POST /auto-approve/changes`）を確かめてから、設定の変更を作る（署名を待つ） */
  createChange(body: unknown): CreateConfigChangeResponse;
  /** 4つとも false にして、署名なしで書く（`POST /auto-approve/stop`。by は止めた端末） */
  stop(by: `owner:${string}`): AutoApproveView;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * 本文を確かめる：4つの種類の真偽値だけで、4つとも必須。知らないキー（設定の変更・資格の変更などを足す
 * つもりのもの）・真偽値でない値は断る（P-3）
 */
export function parseAutoApproveSettings(body: unknown): AutoApproveSettings {
  if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
  const known: readonly string[] = AUTO_APPROVE_KINDS;
  const unknown = Object.keys(body).filter((k) => !known.includes(k));
  if (unknown.length > 0) {
    throw invalidInput(
      `知らないキーがあります：${unknown.join("・")}（自動にできるのは ${AUTO_APPROVE_KINDS.join("・")} だけです）`,
    );
  }
  const out: Record<string, boolean> = {};
  for (const kind of AUTO_APPROVE_KINDS) {
    const value = body[kind];
    if (typeof value !== "boolean") {
      throw invalidInput(`${kind} は true か false にしてください（4つとも書きます）`);
    }
    out[kind] = value;
  }
  return out as AutoApproveSettings;
}

/** `aicoop.yaml` の `auto_approve` の4つの値だけを書き換えた中身（5.14 の4の12） */
export function setAutoApprove(text: string, value: AutoApproveSettings): string {
  try {
    return upsertYamlTopMap(text, FILE, "auto_approve", { ...value });
  } catch (error) {
    if (error instanceof OrgYamlError) throw invalidInput(error.message);
    throw error;
  }
}

export function createAutoApproveSettingsService(
  deps: AutoApproveSettingsDeps,
): AutoApproveSettingsService {
  return {
    get: () => deps.view(),

    createChange(body) {
      const value = parseAutoApproveSettings(body);
      const got = readConfigFile(deps.home, FILE);
      const content = setAutoApprove(got.content, value);
      if (content === got.content) {
        throw invalidInput("いまの値と同じです（変えるところがありません）");
      }
      return deps.settings.proposeConfigChange([{ path: FILE, content, base_sha256: got.sha256 }]);
    },

    stop(by) {
      const got = readConfigFile(deps.home, FILE);
      const content = setAutoApprove(got.content, ALL_OFF);
      if (content !== got.content) {
        deps.settings.applyUnsigned(
          [{ path: FILE, content, base_sha256: got.sha256 }],
          by,
          "auto_approve_stop",
        );
      }
      return deps.view();
    },
  };
}
