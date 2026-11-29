/**
 * ComfyUI を起動する前の確認（5.12 の3）。どれか1つでも反したら起動しない。
 *
 * 1. 起動コマンドに `--listen 127.0.0.1` が含まれている（`--listen=127.0.0.1` も可。ほかの `--listen` があれば不可）
 * 2. `custom_nodes/` の中の、ComfyUI が読み込むもの（フォルダ・リンク・`.py` のファイル。`__pycache__` を除く）の
 *    名前の集合が、`allowed_custom_nodes` と完全に一致する（HT-3）
 * 3. `custom_nodes/` に ComfyUI-Manager がない（名前に `comfyui-manager` を含むもの。大文字小文字は問わない）。
 *    `allowed_custom_nodes` に書いてあっても不可
 *
 * カスタムノードは ComfyUI と同じ権限で動く Python で、ホストで動くので、入れるものを固定する。
 */
import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ComfyuiConfig } from "@aicoop/shared";

export type StartCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly string[] };

/** `~/` で始まるパスを、OS のホームで展開する */
export function expandHome(path: string, userHome: string = homedir()): string {
  if (path === "~") return userHome;
  if (path.startsWith("~/")) return join(userHome, path.slice(2));
  return path;
}

const LOOPBACK = "127.0.0.1";

/** 1：`--listen 127.0.0.1` があり、ほかの `--listen` がない */
export function listensOnLoopbackOnly(start: readonly string[]): boolean {
  let loopback = 0;
  for (let i = 0; i < start.length; i++) {
    const arg = start[i] as string;
    if (arg === "--listen") {
      if (start[i + 1] !== LOOPBACK) return false;
      loopback += 1;
      i += 1;
    } else if (arg.startsWith("--listen=")) {
      if (arg !== `--listen=${LOOPBACK}`) return false;
      loopback += 1;
    }
  }
  return loopback === 1;
}

/** ComfyUI が読み込むもの（HT-3）。読めなければ null。フォルダがなければ空 */
export function customNodeNames(dir: string): string[] | null {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return null;
  }
  const names: string[] = [];
  for (const name of entries) {
    if (name === "__pycache__") continue;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(join(dir, name));
    } catch {
      return null;
    }
    if (st.isDirectory() || st.isSymbolicLink() || (st.isFile() && name.endsWith(".py"))) {
      names.push(name);
    }
  }
  return names.sort();
}

const MANAGER = /comfyui-manager/i;

export function checkComfyuiStart(config: ComfyuiConfig, userHome?: string): StartCheck {
  const reasons: string[] = [];
  if (!listensOnLoopbackOnly(config.start)) {
    reasons.push(
      "起動コマンド（host_tools.yaml の start）に --listen 127.0.0.1 がありません（ほかの --listen も書けません）。この PC の外から ComfyUI に届かないようにするためです",
    );
  }
  const dir = expandHome(config.custom_nodes_dir, userHome);
  const names = customNodeNames(dir);
  if (names === null) {
    reasons.push(`custom_nodes のフォルダ（${config.custom_nodes_dir}）を読めません`);
  } else {
    const managers = names.filter((n) => MANAGER.test(n));
    if (managers.length > 0) {
      reasons.push(
        `custom_nodes に ComfyUI-Manager（${managers.join("・")}）があります。取り除いてください（ノードを後から入れられてしまうため）`,
      );
    }
    const allowed = new Set(config.allowed_custom_nodes);
    const extra = names.filter((n) => !allowed.has(n));
    const missing = [...allowed].filter((n) => !names.includes(n));
    if (extra.length > 0) {
      reasons.push(
        `custom_nodes に、allowed_custom_nodes にないものがあります：${extra.join("・")}（入れてよいなら host_tools.yaml の allowed_custom_nodes に足してください）`,
      );
    }
    if (missing.length > 0) {
      reasons.push(
        `allowed_custom_nodes にあるのに、custom_nodes にないものがあります：${missing.join("・")}`,
      );
    }
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}
