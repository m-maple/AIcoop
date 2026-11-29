/**
 * 組み込み道具 `generate_image`（5.3.3、5.12 の4〜6、9.3）。
 *
 * - 見せるのは、役職の `tools` に `generate_image` を持つ社員だけ
 * - ワークフローはプリセット（`presets_dir/<preset>.json`。ComfyUI の API 形式）からしか作らない。
 *   AI社員が任意のワークフローやノードを送ることはできない。置き換えるのは、JSON を読んだあとの文字列の値の
 *   `{{prompt}}`・`{{negative_prompt}}`・`{{seed}}` だけ（値が `{{seed}}` だけなら数にする。HT-8）
 * - 流れ：プリセットを展開 → `POST /prompt` → `GET /history/<prompt_id>` を2秒ごとに確認（最大10分）→
 *   `GET /view` で画像を取得 → 呼び出した部署の `/work/images/<task_id>/` に保存 → 保存したパスを返す
 * - ComfyUI の宛先は `health` の URL のオリジン（ループバックだけ。HT-7）
 * - ComfyUI が動いていなければ `host_tool_not_running` を返し、呼んだ実行に知らせる（実行が終わったら、
 *   タスクは `blocked_host_tool`。5.12 の6）
 * - 画像は16枚・1枚50MiBまで。PNG・JPEG・WebP だけを、制御サーバーが決めた名前（`<n>.<拡張子>`）で、
 *   リンクを辿らずに、無いファイルとして書く（files/safe-files.ts）
 */
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CompanyConfig } from "@aicoop/shared";
import type { Logger } from "pino";
import { ensureDirNoLinks, writeNewFile } from "../files/safe-files.ts";
import { expandHome } from "../host-tools/check.ts";
import type { HostToolManager } from "../host-tools/manager.ts";
import type { AicoopPaths } from "../paths.ts";
import { hasUnsafeChar } from "./report-result.ts";
import type { GatewayTool, GatewayToolResult } from "./server.ts";

export const GENERATE_IMAGE = "generate_image";
const TOOL_ID = "comfyui";
const PRESET = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROMPT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PROMPT_CHARS = 2000;
const MAX_PRESET_BYTES = 1024 * 1024;
export const MAX_IMAGES = 16;
export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const KEYS = ["preset", "prompt", "negative_prompt", "seed"] as const;

export interface ImageToolsContext {
  readonly config: () => CompanyConfig;
  readonly paths: AicoopPaths;
  readonly hostTools: HostToolManager;
  readonly memberId: string;
  /** 役職の tools（generate_image を持つときだけ見せる） */
  readonly roleTools: readonly string[];
  /** 呼んだ部署（画像を保存する作業フォルダ） */
  readonly groupId: string;
  readonly taskId: string;
  /** 箱の中の作業ディレクトリ（返すパス。vm は /work） */
  readonly guestWorkDir: string;
  readonly active: () => boolean;
  /** ホストの道具が動いていなかった（5.12 の6） */
  readonly onHostToolMissing: (toolId: string) => void;
  readonly fetch?: typeof fetch;
  /** history を見る間隔（ミリ秒、既定 2000） */
  readonly pollIntervalMs?: number;
  /** 待つ長さの上限（ミリ秒、既定 600000） */
  readonly maxWaitMs?: number;
  readonly userHome?: string;
  readonly logger?: Logger;
}

export function imageToolNamesFor(roleTools: readonly string[]): string[] {
  return roleTools.includes(GENERATE_IMAGE) ? [GENERATE_IMAGE] : [];
}

const fail = (
  code: Extract<GatewayToolResult, { ok: false }>["code"],
  message: string,
): GatewayToolResult => ({ ok: false, code, message });

export function imageTools(ctx: ImageToolsContext): GatewayTool[] {
  if (imageToolNamesFor(ctx.roleTools).length === 0) return [];
  return [
    {
      name: GENERATE_IMAGE,
      description:
        "ComfyUI で画像を作ります。ワークフローはオーナーが用意したプリセットから作ります。作った画像は /work/images/<task_id>/ に保存し、パスを返します。ComfyUI が止まっていると host_tool_not_running になり、このタスクは ComfyUI が起動するまで待ちになります。",
      inputSchema: {
        type: "object",
        properties: {
          preset: { type: "string", description: "プリセットの名前（英数字・_・-）" },
          prompt: { type: "string", maxLength: MAX_PROMPT_CHARS, description: "作る画像の説明" },
          negative_prompt: {
            type: "string",
            maxLength: MAX_PROMPT_CHARS,
            description: "入れたくないもの（任意）",
          },
          seed: { type: "integer", minimum: 0, description: "乱数の種（任意）" },
        },
        required: ["preset", "prompt"],
        additionalProperties: false,
      },
      call: (args) => generate(ctx, args),
    },
  ];
}

async function generate(ctx: ImageToolsContext, args: unknown): Promise<GatewayToolResult> {
  if (!ctx.active()) {
    return fail("not_allowed", "このタスクはもう動いていないので、この道具は使えません");
  }
  const input = parseInput(args);
  if (typeof input === "string") return fail("invalid_input", input);
  const comfy = ctx.config().hostTools.comfyui;
  if (comfy === undefined) {
    return fail("not_allowed", "ComfyUI が登録されていないので、画像は作れません");
  }
  // runs_on: windows の ComfyUI は、送る前に毎回確かめる（D-58）
  const ready = await ctx.hostTools.ready(TOOL_ID);
  if (!ready.ok && ready.code === "not_allowed") {
    return fail(
      "not_allowed",
      `ComfyUI が確かめに通らないので、使えません。オーナーに次を伝えてください：${ready.message}`,
    );
  }
  if (!ready.ok) {
    ctx.onHostToolMissing(TOOL_ID);
    return fail(
      "host_tool_not_running",
      comfy.runs_on === "windows"
        ? "ComfyUI に届きません。このタスクは、オーナーが Windows で ComfyUI を起動するまで待ちになります。いまの作業を report_result にまとめて終えてください"
        : "ComfyUI が動いていません。このタスクは、ComfyUI が起動するまで待ちになります（CEO に起動を頼みます）。いまの作業を report_result にまとめて終えてください",
    );
  }

  const presetsDir = expandHome(
    comfy.presets_dir ?? join(ctx.paths.home, "host_tools", "comfyui", "presets"),
    ctx.userHome,
  );
  const workflow = loadPreset(presetsDir, input.preset);
  if (typeof workflow === "string") return fail("invalid_input", workflow);
  const seed = input.seed ?? Math.floor(Math.random() * 2 ** 32);
  const prompt = fillPreset(workflow, {
    prompt: input.prompt,
    negative_prompt: input.negativePrompt,
    seed,
  });

  const base = new URL(comfy.health).origin;
  const f = ctx.fetch ?? globalThis.fetch;
  const unreachable = () => {
    ctx.onHostToolMissing(TOOL_ID);
    return fail(
      "host_tool_not_running",
      "ComfyUI に届きませんでした。このタスクは、ComfyUI が起動するまで待ちになります。いまの作業を report_result にまとめて終えてください",
    );
  };

  let promptId: string;
  try {
    const res = await f(`${base}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, client_id: `aicoop-${ctx.taskId}` }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => null)) as { prompt_id?: unknown } | null;
    if (!res.ok || typeof body?.prompt_id !== "string" || !PROMPT_ID.test(body.prompt_id)) {
      return fail(
        "invalid_input",
        `ComfyUI がワークフローを受け付けませんでした（ステータス ${res.status}）。プリセット「${input.preset}」をオーナーに確かめてもらってください`,
      );
    }
    promptId = body.prompt_id;
  } catch {
    return unreachable();
  }

  const images = await waitForImages(ctx, f, base, promptId);
  if (images === "unreachable") return unreachable();
  if (typeof images === "string") return fail("not_allowed", images);

  const saved = await saveImages(ctx, f, base, images);
  if (typeof saved === "string") return fail("not_allowed", saved);
  ctx.logger?.info({ task: ctx.taskId, count: saved.length }, "画像を作りました");
  return {
    ok: true,
    value: {
      ok: true,
      prompt_id: promptId,
      seed,
      images: saved,
      message: `${saved.length}枚の画像を保存しました。report_result の files に入れると、結果として渡せます。`,
    },
  };
}

interface ImageInput {
  readonly preset: string;
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly seed: number | undefined;
}

function parseInput(args: unknown): ImageInput | string {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return "引数はオブジェクトで渡してください";
  }
  const a = args as Record<string, unknown>;
  if (Object.keys(a).some((k) => !(KEYS as readonly string[]).includes(k))) {
    return `使える引数は ${KEYS.join("・")} だけです`;
  }
  if (typeof a.preset !== "string" || !PRESET.test(a.preset)) {
    return "preset はプリセットの名前（英数字・_・-、64文字まで）にしてください";
  }
  const text = (key: string, required: boolean): string | { error: string } => {
    const v = a[key];
    if (v === undefined && !required) return "";
    if (typeof v !== "string" || (required && v.trim() === "")) {
      return { error: `${key} を文字列で書いてください` };
    }
    if ([...v].length > MAX_PROMPT_CHARS)
      return { error: `${key} は${MAX_PROMPT_CHARS}文字までです` };
    if (hasUnsafeChar(v)) return { error: `${key} に制御文字や文字の向きを変える文字は使えません` };
    return v;
  };
  const prompt = text("prompt", true);
  if (typeof prompt !== "string") return prompt.error;
  const negative = text("negative_prompt", false);
  if (typeof negative !== "string") return negative.error;
  let seed: number | undefined;
  if (a.seed !== undefined) {
    if (typeof a.seed !== "number" || !Number.isSafeInteger(a.seed) || a.seed < 0) {
      return "seed は0以上の整数にしてください";
    }
    seed = a.seed;
  }
  return { preset: a.preset, prompt, negativePrompt: negative, seed };
}

function loadPreset(dir: string, name: string): Record<string, unknown> | string {
  const path = join(dir, `${name}.json`);
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_PRESET_BYTES) return `プリセット「${name}」を読めません`;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return `プリセット「${name}」が ComfyUI の API 形式（オブジェクト）ではありません`;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return `プリセット「${name}」はありません。使えるプリセットはオーナーに確かめてください`;
  }
}

/** 5.12 の4：読んだ JSON の文字列の値だけを置き換える（JSON の形は変えられない。HT-8） */
export function fillPreset(
  workflow: unknown,
  values: { readonly prompt: string; readonly negative_prompt: string; readonly seed: number },
): unknown {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v === "{{seed}}") return values.seed;
      return v
        .split("{{prompt}}")
        .map((part) =>
          part
            .split("{{negative_prompt}}")
            .map((p) => p.split("{{seed}}").join(String(values.seed)))
            .join(values.negative_prompt),
        )
        .join(values.prompt);
    }
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === "object" && v !== null) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return walk(workflow);
}

interface ImageRef {
  readonly filename: string;
  readonly subfolder: string;
  readonly type: string;
}

async function waitForImages(
  ctx: ImageToolsContext,
  f: typeof fetch,
  base: string,
  promptId: string,
): Promise<ImageRef[] | string | "unreachable"> {
  const interval = ctx.pollIntervalMs ?? 2000;
  const deadline = Date.now() + (ctx.maxWaitMs ?? 600_000);
  for (;;) {
    if (!ctx.active()) return "このタスクは止められたので、画像を待つのをやめました";
    let entry: unknown;
    try {
      const res = await f(`${base}/history/${encodeURIComponent(promptId)}`, {
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      entry = body !== null && typeof body === "object" ? body[promptId] : undefined;
    } catch {
      return "unreachable";
    }
    if (entry !== undefined && entry !== null && typeof entry === "object") {
      const e = entry as { status?: { status_str?: unknown }; outputs?: unknown };
      if (e.status?.status_str === "error") {
        return "ComfyUI で画像を作る途中でエラーになりました。プロンプトを変えるか、オーナーにプリセットを確かめてもらってください";
      }
      const refs = imageRefs(e.outputs);
      if (refs.length > 0) return refs.slice(0, MAX_IMAGES);
      if (e.status?.status_str === "success")
        return "ComfyUI は終わりましたが、画像がありませんでした";
    }
    if (Date.now() + interval > deadline) return "10分待っても、画像ができませんでした";
    await new Promise((r) => setTimeout(r, interval));
  }
}

function imageRefs(outputs: unknown): ImageRef[] {
  const out: ImageRef[] = [];
  if (typeof outputs !== "object" || outputs === null) return out;
  for (const node of Object.values(outputs)) {
    const images = (node as { images?: unknown })?.images;
    if (!Array.isArray(images)) continue;
    for (const img of images) {
      const i = img as Record<string, unknown>;
      if (typeof i.filename === "string" && i.filename !== "") {
        out.push({
          filename: i.filename,
          subfolder: typeof i.subfolder === "string" ? i.subfolder : "",
          type: typeof i.type === "string" ? i.type : "output",
        });
      }
    }
  }
  return out;
}

/** 先頭のバイトで形を決める（ComfyUI が返す名前・種類は使わない） */
export function imageExtension(bytes: Uint8Array): "png" | "jpg" | "webp" | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 12));
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

async function saveImages(
  ctx: ImageToolsContext,
  f: typeof fetch,
  base: string,
  refs: readonly ImageRef[],
): Promise<string[] | string> {
  // 作業フォルダそのものの親は制御サーバーのもの。まだなければ作る
  const work = ctx.paths.groupWork(ctx.groupId);
  mkdirSync(work, { recursive: true, mode: 0o755 });
  const dir = ensureDirNoLinks(work, ["images", ctx.taskId]);
  if (dir === null) {
    return "/work/images/ の中にリンクなどがあるので、画像を保存できませんでした";
  }
  const saved: string[] = [];
  let n = 0;
  for (const ref of refs) {
    const q = new URLSearchParams({
      filename: ref.filename,
      subfolder: ref.subfolder,
      type: ref.type,
    });
    let bytes: Uint8Array;
    try {
      const res = await f(`${base}/view?${q}`, { signal: AbortSignal.timeout(60_000) });
      const length = Number(res.headers.get("content-length") ?? "0");
      if (!res.ok || length > MAX_IMAGE_BYTES) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch {
      continue;
    }
    if (bytes.byteLength > MAX_IMAGE_BYTES) continue;
    const ext = imageExtension(bytes);
    if (ext === null) continue;
    // 同じタスクで2回目に呼んでも上書きしない（無い名前になるまで数を増やす）
    for (;;) {
      n += 1;
      if (n > 1000) return "保存できる画像の数を超えました";
      const name = `${n}.${ext}`;
      if (writeNewFile(join(dir, name), bytes)) {
        saved.push(`${ctx.guestWorkDir}/images/${ctx.taskId}/${name}`);
        break;
      }
    }
  }
  if (saved.length === 0) return "ComfyUI から画像を受け取れませんでした";
  return saved;
}
