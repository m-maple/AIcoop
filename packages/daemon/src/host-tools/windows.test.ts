import { describe, expect, it } from "vitest";
import {
  parseWindowsPid,
  powershellArgs,
  taskkillArgs,
  windowsCommandLine,
  windowsHostProblems,
  windowsLaunchScript,
  windowsToolEnv,
} from "./windows.ts";

/** スクリプトに base64 で埋めた値を取り出す（`D '...'`） */
function embedded(script: string): string[] {
  return [...script.matchAll(/D '([A-Za-z0-9+/=]*)'/g)].map((m) =>
    Buffer.from(m[1] as string, "base64").toString("utf8"),
  );
}

describe("D-58：Windows の側の ComfyUI を起こすコマンド", () => {
  it.each([
    [["main.py", "--listen", "127.0.0.1"], "main.py --listen 127.0.0.1"],
    [["C:\\Program Files\\x.py"], '"C:\\Program Files\\x.py"'],
    [[""], '""'],
    [['say "hi"'], '"say \\"hi\\""'],
    [["C:\\dir with space\\"], '"C:\\dir with space\\\\"'],
    [["a\\\\b"], "a\\\\b"],
    [['a\\"b'], '"a\\\\\\"b"'],
  ])("引数は Windows の C ランタイムの規則で引用して1行にする：%j", (args, line) => {
    expect(windowsCommandLine(args)).toBe(line);
  });

  it("値は base64 にしてスクリプトに埋める（引用符・$ を含んでも、PowerShell の文として読まれない）", () => {
    const script = windowsLaunchScript({
      exe: "C:\\ComfyUI\\python.exe",
      args: ["main.py", "--prompt", "'; Remove-Item C:\\ -Recurse; '$(whoami)"],
      cwd: "C:\\ComfyUI",
    });
    expect(script).not.toContain("Remove-Item");
    expect(script).not.toContain("whoami");
    const values = embedded(script);
    expect(values).toContain("C:\\ComfyUI\\python.exe");
    expect(values).toContain("C:\\ComfyUI");
    expect(values).toContain(
      windowsCommandLine(["main.py", "--prompt", "'; Remove-Item C:\\ -Recurse; '$(whoami)"]),
    );
  });

  it("D-58：PowerShell は自分の PID を先に出してから、シェルを通さず（UseShellExecute=false）窓なしで起こし、終了コードを返す", () => {
    const script = windowsLaunchScript({ exe: "C:\\a.exe", args: [], cwd: "C:\\" });
    const pid = script.indexOf("AICOOP_WINPID=");
    const start = script.indexOf("Process]::Start(");
    expect(pid).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(pid);
    expect(script).toContain("$psi.UseShellExecute = $false");
    expect(script).toContain("$psi.CreateNoWindow = $true");
    expect(script).toContain("exit $p.ExitCode");
  });

  it("D-59：Windows の側の環境変数からも、HT-6 と同じ名前のものを除く", () => {
    const script = windowsLaunchScript({ exe: "C:\\a.exe", args: [], cwd: "C:\\" });
    expect(script).toContain("$psi.EnvironmentVariables.Remove(");
    const pattern = embedded(script).find((v) => v.startsWith("^(?:"));
    expect(pattern).toBeDefined();
    const re = new RegExp(pattern as string, "i");
    for (const name of ["ANTHROPIC_API_KEY", "GH_TOKEN", "my_password", "OPENAI_API_KEY"]) {
      expect(re.test(name), name).toBe(true);
    }
    for (const name of ["CUDA_VISIBLE_DEVICES", "PATH", "USERPROFILE"]) {
      expect(re.test(name), name).toBe(false);
    }
  });

  it("powershell.exe はプロファイルを読まず、対話せず、-EncodedCommand（UTF-16LE の base64）で渡す", () => {
    const args = powershellArgs("Write-Output 'x'");
    expect(args.slice(0, -1)).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
    ]);
    expect(Buffer.from(args.at(-1) as string, "base64").toString("utf16le")).toBe(
      "Write-Output 'x'",
    );
  });

  it("止めるときは Windows の PID で、プロセスの木ごと強制で止める", () => {
    expect(taskkillArgs(1234)).toEqual(["/PID", "1234", "/T", "/F"]);
  });

  it.each([
    ["AICOOP_WINPID=4321", 4321],
    ["AICOOP_WINPID=4321\r", 4321],
  ])("PowerShell の1行目から PID を読む：%j", (line, pid) => {
    expect(parseWindowsPid(line)).toBe(pid);
  });

  it.each([
    "",
    "AICOOP_WINPID=",
    "AICOOP_WINPID=0",
    "AICOOP_WINPID=-1",
    "AICOOP_WINPID=12a",
    "AICOOP_WINPID=99999999999",
    " AICOOP_WINPID=12",
    "AICOOP_WINPID=12 13",
    "hello",
  ])("拒否：形の違う1行目は PID にしない：%j", (line) => {
    expect(parseWindowsPid(line)).toBeNull();
  });
});

describe("D-59：Windows の側の ComfyUI に渡す環境変数（WSL の側）", () => {
  const exists = (p: string) => p === "/run/WSL/1_interop";

  it("拒否：HT-6 の資格になりうるものを除き、WSLENV を消す（Linux の変数を Windows に渡さない）", () => {
    const env = windowsToolEnv(
      {
        PATH: "/usr/bin",
        WSLENV: "GH_TOKEN/u:ANTHROPIC_API_KEY:MY_PASSWORD/p",
        GH_TOKEN: "ghp_SECRET",
        ANTHROPIC_API_KEY: "sk-SECRET",
        MY_PASSWORD: "SECRET",
        WSL_INTEROP: "/run/WSL/1_interop",
      },
      exists,
    );
    expect(env).toEqual({ PATH: "/usr/bin", WSL_INTEROP: "/run/WSL/1_interop" });
    expect(JSON.stringify(env)).not.toContain("SECRET");
  });

  it("拒否：小文字の wslenv も消す", () => {
    expect(windowsToolEnv({ wslenv: "X", WslEnv: "Y", PATH: "/bin" }, exists)).not.toHaveProperty(
      "wslenv",
    );
    expect(Object.keys(windowsToolEnv({ wslenv: "X", WslEnv: "Y" }, exists))).not.toContain(
      "WslEnv",
    );
  });

  it("NT-12：引き継いだ WSL_INTEROP のソケットがなければ、init のものを使う", () => {
    expect(windowsToolEnv({ WSL_INTEROP: "/run/WSL/99_interop" }, exists).WSL_INTEROP).toBe(
      "/run/WSL/1_interop",
    );
  });
});

describe("D-57：Windows の側の ComfyUI の前提（WSL2 の中・網が mirrored）", () => {
  it("WSL2 の中で、網が mirrored なら問題なし", () => {
    expect(windowsHostProblems({ isWsl: true, networkingMode: "mirrored" })).toEqual([]);
  });

  it("拒否：WSL の網が nat なら、mirrored にする直し方を出す（--listen 0.0.0.0 は案内しない）", () => {
    const [problem, ...rest] = windowsHostProblems({ isWsl: true, networkingMode: "nat" });
    expect(rest).toEqual([]);
    expect(problem?.message).toContain("nat");
    expect(problem?.hint).toContain("networkingMode=mirrored");
    expect(problem?.hint).toContain(".wslconfig");
    expect(problem?.hint).toContain("wsl --shutdown");
    expect(`${problem?.message}${problem?.hint}`).not.toMatch(/--listen 0\.0\.0\.0(?!.*しない)/);
  });

  it("拒否：網の設定を確かめられなければ、使えないとする", () => {
    expect(windowsHostProblems({ isWsl: true, networkingMode: null })).toHaveLength(1);
  });

  it("拒否：WSL2 の中でなければ使えない", () => {
    const problems = windowsHostProblems({ isWsl: false, networkingMode: "mirrored" });
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("WSL2");
  });
});
