/**
 * 設定の画面の「承認を自動にする」（5.14 の4の12、5.8 の16、D-375）の中身。道は `api/routes/auto-approve.ts`。
 *
 * - `get`：いまの設定・止めた印・直近24時間の数・自動で承認したもの・外へ送るので残しているもの（自動の承認の
 *   `view`）。中継から来たものには、組織の提案を出さない（D-376 の4）
 * - `detail`：自動の承認の1件（道具は承認したときの前と後の定義。D-374 の5）。なければ 404
 * - `createChange`：`aicoop.yaml` の `auto_approve` の5つの値（4つの種類と `except_external_sends`。D-388）だけを
 *   書き換える設定の変更（`config_change`。署名を待つ）を作る。ブロックの表なら値の文字だけを置き換え、ないキーは
 *   表の最後に、表がなければファイルの最後に足す（コメント・ほかの行は変えない）。書いたあとで読み直し、意図した
 *   値になったことを確かめる
 * - `stop`：まず state.db に止めた印を立て（D-380 の1）、読み込んでいる設定にオンの種類があれば、署名なしで
 *   4つの種類を false にして、その場で書いて読み直す（権限を狭めるだけ。D-375 の4）。`except_external_sends` は
 *   書き換えない（D-390 の4）。書けなくても（ほかのファイルの誤り・まだ読み直していない書き換え・署名を待つ変更の
 *   上限など。D-380 の3）、印で止まる
 */
import { type ConfigIssue, OrgYamlError, upsertYamlTopMap } from "@aicoop/shared";
import {
  AUTO_APPROVE_KINDS,
  type AutoApprovedDetail,
  type AutoApproveKind,
  type AutoApproveSettings,
  type AutoApproveView,
  anyAutoApprove,
  type CreateConfigChangeResponse,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import { parse as parseYaml } from "yaml";
import type { AutoApproveReadOptions, AutoApproveWidening } from "../approvals/auto.ts";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import { getAutoApproveStop, markAutoApproveStopped } from "../db/auto-approve-stop.ts";
import type { StateDb } from "../db/open.ts";
import { readConfigFile } from "./files.ts";
import type { Settings } from "./service.ts";

const FILE = "aicoop.yaml";

/** すべてオフ（外へ送るものを外すのは既定の true。D-388 の1） */
const ALL_OFF: AutoApproveSettings = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
  except_external_sends: true,
};

/** 止めるときに書く値（4つの種類だけ。`except_external_sends` は書き換えない。D-390 の4） */
const KINDS_OFF: Readonly<Record<AutoApproveKind, false>> = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
};

/** 本文のキー（4つの種類と、外へ送るものを外すか） */
const BODY_KEYS: readonly (keyof AutoApproveSettings)[] = [
  ...AUTO_APPROVE_KINDS,
  "except_external_sends",
];

/** W-007 の文：オンにすると（外へ送るものを外すのをやめると）、あなたを待たずに効くもの（D-375 の3・D-390 の2） */
const TAKES_EFFECT: Readonly<Record<AutoApproveWidening, string>> = {
  except_external_sends:
    "GitHub 以外の外へ送るもの（メールの送信・SNS への投稿など）も、自動にしている種類なら、あなたを待たずに送られます",
  holds:
    "保留していた外への操作（PR のマージ・コメント・メールの送信・公開など）が、あなたを待たずに送られます",
  grants: "社員の一時権限の申請が、部署の上限の中で、あなたを待たずに使えるようになります",
  tool_pins:
    "説明文が変わった上流 MCP の道具が、あなたを待たずに、変わった説明文のまま社員に見えます",
  org_proposals:
    "CEO の組織の提案（部署を作る・上限を広げる・箱の packages を変えるものも）が、あなたを待たずに効きます",
};

/**
 * `aicoop.yaml` の中身の `auto_approve`（D-375 の3・D-380 の4）。読めない・ないキー・真偽値でない値は、種類は
 * false、`except_external_sends` は true（広がるかを数える側なので、前の中身が読めなければ、いちばん狭かったと
 * みなして警告を多く出す。書いていない `except_external_sends` は既定の true。D-390 の2）
 */
export function autoApproveOfYaml(text: string | null): AutoApproveSettings {
  if (text === null) return ALL_OFF;
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return ALL_OFF;
  }
  const block = isRecord(parsed) ? parsed.auto_approve : undefined;
  if (!isRecord(block)) return ALL_OFF;
  const out: Record<keyof AutoApproveSettings, boolean> = { ...ALL_OFF };
  for (const kind of AUTO_APPROVE_KINDS) out[kind] = block[kind] === true;
  out.except_external_sends = block.except_external_sends !== false;
  return out;
}

/**
 * 自動の承認が広がるもの（D-375 の3・D-390 の2）：`before` で false、`after` で true の種類と、`before` で true、
 * `after` で false の `except_external_sends`
 */
export function raisedAutoApprove(
  before: AutoApproveSettings,
  after: AutoApproveSettings,
): AutoApproveWidening[] {
  const out: AutoApproveWidening[] = AUTO_APPROVE_KINDS.filter((k) => after[k] && !before[k]);
  if (before.except_external_sends && !after.except_external_sends) {
    out.push("except_external_sends");
  }
  return out;
}

/** W-007（6.10）：設定の変更で、自動の承認が広がる（種類ごとと、外へ送るものを外すのをやめることに1つ） */
export function autoApproveRaiseWarnings(kinds: readonly AutoApproveWidening[]): ConfigIssue[] {
  return kinds.map((kind) => ({
    code: "W-007",
    source: FILE,
    path: `auto_approve.${kind}`,
    message: `この変更を保存すると、承認を自動にする設定（auto_approve.${kind}）が効きます。${TAKES_EFFECT[kind]}（5.8 の16）`,
  }));
}

export interface AutoApproveSettingsDeps {
  /** `~/.aicoop` */
  readonly home: string;
  /** 止めた印を書く state.db（D-380） */
  readonly db: StateDb;
  readonly logger: Logger;
  /** 自動の承認のいまの姿（`AutoApprover.view`） */
  readonly view: (opts?: AutoApproveReadOptions) => AutoApproveView;
  /** 自動の承認の1件（`AutoApprover.detail`） */
  readonly detail: (
    approvalId: string,
    opts?: AutoApproveReadOptions,
  ) => AutoApprovedDetail | undefined;
  /** 読み込んでいる設定の `auto_approve`（修理モードなら undefined）。止めるときに書くかを決める（D-375 の4） */
  readonly loaded: () => AutoApproveSettings | undefined;
  readonly settings: Pick<Settings, "proposeConfigChange" | "applyUnsigned">;
}

export interface AutoApproveSettingsService {
  get(opts?: AutoApproveReadOptions): AutoApproveView;
  /** 自動の承認の1件。自動の承認でない・ないもの（中継から来た組織の提案も）は 404 */
  detail(approvalId: string, opts?: AutoApproveReadOptions): AutoApprovedDetail;
  /** 本文（`POST /auto-approve/changes`）を確かめてから、設定の変更を作る（署名を待つ） */
  createChange(body: unknown): CreateConfigChangeResponse;
  /**
   * 止めた印を立て、書けたら4つの種類を false にして署名なしで書く（`POST /auto-approve/stop`。by は止めた端末。
   * `except_external_sends` は変えない）
   */
  stop(by: `owner:${string}`): AutoApproveView;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 本文を確かめる：4つの種類と `except_external_sends`（D-388）の真偽値だけで、5つとも必須。知らないキー（設定の
 * 変更・資格の変更などを足すつもりのもの）・真偽値でない値・書いていないキーは断る（P-3）
 */
export function parseAutoApproveSettings(body: unknown): AutoApproveSettings {
  if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
  const known: readonly string[] = BODY_KEYS;
  const unknown = Object.keys(body).filter((k) => !known.includes(k));
  if (unknown.length > 0) {
    throw invalidInput(
      `知らないキーがあります：${unknown.join("・")}（書けるのは ${BODY_KEYS.join("・")} だけです）`,
    );
  }
  const out: Record<string, boolean> = {};
  for (const key of BODY_KEYS) {
    const value = body[key];
    if (typeof value !== "boolean") {
      throw invalidInput(`${key} は true か false にしてください（5つとも書きます）`);
    }
    out[key] = value;
  }
  return out as AutoApproveSettings;
}

/**
 * `aicoop.yaml` の `auto_approve` の値だけを書き換えた中身（5.14 の4の12）。`value` に書いたキーだけを書き換える
 * （止めるときは4つの種類だけ。D-390 の4）
 */
export function setAutoApprove(
  text: string,
  value: AutoApproveSettings | Readonly<Record<AutoApproveKind, boolean>>,
): string {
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
    get: (opts) => deps.view(opts),

    detail(approvalId, opts) {
      const got = deps.detail(approvalId, opts);
      if (got === undefined) {
        throw new ApprovalFailure(404, "not_found", "その自動の承認はありません");
      }
      return got;
    },

    createChange(body) {
      const value = parseAutoApproveSettings(body);
      const got = readConfigFile(deps.home, FILE);
      const content = setAutoApprove(got.content, value);
      if (content === got.content) {
        // D-380 の5：止めたときにファイルを書けず、オンの値が残っているとき
        if (getAutoApproveStop(deps.db) !== undefined && anyAutoApprove(value)) {
          throw invalidInput(
            "aicoop.yaml はもうこの値です（止めたときに、ファイルを書き換えられなかったため）。もう一度「止める」を押してファイルも false にしてから、オンにする変更を作ってください",
          );
        }
        throw invalidInput("いまの値と同じです（変えるところがありません）");
      }
      return deps.settings.proposeConfigChange([{ path: FILE, content, base_sha256: got.sha256 }]);
    },

    stop(by) {
      // D-380 の1：まず印を立てる（ここから先が失敗しても、自動の承認は止まっている）
      const loaded = deps.loaded();
      markAutoApproveStopped(deps.db, by, loaded ?? null);
      // もう止まっているかは、ディスクではなく読み込んでいる設定で決める（D-375 の4）
      if (loaded !== undefined && anyAutoApprove(loaded)) {
        try {
          const got = readConfigFile(deps.home, FILE);
          const content = setAutoApprove(got.content, KINDS_OFF);
          if (content !== got.content) {
            deps.settings.applyUnsigned(
              [{ path: FILE, content, base_sha256: got.sha256 }],
              by,
              "auto_approve_stop",
            );
          }
        } catch (error) {
          deps.logger.warn(
            { err: error, by },
            "承認を自動にする設定を、止めた印で止めました。aicoop.yaml は書き換えませんでした（D-380 の1・3）",
          );
        }
      }
      return deps.view();
    },
  };
}
