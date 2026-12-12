/**
 * 設定の画面と資格の画面（5.14 の4・5、T-15、D-27・D-28）の中身。道（`api/routes/settings.ts`）と、
 * 承認の署名（`approvals/`）の対象 `config_change`・`secret_change` を受け持つ。
 *
 * 流れ：
 * 1. 変更を作る（`proposeConfigChange`・`proposeSecretChange`）。設定は、変えたファイルを重ねた全体を 6.10 のとおり
 *    検証し（本物のファイルは書かない）、エラーなら 422 `config_invalid`。通れば、署名を待つ変更をメモリに置く
 *    （10分で失効、同時に `MAX_PENDING_CHANGES` まで）。資格の値は、このメモリの中にだけ持つ
 * 2. 承認アプリが `POST /approvals/intent`（`type: "config_change" | "secret_change"`）→ パスキーで署名 →
 *    `POST /approvals/assert`。署名の確かめは approvals/sign.ts（期限・nonce・チャレンジ・要約のハッシュ）
 * 3. 署名が通ったら `apply`（`approvals` の記録と同じトランザクションの中）：
 *    - 設定：ファイルが変更を作ったときのまま（base_sha256）か確かめ（違えば 409 `conflict`、書かない）、
 *      もう一度検証し（422）、原子的に書き、読み直す（`aicoop reload` と同じ）。読み直しに失敗したら元に戻す（422）。
 *      監査ログ `config.change`（パスと前後の SHA-256。中身は書かない）
 *    - 資格：資格が変更を作ったときのままか確かめ（409）、`secrets.json` に書き、監査ログ `secret.change`
 *    - `reject` は変更の取り消し（何も書かない）
 *
 * 準備の画面（5.14 の3。Claude へのログイン・GitHub の登録）も、`proposeSecretChange`・`proposeConfigChange` で
 * 変更を作り、同じ署名を通す。
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AuditActor,
  type CompanyConfig,
  type ConfigIssue,
  type ConfigResult,
  canonicalJson,
  ID_PATTERN,
  newId,
  type SecretKind,
  secretKindSchema,
} from "@aicoop/shared";
import {
  AUTO_APPROVE_KINDS,
  type ConfigChangeSummary,
  type CreateConfigChangeResponse,
  type CreateSecretChangeResponse,
  type GetConfigFileResponse,
  isPresetConfigPath,
  type ListConfigFilesResponse,
  type ListSecretsResponse,
  MAX_CONFIG_CHANGE_FILES,
  MAX_CONFIG_FILE_BYTES,
  type OrgChangeSummary,
  SETTINGS_CHANGE_TTL_MS,
  type SecretChangeSummary,
  UNDELETABLE_CONFIG_FILES,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import type { AutoApproveWidening } from "../approvals/auto.ts";
import { isRecord } from "../approvals/context.ts";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import type {
  ApprovalBy,
  ApprovalSubject,
  ApprovalTarget,
  ApprovalTargets,
} from "../approvals/types.ts";
import { appendAudit } from "../db/audit.ts";
import { clearAutoApproveStop, getAutoApproveStop } from "../db/auto-approve-stop.ts";
import type { StateDb } from "../db/open.ts";
import {
  listSecrets,
  readSecret,
  removeSecret,
  SecretStoreError,
  type SecretValue,
  setSecret,
} from "../secrets/store.ts";
import { autoApproveOfYaml, autoApproveRaiseWarnings, raisedAutoApprove } from "./auto-approve.ts";
import { unifiedDiff } from "./diff.ts";
import {
  ConfigFileError,
  isConfigFilePath,
  listConfigFiles,
  readConfigFile,
  writeConfigFiles,
} from "./files.ts";
import { parseSecretInput } from "./secret-input.ts";

/** 同時に置ける、署名を待つ変更の数（設定・資格を合わせて） */
export const MAX_PENDING_CHANGES = 16;
/** 期限を過ぎた変更も、しばらく覚えておく（「もう待っていない」と正しく答えるため） */
const KEEP_EXPIRED_MS = 10 * 60 * 1000;

export type ReloadOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[] };

export interface SettingsDeps {
  /** `~/.aicoop` */
  readonly home: string;
  /** `~/.aicoop/secrets.json` */
  readonly secretsPath: string;
  readonly db: StateDb;
  readonly logger: Logger;
  readonly now: () => Date;
  /**
   * 動いている daemon の会社 ID（aicoop.yaml の company.id。変更で変えさせない）。修理モードで分からなければ
   * null（確かめない。D-136 の3）
   */
  companyId(): string | null;
  /**
   * 修理モード（D-136）か。true のあいだは、エラーが残る変更も作れ、書いたあとの読み直しが通らなくても元に戻さない。
   * なければ false
   */
  repairMode?(): boolean;
  /**
   * 変えたファイルを重ねた設定の全体を、daemon の起動・読み直しと同じ条件で検証する（6.10）。
   * `removed` は消すファイル（ないものとして読む。D-152）
   */
  validate(overrides: ReadonlyMap<string, string>, removed?: ReadonlySet<string>): ConfigResult;
  /** 書いたあとに読み直す（`aicoop reload` と同じ。actor は監査ログ `config.load` の者） */
  reload(actor: AuditActor): ReloadOutcome;
  /**
   * いま制御サーバーが読み込んでいる設定（修理モードなら undefined）。署名なしの書き換え（D-380 の3）が、
   * ディスクと読み込みが同じか・変わるのが auto_approve を false にすることだけかを確かめるのに使う。
   * なければ署名なしの書き換えはしない
   */
  loaded?(): CompanyConfig | undefined;
}

export interface ConfigChangeInput {
  readonly path: string;
  /** 新しい中身。null はファイルを消す（組織の変更だけが使う。D-97 の4） */
  readonly content: string | null;
  readonly base_sha256: string | null;
}

/** 組織の画面の変更（`POST /org/changes`。D-97）が、設定の変更に添えるもの */
export interface ConfigChangeExtra {
  /** 要約に添える組織の要約（5.15 の3・7の6） */
  readonly org?: OrgChangeSummary;
  /** 書いて読み直したあと（同じトランザクションの中）。解雇・異動の後始末（5.15 の4） */
  readonly onApplied?: (by: `owner:${string}`) => void;
}

export type SecretChangeInput =
  | { readonly id: string; readonly kind: SecretKind; readonly value: unknown }
  | { readonly id: string; readonly delete: true };

export interface Settings {
  listFiles(): ListConfigFilesResponse;
  readFile(path: string): GetConfigFileResponse;
  /** 本文（`POST /config/changes`）を確かめてから proposeConfigChange */
  createConfigChange(body: unknown): CreateConfigChangeResponse;
  /** 設定の変更を作る（署名を待つ）。準備の画面からも使う */
  proposeConfigChange(
    files: readonly ConfigChangeInput[],
    extra?: ConfigChangeExtra,
  ): CreateConfigChangeResponse;
  listSecrets(): ListSecretsResponse;
  /** 本文（`POST /secrets/changes`）を確かめてから proposeSecretChange */
  createSecretChange(body: unknown): CreateSecretChangeResponse;
  /** 資格の変更を作る（署名を待つ）。準備の画面（Claude へのログイン・GitHub）からも使う */
  proposeSecretChange(input: SecretChangeInput): CreateSecretChangeResponse;
  /** 承認の対象（`config_change`・`secret_change`） */
  targets(): ApprovalTargets;
  /**
   * 署名なしで、設定の変更をその場で書いて読み直す。承認を自動にする設定を止める書き換え（D-375 の4）だけが
   * 使う。ディスクの設定のファイルが読み込んでいるものとすべて同じで、書いたあとの設定が読み込んでいる設定と
   * 「auto_approve の種類が true から false になったこと」だけが違うときだけ書く（違えば 409。D-380 の3）。
   * 署名を待つ変更の上限には数えない。書き換えの確かめ・読み直し・失敗なら戻すは、署名した変更と同じ。
   * 監査ログ `config.change` に `method` を残す（`approval` の行は作らない）
   */
  applyUnsigned(
    files: readonly ConfigChangeInput[],
    by: `owner:${string}`,
    method: "auto_approve_stop",
  ): { readonly status: string };
}

interface PendingConfig {
  readonly kind: "config";
  readonly id: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly content: string | null;
    readonly base: string | null;
  }>;
  readonly summary: ConfigChangeSummary;
  readonly expiresAt: number;
  readonly onApplied?: (by: `owner:${string}`) => void;
  /**
   * この変更で広がる `auto_approve`（作ったときに W-007 を出したもの。オンになる種類と、`except_external_sends`
   * を false にすること。止めた印があれば、ファイルで true のままの種類も）。オンになる種類があり、署名で保存
   * したら、止めた印を消す（D-380 の4・D-390 の2）
   */
  readonly turnsOn: readonly AutoApproveWidening[];
}

interface PendingSecret {
  readonly kind: "secret";
  readonly id: string;
  readonly secretId: string;
  readonly secretKind: SecretKind;
  /** 登録・置き換えの値（削除なら undefined）。このメモリの中にだけ持つ */
  readonly value: SecretValue | undefined;
  /** 変更を作ったときの資格のハッシュ（なければ null）。署名のあとに、変わっていないことを確かめる */
  readonly base: string | null;
  readonly summary: SecretChangeSummary;
  readonly expiresAt: number;
}

type Pending = PendingConfig | PendingSecret;

const HEX64 = /^[0-9a-f]{64}$/;

/** 検証に重ねる中身（消すファイルは重ねない） */
function contentOverrides(
  files: ReadonlyArray<{ readonly path: string; readonly content: string | null }>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) if (f.content !== null) out.set(f.path, f.content);
  return out;
}

/** 検証で、ないものとして読むファイル（消すファイル。D-152） */
function removedPaths(
  files: ReadonlyArray<{ readonly path: string; readonly content: string | null }>,
): Set<string> {
  return new Set(files.filter((f) => f.content === null).map((f) => f.path));
}

const issueKey = (i: ConfigIssue) =>
  `${i.code}\u0000${i.source}\u0000${i.path ?? ""}\u0000${i.message}`;

/**
 * D-317 の6：名前の形でない web.read の宛先（W-006）を数える鍵。ファイル・役職か部署・操作と値ごと
 * （並びの番号は除く。行を並べ替えても、ほかの役職・部署へ移したことにはならない）
 */
const looseHostKey = (i: ConfigIssue) =>
  `${i.source}\u0000${(i.path ?? "").replace(/\.\d+(?=\.|$)/g, ".*")}\u0000${i.message}`;

/** D-317 の6：変えたあとの W-006 のうち、いまの設定より増えたもの（同じ鍵が増えた分も） */
function addedLooseHosts(
  before: readonly ConfigIssue[],
  after: readonly ConfigIssue[],
): ConfigIssue[] {
  const left = new Map<string, number>();
  for (const i of before) {
    if (i.code === "W-006") left.set(looseHostKey(i), (left.get(looseHostKey(i)) ?? 0) + 1);
  }
  const added: ConfigIssue[] = [];
  for (const i of after) {
    if (i.code !== "W-006") continue;
    const n = left.get(looseHostKey(i)) ?? 0;
    if (n > 0) left.set(looseHostKey(i), n - 1);
    else added.push(i);
  }
  return added;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const conflict = (message: string) => new ApprovalFailure(409, "conflict", message);

/** D-380 の3：署名なしの書き換えを断る（止めた印だけで止める） */
const unsignedRefused = (reason: string) =>
  conflict(
    `${reason}ので、署名なしでは書きませんでした（承認を自動にする設定は、止めた印で止まっています）`,
  );

/** 2つの設定ファイルのハッシュの表が、`except` のほかすべて同じか */
function sameHashes(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
  except?: string,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (key === except) continue;
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * D-380 の3の (b)：`next` が `loaded` と「auto_approve の種類が true から false になったこと」だけが違うか
 * （aicoop.yaml のほかのファイルのハッシュ・aicoop.yaml のほかの値が同じで、true になる種類がなく、1つ以上が false になる。
 * `except_external_sends` が true から false になるものは違う（D-390 の4）
 */
function onlyLowersAutoApprove(loaded: CompanyConfig, next: CompanyConfig): boolean {
  if (!sameHashes(loaded.fileHashes, next.fileHashes, "aicoop.yaml")) return false;
  if (!("aicoop.yaml" in next.fileHashes)) return false;
  const { auto_approve: before, ...restBefore } = loaded.aicoop;
  const { auto_approve: after, ...restAfter } = next.aicoop;
  if (!isDeepStrictEqual(restBefore, restAfter)) return false;
  if (AUTO_APPROVE_KINDS.some((k) => after[k] && !before[k])) return false;
  if (before.except_external_sends && !after.except_external_sends) return false;
  return AUTO_APPROVE_KINDS.some((k) => before[k] && !after[k]);
}

/** 設定の画面で扱えるファイル（利用者に見せる。D-151） */
const ALLOWED_FILES =
  "6.1 の yaml・services/*.yaml・prompts/ の md・skills/ のテキストのファイル・ComfyUI のプリセットだけ";

const FILE_NOT_FOUND = `そのファイルはありません（設定の画面で扱えるのは、${ALLOWED_FILES}です）`;

/** パスの誤り（POST の本文のとき） */
function fileFailure(error: ConfigFileError, path: string): ApprovalFailure {
  switch (error.code) {
    case "too_large":
      return new ApprovalFailure(413, "invalid_input", error.message);
    case "not_text":
      return invalidInput(error.message);
    case "not_found":
      return new ApprovalFailure(404, "not_found", error.message);
    default:
      return invalidInput(
        isConfigFilePath(path)
          ? error.message
          : `設定の画面で扱えないファイルです（${ALLOWED_FILES}。secrets.json・state.db・.. を含むパスは扱えません）`,
      );
  }
}

/** キーが `allowed` だけか（キーの名前は出さない。資格をキーの位置に貼ることがあるため） */
function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw invalidInput(
      `知らないキーが ${extra.length}個 あります（名前は表示しません）。書けるのは ${allowed.join("・")} です`,
    );
  }
}

/** 資格の1件のハッシュ（種類・中身・更新日時）。メモリの中で比べるだけで、外には出さない */
function secretFingerprint(path: string, id: string): string | null {
  const entry = readSecret(path, id);
  return entry === undefined
    ? null
    : sha256(canonicalJson({ kind: entry.kind, value: entry.value, updated_at: entry.updatedAt }));
}

export function createSettings(deps: SettingsDeps): Settings {
  const { home, secretsPath, db, logger, now } = deps;
  const pending = new Map<string, Pending>();

  /**
   * 変えたファイルを重ねて検証する（6.10）。さらに company.id が動いている daemon のものと同じか確かめる
   * （6.2「変えてはならない」。読み直しでも拒まれるが、書く前に拒否側に倒す。ST-8）
   */
  /**
   * D-317 の6：設定の画面の変更（ファイルの編集）で、名前の形でない web.read の宛先（W-006）を新しく書き足させない。
   * CEO の案・組織の画面・一時権限で断っているのと同じ（D-317）。今あるものを残したまま、ほかを直すことはできる
   */
  const rejectAddedLooseHosts = (after: readonly ConfigIssue[]): ConfigIssue[] => {
    if (!after.some((i) => i.code === "W-006")) return [];
    const current = deps.validate(new Map());
    return addedLooseHosts(current.ok ? current.warnings : current.issues, after).map((w) => ({
      code: "E-013",
      source: w.source,
      ...(w.path !== undefined && { path: w.path }),
      message: `新しく書き足す許可なので、保存できません（D-317 の6）。${w.message}`,
    }));
  };

  const checkOverlay = (
    overrides: ReadonlyMap<string, string>,
    removed: ReadonlySet<string> = new Set(),
  ):
    | {
        readonly ok: true;
        readonly warnings: readonly ConfigIssue[];
        /** 修理モードで残るエラー（D-136 の1） */
        readonly errors?: readonly ConfigIssue[];
      }
    | { readonly ok: false; readonly issues: readonly ConfigIssue[] } => {
    const result = deps.validate(overrides, removed);
    if (!result.ok) {
      // D-136 の1：修理モードでは、エラーが残っていても書ける（読み直しが通るまで修理モードのまま）
      if (deps.repairMode?.() === true) {
        const errors = result.issues.filter((i) => i.code.startsWith("E-"));
        // D-153 の3：ただし、消すことで新しく出るエラーがあれば、消す変更は作らない
        if (removed.size > 0) {
          const without = deps.validate(overrides);
          const before = new Set((without.ok ? [] : without.issues).map(issueKey));
          const caused = errors.filter((i) => !before.has(issueKey(i)));
          if (caused.length > 0) return { ok: false, issues: caused };
        }
        const warnings = result.issues.filter((i) => !i.code.startsWith("E-"));
        const loose = rejectAddedLooseHosts(warnings);
        if (loose.length > 0) return { ok: false, issues: loose };
        return { ok: true, warnings, errors };
      }
      return result;
    }
    const current = deps.companyId();
    if (current !== null && result.config.aicoop.company.id !== current) {
      return {
        ok: false,
        issues: [
          {
            code: "E-013",
            source: "aicoop.yaml",
            path: "company.id",
            message: `company.id は変えられません（いまは ${current}）。もとに戻してください`,
          },
        ],
      };
    }
    const loose = rejectAddedLooseHosts(result.warnings);
    if (loose.length > 0) return { ok: false, issues: loose };
    return { ok: true, warnings: result.warnings };
  };

  const prune = () => {
    const t = now().getTime();
    for (const [id, p] of pending) if (p.expiresAt + KEEP_EXPIRED_MS < t) pending.delete(id);
  };

  const reserve = (): { id: string; expiresAt: number } => {
    prune();
    const t = now().getTime();
    const live = [...pending.values()].filter((p) => p.expiresAt > t).length;
    if (live >= MAX_PENDING_CHANGES) {
      throw new ApprovalFailure(
        409,
        "invalid_state",
        `署名を待つ変更が多すぎます（${MAX_PENDING_CHANGES}件まで）。保存するか取り消してから、もう一度作ってください（作ってから10分で消えます）`,
      );
    }
    // 期限を過ぎたものは、上限に数えない（覚えている数は増えすぎないよう、古いものから捨てる）
    while (pending.size >= MAX_PENDING_CHANGES * 2) {
      const oldest = pending.keys().next().value;
      if (oldest === undefined) break;
      pending.delete(oldest);
    }
    return { id: newId("change", t), expiresAt: t + SETTINGS_CHANGE_TTL_MS };
  };

  const secretsList = () => {
    try {
      return listSecrets(secretsPath);
    } catch (e) {
      throw new ApprovalFailure(
        500,
        "internal",
        e instanceof SecretStoreError
          ? e.message
          : "secrets.json を読めません（中身は表示しません）",
      );
    }
  };

  const awaiting = (p: Pending | undefined): p is Pending =>
    p !== undefined && now().getTime() <= p.expiresAt;

  const describe = (kind: Pending["kind"], id: string): ApprovalSubject | undefined => {
    const p = pending.get(id);
    if (p === undefined || p.kind !== kind) return undefined;
    return {
      type: kind === "config" ? "config_change" : "secret_change",
      id,
      status: awaiting(p) ? "pending" : "expired",
      awaitingOwner: awaiting(p),
      summary: p.summary,
    };
  };

  const take = <K extends Pending["kind"]>(kind: K, id: string): Extract<Pending, { kind: K }> => {
    const p = pending.get(id);
    if (p === undefined || p.kind !== kind || !awaiting(p)) {
      throw new Error(`変更 ${id} は、署名を待っていません`);
    }
    return p as Extract<Pending, { kind: K }>;
  };

  const applyConfig = (
    p: PendingConfig,
    by: `owner:${string}`,
    method?: "auto_approve_stop",
  ): { status: string } => {
    // 1. 変更を作ったときのままか（5.14 の4の4）
    for (const f of p.files) {
      let current: string | null;
      try {
        const got = readConfigFile(home, f.path);
        current = got.sha256;
      } catch (e) {
        if (!(e instanceof ConfigFileError) || e.code !== "not_found") {
          pending.delete(p.id);
          throw conflict(
            `${f.path} を確かめられないので、書きませんでした（${e instanceof Error ? e.message : "読めません"}）`,
          );
        }
        current = null;
      }
      if (current !== f.base) {
        pending.delete(p.id);
        throw conflict(
          `変更を作ったあとで ${f.path} が書き換えられたので、書きませんでした（あとから来た変更を消さないため）。読み直してから、もう一度変更を作ってください`,
        );
      }
    }
    // 2. いまの設定に重ねて、もう一度検証する（変更に入っていないファイルが変わっていることがある）
    const checked = checkOverlay(contentOverrides(p.files), removedPaths(p.files));
    if (!checked.ok) {
      pending.delete(p.id);
      throw new ApprovalFailure(
        422,
        "config_invalid",
        `設定にエラーがあるので、保存しませんでした（${checked.issues.length}件）`,
        checked.issues,
      );
    }
    // 3. 書いて、読み直す。読み直せなければ元に戻す（修理モードでは戻さない。D-136 の2）
    const repairing = deps.repairMode?.() === true;
    let written: ReturnType<typeof writeConfigFiles>;
    try {
      written = writeConfigFiles(
        home,
        p.files.map((f) => ({ path: f.path, content: f.content })),
      );
    } catch (e) {
      pending.delete(p.id);
      logger.error(
        { err: e, change_id: p.id },
        "設定のファイルを書けませんでした（元に戻しました）",
      );
      throw new ApprovalFailure(
        500,
        "internal",
        "設定のファイルを書けませんでした。書きかけのものは元に戻しました。daemon のログを見てください",
      );
    }
    const reloaded = deps.reload(by);
    if (!reloaded.ok && repairing) {
      logger.warn(
        { change_id: p.id, errors: reloaded.issues.length },
        "修理モードの変更を書きました。まだエラーが残るので、修理モードのままです（D-136）",
      );
    } else if (!reloaded.ok) {
      const { failed } = written.restore();
      pending.delete(p.id);
      if (failed.length > 0) {
        logger.error(
          { change_id: p.id, paths: failed },
          "読み直しに失敗したあと、元に戻せなかったファイルがあります",
        );
      }
      throw new ApprovalFailure(
        422,
        "config_invalid",
        failed.length === 0
          ? `書いた設定を読み直せなかったので、元に戻しました（${reloaded.issues.length}件。前の設定のまま動いています）`
          : `書いた設定を読み直せず、元に戻せなかったファイルがあります：${failed.join("、")}（前の設定のまま動いています。aicoop check で確かめてください）`,
        reloaded.issues,
      );
    }
    p.onApplied?.(by);
    // D-380 の4：オンにする変更をオーナーが署名で保存したら、止めた印を消す（署名なしの書き換えでは消さない）。
    // 外へ送るものを外すのをやめるだけの変更は、オンにする種類がないので消さない（D-390 の2）
    if (method === undefined && p.turnsOn.some((k) => k !== "except_external_sends")) {
      if (clearAutoApproveStop(db, by, p.id)) {
        logger.info(
          { change_id: p.id, kinds: p.turnsOn, by },
          "承認を自動にする設定をオンにする変更を保存したので、止めた印を消しました（D-380 の4）",
        );
      }
    }
    appendAudit(db, {
      actor: by,
      kind: "config.change",
      subject: p.id,
      data: {
        change: p.id,
        files: p.summary.files.map((f) => ({
          path: f.path,
          before_sha256: f.before_sha256,
          after_sha256: f.after_sha256,
        })),
        ...(method !== undefined && { method }),
      },
    });
    pending.delete(p.id);
    logger.info(
      { change_id: p.id, paths: p.files.map((f) => f.path), by },
      "設定の画面の変更を、署名を確かめて保存し、読み直しました",
    );
    return { status: "applied" };
  };

  const applySecret = (p: PendingSecret, by: `owner:${string}`): { status: string } => {
    if (secretFingerprint(secretsPath, p.secretId) !== p.base) {
      pending.delete(p.id);
      throw conflict(
        `変更を作ったあとで資格 ${p.secretId} が変えられたので、書きませんでした。一覧を読み直してから、もう一度やり直してください`,
      );
    }
    try {
      if (p.value === undefined) removeSecret(secretsPath, p.secretId);
      else setSecret(secretsPath, p.secretId, p.secretKind, p.value, now());
    } catch (e) {
      pending.delete(p.id);
      throw new ApprovalFailure(
        500,
        "internal",
        e instanceof SecretStoreError
          ? e.message
          : "secrets.json に書けませんでした（中身は表示しません）",
      );
    }
    appendAudit(db, {
      actor: by,
      kind: "secret.change",
      subject: p.secretId,
      data: { secret_id: p.secretId, change: p.value === undefined ? "rm" : "set" },
    });
    pending.delete(p.id);
    logger.info(
      { change_id: p.id, secret_id: p.secretId, action: p.summary.action, by },
      "資格の画面の変更を、署名を確かめて保存しました",
    );
    return { status: "applied" };
  };

  /** D-377 の5：設定・資格の変更は、オーナーだけが決める（承認を自動にする設定からは断る） */
  const ownerOnly = (by: ApprovalBy): `owner:${string}` => {
    if (by === "auto_approve") {
      throw new Error(
        "設定・資格の変更は、承認を自動にする設定では決められません（オーナーが署名します。D-377 の5）",
      );
    }
    return by;
  };

  /**
   * 設定の変更の中身を確かめて作る（署名を待つ変更の予約はしない）。`proposeConfigChange` と、署名なしの
   * 書き換え（`applyUnsigned`。予約の上限に数えない。D-380 の3）が使う
   */
  const prepareConfigChange = (
    inputs: readonly ConfigChangeInput[],
    extra?: ConfigChangeExtra,
  ): {
    readonly change: Omit<PendingConfig, "id" | "expiresAt">;
    readonly warnings: readonly ConfigIssue[];
    readonly errors?: readonly ConfigIssue[];
  } => {
    const seen = new Set<string>();
    const files: Array<PendingConfig["files"][number] & { before: string | null }> = [];
    for (const f of inputs) {
      if (!isConfigFilePath(f.path))
        throw fileFailure(new ConfigFileError("not_allowed", ""), f.path);
      if (seen.has(f.path)) throw invalidInput(`${f.path} が2回書かれています`);
      seen.add(f.path);
      if (f.content !== null && Buffer.byteLength(f.content, "utf8") > MAX_CONFIG_FILE_BYTES) {
        throw new ApprovalFailure(
          413,
          "invalid_input",
          `${f.path} の新しい中身が大きすぎます（${MAX_CONFIG_FILE_BYTES / 1024} KiB まで）`,
        );
      }
      // D-153 の1：必須のファイルは、どのときも消さない（修理モードでも）
      if (f.content === null && UNDELETABLE_CONFIG_FILES.includes(f.path)) {
        throw new ApprovalFailure(
          422,
          "config_invalid",
          `${f.path} は必須のファイルなので消せません（中身を直してください）`,
          [
            {
              code: "E-013",
              source: f.path,
              message: `${f.path} は必須のファイル（6.1）なので消せません`,
            },
          ],
        );
      }
      // D-151：プリセットは JSON として読めるものだけ
      if (f.content !== null && isPresetConfigPath(f.path)) {
        try {
          JSON.parse(f.content);
        } catch {
          throw new ApprovalFailure(
            422,
            "invalid_input",
            `${f.path} は JSON として読めません（ComfyUI のプリセットは、API 形式の JSON にしてください）`,
          );
        }
      }
      let before: string | null = null;
      let beforeSha: string | null = null;
      try {
        const got = readConfigFile(home, f.path);
        before = got.content;
        beforeSha = got.sha256;
      } catch (e) {
        if (!(e instanceof ConfigFileError)) throw e;
        if (e.code !== "not_found") throw fileFailure(e, f.path);
      }
      if (beforeSha !== f.base_sha256) {
        throw conflict(
          beforeSha === null
            ? `${f.path} はありません（新しいファイルなら base_sha256 を null にしてください）`
            : f.base_sha256 === null
              ? `${f.path} はもうあります。読み直してから、変更を作ってください`
              : `${f.path} は、読んだあとで書き換えられています。読み直してから、変更を作ってください`,
        );
      }
      if (before === f.content) throw invalidInput(`${f.path} は変わっていません`);
      if (f.content === null && before === null) {
        throw invalidInput(`${f.path} はないので、消せません`);
      }
      files.push({ path: f.path, content: f.content, base: beforeSha, before });
    }
    if (files.length === 0) throw invalidInput("変えるファイルを1つ以上書いてください");

    const checked = checkOverlay(contentOverrides(files), removedPaths(files));
    if (!checked.ok) {
      throw new ApprovalFailure(
        422,
        "config_invalid",
        `設定にエラーがあるので、保存できません（${checked.issues.length}件）`,
        checked.issues,
      );
    }
    const summary: ConfigChangeSummary = {
      files: files.map((f) => ({
        path: f.path,
        before_sha256: f.base,
        after_sha256: f.content === null ? null : sha256(f.content),
        diff: unifiedDiff(f.path, f.before, f.content),
      })),
      ...(extra?.org !== undefined && { org: extra.org }),
    };
    // D-375 の3・D-380 の4：オンになる auto_approve の種類（止めた印があれば、ファイルで true のままのものも）と、
    // except_external_sends を true から false にすること（D-390 の2。止めた印は種類だけのものなので、前の
    // ファイルの値と比べる。止めるときは書き換えないので、false のままのものは広がったことにしない）
    const yaml = files.find((f) => f.path === "aicoop.yaml");
    const turnsOn = (() => {
      if (yaml === undefined || yaml.content === null) return [];
      const before = autoApproveOfYaml(yaml.before);
      return raisedAutoApprove(
        getAutoApproveStop(db) !== undefined
          ? { ...autoApproveOfYaml(null), except_external_sends: before.except_external_sends }
          : before,
        autoApproveOfYaml(yaml.content),
      );
    })();
    return {
      change: {
        kind: "config",
        files: files.map((f) => ({ path: f.path, content: f.content, base: f.base })),
        summary,
        turnsOn,
        ...(extra?.onApplied !== undefined && { onApplied: extra.onApplied }),
      },
      warnings: checked.warnings,
      ...(checked.errors !== undefined && { errors: checked.errors }),
    };
  };

  const configTarget: ApprovalTarget = {
    type: "config_change",
    describe: (id) => describe("config", id),
    apply(id, decision, approver) {
      const by = ownerOnly(approver);
      const p = take("config", id);
      if (decision === "reject") {
        pending.delete(id);
        logger.info({ change_id: id, by }, "設定の画面の変更を取り消しました");
        return { status: "cancelled" };
      }
      return applyConfig(p, by);
    },
  };

  const secretTarget: ApprovalTarget = {
    type: "secret_change",
    describe: (id) => describe("secret", id),
    apply(id, decision, approver) {
      const by = ownerOnly(approver);
      const p = take("secret", id);
      if (decision === "reject") {
        pending.delete(id);
        logger.info({ change_id: id, by }, "資格の画面の変更を取り消しました");
        return { status: "cancelled" };
      }
      return applySecret(p, by);
    },
  };

  const settings: Settings = {
    listFiles: () => ({ files: listConfigFiles(home) }),

    readFile(path) {
      try {
        return readConfigFile(home, path);
      } catch (e) {
        if (!(e instanceof ConfigFileError)) throw e;
        if (e.code === "too_large") throw new ApprovalFailure(413, "invalid_input", e.message);
        if (e.code === "not_text") throw invalidInput(e.message);
        throw new ApprovalFailure(404, "not_found", FILE_NOT_FOUND);
      }
    },

    createConfigChange(body) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      onlyKeys(body, ["files"]);
      const files = body.files;
      if (!Array.isArray(files) || files.length === 0) {
        throw invalidInput("files（変えるファイルの配列）を1つ以上書いてください");
      }
      if (files.length > MAX_CONFIG_CHANGE_FILES) {
        throw invalidInput(`1回に変えられるファイルは ${MAX_CONFIG_CHANGE_FILES} 個までです`);
      }
      const inputs = files.map((f, i): ConfigChangeInput => {
        if (!isRecord(f)) throw invalidInput(`files[${i}] は JSON のオブジェクトにしてください`);
        const deleting = "delete" in f;
        onlyKeys(
          f,
          deleting ? ["path", "delete", "base_sha256"] : ["path", "content", "base_sha256"],
        );
        if (typeof f.path !== "string" || !isConfigFilePath(f.path)) {
          throw invalidInput(
            `files[${i}].path は、設定の画面で扱えるファイルではありません（${ALLOWED_FILES}。secrets.json・state.db・.. を含むパスは扱えません）`,
          );
        }
        if (deleting) {
          // D-152：消すときは、いまの中身の SHA-256 を必ず書く
          if (f.delete !== true) throw invalidInput(`files[${i}].delete は true にしてください`);
          if (typeof f.base_sha256 !== "string" || !HEX64.test(f.base_sha256)) {
            throw invalidInput(
              `files[${i}].base_sha256 に、消すファイルのいまの中身の SHA-256（16進の小文字64文字）を書いてください`,
            );
          }
          return { path: f.path, content: null, base_sha256: f.base_sha256 };
        }
        if (typeof f.content !== "string") {
          throw invalidInput(`files[${i}].content（新しい中身）を文字列で書いてください`);
        }
        if (
          f.base_sha256 !== null &&
          (typeof f.base_sha256 !== "string" || !HEX64.test(f.base_sha256))
        ) {
          throw invalidInput(
            `files[${i}].base_sha256 は、もとにした中身の SHA-256（16進の小文字64文字）か、新しいファイルなら null にしてください`,
          );
        }
        return { path: f.path, content: f.content, base_sha256: f.base_sha256 };
      });
      return settings.proposeConfigChange(inputs);
    },

    proposeConfigChange(inputs, extra) {
      const prepared = prepareConfigChange(inputs, extra);
      const { id, expiresAt } = reserve();
      pending.set(id, { ...prepared.change, id, expiresAt });
      logger.info(
        { change_id: id, paths: prepared.change.files.map((f) => f.path) },
        "設定の画面の変更を作りました（署名を待っています）",
      );
      return {
        id,
        summary: prepared.change.summary,
        // W-007（D-375 の3）：オンになる auto_approve の種類
        warnings: [...prepared.warnings, ...autoApproveRaiseWarnings(prepared.change.turnsOn)],
        ...(prepared.errors !== undefined && { errors: prepared.errors }),
        expires_at: new Date(expiresAt).toISOString(),
      };
    },

    listSecrets: () => ({
      secrets: secretsList().map((s) => ({ id: s.id, kind: s.kind, updated_at: s.updatedAt })),
    }),

    createSecretChange(body) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      if ("delete" in body) {
        onlyKeys(body, ["id", "delete"]);
        if (body.delete !== true) throw invalidInput("delete は true にしてください");
        if (typeof body.id !== "string") throw invalidInput("id（資格の ID）を書いてください");
        return settings.proposeSecretChange({ id: body.id, delete: true });
      }
      onlyKeys(body, ["id", "kind", "value"]);
      if (typeof body.id !== "string") throw invalidInput("id（資格の ID）を書いてください");
      const kind = secretKindSchema.safeParse(body.kind);
      if (!kind.success) {
        throw invalidInput(
          `kind（資格の種類）は ${secretKindSchema.options.join("・")} のどれかにしてください`,
        );
      }
      return settings.proposeSecretChange({ id: body.id, kind: kind.data, value: body.value });
    },

    proposeSecretChange(input) {
      if (!ID_PATTERN.test(input.id)) {
        throw invalidInput(
          "資格の ID は英小文字・数字・ハイフンで1〜40文字にしてください（例：github、anthropic）",
        );
      }
      const existing = secretsList().find((s) => s.id === input.id);
      const base = secretFingerprint(secretsPath, input.id);
      let summary: SecretChangeSummary;
      let value: SecretValue | undefined;
      let secretKind: SecretKind;
      if ("delete" in input) {
        if (existing === undefined) {
          throw new ApprovalFailure(404, "not_found", `資格 ${input.id} は登録されていません`);
        }
        secretKind = existing.kind;
        summary = { id: input.id, kind: existing.kind, action: "delete" };
      } else {
        try {
          value = parseSecretInput(input.kind, input.value);
        } catch (e) {
          throw invalidInput(
            e instanceof SecretStoreError ? e.message : "資格の形が違います（中身は表示しません）",
          );
        }
        secretKind = input.kind;
        summary = {
          id: input.id,
          kind: input.kind,
          action: existing === undefined ? "create" : "replace",
        };
      }
      const { id, expiresAt } = reserve();
      pending.set(id, {
        kind: "secret",
        id,
        secretId: input.id,
        secretKind,
        value,
        base,
        summary,
        expiresAt,
      });
      logger.info(
        { change_id: id, secret_id: input.id, action: summary.action },
        "資格の画面の変更を作りました（署名を待っています。中身はログに出しません）",
      );
      return { id, summary, expires_at: new Date(expiresAt).toISOString() };
    },

    targets: () => ({ config_change: configTarget, secret_change: secretTarget }),

    applyUnsigned(files, by, method) {
      // D-380 の3：ディスクが読み込んでいる設定と同じで、変わるのが auto_approve を false にすることだけのときだけ
      const loaded = deps.loaded?.();
      if (loaded === undefined) throw unsignedRefused("読み込んでいる設定がない（修理モード）");
      const disk = deps.validate(new Map());
      if (!disk.ok || !sameHashes(disk.config.fileHashes, loaded.fileHashes)) {
        throw unsignedRefused(
          "設定のファイルが、読み込んでいる設定と違う（まだ読み直していない書き換えか、エラーがある）",
        );
      }
      const after = deps.validate(contentOverrides(files), removedPaths(files));
      if (!after.ok || !onlyLowersAutoApprove(loaded, after.config)) {
        throw unsignedRefused("auto_approve を false にすること以外も変わる");
      }
      const prepared = prepareConfigChange(files);
      if (prepared.change.turnsOn.length > 0) {
        throw unsignedRefused("auto_approve をオンにする種類がある");
      }
      const t = now().getTime();
      return applyConfig(
        { ...prepared.change, id: newId("change", t), expiresAt: t + SETTINGS_CHANGE_TTL_MS },
        by,
        method,
      );
    },
  };
  return settings;
}
