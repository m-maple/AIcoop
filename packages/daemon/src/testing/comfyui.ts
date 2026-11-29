/**
 * テスト用：偽の ComfyUI（`fake-comfyui.mjs`）を、本物の起動のしかた（host_tools.yaml の start）で動かす設定。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Yaml } from "./company-config.ts";

export const FAKE_COMFYUI = fileURLToPath(new URL("./fake-comfyui.mjs", import.meta.url));

/** 空いているポート */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export interface FakeComfyuiOptions {
  readonly port: number;
  /** ComfyUI のフォルダ（cwd・custom_nodes を作る） */
  readonly dir: string;
  /** 受けたワークフローを書くファイル */
  readonly record?: string;
  readonly slowStartMs?: number;
  readonly historyPolls?: number;
  readonly fail?: boolean;
  readonly startTimeoutSeconds?: number;
  readonly presetsDir?: string;
  readonly extraArgs?: readonly string[];
  readonly allowedCustomNodes?: readonly string[];
}

/** host_tools.yaml の `tools`（comfyui だけ） */
export function fakeComfyuiTools(o: FakeComfyuiOptions): Yaml {
  mkdirSync(join(o.dir, "custom_nodes"), { recursive: true });
  return {
    comfyui: {
      start: [
        process.execPath,
        FAKE_COMFYUI,
        "--listen",
        "127.0.0.1",
        "--port",
        String(o.port),
        ...(o.record === undefined ? [] : ["--record", o.record]),
        ...(o.slowStartMs === undefined ? [] : ["--slow-start", String(o.slowStartMs)]),
        ...(o.historyPolls === undefined ? [] : ["--history-polls", String(o.historyPolls)]),
        ...(o.fail ? ["--fail"] : []),
        ...(o.extraArgs ?? []),
      ],
      cwd: o.dir,
      health: `http://127.0.0.1:${o.port}/system_stats`,
      stop: "SIGTERM",
      start_timeout_seconds: o.startTimeoutSeconds ?? 20,
      custom_nodes_dir: join(o.dir, "custom_nodes"),
      allowed_custom_nodes: [...(o.allowedCustomNodes ?? [])],
      ...(o.presetsDir === undefined ? {} : { presets_dir: o.presetsDir }),
    },
  };
}

/** API 形式のプリセット（5.12 の4）。`{{prompt}}`・`{{negative_prompt}}`・`{{seed}}` を置き換える */
export const BANNER_PRESET = {
  "3": {
    class_type: "KSampler",
    inputs: { seed: "{{seed}}", steps: 20, cfg: 7, model: ["4", 0] },
  },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}, high quality" } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "{{negative_prompt}}" } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "aicoop", images: ["8", 0] } },
};

export function writePreset(dir: string, name: string, preset: unknown = BANNER_PRESET): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(preset));
}
