/**
 * Windows の側の ComfyUI（`host_tools.yaml` の `runs_on: windows`。5.12 の10、D-57〜D-59）。
 *
 * - daemon は WSL2 の中で動き、WSL の相互運用（interop）で Windows PowerShell 5.1 を起こす。
 *   PowerShell は自分の Windows の PID を1行目に出してから、.NET の `Process.Start`（シェルを通さない・窓なし）で
 *   ComfyUI を起こし、標準出力・標準エラーを中継して、ComfyUI の終了コードで終わる（D-58）
 * - 止めるときは、その PID で `taskkill.exe /PID <PID> /T /F`（WSL の側のプロセスを止めても、Windows の側は止まらない）
 * - 値は base64 にしてスクリプトに埋める（引用符などを PowerShell の文として読ませない）
 * - 環境変数：WSL の側は HT-6 のものと `WSLENV` を除く。Windows の側も、PowerShell が HT-6 と同じ名前のものを除く（D-59）
 * - 前提：daemon が WSL2 の中で動いていて、WSL の網が mirrored（Windows の 127.0.0.1 に届く。D-57）
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { wslInteropEnv } from "../notify/desktop.ts";
import { which } from "../setup/host.ts";
import { hostToolEnv, SECRET_ENV } from "./env.ts";

/** WSL から見た Windows PowerShell 5.1・taskkill の場所（PATH に Windows のフォルダがないとき） */
const WINDOWS_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const WINDOWS_TASKKILL = "/mnt/c/Windows/System32/taskkill.exe";

/** Windows の側の道具を動かすための、この PC のこと（テストで差し替える） */
export interface WindowsHost {
  /** daemon が WSL の中で動いているか（/proc/version に microsoft） */
  isWsl(): boolean;
  /** `wslinfo --networking-mode` の答え（`nat`・`mirrored` など）。確かめられなければ null */
  networkingMode(): string | null;
  /** Windows のパスを WSL のパスに直す（`wslpath -u`）。直せなければ null */
  toWslPath(windowsPath: string): string | null;
  /** powershell.exe を起こすコマンドと、その前に付ける引数。見つからなければ null */
  powershell(): readonly [string, ...string[]] | null;
  /** Windows の PID でプロセスの木を止める。止められたら true */
  taskkill(pid: number, env: NodeJS.ProcessEnv): Promise<boolean>;
  /** ファイルがあるか（WSL_INTEROP のソケット） */
  exists(path: string): boolean;
}

/** 1つの引数を、Windows の C ランタイム（CommandLineToArgvW と同じ）の規則で引用する */
function quoteWindowsArg(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += `${"\\".repeat(backslashes * 2 + 1)}"`;
    } else {
      out += "\\".repeat(backslashes) + ch;
    }
    backslashes = 0;
  }
  return `${out}${"\\".repeat(backslashes * 2)}"`;
}

/** 引数の並びを、Windows のコマンドラインの1行にする */
export function windowsCommandLine(args: readonly string[]): string {
  return args.map(quoteWindowsArg).join(" ");
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** PowerShell が1行目に出す、自分の Windows の PID */
const PID_PREFIX = "AICOOP_WINPID=";

export interface WindowsLaunch {
  /** Windows の絶対パスの .exe（D-58） */
  readonly exe: string;
  readonly args: readonly string[];
  /** Windows の絶対パス */
  readonly cwd: string;
}

/** ComfyUI を起こす PowerShell のスクリプト。埋めるのは base64 の文字（A-Z a-z 0-9 + / =）だけ */
export function windowsLaunchScript(launch: WindowsLaunch): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "function D([string]$s) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }",
    // 木の根（この PowerShell）の PID を、ComfyUI を起こす前に知らせる
    `[Console]::Out.WriteLine('${PID_PREFIX}' + $PID)`,
    "[Console]::Out.Flush()",
    "try {",
    "  $psi = New-Object System.Diagnostics.ProcessStartInfo",
    `  $psi.FileName = D '${b64(launch.exe)}'`,
    `  $psi.Arguments = D '${b64(windowsCommandLine(launch.args))}'`,
    `  $psi.WorkingDirectory = D '${b64(launch.cwd)}'`,
    "  $psi.UseShellExecute = $false",
    "  $psi.CreateNoWindow = $true",
    "  $psi.RedirectStandardOutput = $true",
    "  $psi.RedirectStandardError = $true",
    // D-59：Windows のユーザーの環境変数からも、資格になりうるものを除く（-match は大文字小文字を問わない）
    `  $secret = D '${b64(SECRET_ENV.source)}'`,
    "  foreach ($k in @($psi.EnvironmentVariables.Keys)) { if ($k -match $secret) { $psi.EnvironmentVariables.Remove($k) } }",
    "  $p = [System.Diagnostics.Process]::Start($psi)",
    "} catch {",
    // ログに出す文（コンソールの文字コードで化けないように ASCII にする）
    "  [Console]::Error.WriteLine('aicoop: could not start ComfyUI: ' + $_.Exception.Message)",
    "  exit 127",
    "}",
    "$o = $p.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())",
    "$e = $p.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())",
    "$p.WaitForExit()",
    "[void]$o.Wait(5000)",
    "[void]$e.Wait(5000)",
    "exit $p.ExitCode",
  ].join("\n");
}

/** powershell.exe に渡す引数（シェルを通さずに起こす） */
export function powershellArgs(script: string): string[] {
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

/** PowerShell の1行目から Windows の PID を読む。形が違えば null（拒否側） */
export function parseWindowsPid(line: string): number | null {
  const match = /^AICOOP_WINPID=([1-9][0-9]{0,9})\r?$/.exec(line);
  if (match === null) return null;
  const pid = Number(match[1]);
  return pid <= 0xffffffff ? pid : null;
}

export function taskkillArgs(pid: number): string[] {
  return ["/PID", String(pid), "/T", "/F"];
}

/** WSL の側から powershell.exe に渡す環境変数（D-59） */
export function windowsToolEnv(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): Record<string, string> {
  const out = hostToolEnv(wslInteropEnv(env, exists));
  for (const key of Object.keys(out)) {
    if (key.toUpperCase() === "WSLENV") delete out[key];
  }
  return out;
}

export interface WindowsHostProblem {
  readonly message: string;
  readonly hint: string;
}

const MIRRORED_HINT =
  "Windows の %USERPROFILE%\\.wslconfig の [wsl2] に networkingMode=mirrored と書き、Windows の PowerShell で wsl --shutdown を実行してから、WSL（Ubuntu）を開き直してください。ComfyUI は --listen 127.0.0.1 のままにします（--listen 0.0.0.0 にはしないでください。LAN の機器から届きます）";

/** Windows の側の ComfyUI を使えるか（D-57）。使えなければ、理由と直し方 */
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
  if (host.networkingMode.trim() !== "mirrored") {
    return [
      {
        message: `WSL の網の設定が ${host.networkingMode.trim()} です。このままでは、WSL の中の aicoop から、Windows の 127.0.0.1 で待ち受ける ComfyUI に届きません`,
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
  const exists = (path: string) => existsSync(path);
  return {
    isWsl: () => process.platform === "linux" && isWslHost(),
    networkingMode: wslNetworkingMode,
    toWslPath: (windowsPath) => {
      const out = runQuiet("wslpath", ["-u", windowsPath]);
      return out === null || !out.startsWith("/") ? null : out;
    },
    powershell: () => {
      const ps =
        which("powershell.exe") ?? (exists(WINDOWS_POWERSHELL) ? WINDOWS_POWERSHELL : null);
      return ps === null ? null : [ps];
    },
    taskkill: (pid, env) =>
      new Promise((resolve) => {
        const command =
          which("taskkill.exe") ?? (exists(WINDOWS_TASKKILL) ? WINDOWS_TASKKILL : null);
        if (command === null) {
          resolve(false);
          return;
        }
        try {
          const child = spawn(command, taskkillArgs(pid), {
            env,
            stdio: "ignore",
            shell: false,
            windowsHide: true,
          });
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve(false);
          }, 15_000);
          child.once("error", () => {
            clearTimeout(timer);
            resolve(false);
          });
          child.once("exit", (code) => {
            clearTimeout(timer);
            resolve(code === 0);
          });
        } catch {
          resolve(false);
        }
      }),
    exists,
  };
}
