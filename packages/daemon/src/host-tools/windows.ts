/**
 * Windows の側の ComfyUI（`host_tools.yaml` の `runs_on: windows`。5.12 の10、D-57〜D-59）。
 *
 * - aicoop は Windows の側の ComfyUI を起動も停止もしない。オーナーが Windows で起動・停止し、
 *   WSL2 の中の aicoop は HTTP（API）でつなぐだけ（D-57）
 * - 前提：daemon が WSL2 の中で動いていて、WSL の網が mirrored（Windows の 127.0.0.1 に届く）
 * - `custom_nodes/` は Windows のパスを `wslpath -u` で WSL のパスに直して読む（D-58）
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Windows の側の ComfyUI を確かめるための、この PC のこと（テストで差し替える） */
export interface WindowsHost {
  /** daemon が WSL の中で動いているか（/proc/version に microsoft） */
  isWsl(): boolean;
  /** `wslinfo --networking-mode` の答え（`nat`・`mirrored` など）。確かめられなければ null */
  networkingMode(): string | null;
  /** Windows のパスを WSL のパスに直す（`wslpath -u`）。直せなければ null */
  toWslPath(windowsPath: string): string | null;
}

export interface WindowsHostProblem {
  readonly message: string;
  readonly hint: string;
}

const MIRRORED_HINT =
  "Windows の %USERPROFILE%\\.wslconfig の [wsl2] に networkingMode=mirrored と書き、Windows の PowerShell で wsl --shutdown を実行してから、WSL（Ubuntu）を開き直してください。ComfyUI は --listen 127.0.0.1 のままにします（--listen 0.0.0.0 にはしないでください。LAN の機器から届きます）";

/** Windows の側の ComfyUI に届く前提があるか（D-57）。なければ、理由と直し方 */
export function windowsHostProblems(host: {
  readonly isWsl: boolean;
  readonly networkingMode: string | null;
}): WindowsHostProblem[] {
  if (!host.isWsl) {
    return [
      {
        message:
          "host_tools.yaml の runs_on: windows は、aicoop を WSL2 の中で動かしているときだけ使えます",
        hint: "WSL2 の中で aicoop を動かすか、runs_on を消して、この OS に入れた ComfyUI を使ってください",
      },
    ];
  }
  if (host.networkingMode === null) {
    return [
      {
        message:
          "WSL の網の設定を確かめられませんでした（wslinfo --networking-mode が動きません）。Windows の ComfyUI に届くか分からないので、使えないとします",
        hint: `Windows の PowerShell で wsl --update を実行して WSL を新しくしてください。そのうえで、${MIRRORED_HINT}`,
      },
    ];
  }
  const mode = host.networkingMode.trim();
  if (mode !== "mirrored") {
    return [
      {
        message: `WSL の網の設定が ${mode} です。このままでは、WSL の中の aicoop から、Windows の 127.0.0.1 で待ち受ける ComfyUI に届きません`,
        hint: MIRRORED_HINT,
      },
    ];
  }
  return [];
}

// ---- この PC の本物 ----

function isWslHost(): boolean {
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

function runQuiet(command: string, args: readonly string[]): string | null {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

/** `wslinfo --networking-mode`（WSL の中でなければ null） */
export function wslNetworkingMode(): string | null {
  if (process.platform !== "linux" || !isWslHost()) return null;
  const out = runQuiet("wslinfo", ["--networking-mode"]);
  return out === null || out === "" ? null : out;
}

export function defaultWindowsHost(): WindowsHost {
  return {
    isWsl: () => process.platform === "linux" && isWslHost(),
    networkingMode: wslNetworkingMode,
    toWslPath: (windowsPath) => {
      if (process.platform !== "linux") return null;
      const out = runQuiet("wslpath", ["-u", windowsPath]);
      return out === null || !out.startsWith("/") ? null : out;
    },
  };
}
