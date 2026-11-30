/**
 * 組織の変更（5.15 の2・7、D-97）の入力を読む。CEO の提案（`propose_org_change`）とオーナーのフォーム
 * （`POST /org/changes`）の両方から来る。CEO は半分だけ信頼する（Z2）ので、形・上限・文字を厳しく確かめる。
 *
 * - キーは strict（知らないキーは誤り）。`manages`・`can_request_humans`・`prompt`・`box: none` は書けない
 * - 名前は1〜60文字で、制御文字・文字の向きを変える文字を含まない
 * - 指示書・やり方の md は8000文字までで、改行とタブ以外の制御文字・文字の向きを変える文字を含まない
 */
import { z } from "zod";
import type { OrgChange } from "../api-org.ts";
import { ORG_LIMITS } from "../api-org.ts";
import { configErrorMap, formatPath } from "../config/messages.ts";
import { ID_PATTERN, TOOL_PATTERN } from "../config/schema.ts";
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

const packageSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9+._-]*$/, "Alpine のパッケージ名を1つずつ書いてください");
const modelSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/, "モデルの名前を書いてください（例：sonnet、opus）");
const skillSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "スキルは skills/ の下のフォルダ名を書いてください");
const toolSchema = z
  .string()
  .regex(
    TOOL_PATTERN,
    "tools に書けるのは generate_image、<上流のID>.<道具名>、<上流のID>.* だけです",
  );
const permissionListSchema = z.array(permissionItemSchema).max(100, "許可項目は100個までです");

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
  ceiling: permissionListSchema.optional(),
};

const roleFields = {
  name: nameSchema.optional(),
  model: modelSchema.optional(),
  max_turns: z.number().int().min(1).max(500).optional(),
  allow: permissionListSchema.optional(),
  tools: z.array(toolSchema).max(50).optional(),
  skills: z.array(skillSchema).max(50).optional(),
  instructions: instructionsSchema.optional(),
};

const changeSchema = z.discriminatedUnion(
  "type",
  [
    z.strictObject({
      type: z.literal("hire"),
      member: idOf("社員ID"),
      name: nameSchema,
      group: idOf("部署ID"),
      role: idOf("役職ID"),
      instructions: instructionsSchema.optional(),
      intake: z.literal(true).optional(),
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
  ],
  "type は hire・fire・update・group_create・group_update・group_delete・role_create・role_update・role_delete のどれかにしてください",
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
      const target = c.type === "update" ? "member" : c.type === "group_update" ? "group" : "role";
      if (c.type !== "update" && c.type !== "group_update" && c.type !== "role_update") return;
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
