/**
 * 組織の変更（5.15 の2・7、D-97）の入力を読む。CEO の提案（`propose_org_change`）とオーナーのフォーム
 * （`POST /org/changes`）の両方から来る。CEO は半分だけ信頼する（Z2）ので、形・上限・文字を厳しく確かめる。
 *
 * - キーは strict（知らないキーは誤り）。`can_request_humans`・`prompt`・`box: none` は書けない。
 *   `manages`（部長）とトリガーの変更は形としては読み、だれが使えるかは scope.ts で見る（D-127・D-128）
 * - 名前は1〜60文字で、制御文字・文字の向きを変える文字を含まない
 * - 指示書・やり方の md は8000文字までで、改行とタブ以外の制御文字・文字の向きを変える文字を含まない
 */
import { z } from "zod";
import type { OrgChange } from "../api-org.ts";
import { ORG_LIMITS } from "../api-org.ts";
import { configErrorMap, formatPath } from "../config/messages.ts";
import {
  claudeToolsSchema,
  githubEventSchema,
  ID_PATTERN,
  MAX_PARALLEL,
  RESERVED_MEMBER_IDS,
  TOOL_PATTERN,
} from "../config/schema.ts";
import { permissionItemSchema } from "../permission.ts";

/** 改行とタブ以外の制御文字・書式文字（文字の向きを変える文字を含む）・行と段落の区切り */
const UNSAFE_TEXT = /[^\P{Cc}\n\t]|[\p{Cf}\p{Zl}\p{Zp}]/u;
/** 名前は1行（改行・タブも不可） */
const UNSAFE_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const idOf = (what: string) =>
  z.string().regex(ID_PATTERN, `${what}は英小文字・数字・ハイフンで1〜40文字にしてください`);

const nameSchema = z
  .string()
  .refine((v) => v.trim() !== "", "名前を書いてください")
  .refine((v) => [...v].length <= ORG_LIMITS.nameChars, `名前は${ORG_LIMITS.nameChars}文字までです`)
  .refine((v) => !UNSAFE_NAME.test(v), "名前に改行・制御文字・文字の向きを変える文字は使えません");

const instructionsSchema = z
  .string()
  .refine(
    (v) => [...v].length <= ORG_LIMITS.instructionsChars,
    `指示書・やり方の md は${ORG_LIMITS.instructionsChars}文字までです`,
  )
  .refine(
    (v) => !UNSAFE_TEXT.test(v),
    "指示書・やり方の md に、改行とタブ以外の制御文字や、文字の向きを変える文字は使えません",
  );

/** トリガーの目的・完了の条件（1行に限らない。空は不可） */
const triggerTextSchema = instructionsSchema.refine((v) => v.trim() !== "", "空にできません");
const threadTextSchema = z
  .string()
  .refine((v) => v.trim() !== "", "スレッドの名前を書いてください")
  .refine(
    (v) => [...v].length <= ORG_LIMITS.threadChars,
    `スレッドは${ORG_LIMITS.threadChars}文字までです`,
  )
  .refine(
    (v) => !UNSAFE_NAME.test(v),
    "スレッドに改行・制御文字・文字の向きを変える文字は使えません",
  );
const filterValueSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => !UNSAFE_NAME.test(v), "改行・制御文字・文字の向きを変える文字は使えません");
const triggerTaskSchema = z.strictObject({
  purpose: triggerTextSchema,
  context: instructionsSchema.optional(),
  done_when: triggerTextSchema,
  reply_as: z.enum(["file", "task"]).optional(),
});
const triggerFilterSchema = z.strictObject({
  repository: filterValueSchema.optional(),
  label: filterValueSchema.optional(),
  branch: filterValueSchema.optional(),
});
const scheduleSchema = z
  .string()
  .max(200)
  .refine((v) => !UNSAFE_NAME.test(v), "cron 式に改行・制御文字は使えません");

const packageSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9+._-]*$/, "Alpine のパッケージ名を1つずつ書いてください");
const modelSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/, "モデルの名前を書いてください（例：sonnet、opus）");
const skillSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "スキルは skills/ の下のフォルダ名を書いてください");
const pluginSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,39}$/,
    "plugins には plugins.yaml のプラグインの ID を書いてください",
  );
const toolSchema = z
  .string()
  .regex(
    TOOL_PATTERN,
    "tools に書けるのは generate_image、browser、<上流のID>.<道具名>、<上流のID>.* だけです",
  );
/**
 * 組織の変更で書く許可項目（D-240 の9）。params の名前・値の数と値の長さに上限を置く。
 * 大きすぎる案は、書いたファイルが読めなくなり、元に戻せなくなるため。
 */
const orgPermissionItemSchema = permissionItemSchema.superRefine((item, ctx) => {
  const params = Object.entries(item.params ?? {});
  if (params.length > ORG_LIMITS.paramNames) {
    ctx.addIssue({
      code: "custom",
      path: ["params"],
      message: `params の名前は${ORG_LIMITS.paramNames}個までです`,
    });
  }
  for (const [name, values] of params) {
    if (values.length > ORG_LIMITS.paramValues) {
      ctx.addIssue({
        code: "custom",
        path: ["params", name],
        message: `params の値は1つの名前に${ORG_LIMITS.paramValues}個までです`,
      });
    }
    for (const value of values) {
      if (value.length === 0) {
        ctx.addIssue({ code: "custom", path: ["params", name], message: "params の値が空です" });
      } else if ([...value].length > ORG_LIMITS.paramValueChars) {
        ctx.addIssue({
          code: "custom",
          path: ["params", name],
          message: `params の値は${ORG_LIMITS.paramValueChars}文字までです`,
        });
      }
    }
  }
});
const permissionListSchema = z.array(orgPermissionItemSchema).max(100, "許可項目は100個までです");

const groupFields = {
  name: nameSchema.optional(),
  box: z
    .enum(["srt", "vm"], "箱は srt か vm にしてください（none は CEO の部署だけです）")
    .optional(),
  memory_mib: z.number().int().min(512).max(16384).optional(),
  cpus: z.number().int().min(1).max(8).optional(),
  packages: z.array(packageSchema).max(50).optional(),
  intake_member: idOf("受け手（intake_member）").nullable().optional(),
  can_request: z.array(idOf("can_request の部署ID")).max(50).optional(),
  require_review: z.boolean("require_review は true か false にしてください").optional(),
  ceiling: permissionListSchema.optional(),
  // D-290・D-296 の2：部署で同時に動かす実行の数
  max_runs: z.number().int().min(1).max(MAX_PARALLEL).optional(),
  // D-307：スレッドごとの作業ツリー
  worktrees: z.boolean("worktrees は true か false にしてください").optional(),
};

const roleFields = {
  name: nameSchema.optional(),
  model: modelSchema.optional(),
  max_turns: z.number().int().min(1).max(500).optional(),
  // D-290・D-296 の1：同じ社員が同時に動かせるセッションの数
  max_sessions: z.number().int().min(1).max(MAX_PARALLEL).optional(),
  allow: permissionListSchema.optional(),
  tools: z.array(toolSchema).max(50).optional(),
  skills: z.array(skillSchema).max(50).optional(),
  // D-221：プラグイン（plugins.yaml の ID）
  plugins: z.array(pluginSchema).max(50).optional(),
  // D-244：Claude Code の組み込みの道具の付け外し（roles.yaml と同じ形。知らないまとまりは誤り）
  claude_tools: claudeToolsSchema.optional(),
  // D-260：社員の頭にする接続先（aicoop.yaml の model_endpoints の ID）。null は外す（頭を Claude にする）
  endpoint: idOf("接続先（endpoint）").nullable().optional(),
  instructions: instructionsSchema.optional(),
};

const changeSchema = z.discriminatedUnion(
  "type",
  [
    z.strictObject({
      type: z.literal("hire"),
      // D-172：aicoop chat のコマンド名と同じ ID では雇えない
      member: idOf("社員ID").refine(
        (id) => !RESERVED_MEMBER_IDS.includes(id),
        "社員ID に「rm」は使えません（aicoop chat のコマンドと取り違えるため）",
      ),
      name: nameSchema,
      group: idOf("部署ID"),
      role: idOf("役職ID"),
      instructions: instructionsSchema.optional(),
      intake: z.literal(true).optional(),
      manages: idOf("担当の部署（manages）").optional(),
    }),
    z.strictObject({ type: z.literal("fire"), member: idOf("社員ID") }),
    z.strictObject({
      type: z.literal("update"),
      member: idOf("社員ID"),
      name: nameSchema.optional(),
      group: idOf("部署ID").optional(),
      role: idOf("役職ID").optional(),
      instructions: instructionsSchema.nullable().optional(),
      intake: z.literal(true).optional(),
      manages: idOf("担当の部署（manages）").optional(),
    }),
    z.strictObject({
      type: z.literal("group_create"),
      group: idOf("部署ID"),
      ...groupFields,
      name: nameSchema,
    }),
    z.strictObject({ type: z.literal("group_update"), group: idOf("部署ID"), ...groupFields }),
    z.strictObject({ type: z.literal("group_delete"), group: idOf("部署ID") }),
    z.strictObject({
      type: z.literal("role_create"),
      role: idOf("役職ID"),
      ...roleFields,
      name: nameSchema,
      instructions: instructionsSchema,
    }),
    z.strictObject({ type: z.literal("role_update"), role: idOf("役職ID"), ...roleFields }),
    z.strictObject({ type: z.literal("role_delete"), role: idOf("役職ID") }),
    z.strictObject({
      type: z.literal("trigger_create"),
      trigger: idOf("トリガーID"),
      trigger_type: z.enum(
        ["cron", "github", "on_hold_resolved"],
        "trigger_type は cron・github・on_hold_resolved のどれかにしてください",
      ),
      member: idOf("社員ID"),
      enabled: z.boolean().optional(),
      timeout_minutes: z.number().int().min(1).max(55).optional(),
      schedule: scheduleSchema.optional(),
      events: z.array(githubEventSchema).min(1).max(6).optional(),
      filter: triggerFilterSchema.optional(),
      thread: threadTextSchema.optional(),
      task: triggerTaskSchema.optional(),
    }),
    z.strictObject({
      type: z.literal("trigger_update"),
      trigger: idOf("トリガーID"),
      member: idOf("社員ID").optional(),
      enabled: z.boolean().optional(),
      timeout_minutes: z.number().int().min(1).max(55).nullable().optional(),
      schedule: scheduleSchema.optional(),
      events: z.array(githubEventSchema).min(1).max(6).optional(),
      filter: triggerFilterSchema.nullable().optional(),
      thread: threadTextSchema.nullable().optional(),
      task: triggerTaskSchema.optional(),
    }),
    z.strictObject({ type: z.literal("trigger_delete"), trigger: idOf("トリガーID") }),
  ],
  "type は hire・fire・update・group_create・group_update・group_delete・role_create・role_update・role_delete・trigger_create・trigger_update・trigger_delete のどれかにしてください",
);

const changesSchema = z
  .array(changeSchema)
  .min(1, "changes（組織の変更）を1つ以上書いてください")
  .max(ORG_LIMITS.changes, `1組の変更は${ORG_LIMITS.changes}個までです`);

export type ParseOrgChangesResult =
  | { readonly ok: true; readonly changes: readonly OrgChange[] }
  | { readonly ok: false; readonly errors: readonly string[] };

/** 組織の変更の並びを読む。誤りは「changes[1].name：…」の形の日本語で返す */
export function parseOrgChanges(input: unknown): ParseOrgChangesResult {
  const result = changesSchema.safeParse(input, { error: configErrorMap });
  if (result.success) {
    // 更新で何も変えない変更は誤り（書いたキーがない）
    const errors: string[] = [];
    result.data.forEach((c, i) => {
      if (c.type === "trigger_create") errors.push(...triggerShapeErrors(i, c));
      const target =
        c.type === "update"
          ? "member"
          : c.type === "group_update"
            ? "group"
            : c.type === "trigger_update"
              ? "trigger"
              : "role";
      if (
        c.type !== "update" &&
        c.type !== "group_update" &&
        c.type !== "role_update" &&
        c.type !== "trigger_update"
      )
        return;
      const keys = Object.keys(c).filter((k) => k !== "type" && k !== target);
      if (keys.length === 0) {
        errors.push(`changes[${i}]（${c.type}）：変える項目を1つ以上書いてください`);
      }
    });
    if (errors.length > 0) return { ok: false, errors };
    return { ok: true, changes: result.data as OrgChange[] };
  }
  return {
    ok: false,
    errors: result.error.issues.slice(0, 20).map((issue) => {
      const path = formatPath(["changes", ...issue.path]);
      return `${path}：${issue.message}`;
    }),
  };
}

/** トリガーを作る変更の、種類ごとのキーの組み合わせ（6.6） */
function triggerShapeErrors(
  i: number,
  c: {
    readonly trigger_type: string;
    readonly schedule?: unknown;
    readonly events?: unknown;
    readonly filter?: unknown;
    readonly thread?: unknown;
    readonly task?: unknown;
  },
): string[] {
  const at = `changes[${i}]（trigger_create）`;
  const errors: string[] = [];
  const must = (key: string, ok: boolean) => {
    if (!ok) errors.push(`${at}：${c.trigger_type} のトリガーには ${key} を書いてください`);
  };
  const never = (key: string, given: boolean) => {
    if (given) errors.push(`${at}：${c.trigger_type} のトリガーには ${key} を書けません`);
  };
  must("schedule", c.trigger_type !== "cron" || c.schedule !== undefined);
  never("schedule", c.trigger_type !== "cron" && c.schedule !== undefined);
  must("events", c.trigger_type !== "github" || c.events !== undefined);
  never("events", c.trigger_type !== "github" && c.events !== undefined);
  never("filter", c.trigger_type !== "github" && c.filter !== undefined);
  must("task", c.trigger_type === "on_hold_resolved" || c.task !== undefined);
  never("task", c.trigger_type === "on_hold_resolved" && c.task !== undefined);
  never("thread", c.trigger_type === "on_hold_resolved" && c.thread !== undefined);
  return errors;
}

/** `reason`（提案の理由）を確かめる。誤りなら日本語の文、よければ null */
export function checkOrgReason(reason: unknown): string | null {
  if (typeof reason !== "string" || reason.trim() === "")
    return "reason（提案の理由）を書いてください";
  if ([...reason].length > ORG_LIMITS.reasonChars) {
    return `reason（提案の理由）は${ORG_LIMITS.reasonChars}文字までです`;
  }
  if (UNSAFE_TEXT.test(reason)) {
    return "reason（提案の理由）に、改行とタブ以外の制御文字や、文字の向きを変える文字は使えません";
  }
  return null;
}
