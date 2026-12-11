import { formatPackagesMissing, PACKAGES_MISSING_PREFIX } from "@aicoop/box-gondolin";
import { type ImageBuildView, MAX_IMAGE_BUILD_LINES } from "@aicoop/shared/api";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { ApprovalFailure } from "../approvals/errors.ts";
import { createImageBuilds, type ImageBuildOutcome, type ImageBuildRunner } from "./image-build.ts";

interface Controlled {
  readonly runner: ImageBuildRunner;
  readonly calls: Array<{ home: string; group?: string; claudeVersion?: string }>;
  line(text: string): void;
  finish(code: number | null): void;
  aborted(): boolean;
}

function controlled(): Controlled {
  let onLine: (line: string) => void = () => {};
  let resolve: (v: { exitCode: number | null }) => void = () => {};
  let signal: AbortSignal | undefined;
  const calls: Controlled["calls"] = [];
  return {
    calls,
    runner: (input) => {
      calls.push({
        home: input.home,
        ...(input.group !== undefined && { group: input.group }),
        ...(input.claudeVersion !== undefined && { claudeVersion: input.claudeVersion }),
      });
      onLine = input.onLine;
      signal = input.signal;
      return new Promise((r) => {
        resolve = r;
        input.signal.addEventListener("abort", () => r({ exitCode: null }));
      });
    },
    line: (text) => onLine(text),
    finish: (code) => resolve({ exitCode: code }),
    aborted: () => signal?.aborted === true,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function make(
  runner: ImageBuildRunner | undefined,
  platform: NodeJS.Platform = "linux",
  onFinished?: (view: ImageBuildView) => void,
  extra: Partial<Parameters<typeof createImageBuilds>[0]> = {},
) {
  return createImageBuilds({
    ...extra,
    home: "/home/a/.aicoop",
    platform,
    ...(runner !== undefined && { runner }),
    ...(onFinished !== undefined && { onFinished }),
    groups: () => [
      { id: "dev", box: "vm", packages: ["nodejs"] },
      { id: "plain", box: "vm", packages: [] },
      { id: "design", box: "srt", packages: [] },
    ],
    now: () => new Date("2026-11-29T00:00:00Z"),
    logger: pino({ level: "silent" }),
  });
}

function failureOf(fn: () => unknown): ApprovalFailure {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApprovalFailure) return e;
    throw e;
  }
  throw new Error("失敗しませんでした");
}

describe("5.14 の3の4：箱のイメージを作る（aicoop image build と同じこと）", () => {
  it("作り始めて、段階とログの行を返し、終わったら済み", async () => {
    const c = controlled();
    const builds = make(c.runner);
    const started = builds.start();
    expect(started.state).toBe("running");
    expect(c.calls).toEqual([{ home: "/home/a/.aicoop" }]);
    c.line("\x1b[1m[1/2] ベースのイメージを作っています…\x1b[22m\x1b[2m 数分かかります\x1b[22m");
    c.line("Building guest assets for x86_64 (alpine)");
    c.line("[2/2] 部署 dev のイメージを作っています（足すパッケージ：nodejs・npm）…");
    const running = builds.current();
    expect(running?.stage).toEqual({
      index: 2,
      total: 2,
      label: "部署 dev のイメージを作っています（足すパッケージ：nodejs・npm）",
    });
    expect(running?.lines).toContain("Building guest assets for x86_64 (alpine)");
    expect(running?.lines.join("\n")).not.toContain("\x1b");
    c.finish(0);
    await flush();
    expect(builds.current()).toMatchObject({ state: "succeeded" });
    expect(builds.current()?.finished_at).not.toBeNull();
  });

  it("二重には起こさない（作っているあいだは 409）。終わったら、また作れる", async () => {
    const c = controlled();
    const builds = make(c.runner);
    builds.start();
    const e = failureOf(() => builds.start());
    expect(e.status).toBe(409);
    expect(e.code).toBe("invalid_state");
    expect(c.calls).toHaveLength(1);
    c.finish(1);
    await flush();
    expect(builds.current()).toMatchObject({ state: "failed" });
    expect(builds.current()?.message).toContain("終了コード 1");
    builds.start();
    expect(c.calls).toHaveLength(2);
  });

  it("ログは上限の行数まで（古いものから捨てる）。長い行は切る", async () => {
    const c = controlled();
    const builds = make(c.runner);
    builds.start();
    for (let i = 0; i < MAX_IMAGE_BUILD_LINES + 50; i++) c.line(`line ${i}`);
    c.line("x".repeat(2000));
    const lines = builds.current()?.lines ?? [];
    expect(lines).toHaveLength(MAX_IMAGE_BUILD_LINES);
    expect(lines[0]).toBe("line 51");
    expect((lines.at(-1) ?? "").length).toBeLessThanOrEqual(501);
  });

  it("Windows では作れない（起こさない）", () => {
    const c = controlled();
    const e = failureOf(() => make(c.runner, "win32").start());
    expect(e.code).toBe("unavailable");
    expect(e.message).toContain("WSL2");
    expect(c.calls).toHaveLength(0);
  });

  it("イメージを作る部品が差し込まれていなければ作れない", () => {
    expect(failureOf(() => make(undefined).start()).code).toBe("unavailable");
  });

  it("止めるときは、作っているものを止める", async () => {
    const c = controlled();
    const builds = make(c.runner);
    builds.start();
    await builds.stop();
    expect(c.aborted()).toBe(true);
    expect(builds.current()?.state).toBe("failed");
  });

  it("D-350 の1：進み具合に、自動で始めたか（auto）を出す。手で始めたものは false", async () => {
    const c = controlled();
    const builds = make(c.runner);
    expect(builds.start()).toMatchObject({ auto: false });
    c.finish(0);
    await flush();
    expect(builds.start({ group: "dev" }, { auto: true })).toMatchObject({
      auto: true,
      group: "dev",
    });
  });

  it("D-346 の3：作り終えたら（済みでも失敗でも）、onFinished に終わった進み具合を1回渡す", async () => {
    const c = controlled();
    const seen: ImageBuildView[] = [];
    const builds = make(c.runner, "linux", (v) => seen.push(v));
    builds.start({ group: "dev" }, { auto: true });
    expect(seen).toHaveLength(0);
    c.finish(1);
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ state: "failed", group: "dev", auto: true });
    builds.start();
    c.finish(0);
    await flush();
    expect(seen.map((v) => v.state)).toEqual(["failed", "succeeded"]);
  });

  it("D-349 の1：作り始めたら onStarted に進み具合を渡す（作り始めの対象を覚えるため）", () => {
    const c = controlled();
    const started: ImageBuildView[] = [];
    const builds = make(c.runner, "linux", undefined, { onStarted: (v) => started.push(v) });
    const view = builds.start({ group: "dev" });
    expect(started).toEqual([view]);
  });

  it("D-346 の3 拒否：ほかのプロセスが images/.build.lock を持っていれば、作らずに 409（その pid を出す）", () => {
    const c = controlled();
    const builds = make(c.runner, "linux", undefined, {
      lockHolder: () => ({ pid: 4242, group: null, startedAt: null }),
    });
    const e = failureOf(() => builds.start());
    expect(e.status).toBe(409);
    expect(e.message).toContain("4242");
    expect(c.calls).toEqual([]);
    expect(builds.current()).toBeNull();
  });

  it("D-349 の1：上限の時間を過ぎたら、子を止めて作れなかったものとする（onFinished は1回）", async () => {
    const c = controlled();
    const seen: ImageBuildView[] = [];
    const builds = make(c.runner, "linux", (v) => seen.push(v), { timeoutMs: 20 });
    builds.start();
    await new Promise((r) => setTimeout(r, 60));
    expect(c.aborted()).toBe(true);
    expect(builds.current()).toMatchObject({ state: "failed" });
    expect(builds.current()?.message).toContain("終わらなかったので、止めました");
    await flush();
    expect(seen).toHaveLength(1);
    // 時間切れのあとは、また作れる
    builds.start();
    expect(builds.current()?.state).toBe("running");
  });

  it("まだ作っていなければ null", () => {
    expect(make(controlled().runner).current()).toBeNull();
  });
});

describe("5.16 の7・D-150：部署と Claude Code の版を選んで作る", () => {
  it("packages のある vm の部署と版を、そのまま作る部品に渡し、進み具合に出す", () => {
    const c = controlled();
    const builds = make(c.runner);
    const started = builds.start({ group: "dev", claude_version: "2.1.3" });
    expect(c.calls).toEqual([{ home: "/home/a/.aicoop", group: "dev", claudeVersion: "2.1.3" }]);
    expect(started).toMatchObject({ group: "dev", claude_version: "2.1.3" });
  });

  it("本文が空・{}・latest なら、ベースとすべての部署を最新で作る", () => {
    for (const body of [undefined, {}, { claude_version: "latest" }]) {
      const c = controlled();
      const started = make(c.runner).start(body);
      expect(c.calls).toEqual([{ home: "/home/a/.aicoop" }]);
      expect(started).toMatchObject({ group: null, claude_version: null });
    }
  });

  it.each([
    [{ group: "plain" }, "packages"],
    [{ group: "design" }, "vm"],
    [{ group: "nope" }, "ありません"],
    [{ group: "--home=/etc" }, "部署"],
    [{ group: 1 }, "部署"],
    [{ claude_version: "2.1" }, "版"],
    [{ claude_version: "2.1.3; rm -rf /" }, "版"],
    [{ claude_version: "--help" }, "版"],
    [{ claude_version: "" }, "版"],
  ])("拒否：%j では作り始めない（%s）", (body, word) => {
    const c = controlled();
    const e = failureOf(() => make(c.runner).start(body));
    expect(e.status === 400 || e.status === 422).toBe(true);
    expect(e.message).toContain(word);
    expect(c.calls).toHaveLength(0);
  });

  it("拒否：知らないキー・オブジェクトでない本文は 400", () => {
    const c = controlled();
    for (const body of [{ group: "dev", packages: ["x"] }, [], "dev", null]) {
      const e = failureOf(() => make(c.runner).start(body));
      expect(e.status, JSON.stringify(body)).toBe(400);
    }
    expect(c.calls).toHaveLength(0);
  });
});

describe("D-383 の5・D-384 の7：aicoop image build の終了コードと決まった1行から、作れなかった訳を渡す", () => {
  const missingLine = formatPackagesMissing({
    branch: "v3.23",
    groups: new Map([["dev", ["imagemagik", "nope"]]]),
  });
  const run = async (code: number | null, lines: readonly string[]) => {
    const c = controlled();
    const finished: Array<{ view: ImageBuildView; outcome: ImageBuildOutcome }> = [];
    const builds = make(c.runner, "linux", undefined, {
      onFinished: (view, outcome) => finished.push({ view, outcome }),
    });
    builds.start();
    for (const line of lines) c.line(line);
    c.finish(code);
    await flush();
    return { finished, lines: builds.current()?.lines ?? [] };
  };

  it("4 と決まった1行なら、ない名前を訳として渡し、文にも書く。1行は進み具合のログに出さない", async () => {
    const { finished, lines } = await run(4, [
      "[1/1] ベースのイメージを作っています…",
      missingLine,
    ]);
    expect(finished).toHaveLength(1);
    expect(finished[0]?.outcome).toEqual({
      kind: "packages_missing",
      branch: "v3.23",
      groups: new Map([["dev", ["imagemagik", "nope"]]]),
    });
    expect(finished[0]?.view.state).toBe("failed");
    expect(finished[0]?.view.message).toContain("部署 dev");
    expect(finished[0]?.view.message).toContain("imagemagik、nope");
    expect(finished[0]?.view.message).toContain("groups.yaml");
    expect(lines.some((l) => l.includes(PACKAGES_MISSING_PREFIX.trim()))).toBe(false);
  });

  it("5 は、ほかのプロセスが作っていたもの（作れなかったのではない）として渡す", async () => {
    const { finished } = await run(5, []);
    expect(finished[0]?.outcome).toEqual({ kind: "busy" });
    expect(finished[0]?.view.message).toContain("ほかのプロセス");
  });

  it.each([
    ["4 なのに決まった1行がない", 4, []],
    ["4 なのに1行の形が違う", 4, [`${PACKAGES_MISSING_PREFIX}{"branch":"v3.23"}`]],
    ["1行があっても 4 でない", 1, [missingLine]],
    ["1行があっても終了コードがない（シグナル）", null, [missingLine]],
  ] as const)("拒否：%s ときは、ふつうの失敗（訳なし）として渡す", async (_label, code, lines) => {
    const { finished } = await run(code, lines);
    expect(finished[0]?.outcome).toEqual({ kind: "failed" });
    expect(finished[0]?.view.message).toContain("終了コード");
  });

  it("済みなら succeeded を渡す", async () => {
    const { finished } = await run(0, []);
    expect(finished[0]?.outcome).toEqual({ kind: "succeeded" });
  });
});
