import { describe, expect, it } from "vitest";
import {
  createDesktopNotifier,
  type DesktopMessage,
  type NotifierHost,
  notificationCommand,
  selectNotifier,
  WINDOWS_POWERSHELL,
  wslInteropEnv,
} from "./desktop.ts";

const MESSAGE: DesktopMessage = {
  title: "AIcoop",
  lines: ["あなたの判断待ちが 2 件あります", "うまく終わらなかったタスクが 1 件あります"],
  url: "http://localhost:7070/app/#/home",
};

function host(over: Partial<NotifierHost> = {}): NotifierHost {
  return {
    platform: "linux",
    isWsl: () => false,
    which: () => null,
    exists: () => false,
    ...over,
  };
}

/** -EncodedCommand の引数（UTF-16LE の base64）を、PowerShell のスクリプトに戻す */
function decodeEncodedCommand(args: readonly string[]): string {
  const i = args.indexOf("-EncodedCommand");
  expect(i).toBeGreaterThanOrEqual(0);
  return Buffer.from(args[i + 1] ?? "", "base64").toString("utf16le");
}

describe("5.8 の8の2：通知の出し方を選ぶ", () => {
  it("WSL では Windows の powershell.exe（PATH になければ決まった場所）", () => {
    expect(
      selectNotifier(
        host({ isWsl: () => true, which: (c) => (c === "powershell.exe" ? "/mnt/c/x" : null) }),
      ),
    ).toEqual({ kind: "windows", command: "/mnt/c/x" });
    expect(
      selectNotifier(host({ isWsl: () => true, exists: (p) => p === WINDOWS_POWERSHELL })),
    ).toEqual({ kind: "windows", command: WINDOWS_POWERSHELL });
  });

  it("WSL で powershell.exe が見つからなければ、notify-send があってもそれも試し、なければ出さない", () => {
    expect(selectNotifier(host({ isWsl: () => true }))).toEqual({ kind: "none" });
    expect(
      selectNotifier(
        host({
          isWsl: () => true,
          which: (c) => (c === "notify-send" ? "/usr/bin/notify-send" : null),
        }),
      ),
    ).toEqual({ kind: "notify-send", command: "/usr/bin/notify-send" });
  });

  it("macOS は osascript、Linux は notify-send。どちらもなければ出さない", () => {
    expect(
      selectNotifier(
        host({
          platform: "darwin",
          which: (c) => (c === "osascript" ? "/usr/bin/osascript" : null),
        }),
      ),
    ).toEqual({ kind: "macos", command: "/usr/bin/osascript" });
    expect(selectNotifier(host({ platform: "darwin" }))).toEqual({ kind: "none" });
    expect(
      selectNotifier(host({ which: (c) => (c === "notify-send" ? "/usr/bin/notify-send" : null) })),
    ).toEqual({ kind: "notify-send", command: "/usr/bin/notify-send" });
    expect(selectNotifier(host())).toEqual({ kind: "none" });
  });

  it("Windows で直接動かしたときと、知らない OS では出さない（拒否側）", () => {
    expect(selectNotifier(host({ platform: "win32", which: () => "C:/x.exe" }))).toEqual({
      kind: "none",
    });
    expect(selectNotifier(host({ platform: "freebsd", which: () => "/x" }))).toEqual({
      kind: "none",
    });
  });
});

describe("5.8 の8の2：通知のコマンド（シェルを通さない）", () => {
  it("notify-send：文は引数のまま、-- のあとに渡す", () => {
    expect(
      notificationCommand({ kind: "notify-send", command: "/usr/bin/notify-send" }, MESSAGE),
    ).toEqual({
      command: "/usr/bin/notify-send",
      args: ["--app-name=AIcoop", "--", "AIcoop", MESSAGE.lines.join("\n")],
    });
  });

  it("macOS：AppleScript は決まった文だけで、題と本文は argv で渡す（スクリプトに埋めない）", () => {
    const cmd = notificationCommand({ kind: "macos", command: "/usr/bin/osascript" }, MESSAGE);
    expect(cmd?.command).toBe("/usr/bin/osascript");
    const args = cmd?.args ?? [];
    expect(args.slice(-2)).toEqual(["AIcoop", MESSAGE.lines.join("\n")]);
    const script = args.slice(0, -2).join("\n");
    expect(script).not.toContain("判断待ち");
    expect(script).toContain("item 1 of argv");
  });

  it("Windows：トーストのスクリプトは -EncodedCommand で渡し、文と URL は base64 にしてから埋める", () => {
    const cmd = notificationCommand({ kind: "windows", command: "powershell.exe" }, MESSAGE);
    expect(cmd?.command).toBe("powershell.exe");
    expect(cmd?.args.slice(0, 4)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
    ]);
    const script = decodeEncodedCommand(cmd?.args ?? []);
    // 生の文は入らない（base64 で入る）
    expect(script).not.toContain("判断待ち");
    expect(script).not.toContain("localhost");
    expect(script).toContain(Buffer.from(MESSAGE.lines[0] ?? "", "utf8").toString("base64"));
    expect(script).toContain(Buffer.from(MESSAGE.url, "utf8").toString("base64"));
    expect(script).toContain("ToastNotificationManager");
    expect(script).toContain('activationType="protocol"');
  });

  it("Windows：引用符や <> を含む文でも、スクリプトの外に出ない（base64 の文字だけになる）", () => {
    const evil: DesktopMessage = {
      title: "a'; Remove-Item C:\\ -Recurse; '",
      lines: ['"><x/>$(calc)'],
      url: "http://localhost:7070/app/#/home",
    };
    const script = decodeEncodedCommand(
      notificationCommand({ kind: "windows", command: "powershell.exe" }, evil)?.args ?? [],
    );
    expect(script).not.toContain("Remove-Item");
    expect(script).not.toContain("$(calc)");
    expect(script).toContain("SecurityElement]::Escape");
  });

  it("出し方がなければ、コマンドもない", () => {
    expect(notificationCommand({ kind: "none" }, MESSAGE)).toBeNull();
  });
});

describe("5.8 の8の2：通知を出す（プロセスの起動は差し込む）", () => {
  it("選んだコマンドを1回起動し、終了コード 0 なら成功", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const notifier = createDesktopNotifier({
      choice: { kind: "notify-send", command: "/usr/bin/notify-send" },
      spawn: async (command, args) => {
        calls.push({ command, args });
        return true;
      },
    });
    expect(notifier.kind).toBe("notify-send");
    expect(await notifier.notify(MESSAGE)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("/usr/bin/notify-send");
  });

  it("出し方がなければ何も起動せず false", async () => {
    let called = 0;
    const notifier = createDesktopNotifier({
      choice: { kind: "none" },
      spawn: async () => {
        called++;
        return true;
      },
    });
    expect(await notifier.notify(MESSAGE)).toBe(false);
    expect(called).toBe(0);
  });

  it("起動が失敗・例外でも投げずに false", async () => {
    const notifier = createDesktopNotifier({
      choice: { kind: "macos", command: "/usr/bin/osascript" },
      spawn: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(await notifier.notify(MESSAGE)).toBe(false);
  });
});

describe("5.8 の8の2：WSL の裏で動く制御サーバーから Windows を呼ぶ", () => {
  it("起こした wsl.exe が終わって WSL_INTEROP のソケットがなければ、init のもの（/run/WSL/1_interop）を使う", () => {
    expect(
      wslInteropEnv(
        { PATH: "/bin", WSL_INTEROP: "/run/WSL/9_interop" },
        (p) => p === "/run/WSL/1_interop",
      ),
    ).toEqual({ PATH: "/bin", WSL_INTEROP: "/run/WSL/1_interop" });
    expect(wslInteropEnv({ PATH: "/bin" }, (p) => p === "/run/WSL/1_interop")).toEqual({
      PATH: "/bin",
      WSL_INTEROP: "/run/WSL/1_interop",
    });
  });

  it("いまのソケットがあれば変えない。どちらもなければそのまま", () => {
    const env = { WSL_INTEROP: "/run/WSL/427_interop" };
    expect(wslInteropEnv(env, () => true)).toEqual(env);
    expect(wslInteropEnv({ PATH: "/bin" }, () => false)).toEqual({ PATH: "/bin" });
  });

  it("Windows のトーストは、その環境変数で起動する", async () => {
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    const notifier = createDesktopNotifier({
      choice: { kind: "windows", command: "powershell.exe" },
      env: () => ({ WSL_INTEROP: "/run/WSL/1_interop" }),
      spawn: async (_c, _a, o) => {
        seen.push(o?.env);
        return true;
      },
    });
    await notifier.notify(MESSAGE);
    expect(seen).toEqual([{ WSL_INTEROP: "/run/WSL/1_interop" }]);
  });
});
