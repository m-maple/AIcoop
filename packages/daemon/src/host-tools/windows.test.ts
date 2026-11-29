import { describe, expect, it } from "vitest";
import { windowsHostProblems } from "./windows.ts";

describe("D-57：Windows の側の ComfyUI の前提（WSL2 の中・網が mirrored）", () => {
  it("WSL2 の中で、網が mirrored なら問題なし", () => {
    expect(windowsHostProblems({ isWsl: true, networkingMode: "mirrored" })).toEqual([]);
    expect(windowsHostProblems({ isWsl: true, networkingMode: "mirrored\n" })).toEqual([]);
  });

  it("拒否：WSL の網が nat なら、mirrored にする直し方を出す（--listen 0.0.0.0 にしないことも書く）", () => {
    const [problem, ...rest] = windowsHostProblems({ isWsl: true, networkingMode: "nat" });
    expect(rest).toEqual([]);
    expect(problem?.message).toContain("nat");
    expect(problem?.hint).toContain("networkingMode=mirrored");
    expect(problem?.hint).toContain(".wslconfig");
    expect(problem?.hint).toContain("wsl --shutdown");
    expect(problem?.hint).toContain("--listen 0.0.0.0 にはしないでください");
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
