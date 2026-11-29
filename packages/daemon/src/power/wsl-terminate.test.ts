import { describe, expect, it } from "vitest";
import {
  createDistroTerminator,
  type DetachedSpawn,
  selectDistroTerminator,
  terminateCommand,
  WINDOWS_WSL,
  type WslHost,
} from "./wsl-terminate.ts";

function host(over: Partial<WslHost> = {}): WslHost {
  return {
    platform: "linux",
    isWsl: () => true,
    env: { WSL_DISTRO_NAME: "Ubuntu" },
    which: (c) => (c === "wsl.exe" ? "/mnt/c/WINDOWS/system32/wsl.exe" : null),
    exists: () => false,
    ...over,
  };
}

describe("D-75：WSL のディストリを止めるかの選び方", () => {
  it("WSL2 の中なら、PATH の wsl.exe で WSL_DISTRO_NAME のディストリを止める", () => {
    expect(selectDistroTerminator(host())).toEqual({
      kind: "wsl",
      command: "/mnt/c/WINDOWS/system32/wsl.exe",
      distro: "Ubuntu",
    });
  });

  it("PATH に wsl.exe がなければ、/mnt/c/Windows/System32/wsl.exe を使う（NT-12 の自動起動は PATH がないことがある）", () => {
    const choice = selectDistroTerminator(
      host({ which: () => null, exists: (p) => p === WINDOWS_WSL }),
    );
    expect(choice).toEqual({ kind: "wsl", command: WINDOWS_WSL, distro: "Ubuntu" });
  });

  it("拒否：wsl.exe が見つからなければ止めない（WSL であることは知らせる）", () => {
    expect(selectDistroTerminator(host({ which: () => null }))).toEqual({
      kind: "none",
      wsl: true,
    });
  });

  it("拒否：WSL でない Linux・macOS・Windows では止めない", () => {
    expect(selectDistroTerminator(host({ isWsl: () => false }))).toEqual({
      kind: "none",
      wsl: false,
    });
    for (const platform of ["darwin", "win32"] as const) {
      expect(selectDistroTerminator(host({ platform }))).toEqual({ kind: "none", wsl: false });
    }
  });

  it("拒否：WSL_DISTRO_NAME がない・形が違う（引数・オプションに見えるもの、空白、長すぎる）なら止めない", () => {
    for (const name of [
      undefined,
      "",
      "--shutdown",
      "-t",
      "Ubuntu --shutdown",
      "Ub untu",
      "Ubuntu\n",
      "../x",
      "a/b",
      "ディストリ",
      "x".repeat(65),
    ]) {
      const env = name === undefined ? {} : { WSL_DISTRO_NAME: name };
      expect(selectDistroTerminator(host({ env })), String(name)).toEqual({
        kind: "none",
        wsl: true,
      });
    }
  });

  it("よくある名前（Ubuntu-24.04・Debian・my_distro）は受ける", () => {
    for (const name of ["Ubuntu-24.04", "Debian", "my_distro", "x".repeat(64)]) {
      const choice = selectDistroTerminator(host({ env: { WSL_DISTRO_NAME: name } }));
      expect(choice, name).toMatchObject({ kind: "wsl", distro: name });
    }
  });
});

describe("D-75：止めるコマンド", () => {
  it("wsl.exe --terminate <ディストリ> だけ（--shutdown は使わない）", () => {
    const cmd = terminateCommand({ kind: "wsl", command: "/w/wsl.exe", distro: "Ubuntu" });
    expect(cmd).toEqual({ command: "/w/wsl.exe", args: ["--terminate", "Ubuntu"] });
    expect(cmd?.args).not.toContain("--shutdown");
    expect(terminateCommand({ kind: "none", wsl: true })).toBeNull();
  });

  it("切り離して起こす。WSL_INTEROP がなければ init のものに替える（NT-12）", () => {
    const calls: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const spawn: DetachedSpawn = (command, args, env) => {
      calls.push({ command, args, env });
    };
    const t = createDistroTerminator({
      choice: { kind: "wsl", command: "/w/wsl.exe", distro: "Ubuntu" },
      spawn,
      env: () => ({ WSL_INTEROP: "/run/WSL/99_interop" }),
      exists: (p) => p === "/run/WSL/1_interop",
    });
    expect(t).toMatchObject({ wsl: true, distro: "Ubuntu" });
    expect(t.terminate()).toBe(true);
    expect(calls).toEqual([
      {
        command: "/w/wsl.exe",
        args: ["--terminate", "Ubuntu"],
        env: { WSL_INTEROP: "/run/WSL/1_interop" },
      },
    ]);
  });

  it("起こせなくても投げない（false）。止めない選択なら何も起こさない", () => {
    const failing = createDistroTerminator({
      choice: { kind: "wsl", command: "/w/wsl.exe", distro: "Ubuntu" },
      spawn: () => {
        throw new Error("ENOENT");
      },
    });
    expect(failing.terminate()).toBe(false);
    let called = false;
    const none = createDistroTerminator({
      choice: { kind: "none", wsl: false },
      spawn: () => {
        called = true;
      },
    });
    expect(none).toMatchObject({ wsl: false, distro: null });
    expect(none.terminate()).toBe(false);
    expect(called).toBe(false);
  });
});
