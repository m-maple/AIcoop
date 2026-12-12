/**
 * 設定ファイルのスキーマ（6.2〜6.6、6.8、6.9）。
 *
 * - 打ち間違いのキーを黙って無視しないよう、すべて `z.strictObject` で書く。
 * - 書いていないキーには、設計書の表の既定値を入れる。範囲を外れた値は E-013。
 * - 読んだあとの型は、YAML のキー名（snake_case）のままにする。
 * - ファイルどうしの参照（存在しない部署など）は、ここでは見ない（`validate.ts`）。
 */
import { z } from "zod";
import { CEO_ORG_CHANGES_MODES } from "../api-org.ts";
import { MAX_PARALLEL, QUEUE_SETTING_LIMITS, type QueueSettingKey } from "../api-queue.ts";
import { TICKET_LIMITS, type TicketLimitKey } from "../api-tickets.ts";
import type { BoxKind } from "../box.ts";
import type { ClaudeToolGroup } from "../claude-tools.ts";
import type { ParseResult } from "../config-issue.ts";
import { localDestinationOf } from "../local-destination.ts";
import { permissionItemSchema } from "../permission.ts";
import { configErrorMap, zodIssuesToConfigIssues } from "./messages.ts";
import { isWindowsAbsolutePath } from "./windows-path.ts";

// ---- ID と共通の値 ----

/**
 * 社員ID・部署ID・役職ID（6.5）：英小文字・数字・ハイフンで1〜40文字。
 * 先頭のハイフンは許さない（`aicoop run -x` のように、コマンドのオプションと取り違えるため）。
 */
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

const idSchema = (what: string) =>
  z
    .string()
    .regex(
      ID_PATTERN,
      `${what}は英小文字・数字・ハイフンで、1〜40文字にしてください（先頭にハイフンは使えません）`,
    );

export const groupIdSchema = idSchema("部署ID");
export const roleIdSchema = idSchema("役職ID");
/**
 * 社員ID に使えない語（D-172）：`aicoop chat <語>` のコマンド名と取り違えるもの。
 * `aicoop chat rm` があるので、社員 `rm` とは CLI で話せなくなる
 */
export const RESERVED_MEMBER_IDS: readonly string[] = ["rm"];

export const memberIdSchema = idSchema("社員ID").refine((id) => !RESERVED_MEMBER_IDS.includes(id), {
  message: `社員ID に${RESERVED_MEMBER_IDS.map((w) => `「${w}」`).join("・")}は使えません（aicoop chat のコマンドと取り違えるため）`,
});
const triggerIdSchema = idSchema("トリガーのID");
const mcpServerIdSchema = idSchema("上流MCPのID");
const secretIdSchema = idSchema("資格のID");
/** プラグインの ID（`plugins.yaml` のキー。D-218） */
export const pluginIdSchema = idSchema("プラグインのID");

/** 会社のID（7.1）：`c_` + ULID */
export const COMPANY_ID_PATTERN = /^c_[0-9A-HJKMNP-TV-Z]{26}$/;
const companyIdSchema = z
  .string()
  .regex(
    COMPANY_ID_PATTERN,
    "会社のIDは c_ と ULID（26文字）です。aicoop init が作った値のままにしてください",
  );

const displayNameSchema = z.string().trim().min(1);

/** 範囲つきの整数。書いていなければ既定値 */
const intIn = (min: number, max: number, fallback: number) =>
  z.number().int().min(min).max(max).default(fallback);

/** D-290：同時に動かす数（部署の `max_runs`・役職の `max_sessions`）の範囲。書かなければ1 */
export { MAX_PARALLEL };

const parallelCount = z.number().int().min(1).max(MAX_PARALLEL).optional();

/** `aicoop.yaml` の `daemon.max_concurrent_boxes` と `queue` の値（範囲と既定は api-queue.ts。D-295・D-298） */
const queueSetting = (key: QueueSettingKey) =>
  intIn(
    QUEUE_SETTING_LIMITS[key].min,
    QUEUE_SETTING_LIMITS[key].max,
    QUEUE_SETTING_LIMITS[key].default,
  );

/** `aicoop.yaml` の `tickets` の値（範囲と既定は api-tickets.ts。D-280） */
const ticketLimit = (key: TicketLimitKey) =>
  intIn(TICKET_LIMITS[key].min, TICKET_LIMITS[key].max, TICKET_LIMITS[key].default);

/**
 * ID をキーにした表を、プロトタイプを持たないオブジェクトにする。
 * `constructor` は ID として正しい形なので、ふつうのオブジェクトのままだと、
 * 書いていない部署 `constructor` を引いたときに Object の組み込みが返り、「ある」と取り違える。
 */
function withoutPrototype<T>(record: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, record);
}

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const hostnameSchema = z
  .string()
  .regex(
    HOSTNAME,
    "ホスト名だけを書いてください（例：api.anthropic.com。* や https:// は書けません）",
  )
  .transform((h) => h.toLowerCase());

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** URL の形と、使ってよい scheme。`loopbackHttp` なら http はループバックの宛先だけ */
const urlSchema = (opts: { readonly https: boolean; readonly http: "any" | "loopback" | "none" }) =>
  z.string().refine(
    (value) => {
      const url = parseUrl(value);
      if (url === undefined || url.username !== "" || url.password !== "") return false;
      if (url.protocol === "https:") return opts.https;
      if (url.protocol === "http:") {
        return (
          opts.http === "any" || (opts.http === "loopback" && LOOPBACK_HOSTS.has(url.hostname))
        );
      }
      return false;
    },
    {
      error: () =>
        opts.http === "none"
          ? "https:// で始まる URL を書いてください"
          : opts.http === "loopback" && opts.https
            ? "https:// の URL か、http://127.0.0.1 などループバックの URL を書いてください"
            : opts.http === "loopback"
              ? "http://127.0.0.1:<ポート>/... の形の URL を書いてください（ホストの外には出しません）"
              : "http:// か https:// で始まる URL を書いてください",
    },
  );

const emptyOr = (schema: z.ZodType<string>) => z.union([z.literal(""), schema]);

// ---- 6.2 model_endpoints（5.4.9、D-260） ----

/** モデルの接続先の ID（`aicoop.yaml` の `model_endpoints` のキー。役職の `endpoint` で指す） */
export const modelEndpointIdSchema = idSchema("接続先のID");

/** 接続先と話す形（D-260 の1）。いまは Anthropic の Messages API の形だけ */
export const MODEL_ENDPOINT_FORMATS = ["anthropic_messages"] as const;
export type ModelEndpointFormat = (typeof MODEL_ENDPOINT_FORMATS)[number];

/**
 * 接続先のベース URL（D-260 の1）：`http`・`https`。利用者名・パスワード（鍵は資格保管庫に置く）・
 * 問い合わせ（`?`）・断片（`#`）は書けない。パスは書いてよい（`<url>/v1/messages` に話す）。
 * 宛先がループバック・LAN のアドレスかは、送るたびに名前を引いて確かめる（D-262 の3）
 */
export function isModelEndpointUrl(value: string): boolean {
  const url = parseUrl(value);
  if (url === undefined) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  // D-267 の5：ホストは IP アドレスか、英小文字・数字・ハイフンのラベルだけ（`*`・`_` は書けない）
  if (localDestinationOf(value) === null) return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.search !== "" || url.hash !== "" || value.includes("?") || value.includes("#")) {
    return false;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字・空白を弾くため
  return !/[\s\u0000-\u001f\u007f]/.test(value);
}

const modelEndpointUrlSchema = z
  .string()
  .refine(
    isModelEndpointUrl,
    "http:// か https:// で始まる URL を書いてください（利用者名・パスワード・? ・# は書けません。ホストは IP アドレスか、英小文字・数字・ハイフンの名前です（* や _ は書けません）。鍵は secret に資格の ID で書きます）",
  );

export const modelEndpointSchema = z.strictObject({
  name: displayNameSchema.pipe(z.string().max(60)).optional(),
  url: modelEndpointUrlSchema,
  format: z.enum(MODEL_ENDPOINT_FORMATS).default("anthropic_messages"),
  /** 鍵（資格保管庫の `static_token` の資格の ID）。なければ鍵を付けない */
  secret: secretIdSchema.optional(),
  /** モデルの文脈の長さ（`CLAUDE_CODE_MAX_CONTEXT_TOKENS`） */
  context_tokens: z.number().int().min(1000).max(10_000_000).optional(),
});
export type ModelEndpointConfig = z.output<typeof modelEndpointSchema>;

/**
 * IANA形式のタイムゾーン（`Area/Location` か `UTC`）。
 * `JST`・`Japan`・`+09:00`・小文字のような、実行環境が受け付けても IANA の正式な名前でないものは許さない。
 */
export function isIanaTimeZone(value: string): boolean {
  if (value !== "UTC" && !/^[A-Z][A-Za-z_+-]*(?:\/[A-Z0-9][A-Za-z0-9_+-]*){1,2}$/.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const timezoneSchema = z
  .string()
  .refine(isIanaTimeZone, "IANA形式のタイムゾーンを書いてください（例：Asia/Tokyo、UTC）");

/**
 * `prompts/` からの相対パスの md（6.4 の `prompt`、6.5 の `prompt`）。
 * `prompts/` の外を指せないように、`..`・絶対パス・`\`・ドライブ名・`~` を許さない。
 */
export function isPromptPath(value: string): boolean {
  if (!value.endsWith(".md")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を弾くため
  if (/[\\:*?"<>|\u0000-\u001f]/.test(value) || value.startsWith("~")) return false;
  const segments = value.split("/");
  return segments.every((s) => s !== "" && s !== "." && s !== "..");
}

const promptPathSchema = z
  .string()
  .refine(
    isPromptPath,
    "prompts/ からの相対パスで、.md のファイルを書いてください（例：roles/implementer.md。.. や / で始まるパスは使えません）",
  );

// ---- 6.2 aicoop.yaml ----

export const aicoopFileSchema = z.strictObject({
  company: z.strictObject({
    id: companyIdSchema,
    name: displayNameSchema,
  }),
  timezone: timezoneSchema.default("Asia/Tokyo"),
  daemon: z
    .strictObject({
      /** 書いていなければ、実際に読んでいる置き場所（validate.ts で埋める） */
      home: z.string().min(1).optional(),
      port: intIn(1, 65535, 7070),
      max_concurrent_boxes: queueSetting("max_concurrent_boxes"),
    })
    .prefault({}),
  task: z
    .strictObject({
      // 55 を超えるものは E-006 にするので、ここでは下限だけを見る（validate.ts）
      timeout_minutes: z.number().int().min(1).default(45),
    })
    .prefault({}),
  anthropic_passthrough_hosts: z.array(hostnameSchema).min(1).default(["api.anthropic.com"]),
  holds: z.strictObject({ ttl_hours: intIn(1, 168, 72) }).prefault({}),
  grants: z.strictObject({ max_hours: intIn(1, 720, 168) }).prefault({}),
  tickets: z
    .strictObject({
      max_depth: ticketLimit("max_depth"),
      /** ほかの部署への依頼票の1日の数（5.6 の1） */
      daily_limit: ticketLimit("daily_limit"),
      /** 部署の中の依頼の1日の数（5.6 の10、D-277）。0 なら部署の中の依頼を使わない */
      same_group_daily_limit: ticketLimit("same_group_daily_limit"),
    })
    .prefault({}),
  sessions: z.strictObject({ max_idle_days: intIn(1, 365, 30) }).prefault({}),
  /** 5.11 の4・D-295：順番待ちが溜まったら CEO に構造の見直しを頼むしきい値（0 なら見ない） */
  queue: z
    .strictObject({
      review_waiting: queueSetting("review_waiting"),
      review_wait_minutes: queueSetting("review_wait_minutes"),
      review_cooldown_hours: queueSetting("review_cooldown_hours"),
    })
    .prefault({}),
  audit: z.strictObject({ retention_days: intIn(30, 3650, 365) }).prefault({}),
  relay: z
    .strictObject({ url: emptyOr(urlSchema({ https: true, http: "none" })).default("") })
    .prefault({}),
  humans: z
    .strictObject({
      daily_limit: intIn(0, 20, 3),
      /** 書いていなければ "ceo"（validate.ts で埋める） */
      intake_member: memberIdSchema.optional(),
    })
    .prefault({}),
  runtimes: z
    .strictObject({ local_llm: emptyOr(urlSchema({ https: true, http: "any" })).default("") })
    .prefault({}),
  /** 5.4.9・D-260：社員の頭にするモデルの接続先（オーナーだけが書く） */
  model_endpoints: z
    .record(modelEndpointIdSchema, modelEndpointSchema)
    .transform(withoutPrototype)
    .prefault({}),
  /** 5.8 の8の2：制御サーバーが OS の通知を出すか（D-32） */
  notifications: z.strictObject({ desktop: z.boolean().default(true) }).prefault({}),
  /**
   * 5.8 の9・D-60：`local_passkey` が true なら PC のブラウザでもパスキーが要る（既定はパスキーなし）。
   * 5.14 の1・D-341：`open_on_start` が true（既定）なら、`aicoop start` と自動起動のあとで承認アプリを開く
   */
  approver: z
    .strictObject({
      local_passkey: z.boolean().default(false),
      open_on_start: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * 5.11 の7・D-239：CEO の組織の提案。`auto_within_ceiling`（既定）は部署の上限の中の案を承認なしで効かせ、
   * `approve` はすべての案をオーナーが承認する（D-236）
   */
  ceo: z
    .strictObject({
      org_changes: z.enum(CEO_ORG_CHANGES_MODES).default("auto_within_ceiling"),
    })
    .prefault({}),
  /**
   * 5.1.8 の2・D-346 の5：vm の箱のイメージ。`auto_build` が true（既定）なら、要るイメージ（ない・packages が
   * 変わった・作り方の版が変わった）を制御サーバーが自動で作る。false なら作らない（オーナーが作る）
   */
  images: z.strictObject({ auto_build: z.boolean().default(true) }).prefault({}),
  /**
   * 5.20・D-282・D-286：社員の要望（ハーネスへの要望）。`collect` は要望を書かせるか、`auto_review` は
   * 条件がそろったら CEO に見直しのタスクを作るか。`review_count` 件の未読か、前の見直しから `review_days` 日で見直す
   */
  wishes: z
    .strictObject({
      collect: z.boolean().default(true),
      auto_review: z.boolean().default(true),
      review_count: intIn(1, 100, 20),
      review_days: intIn(1, 90, 7),
    })
    .prefault({}),
  /**
   * 5.8 の16・D-372：承認を自動にする。true の種類は、オーナーの承認を待つもの（`pending_owner`）を
   * 制御サーバーがすぐ承認する。既定はすべて false。設定の変更・資格の変更・人への仕事・オーナーの手当ては
   * ここに書けない（知らないキーは E-013。黙ってオンにしない。P-3）。
   * `except_external_sends`（D-388）が true（既定）なら、保留・一時権限の申請・組織の提案のうち、GitHub 以外の
   * 外へ送るもの（と、保留なしで送れるようにするもの）は自動にせず、オーナーを待つ
   */
  auto_approve: z
    .strictObject({
      holds: z.boolean().default(false),
      grants: z.boolean().default(false),
      tool_pins: z.boolean().default(false),
      org_proposals: z.boolean().default(false),
      except_external_sends: z.boolean().default(true),
    })
    .prefault({}),
});
export type AicoopFile = z.output<typeof aicoopFileSchema>;

// ---- 6.3 groups.yaml ----

/** 箱の種類（5.1.2）。box.ts の BoxKind と同じ値 */
export const boxKindSchema = z.enum(["vm", "srt", "none"] as const satisfies readonly BoxKind[]);

/** `vm` のイメージに足す Alpine のパッケージ（`apk add` に渡るので、オプションや空白を許さない） */
const alpinePackageSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9+._-]*$/,
    "Alpine のパッケージ名を1つずつ書いてください（英小文字・数字・+ . _ -。例：nodejs）",
  );

export const groupSchema = z.strictObject({
  name: displayNameSchema,
  // 書かなければ srt（D-53）。microVM は box: vm と書いた部署だけ
  box: boxKindSchema.default("srt"),
  memory_mib: intIn(512, 16384, 2048),
  cpus: intIn(1, 8, 2),
  packages: z.array(alpinePackageSchema).default([]),
  intake_member: memberIdSchema.optional(),
  can_request: z.array(groupIdSchema).default([]),
  // true なら、社員・スレッドを指定した依頼票も必ず部長のレビューを通す（5.6 の2の3、D-175）
  require_review: z.boolean().default(false),
  ceiling: z.array(permissionItemSchema).default([]),
  /** この部署で同時に動かす実行の数の上限（5.1.3、D-290）。書かなければ1 */
  max_runs: parallelCount,
  /** スレッドごとの作業ツリー（5.1.9、D-307）。書かなければ true（max_runs が2以上の箱のある部署で効く） */
  worktrees: z.boolean().optional(),
});
export type GroupConfig = z.output<typeof groupSchema>;

export const groupsFileSchema = z.strictObject({
  groups: z.record(groupIdSchema, groupSchema).transform(withoutPrototype),
});

// ---- 6.4 roles.yaml ----

/** Claude Code の `--model` に渡す値。オプションに見える値（- で始まる）は許さない */
const modelSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/,
    "モデルの名前を書いてください（例：sonnet、opus、claude-sonnet-4-5）",
  );

/** `generate_image`、`browser`（5.19、D-225）、`<上流のID>.<道具名>`、`<上流のID>.*`（6.4） */
export const TOOL_PATTERN =
  /^(?:generate_image|browser|[a-z0-9][a-z0-9-]{0,39}\.(?:\*|[A-Za-z0-9_.-]{1,128}))$/;
const toolSchema = z
  .string()
  .regex(
    TOOL_PATTERN,
    "tools に書けるのは generate_image、browser、<上流のID>.<道具名>、<上流のID>.* だけです（report_result などの組み込み道具は自動で付きます）",
  );

/** スキルのフォルダ名（`~/.aicoop/skills/<name>/`） */
const skillSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,63}$/,
    "スキルは skills/ の下のフォルダ名を書いてください（英小文字・数字・ハイフン）",
  );

/**
 * 6.4・D-241：Claude Code の組み込みの道具の付け外し（まとまり → 真偽値）。書かないまとまりは使える。
 * 知らないまとまり・真偽値でない値は E-013（打ち間違いで、外したつもりの道具が残らないように）
 */
const claudeToolFlag = z.boolean("claude_tools の値は true か false にしてください").optional();
export const claudeToolsSchema = z.strictObject({
  web_search: claudeToolFlag,
  web_fetch: claudeToolFlag,
  bash: claudeToolFlag,
  read: claudeToolFlag,
  edit: claudeToolFlag,
  agent: claudeToolFlag,
} satisfies Record<ClaudeToolGroup, unknown>);

export const roleSchema = z.strictObject({
  name: displayNameSchema,
  model: modelSchema.default("sonnet"),
  max_turns: intIn(1, 500, 100),
  /** この役職の社員1人が同時に動かせる実行（セッション）の数（5.1.3、D-290）。書かなければ1 */
  max_sessions: parallelCount,
  prompt: promptPathSchema.optional(),
  allow: z.array(permissionItemSchema).default([]),
  tools: z.array(toolSchema).default([]),
  skills: z.array(skillSchema).default([]),
  /** 渡すプラグイン（`plugins.yaml` の ID。5.3.7、D-218） */
  plugins: z.array(pluginIdSchema).default([]),
  can_request_humans: z.boolean().default(false),
  /** Claude Code の組み込みの道具の付け外し（D-241）。書かなければ全部使える */
  claude_tools: claudeToolsSchema.default({}),
  /** 社員の頭にする接続先（`aicoop.yaml` の `model_endpoints` の ID。5.4.9、D-260）。なければ Claude */
  endpoint: modelEndpointIdSchema.optional(),
});
export type RoleConfig = z.output<typeof roleSchema>;

export const rolesFileSchema = z.strictObject({
  roles: z.record(roleIdSchema, roleSchema).transform(withoutPrototype),
});

// ---- 6.5 members.yaml ----

export const aiMemberSchema = z.strictObject({
  kind: z.literal("ai"),
  name: displayNameSchema,
  group: groupIdSchema,
  role: roleIdSchema,
  manages: groupIdSchema.optional(),
  prompt: promptPathSchema.optional(),
});
export type AiMemberConfig = z.output<typeof aiMemberSchema>;

export const humanMemberSchema = z.strictObject({
  kind: z.literal("human"),
  name: displayNameSchema,
  company_id: companyIdSchema,
  public_key: z.string().min(1),
});
export type HumanMemberConfig = z.output<typeof humanMemberSchema>;

export const memberSchema = z.preprocess(
  // kind の既定は ai（6.5）
  (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value) && !("kind" in value)
      ? { kind: "ai", ...value }
      : value,
  z.discriminatedUnion("kind", [aiMemberSchema, humanMemberSchema]),
);
export type MemberConfig = AiMemberConfig | HumanMemberConfig;

export const membersFileSchema = z.strictObject({
  members: z.record(memberIdSchema, memberSchema).transform(withoutPrototype),
});

// ---- 6.6 triggers.yaml ----

export const githubEventSchema = z.enum([
  "issues.opened",
  "issues.labeled",
  "issue_comment.created",
  "pull_request.opened",
  "pull_request.synchronize",
  "push",
]);
export type GithubEvent = z.infer<typeof githubEventSchema>;

export const replyAsSchema = z.enum(["file", "task"]);

const triggerTaskSchema = z.strictObject({
  purpose: z.string().trim().min(1),
  context: z.string().default(""),
  done_when: z.string().trim().min(1),
  reply_as: replyAsSchema.default("file"),
});

const triggerCommon = {
  id: triggerIdSchema,
  enabled: z.boolean().default(true),
  member: memberIdSchema,
  // 55 を超えるものは E-006 にするので、ここでは下限だけを見る（validate.ts）
  timeout_minutes: z.number().int().min(1).optional(),
};

const threadSchema = z.string().trim().min(1).max(200);

export const cronTriggerSchema = z.strictObject({
  ...triggerCommon,
  type: z.literal("cron"),
  /** 5項目のcron式（読めるかは validate.ts の E-007） */
  schedule: z.string(),
  thread: threadSchema.optional(),
  task: triggerTaskSchema,
});

export const githubTriggerSchema = z.strictObject({
  ...triggerCommon,
  type: z.literal("github"),
  events: z.array(githubEventSchema).min(1),
  filter: z
    .strictObject({
      repository: z
        .string()
        .regex(
          /^[^/\s]+\/[^/\s]+$/,
          "repository は owner/name の形で書いてください（例：myorg/app）",
        )
        .optional(),
      label: z.string().min(1).optional(),
      branch: z.string().min(1).optional(),
    })
    .optional(),
  thread: threadSchema.optional(),
  task: triggerTaskSchema,
});

/** 目的とスレッドは固定（6.6）なので、task・thread は書けない */
export const onHoldResolvedTriggerSchema = z.strictObject({
  ...triggerCommon,
  type: z.literal("on_hold_resolved"),
});

export const triggerSchema = z.discriminatedUnion("type", [
  cronTriggerSchema,
  githubTriggerSchema,
  onHoldResolvedTriggerSchema,
]);
export type TriggerConfig = z.output<typeof triggerSchema>;
export type CronTriggerConfig = z.output<typeof cronTriggerSchema>;
export type GithubTriggerConfig = z.output<typeof githubTriggerSchema>;
export type OnHoldResolvedTriggerConfig = z.output<typeof onHoldResolvedTriggerSchema>;

export const triggersFileSchema = z.strictObject({
  triggers: z.array(triggerSchema).default([]),
});

// ---- 6.8 mcp_servers.yaml [P3: url] [P5: npm] ----

/**
 * npm のパッケージと決まった版（D-216）：`<名前>@<版>`。版は `1.2.3` か `1.2.3-pre.1` の形だけ
 * （範囲・タグ・ビルドの印・git の URL・ファイルのパスは書けない。入れるたびに中身が変わらないように）
 */
export const NPM_SPEC_PATTERN =
  /^(?=.{1,214}@)(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/;
/** パッケージの bin の名前 */
export const NPM_BIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** 中身のハッシュ（D-215 の3）：64桁の16進の小文字 */
export const EXTENSION_SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** 手元の MCP サーバーの環境変数の名前（英大文字で始まる） */
const MCP_ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/**
 * D-217 の5：手元の MCP サーバーの `env` に書けない名前。箱・Node.js・npm・git・動的リンカー・TLS の動きを変えうるもの。
 * 書けるのは、英大文字で始まり英大文字・数字・`_` が続き、ここに当たらないものだけ
 */
export const RESERVED_MCP_ENV: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "SHELL",
  "ENV",
  "BASH_ENV",
  "IFS",
  "PWD",
  "OLDPWD",
  "USER",
  "LOGNAME",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
];
/** D-217 の5：書けない名前の始まり */
export const RESERVED_MCP_ENV_PREFIXES: readonly string[] = [
  "LD_",
  "DYLD_",
  "NODE_",
  "NPM_",
  "GIT_",
  "SSH_",
  "OPENSSL_",
  "SSL_",
  "XDG_",
  "LC_",
  "AICOOP_",
  "CLAUDE_",
  "SRT_",
];
const isReservedMcpEnv = (name: string) =>
  RESERVED_MCP_ENV.includes(name) || RESERVED_MCP_ENV_PREFIXES.some((p) => name.startsWith(p));
// biome-ignore lint/suspicious/noControlCharactersInRegex: 改行・制御文字を拒否するため
const CONTROL = /[\u0000-\u001f\u007f]/;

const extensionSha256Schema = z
  .string()
  .regex(
    EXTENSION_SHA256_PATTERN,
    "sha256 は64桁の16進の小文字です。承認アプリの「承認して使えるようにする」で書いてください（D-215）",
  );

const mcpEnvValueSchema = z.union([
  z
    .string()
    .max(4000)
    .refine((v) => !CONTROL.test(v), "環境変数の値に改行・制御文字は書けません"),
  z.strictObject({
    secret_of: z.string().regex(/^[a-z0-9-]+$/, "secret_of にはサービスの ID を書いてください"),
  }),
]);

const mcpServerInputSchema = z
  .strictObject({
    // 上流の資格を載せて送るので、ホストの外へは https だけ
    url: urlSchema({ https: true, http: "loopback" }).optional(),
    secret: secretIdSchema.nullable().optional(),
    npm: z
      .string()
      .regex(
        NPM_SPEC_PATTERN,
        "npm には <パッケージ>@<版> を、版は 1.2.3 の形の決まった版で書いてください（範囲・latest などのタグは書けません。D-216）",
      )
      .optional(),
    bin: z
      .string()
      .regex(NPM_BIN_PATTERN, "bin にはパッケージの bin の名前だけを書いてください")
      .optional(),
    args: z
      .array(
        z
          .string()
          .max(1000)
          .refine((v) => !CONTROL.test(v), "引数に改行・制御文字は書けません"),
      )
      .max(32, "args は32個までです")
      .optional(),
    env: z
      .record(
        z
          .string()
          .regex(MCP_ENV_NAME, "環境変数の名前は英大文字で始め、英大文字・数字・_ で書いてください")
          .refine((name) => !isReservedMcpEnv(name), {
            error: (issue) =>
              `環境変数 ${String(issue.input)} は、箱・Node.js・npm・git などの動きを変えうるので書けません（D-217 の5）`,
          }),
        mcpEnvValueSchema,
      )
      .transform(withoutPrototype)
      .optional(),
    services: z
      .array(z.string().regex(/^[a-z0-9-]+$/, "services にはサービスの ID を書いてください"))
      .optional(),
    sha256: extensionSha256Schema.optional(),
  })
  .superRefine((server, ctx) => {
    const hasUrl = server.url !== undefined;
    const hasNpm = server.npm !== undefined;
    if (hasUrl === hasNpm) {
      ctx.addIssue({
        code: "custom",
        message: hasUrl
          ? "url と npm は一緒に書けません。リモートの上流なら url、手元で動かすなら npm のどちらか1つを書いてください（D-216）"
          : "url（リモートの上流）か npm（手元で動かす MCP サーバー）のどちらかを書いてください（D-216）",
      });
      return;
    }
    const wrong = hasUrl
      ? (["bin", "args", "env", "services", "sha256"] as const).filter(
          (k) => server[k] !== undefined,
        )
      : (["secret"] as const).filter((k) => server[k] !== undefined);
    if (wrong.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: hasUrl
          ? `url の項目には ${wrong.join("・")} を書けません（npm の項目だけのキーです）`
          : "npm の項目には secret を書けません。資格は env の { secret_of: <サービス> } で、仮の札として渡します（D-217）",
      });
    }
  });

/** リモートの上流 MCP（Streamable HTTP。D-41） */
export interface RemoteMcpServerConfig {
  readonly url: string;
  readonly secret: string | null;
}

/** 手元の MCP サーバーの環境変数の値：文字列か、サービスの資格の仮の札（D-217） */
export type McpEnvValue = string | { readonly secret_of: string };

/** 手元で動く MCP サーバー（stdio。D-216） */
export interface NpmMcpServerConfig {
  readonly npm: string;
  readonly bin: string | null;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, McpEnvValue>>;
  readonly services: readonly string[];
  readonly sha256: string | null;
}

export type McpServerConfig = RemoteMcpServerConfig | NpmMcpServerConfig;

export const mcpServerSchema = mcpServerInputSchema.transform(
  (s): McpServerConfig =>
    s.url !== undefined
      ? { url: s.url, secret: s.secret ?? null }
      : {
          npm: s.npm as string,
          bin: s.bin ?? null,
          args: s.args ?? [],
          env: s.env ?? {},
          services: s.services ?? [],
          sha256: s.sha256 ?? null,
        },
);

/** 手元で動く MCP サーバー（npm）の項目か */
export function isNpmMcpServer(server: McpServerConfig): server is NpmMcpServerConfig {
  return "npm" in server;
}

export const mcpServersFileSchema = z.strictObject({
  servers: z.record(mcpServerIdSchema, mcpServerSchema).transform(withoutPrototype).prefault({}),
});

// ---- 6.9 host_tools.yaml [P4] ----

export const comfyuiSchema = z
  .strictObject({
    /**
     * `local`：daemon が `start` で起動し、止める（既定）。
     * `windows`：Windows にじかに入れた ComfyUI に、WSL2 の中の aicoop が API でつなぐだけ（起動・停止しない。D-57）
     */
    runs_on: z.enum(["local", "windows"]).default("local"),
    /** `runs_on: local` では必須、`windows` では書けない */
    start: z.array(z.string().min(1)).min(1).optional(),
    /** `runs_on: local` では必須、`windows` では書けない */
    cwd: z.string().min(1).optional(),
    // ホストの中の道具なので、ループバックの宛先だけ
    health: urlSchema({ https: false, http: "loopback" }),
    /** 書いていなければ SIGTERM。`runs_on: windows` では書けない */
    stop: z.enum(["SIGTERM", "SIGINT", "SIGKILL"]).optional(),
    /** 書いていなければ 120 秒。`runs_on: windows` では書けない */
    start_timeout_seconds: z.number().int().min(1).max(600).optional(),
    custom_nodes_dir: z.string().min(1),
    allowed_custom_nodes: z.array(z.string().min(1)).default([]),
    /** 書いていなければ `<home>/host_tools/comfyui/presets`（6.1） */
    presets_dir: z.string().min(1).optional(),
  })
  .superRefine((tool, ctx) => {
    if (tool.runs_on === "local") {
      for (const key of ["start", "cwd"] as const) {
        if (tool[key] === undefined) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `${key} を書いてください（aicoop が ComfyUI を起動するのに使います）。Windows で起動した ComfyUI に API でつなぐだけなら runs_on: windows と書きます`,
          });
        }
      }
      return;
    }
    // D-58：aicoop は起動・停止しないので、そのためのキーは書けない（黙って無視しない）
    for (const key of ["start", "cwd", "stop", "start_timeout_seconds"] as const) {
      if (tool[key] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `runs_on: windows では ${key} は書けません（aicoop は Windows の ComfyUI を起動・停止しません。Windows で起動してください）`,
        });
      }
    }
    // D-58：custom_nodes_dir は Windows の絶対パス。迷う書き方は拒否側に倒す
    if (!isWindowsAbsolutePath(tool.custom_nodes_dir)) {
      ctx.addIssue({
        code: "custom",
        path: ["custom_nodes_dir"],
        message:
          "runs_on: windows では、custom_nodes_dir を Windows の絶対パス（C:\\... の形。\\ の区切りで、. や .. を含まない）で書いてください",
      });
    }
    if (parseUrl(tool.health)?.hostname !== "127.0.0.1") {
      ctx.addIssue({
        code: "custom",
        path: ["health"],
        message:
          "runs_on: windows では、health のホストを 127.0.0.1 にしてください（ComfyUI は Windows の 127.0.0.1 だけで待ち受けます）",
      });
    }
  });
export type ComfyuiConfig = z.output<typeof comfyuiSchema>;

export const hostToolsFileSchema = z.strictObject({
  // 登録できるのは、v1 では comfyui だけ（6.9）
  tools: z.strictObject({ comfyui: comfyuiSchema.optional() }).prefault({}),
});
export type HostToolsConfig = z.output<typeof hostToolsFileSchema>["tools"];

// ---- 6.11 plugins.yaml [P5] ----

/** git のコミット（40桁の16進の小文字。D-218） */
export const GIT_COMMIT_PATTERN = /^[0-9a-f]{40}$/;
/** marketplace.json の中のプラグインの名前 */
export const PLUGIN_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const gitUrlSchema = z.string().refine(
  (value) => {
    const url = parseUrl(value);
    return (
      url !== undefined &&
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      !LOOPBACK_HOSTS.has(url.hostname) &&
      !CONTROL.test(value)
    );
  },
  {
    error: () =>
      "git には https:// の URL を書いてください（ユーザー名・パスワード・クエリ・#・ループバックの宛先は書けません。D-218）",
  },
);

export const pluginSchema = z.strictObject({
  git: gitUrlSchema,
  commit: z
    .string()
    .regex(GIT_COMMIT_PATTERN, "commit には40桁の16進の小文字のコミットを書いてください（D-218）"),
  plugin: z
    .string()
    .regex(
      PLUGIN_NAME_PATTERN,
      "plugin には marketplace.json の中のプラグインの名前を書いてください",
    )
    .optional(),
  sha256: extensionSha256Schema.nullable().default(null),
});
export type PluginConfig = z.output<typeof pluginSchema>;

export const pluginsFileSchema = z.strictObject({
  plugins: z.record(pluginIdSchema, pluginSchema).transform(withoutPrototype).prefault({}),
});

// ---- ファイルごとの読み方 ----

export const CONFIG_FILE_SCHEMAS = {
  "aicoop.yaml": aicoopFileSchema,
  "groups.yaml": groupsFileSchema,
  "roles.yaml": rolesFileSchema,
  "members.yaml": membersFileSchema,
  "triggers.yaml": triggersFileSchema,
  "mcp_servers.yaml": mcpServersFileSchema,
  "host_tools.yaml": hostToolsFileSchema,
  "plugins.yaml": pluginsFileSchema,
} as const;

export type ConfigFileName = keyof typeof CONFIG_FILE_SCHEMAS;
export type ConfigFileContents = {
  [K in ConfigFileName]: z.output<(typeof CONFIG_FILE_SCHEMAS)[K]>;
};

export const CONFIG_FILE_NAMES = Object.keys(CONFIG_FILE_SCHEMAS) as ConfigFileName[];

/** なければエラーにするファイル（それ以外は、なければ空として扱う） */
export const REQUIRED_CONFIG_FILES: readonly ConfigFileName[] = [
  "aicoop.yaml",
  "groups.yaml",
  "roles.yaml",
  "members.yaml",
];

/** 1つの設定ファイルの中身（YAML を読んだもの）を、スキーマで読む */
export function parseConfigFile<K extends ConfigFileName>(
  name: K,
  input: unknown,
): ParseResult<ConfigFileContents[K]> {
  // K ごとのスキーマと出力の型の対応は CONFIG_FILE_SCHEMAS が決めている（TypeScript は K で絞れない）
  const schema = CONFIG_FILE_SCHEMAS[name] as unknown as z.ZodType<ConfigFileContents[K]>;
  // 中身が空のファイル（YAML の null）は、何も書いていないものとして扱う
  const value = input ?? {};
  const result = schema.safeParse(value, { error: configErrorMap });
  if (result.success) return { ok: true, value: result.data };
  return { ok: false, issues: zodIssuesToConfigIssues(result.error, name, schema, value) };
}

/** D-290：部署で同時に動かす実行の数（書いていなければ1） */
export function groupMaxRuns(group: Pick<GroupConfig, "max_runs"> | undefined): number {
  return group?.max_runs ?? 1;
}

/** D-290：役職の社員1人が同時に動かせる実行の数（書いていなければ1） */
export function roleMaxSessions(role: Pick<RoleConfig, "max_sessions"> | undefined): number {
  return role?.max_sessions ?? 1;
}
