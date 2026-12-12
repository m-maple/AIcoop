import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WINDOWS_SCRIPTS = join(import.meta.dirname, "..", "..", "..", "scripts", "windows");

describe("5.14 の1：Windows のスクリプト（scripts/windows/*.ps1）", () => {
  it.each(readdirSync(WINDOWS_SCRIPTS).filter((f) => f.endsWith(".ps1")))(
    "%s は UTF-8 の BOM で始まる（Windows PowerShell 5.1 は BOM がないと日本語を Shift_JIS として読み、壊れる）",
    (file) => {
      const head = readFileSync(join(WINDOWS_SCRIPTS, file)).subarray(0, 3);
      expect([...head]).toEqual([0xef, 0xbb, 0xbf]);
    },
  );

  const script = (file: string) => readFileSync(join(WINDOWS_SCRIPTS, file), "utf8");

  it("D-400 の2：自動起動のタスクは、aicoop start --autostart のあとに aicoop keepalive を窓なしで動かし、時間の上限を付けない", () => {
    const install = script("install.ps1");
    expect(install).toMatch(/\$startArgs = @\("--headless", \$Wsl, .*"start", "--autostart"\)/);
    expect(install).toMatch(/\$keepArgs = @\("--headless", \$Wsl, .*"-e", "aicoop", "keepalive"\)/);
    // 2つの操作を、起動 → 開いたままにする の順に登録する
    expect(install.indexOf("$startArgs | ForEach-Object")).toBeLessThan(
      install.indexOf("$keepArgs | ForEach-Object"),
    );
    expect(install).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
    expect(install).not.toContain("New-TimeSpan -Minutes 5");
    expect(install).toContain("-MultipleInstances IgnoreNew");
  });

  it("D-400 の3：ランチャーは、開き終わったら aicoop keepalive を conhost.exe --headless で隠して起こし、待たない", () => {
    const launcher = script("aicoop-launcher.ps1");
    expect(launcher).toContain('$keepArgs = @("--headless", $wsl, "--cd", "~")');
    expect(launcher).toContain('$keepArgs += @("-e", $Command, "keepalive")');
    expect(launcher).toMatch(
      /Start-Process -FilePath \$conhost .*\n\s+-WorkingDirectory \$env:SystemRoot -WindowStyle Hidden\n/,
    );
    // 待たない（-Wait を付けない）
    expect(launcher).not.toMatch(/Start-Process -FilePath \$conhost[^\n]*-Wait/);
  });

  it.each(readdirSync(WINDOWS_SCRIPTS).filter((f) => f.endsWith(".ps1")))(
    "拒否：D-400 の6：%s は wsl --shutdown を使わず、.wslconfig に触らない",
    (file) => {
      const text = script(file);
      expect(text).not.toMatch(/--shutdown/);
      expect(text).not.toMatch(/\.wslconfig/);
    },
  );
});

/**
 * scripts/windows/distro.ps1（install.ps1 が読み込む）を PowerShell 7 で動かして確かめる。
 * CI の ubuntu・macOS には pwsh が入っている。無い環境では飛ばす。
 */
const DISTRO_PS1 = join(import.meta.dirname, "..", "..", "..", "scripts", "windows", "distro.ps1");
const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

function ps(code: string): Record<string, unknown> {
  const out = execFileSync(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `. '${DISTRO_PS1}'; try { ${code} | ConvertTo-Json -Depth 3 -Compress } catch { @{ error = $_.Exception.Message } | ConvertTo-Json -Compress }`,
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(out) as Record<string, unknown>;
}

const select = (requested: string, def: string, names: readonly string[]) =>
  ps(
    `Select-AicoopDistro -Requested '${requested}' -Default '${def}' -Names @(${names.map((n) => `'${n}'`).join(",")})`,
  );

describe.skipIf(!hasPwsh)(
  "5.14 の1：install.ps1 が使う WSL のディストリを選ぶ（scripts/windows/distro.ps1）",
  () => {
    it("wsl -l -v の出力から、名前の一覧と既定を読む（1行目の見出しは飛ばし、UTF-16 の NUL は除く）", () => {
      const text = [
        "  NAME              STATE           VERSION",
        "* docker-desktop    Stopped         2",
        "  Ubuntu            Running         2",
        "",
      ].join("\r\n");
      expect(ps(`ConvertFrom-WslList '${text}'`)).toEqual({
        Names: ["docker-desktop", "Ubuntu"],
        Default: "docker-desktop",
      });
      // WSL_UTF8 の効かない古い wsl.exe は UTF-16 で出すので、1文字ごとに NUL が入る
      // PowerShell の文字列の中では、NUL を `0 と書く
      const utf16ish = [...text].map((c) => (c === "\r" || c === "\n" ? c : `${c}\`0`)).join("");
      expect(ps(`ConvertFrom-WslList "${utf16ish}"`)).toMatchObject({
        Default: "docker-desktop",
      });
    });

    it("既定が docker-desktop で、ほかに Linux が1つだけなら、それを使い、そう知らせる", () => {
      const picked = select("", "docker-desktop", ["docker-desktop", "Ubuntu"]);
      expect(picked.Distro).toBe("Ubuntu");
      expect(picked.Note).toContain("docker-desktop");
    });

    it("既定がふつうの Linux なら、既定のまま（-d を付けない）", () => {
      expect(select("", "Ubuntu", ["Ubuntu", "docker-desktop"])).toEqual({ Distro: "", Note: "" });
    });

    it("-Distro を指定すれば、それを使う", () => {
      expect(select("Debian", "docker-desktop", ["docker-desktop", "Ubuntu", "Debian"])).toEqual({
        Distro: "Debian",
        Note: "",
      });
    });

    it("拒否側：docker-desktop しかなければ、wsl --install -d Ubuntu を案内して止める", () => {
      const r = select("", "docker-desktop", ["docker-desktop", "docker-desktop-data"]);
      expect(String(r.error)).toContain("wsl --install -d Ubuntu");
    });

    it("拒否側：docker-desktop のほかに2つ以上あれば、勝手に選ばず -Distro を指定してもらう", () => {
      const r = select("", "docker-desktop", ["docker-desktop", "Ubuntu", "Debian"]);
      expect(String(r.error)).toContain("-Distro");
      expect(String(r.error)).toContain("Ubuntu");
    });
  },
);
