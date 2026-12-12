/**
 * ローカルHTTP API の形のうち、組織（5.15・5.11 の7、D-64〜D-66・D-73・D-96〜D-99）。
 * `@aicoop/shared/api` から出す（承認アプリからも読むので、型と定数だけにする）。
 *
 * 道：`GET /org`、`POST /org/changes`、`GET /org/proposals?status=`、`GET /org/proposals/{id}`。
 * どれも PC のブラウザのセッションだけ（Bearer は 401、中継は 404）。
 * CEO の提案の承認・却下は `POST /approvals/intent`（`type: "org_change"`、`id` は提案の ID）から。
 */
import type { BoxKind } from "./box.ts";
import type { ClaudeToolsConfig } from "./claude-tools.ts";
import type { ConfigIssue } from "./config-issue.ts";

/** 操作のタグ（6.7） */
export type OrgOperationTag = "reads_external" | "reads_internal" | "sends_external";

/** 操作が読むだけ（read）か、作る・変える・消す・送る（write）か（5.2.3 の8、D-252・D-254） */
export type OrgOperationAccess = "read" | "write";

/** 許可項目（groups.yaml の `ceiling`・roles.yaml の `allow`。6.3） */
export interface OrgPermissionItem {
  /** `<service>.<operation>` */
  readonly op: string;
  /** 書かなければ allow */
  readonly mode?: "allow" | "hold";
  /** パラメーターごとの glob。書かなければ制限なし（⚠） */
  readonly params?: Readonly<Record<string, readonly string[]>>;
}

/** 採用（5.15 の2）。`intake: true` なら、その部署の受け手にする */
export interface OrgHireChange {
  readonly type: "hire";
  readonly member: string;
  readonly name: string;
  readonly group: string;
  readonly role: string;
  /** 指示書（`prompts/members/<member>.md`。8000文字まで） */
  readonly instructions?: string;
  readonly intake?: true;
  /** 担当する部署（部長だけ。`group: executives`・`role: manager` とそろえる。オーナーのフォームだけ。D-128） */
  readonly manages?: string;
}

/** 解雇（5.15 の2） */
export interface OrgFireChange {
  readonly type: "fire";
  readonly member: string;
}

/** 異動・変更（5.15 の2）。書いたものだけを変える。`instructions: null` は指示書を消す */
export interface OrgUpdateChange {
  readonly type: "update";
  readonly member: string;
  readonly name?: string;
  readonly group?: string;
  readonly role?: string;
  readonly instructions?: string | null;
  readonly intake?: true;
  /** 担当する部署を変える（部長だけ。オーナーのフォームだけ。D-128） */
  readonly manages?: string;
}

/** 部署の項目（groups.yaml と同じ名前。6.3）。`box` は srt か vm（none は選べない） */
export interface OrgGroupFields {
  readonly name?: string;
  readonly box?: "srt" | "vm";
  readonly memory_mib?: number;
  readonly cpus?: number;
  readonly packages?: readonly string[];
  /** その部署の社員。`null` は受け手を消す */
  readonly intake_member?: string | null;
  /** 自分・executives・ceo は書けない（D-46） */
  readonly can_request?: readonly string[];
  /**
   * 必ず部長を通す（5.6 の2の3、D-175）。true なら社員・スレッドを指定した依頼票も部長のレビューに回す。
   * 部長のいない部署では効かない。ceo・executives は変えられない（D-182・D-183）
   */
  readonly require_review?: boolean;
  readonly ceiling?: readonly OrgPermissionItem[];
  /** 部署で同時に動かす実行の数（1〜8。D-290）。変える案はオーナーの承認を待つ（D-296 の2）。ceo は1だけ */
  readonly max_runs?: number;
  /**
   * スレッドごとの作業ツリー（5.1.9、D-307）。書かなければ true（max_runs が2以上の箱のある部署で効く）。
   * 変える案はオーナーの承認を待つ
   */
  readonly worktrees?: boolean;
}

export interface OrgGroupCreateChange extends OrgGroupFields {
  readonly type: "group_create";
  readonly group: string;
  readonly name: string;
}

export interface OrgGroupUpdateChange extends OrgGroupFields {
  readonly type: "group_update";
  readonly group: string;
}

/** 部署を消す（オーナーのフォームだけ） */
export interface OrgGroupDeleteChange {
  readonly type: "group_delete";
  readonly group: string;
}

/** 役職の項目（roles.yaml と同じ名前。6.4）。`instructions` はやり方の md（8000文字まで） */
export interface OrgRoleFields {
  readonly name?: string;
  readonly model?: string;
  readonly max_turns?: number;
  /** 同じ社員が同時に動かせるセッションの数（1〜8。D-290）。承認なしで変えてよい（D-296 の1）。ceo は1だけ */
  readonly max_sessions?: number;
  readonly allow?: readonly OrgPermissionItem[];
  /** `generate_image`、`<上流のID>.<道具名>`、`<上流のID>.*` */
  readonly tools?: readonly string[];
  /** `skills/` のフォルダ名 */
  readonly skills?: readonly string[];
  /** `plugins.yaml` のプラグインの ID（D-221） */
  readonly plugins?: readonly string[];
  /**
   * Claude Code の組み込みの道具の付け外し（D-241・D-244）。書いたものだけを置き換えるのではなく、
   * 役職の `claude_tools` の全体を、この値にする（外すまとまりを `false` で書く。全部オンなら `{}`）
   */
  readonly claude_tools?: ClaudeToolsConfig;
  /**
   * 社員の頭にする接続先（`aicoop.yaml` の `model_endpoints` の ID。5.4.9、D-260）。null は外す
   * （頭を Claude にする）。書かなければ変えない
   */
  readonly endpoint?: string | null;
  readonly instructions?: string;
}

export interface OrgRoleCreateChange extends OrgRoleFields {
  readonly type: "role_create";
  readonly role: string;
  readonly name: string;
  /** 新しい役職では、やり方の md は必須（社員が使う役職は md が要る） */
  readonly instructions: string;
}

export interface OrgRoleUpdateChange extends OrgRoleFields {
  readonly type: "role_update";
  readonly role: string;
}

/** 役職を消す（オーナーのフォームだけ） */
export interface OrgRoleDeleteChange {
  readonly type: "role_delete";
  readonly role: string;
}

/** トリガーの種類（6.6） */
export type OrgTriggerType = "cron" | "github" | "on_hold_resolved";

/** GitHub のイベント（6.6 の表） */
export type OrgGithubEvent =
  | "issues.opened"
  | "issues.labeled"
  | "issue_comment.created"
  | "pull_request.opened"
  | "pull_request.synchronize"
  | "push";

/** トリガーのタスク（triggers.yaml の `task`） */
export interface OrgTriggerTask {
  readonly purpose: string;
  readonly context?: string;
  readonly done_when: string;
  readonly reply_as?: "file" | "task";
}

export interface OrgTriggerFilter {
  readonly repository?: string;
  readonly label?: string;
  readonly branch?: string;
}

/** トリガーを作る（オーナーのフォームだけ。D-127）。キーは triggers.yaml と同じ（種類は `trigger_type`） */
export interface OrgTriggerCreateChange {
  readonly type: "trigger_create";
  readonly trigger: string;
  readonly trigger_type: OrgTriggerType;
  readonly member: string;
  readonly enabled?: boolean;
  readonly timeout_minutes?: number;
  /** cron だけ */
  readonly schedule?: string;
  /** github だけ */
  readonly events?: readonly OrgGithubEvent[];
  readonly filter?: OrgTriggerFilter;
  /** cron・github だけ */
  readonly thread?: string;
  readonly task?: OrgTriggerTask;
}

/** トリガーを変える（書いたキーだけ。`task` は丸ごと、`null` は消す。種類は変えられない。D-127） */
export interface OrgTriggerUpdateChange {
  readonly type: "trigger_update";
  readonly trigger: string;
  readonly member?: string;
  readonly enabled?: boolean;
  readonly timeout_minutes?: number | null;
  readonly schedule?: string;
  readonly events?: readonly OrgGithubEvent[];
  readonly filter?: OrgTriggerFilter | null;
  readonly thread?: string | null;
  readonly task?: OrgTriggerTask;
}

export interface OrgTriggerDeleteChange {
  readonly type: "trigger_delete";
  readonly trigger: string;
}

/** 組織の変更の1つ（D-97）。CEO の提案とオーナーのフォームで同じ形 */
export type OrgChange =
  | OrgHireChange
  | OrgFireChange
  | OrgUpdateChange
  | OrgGroupCreateChange
  | OrgGroupUpdateChange
  | OrgGroupDeleteChange
  | OrgRoleCreateChange
  | OrgRoleUpdateChange
  | OrgRoleDeleteChange
  | OrgTriggerCreateChange
  | OrgTriggerUpdateChange
  | OrgTriggerDeleteChange;

export type OrgChangeType = OrgChange["type"];

/** 組織の変更・提案の上限（5.11 の7・5.15 の2） */
export const ORG_LIMITS = {
  /** 1組の変更の数 */
  changes: 10,
  reasonChars: 2000,
  nameChars: 60,
  /** 指示書・やり方の md の文字数 */
  instructionsChars: 8000,
  /** 1回の実行で CEO が出せる案 */
  proposalsPerRun: 3,
  /** 会社で承認を待つ案 */
  pendingProposals: 5,
  /** 案の期限（時間） */
  proposalHours: 72,
  /** トリガーのスレッドの文字数（6.6） */
  threadChars: 200,
  /** 許可項目の params の名前の数（D-240 の9） */
  paramNames: 10,
  /** 許可項目の params の1つの名前に書ける値の数（D-240 の9） */
  paramValues: 50,
  /** 許可項目の params の値の文字数（D-240 の9。トリガーの絞り込みの値と同じ） */
  paramValueChars: 200,
} as const;

/** cron のよく使う形（5.15 の7の3、D-132） */
export const CRON_PRESETS: ReadonlyArray<{ readonly label: string; readonly schedule: string }> = [
  { label: "毎日 9:00", schedule: "0 9 * * *" },
  { label: "平日 9:00", schedule: "0 9 * * 1-5" },
  { label: "毎週月曜 9:00", schedule: "0 9 * * 1" },
  { label: "毎時 0分", schedule: "0 * * * *" },
  { label: "毎月1日 9:00", schedule: "0 9 1 * *" },
];

/** 有効な許可の1項目（5.2.4 の E(m)） */
export interface OrgEffectivePermissionView {
  readonly op: string;
  readonly mode: "allow" | "hold";
  /** パラメーターごとの glob の一覧（どの一覧にも一致する値だけが通る） */
  readonly params: Readonly<Record<string, readonly (readonly string[])[]>>;
  /** パラメーターの制限がない（⚠ この操作のすべてに効く） */
  readonly unrestricted: boolean;
  /**
   * 読む操作か書く操作か（D-254）。この版の前に残した要約（承認なしで効いた案・決めた案）には無い。
   * 無ければ何も出さない
   */
  readonly access?: OrgOperationAccess;
  readonly tags: readonly OrgOperationTag[];
  /** 役職の allow から（role）か、一時権限から（grant） */
  readonly source: "role" | "grant";
}

/** 1人の社員の、有効な許可の前後（増える操作を先に。D-96） */
export interface OrgPermissionDelta {
  readonly member_id: string;
  readonly member_name: string;
  /** 新しく使えるようになる操作 */
  readonly added: readonly OrgEffectivePermissionView[];
  /** 制限・mode が変わる操作 */
  readonly changed: ReadonlyArray<{
    readonly op: string;
    readonly before: readonly OrgEffectivePermissionView[];
    readonly after: readonly OrgEffectivePermissionView[];
  }>;
  /** 使えなくなる操作 */
  readonly removed: readonly OrgEffectivePermissionView[];
}

/** 変わる項目の前後（値は JSON。なかったもの・消えるものは null） */
export interface OrgFieldDelta {
  readonly key: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface OrgChangeSummaryItem {
  readonly type: OrgChangeType;
  readonly target_kind: "member" | "group" | "role" | "trigger";
  readonly target: string;
  readonly fields: readonly OrgFieldDelta[];
  /**
   * 部署の上限（`ceiling`）・役職の許可（`allow`）の前後に出る操作の、読むか書くか（操作の名前 → `read`・`write`。
   * D-254 の5）。上限・許可の変わらない変更と、この版の前に残した要約には無い
   */
  readonly access?: Readonly<Record<string, OrgOperationAccess>>;
  /** 指示書・やり方の md の前後（全文。変えるときだけ） */
  readonly instructions?: {
    /** `prompts/` からの相対パス */
    readonly path: string;
    readonly before: string | null;
    readonly after: string | null;
  };
}

/** 組織の変更の要約（5.15 の3・7の6、D-65・D-96） */
export interface OrgChangeSummary {
  /** ⚠ を付けて先に見せる文（増える操作・制限のない許可・外へ送る操作・新しい W-002） */
  readonly alerts: readonly string[];
  readonly changes: readonly OrgChangeSummaryItem[];
  /** 影響を受ける社員ごとの有効な許可の前後（増える操作がある社員を先に） */
  readonly permissions: readonly OrgPermissionDelta[];
  /** 変更で新しく出る警告（W-001〜W-004） */
  readonly new_warnings: readonly ConfigIssue[];
  /** 箱のイメージを作り直す部署（`vm` の `packages` か箱が変わった。なければ書かない。D-133） */
  readonly image_rebuild?: readonly string[];
}

/**
 * CEO の組織の提案の効かせ方（aicoop.yaml の `ceo.org_changes`。6.2、D-239）。
 * `auto_within_ceiling`：部署の上限の中の案は承認なしで効かせる（D-236）。`approve`：すべての案をオーナーが承認する
 */
export const CEO_ORG_CHANGES_MODES = ["auto_within_ceiling", "approve"] as const;
export type CeoOrgChangesMode = (typeof CEO_ORG_CHANGES_MODES)[number];

/**
 * `reverted`：承認なしで効いた案を、オーナーが元に戻した（D-238）。`withdrawn`：CEO が取り下げた（5.7.4・D-392）
 */
export type OrgProposalStatus =
  | "pending_owner"
  | "applied"
  | "rejected"
  | "expired"
  | "stale"
  | "reverted"
  | "withdrawn";

/** オーナーの承認が要る案（`owner`）か、部署の上限の中なので承認なしで効かせる案（`none`）か（D-236） */
export type OrgProposalApproval = "owner" | "none";

/** CEO の組織の提案（7.2 の org_proposals。`GET /org/proposals`） */
export interface OrgProposalView {
  readonly id: string;
  readonly status: OrgProposalStatus;
  /** 案を受けたときに決めた、承認が要るか（D-236。前の版の案は `owner`） */
  readonly approval: OrgProposalApproval;
  /** 承認が要る理由（`none` なら空。D-236 の3） */
  readonly approval_reasons: readonly string[];
  /**
   * 承認なしで効いた案で書いたファイル（ホームからの相対パスだけ。中身は返さない）。元に戻すと、
   * これらを書く前の中身に戻す（D-238）。ほかの案は空
   */
  readonly applied_paths: readonly string[];
  /** 元に戻した時刻と者（D-238） */
  readonly reverted_at: string | null;
  readonly reverted_by: string | null;
  /**
   * 取り下げた時刻・者（`member:<id>`）・理由（5.7.4・D-395。取り下げた案だけ）。理由は CEO が書いた文なので、
   * そう分かるように出す
   */
  readonly withdrawn_at: string | null;
  readonly withdrawn_by: string | null;
  readonly withdrawn_reason: string | null;
  /** 提案の理由（CEO が書いた文。そう分かるように出す） */
  readonly reason: string;
  readonly changes: readonly OrgChange[];
  readonly summary: OrgChangeSummary;
  readonly task_id: string;
  readonly run_id: string | null;
  /** 案を出した会話（D-98） */
  readonly conversation_id: string | null;
  readonly created_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
}

/** `GET /org/proposals?status=<状態,状態>`（新しい順、200件まで） */
export interface ListOrgProposalsResponse {
  readonly proposals: readonly OrgProposalView[];
}

/** `POST /org/proposals/{id}/revert`（承認なしで効いた案を元に戻す。D-238）。戻したあとの案 */
export interface RevertOrgProposalResponse {
  readonly proposal: OrgProposalView;
}

/** 承認の対象 `org_change` の要約（`summary_sha256` のもと） */
export interface OrgProposalApprovalSummary {
  readonly proposal_id: string;
  readonly reason: string;
  readonly summary: OrgChangeSummary;
}

/** `POST /org/changes`（オーナーのフォーム）。応答は `CreateConfigChangeResponse`（`summary.org` つき） */
export interface CreateOrgChangeRequest {
  readonly changes: readonly OrgChange[];
}

export interface OrgGroupView {
  readonly id: string;
  readonly name: string;
  readonly box: BoxKind;
  readonly memory_mib: number;
  readonly cpus: number;
  readonly packages: readonly string[];
  readonly intake_member: string | null;
  readonly can_request: readonly string[];
  /** 必ず部長を通す（D-175。部長がいなければ効かない。D-182） */
  readonly require_review: boolean;
  readonly ceiling: readonly OrgPermissionItem[];
  /** 部署で同時に動かす実行の数（書いていなければ1。D-290）。前の版の制御サーバーは返さない */
  readonly max_runs?: number;
  /** スレッドごとの作業ツリーを使うか（`worktrees: false` でなければ true。D-307）。前の版の制御サーバーは返さない */
  readonly worktrees?: boolean;
  /** 担当の部長 */
  readonly manager: string | null;
  /** 所属する AI の社員 */
  readonly members: readonly string[];
  /** ceo・executives（消せない。名前などだけ変えられる） */
  readonly protected: boolean;
  /** 部署の部屋の会話の数（部署を消しても残り、相手のいない会話になる。D-130） */
  readonly rooms: number;
}

export interface OrgRoleView {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly max_turns: number;
  /** 同じ社員が同時に動かせるセッションの数（書いていなければ1。D-290）。前の版の制御サーバーは返さない */
  readonly max_sessions?: number;
  /** やり方の md（`prompts/` からの相対パス） */
  readonly prompt: string;
  readonly has_instructions: boolean;
  readonly allow: readonly OrgPermissionItem[];
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  /** 渡すプラグイン（D-218・D-221） */
  readonly plugins: readonly string[];
  /** Claude Code の組み込みの道具の付け外し（D-241。書いていなければ `{}` で、全部使える） */
  readonly claude_tools: ClaudeToolsConfig;
  /** 社員の頭にする接続先の ID（5.4.9、D-260）。頭が Claude なら null。前の版の制御サーバーは返さない */
  readonly endpoint?: string | null;
  /** ceo・manager（消せない） */
  readonly protected: boolean;
  /** この役職の社員 */
  readonly members: readonly string[];
}

export interface OrgMemberView {
  readonly id: string;
  readonly kind: "ai" | "human";
  readonly name: string;
  readonly group: string | null;
  readonly role: string | null;
  readonly manages: string | null;
  /** 指示書（`prompts/members/<id>.md` か、members.yaml の prompt）があるか */
  readonly has_instructions: boolean;
  /** CEO の提案で対象にできるか（D-64） */
  readonly ceo_can_change: boolean;
  /** オーナーのフォームで対象にできるか（D-73・D-97） */
  readonly owner_can_change: boolean;
  /** 有効な許可（5.2.4 の E(m)。人間の社員は空） */
  readonly permissions: readonly OrgEffectivePermissionView[];
  /** この社員にかかわる警告（W-001〜W-004） */
  readonly warnings: readonly ConfigIssue[];
}

export interface OrgTriggerView {
  readonly id: string;
  readonly type: string;
  readonly member: string;
  readonly enabled: boolean;
  /** 以下はフォームで直すための中身（D-132。CEO の get_org には含めない） */
  readonly schedule?: string;
  readonly events?: readonly string[];
  readonly filter?: OrgTriggerFilter;
  readonly thread?: string;
  readonly task?: OrgTriggerTask;
  readonly timeout_minutes?: number;
  /** 有効な cron の、次の3回（ISO 時刻） */
  readonly next_runs?: readonly string[];
}

/** GitHub のイベントで使えるテンプレート変数（6.6 の表）。`external` は外の人が書いた文章（`*`） */
export interface OrgGithubEventView {
  readonly event: OrgGithubEvent;
  readonly variables: ReadonlyArray<{ readonly name: string; readonly external: boolean }>;
}

/** `GET /org/cron?schedule=`（D-132） */
export type OrgCronPreviewResponse =
  | { readonly ok: true; readonly timezone: string; readonly next_runs: readonly string[] }
  | { readonly ok: false; readonly timezone: string; readonly error: string };

/** サービスの操作（フォームの選択肢） */
export interface OrgOperationView {
  /** `<service>.<operation>` */
  readonly op: string;
  readonly service: string;
  /** パスのパラメーター（`params` に glob を書ける名前） */
  readonly path_params: readonly string[];
  /** 読む操作か書く操作か（5.2.3 の8、D-254） */
  readonly access: OrgOperationAccess;
  readonly tags: readonly OrgOperationTag[];
  /**
   * 送り先のホストを名前で絞る操作（`web.send`。5.2.3 の7、D-227）。`params.host`（`example.com`・
   * `*.example.com` の形）が要る。そうでない操作には書かない
   */
  readonly host_limited?: true;
  /**
   * 宛先のホスト（`params.host`）を書くなら名前の形（`example.com`・`*.example.com`）だけの操作
   * （`hosts` に `*` のあるサービス `web` の操作と `host_limited` の操作。5.2.3 の3、D-311）。
   * そうでない操作・前の版の制御サーバーは書かない
   */
  readonly host_named?: true;
}

export interface OrgCatalogView {
  readonly operations: readonly OrgOperationView[];
  /** `skills/` のフォルダ名 */
  readonly skills: readonly string[];
  /** 上流MCP の ID（`tools` に `<ID>.*` などで書ける。手元の MCP サーバーを含む。D-216） */
  readonly upstream: readonly string[];
  /** `plugins.yaml` のプラグイン（`approved`：`sha256` を書いてあるか。D-221） */
  readonly plugins: readonly OrgPluginChoice[];
  /** ホストの道具の ID */
  readonly host_tools: readonly string[];
  /**
   * 役職の `tools` に書ける組み込みの道具（`browser`（5.19、D-230）、ComfyUI があれば `generate_image`）。
   * 前の版の制御サーバーは返さない
   */
  readonly role_tools?: readonly string[];
  /** aicoop.yaml の timezone（cron の時刻。D-132） */
  readonly timezone: string;
  /** relay.url があるか（なければ github のトリガーは動かない。D-40） */
  readonly relay_configured: boolean;
  readonly github_events: readonly OrgGithubEventView[];
}

/** 役職の `plugins` に選べるプラグイン（D-221） */
export interface OrgPluginChoice {
  readonly id: string;
  /** 承認した中身（`sha256`）があるか。なければ、役職に書いても渡らない（D-215 の6） */
  readonly approved: boolean;
}

/** `GET /org`（組織図とフォームの選択肢。5.15 の1） */
export interface OrgResponse {
  readonly groups: readonly OrgGroupView[];
  readonly roles: readonly OrgRoleView[];
  readonly members: readonly OrgMemberView[];
  readonly triggers: readonly OrgTriggerView[];
  readonly catalog: OrgCatalogView;
  /** 承認を待つ CEO の提案の数 */
  readonly pending_proposals: number;
  /** CEO の組織の提案の効かせ方（aicoop.yaml の `ceo.org_changes`。D-239）。前の版の制御サーバーは返さない */
  readonly ceo_org_changes?: CeoOrgChangesMode;
  /**
   * 役職の頭に選べるモデルの接続先（5.4.9、D-260）。ID と表示名だけ（URL・鍵は出さない）。
   * 前の版の制御サーバーは返さない
   */
  readonly model_endpoints?: readonly OrgModelEndpointChoice[];
}

/** 役職の頭に選べる接続先（D-260・D-264 の2） */
export interface OrgModelEndpointChoice {
  readonly id: string;
  /** 表示名（`name` がなければ ID） */
  readonly name: string;
}
