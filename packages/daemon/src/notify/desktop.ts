/**
 * 5.8 の8の2：制御サーバーが出す OS の通知（D-32）。
 *
 * - WSL2：Windows の `powershell.exe` で WinRT のトースト（押したら承認アプリのホームを開く）
 * - macOS：`osascript` の `display notification`
 * - Linux：`notify-send`
 * - どれもなければ出さない
 *
 * コマンドはシェルを通さずに起動する（引数の配列）。PowerShell のスクリプトは決まった形で、
 * 文と URL は base64 にしてから埋め、`-EncodedCommand` で渡す（引用符でスクリプトの外に出られない）。
 * プロセスの起動は差し込む（テストで本物のプロセスを起こさない）。
 */
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { which } from "../setup/host.ts";

export interface DesktopMessage {
  /** 題（決まった文） */
  readonly title: string;
  /** 本文の行（決まった文と件数だけ。内容は入れない） */
  readonly lines: readonly string[];
  /** 押したときに開く URL（Windows のトーストだけ） */
  readonly url: string;
}

export type NotifierChoice =
  | { readonly kind: "windows" | "macos" | "notify-send"; readonly command: string }
  | { readonly kind: "none" };

export interface NotifierHost {
  readonly platform: NodeJS.Platform;
  /** WSL の中か（/proc/version に microsoft） */
  isWsl(): boolean;
  /** PATH から実行ファイルを探す（見つからなければ null） */
  which(command: string): string | null;
  /** ファイルがあるか */
  exists(path: string): boolean;
}

/** WSL から見た Windows PowerShell 5.1 の場所（PATH に Windows のフォルダがないとき） */
export const WINDOWS_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

export function selectNotifier(host: NotifierHost): NotifierChoice {
  if (host.platform === "darwin") {
    const osascript = host.which("osascript");
    return osascript === null ? { kind: "none" } : { kind: "macos", command: osascript };
  }
  if (host.platform !== "linux") return { kind: "none" };
  if (host.isWsl()) {
    const ps =
      host.which("powershell.exe") ?? (host.exists(WINDOWS_POWERSHELL) ? WINDOWS_POWERSHELL : null);
    if (ps !== null) return { kind: "windows", command: ps };
  }
  const notifySend = host.which("notify-send");
  return notifySend === null ? { kind: "none" } : { kind: "notify-send", command: notifySend };
}

/** トーストの送り主。Windows に登録済みの PowerShell の AppUserModelID（登録なしで出せる） */
const TOAST_APP_ID =
  "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** トーストを出す PowerShell のスクリプト。埋めるのは base64 の文字（A-Z a-z 0-9 + / =）だけ */
export function toastScript(message: DesktopMessage): string {
  const texts = [message.title, ...message.lines.slice(0, 2)];
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "function D([string]$s) { [Security.SecurityElement]::Escape([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s))) }",
    "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
    `$url = D '${b64(message.url)}'`,
    `$texts = @(${texts.map((t) => `(D '${b64(t)}')`).join(", ")})`,
    "$body = ($texts | ForEach-Object { '<text>' + $_ + '</text>' }) -join ''",
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$xml.LoadXml('<toast activationType=\"protocol\" launch=\"' + $url + '\"><visual><binding template=\"ToastGeneric\">' + $body + '</binding></visual></toast>')",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
    "$toast.Tag = 'aicoop'",
    "$toast.Group = 'aicoop'",
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${TOAST_APP_ID}').Show($toast)`,
  ].join("\n");
}

/** AppleScript は決まった文だけ。題と本文は argv で渡す */
const APPLESCRIPT = [
  "on run argv",
  "display notification (item 2 of argv) with title (item 1 of argv)",
  "end run",
];

export function notificationCommand(
  choice: NotifierChoice,
  message: DesktopMessage,
): { readonly command: string; readonly args: readonly string[] } | null {
  const body = message.lines.join("\n");
  switch (choice.kind) {
    case "none":
      return null;
    case "notify-send":
      return { command: choice.command, args: ["--app-name=AIcoop", "--", message.title, body] };
    case "macos":
      return {
        command: choice.command,
        args: [...APPLESCRIPT.flatMap((line) => ["-e", line]), message.title, body],
      };
    case "windows":
      return {
        command: choice.command,
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          Buffer.from(toastScript(message), "utf16le").toString("base64"),
        ],
      };
  }
}

/** コマンドを起動して、終了コード 0 で終わったら true */
export type NotifySpawn = (
  command: string,
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv },
) => Promise<boolean>;

/** WSL の init の interop のソケット（どのセッションが終わっても残る） */
const INIT_INTEROP = "/run/WSL/1_interop";

/**
 * WSL の中から Windows のプログラムを起こすための環境変数。daemon を起こした wsl.exe（ランチャー・
 * 自動起動）が終わると、引き継いだ `WSL_INTEROP` のソケットが消えて起動できなくなるので、
 * そのときは init のものに替える
 */
export function wslInteropEnv(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): NodeJS.ProcessEnv {
  const current = env.WSL_INTEROP;
  if (current !== undefined && current !== "" && exists(current)) return env;
  return exists(INIT_INTEROP) ? { ...env, WSL_INTEROP: INIT_INTEROP } : env;
}

export interface DesktopNotifier {
  readonly kind: NotifierChoice["kind"];
  /** 出せたら true。失敗しても投げない */
  notify(message: DesktopMessage): Promise<boolean>;
}

export function createDesktopNotifier(opts: {
  readonly choice: NotifierChoice;
  readonly spawn?: NotifySpawn;
  /** 起動するときの環境変数（既定は daemon のもの） */
  readonly env?: () => NodeJS.ProcessEnv;
}): DesktopNotifier {
  const spawn = opts.spawn ?? spawnNotifyCommand;
  return {
    kind: opts.choice.kind,
    async notify(message) {
      const cmd = notificationCommand(opts.choice, message);
      if (cmd === null) return false;
      try {
        return await spawn(
          cmd.command,
          cmd.args,
          opts.env === undefined ? {} : { env: opts.env() },
        );
      } catch {
        return false;
      }
    },
  };
}

/** 通知のコマンドを待つ長さの上限 */
const SPAWN_TIMEOUT_MS = 20_000;

/** 本物の起動。シェルを通さず、入出力はつながない。20秒で終わらなければ止める */
export const spawnNotifyCommand: NotifySpawn = (command, args, options = {}) =>
  new Promise((resolve) => {
    try {
      const child = nodeSpawn(command, [...args], {
        stdio: "ignore",
        shell: false,
        windowsHide: true,
        env: options.env ?? process.env,
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(false);
      }, SPAWN_TIMEOUT_MS);
      timer.unref();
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
  });

/** 通知を出さない（startDaemon の既定。テストで本物の通知を出さない） */
export const NO_DESKTOP_NOTIFIER: DesktopNotifier = {
  kind: "none",
  notify: async () => false,
};

/** WSL の中か（/proc/version に microsoft。NT-10） */
export function isWslHost(): boolean {
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

/** この PC の本物の通知（`aicoop daemon` が startDaemon に差し込む） */
export function defaultDesktopNotifier(): DesktopNotifier {
  const exists = (path: string) => existsSync(path);
  const choice = selectNotifier({
    platform: process.platform,
    isWsl: isWslHost,
    which: (command) => which(command),
    exists,
  });
  return createDesktopNotifier({
    choice,
    ...(choice.kind === "windows" && { env: () => wslInteropEnv(process.env, exists) }),
  });
}
