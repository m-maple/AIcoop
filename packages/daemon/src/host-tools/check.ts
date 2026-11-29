/**
 * ComfyUI を起動する前の確認（5.12 の3）。どれか1つでも反したら起動しない。
 *
 * 1. 起動コマンドに `--listen 127.0.0.1` が含まれている（`--listen=127.0.0.1` も可。ほかの `--listen` があれば不可）
 * 2. `custom_nodes/` の中の、ComfyUI が読み込むもの（フォルダ・リンク・`.py` のファイル。`__pycache__` を除く）の
 *    名前の集合が、`allowed_custom_nodes` と完全に一致する（HT-3）
 * 3. `custom_nodes/` に ComfyUI-Manager がない（名前に `comfyui-manager` を含むもの。大文字小文字は問わない）。
 *    `allowed_custom_nodes` に書いてあっても不可
 *
 * aicoop が起動しない ComfyUI（`runs_on: windows`。5.12 の10）は、起動の前に確かめられないので、
 * `generate_image` で使う前に毎回 `checkWindowsComfyui` で確かめる（D-58）：WSL2 の中で網が mirrored・
 * ComfyUI の起動の引数（`/system_stats` の `system.argv`）に `--listen 127.0.0.1`・上の 2 と 3
 * （`custom_nodes/` は `wslpath -u` で直した WSL のパスから数える）
 *
 * カスタムノードは ComfyUI と同じ権限で動く Python で、ホストで動くので、入れるものを固定する。
 */
import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ComfyuiConfig } from "@aicoop/shared";
import { type WindowsHost, windowsHostProblems } from "./windows.ts";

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
  if (!listensOnLoopbackOnly(config.start ?? [])) {
    reasons.push(
      "起動コマンド（host_tools.yaml の start）に --listen 127.0.0.1 がありません（ほかの --listen も書けません）。この PC の外から ComfyUI に届かないようにするためです",
    );
  }
  reasons.push(...customNodesReasons(expandHome(config.custom_nodes_dir, userHome), config));
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/**
 * aicoop が起動しない ComfyUI（`runs_on: windows`）を使う前の確かめ（D-58 の (1)・(3)・(4)）。
 * `argv` は ComfyUI の `GET /system_stats` の `system.argv`（ComfyUI の起動の引数）
 */
export function checkWindowsComfyui(
  config: ComfyuiConfig,
  argv: unknown,
  host: Pick<WindowsHost, "isWsl" | "networkingMode" | "toWslPath">,
): StartCheck {
  const reasons: string[] = [];
  // (1) WSL2 の中で、網が mirrored でなければ、Windows の 127.0.0.1 に届かない（D-57）
  for (const p of windowsHostProblems({
    isWsl: host.isWsl(),
    networkingMode: host.networkingMode(),
  })) {
    reasons.push(`${p.message}。${p.hint}`);
  }
  // (3) 起動の引数（HT-2）。読めなければ確かめられないので不可
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) {
    reasons.push(
      "ComfyUI の起動の引数を確かめられません（/system_stats が system.argv を返しません）。--listen 127.0.0.1 で起動しているか分からないので使いません",
    );
  } else if (!listensOnLoopbackOnly(argv)) {
    reasons.push(
      "Windows の ComfyUI が --listen 127.0.0.1 で起動されていません（ほかの --listen も使えません）。ComfyUI を止め、--listen 127.0.0.1 を付けて起動し直してください（--listen 0.0.0.0 にはしないでください）",
    );
  }
  // (4) custom_nodes は wslpath で直した WSL のパスから数える（D-58）
  const dir = host.toWslPath(config.custom_nodes_dir);
  if (dir === null) {
    reasons.push(
      `custom_nodes のフォルダ（${config.custom_nodes_dir}）を WSL のパスに直せません（wslpath -u）`,
    );
  } else {
    reasons.push(...customNodesReasons(dir, config));
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** 2・3：custom_nodes の中身が allowed_custom_nodes と一致し、ComfyUI-Manager がない（D-48） */
function customNodesReasons(dir: string, config: ComfyuiConfig): string[] {
  const reasons: string[] = [];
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
  return reasons;
}
