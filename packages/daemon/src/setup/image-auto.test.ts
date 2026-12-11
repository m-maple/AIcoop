import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireImageBuildLock,
  formatPackagesMissing,
  IMAGE_RECIPE,
  readImageBuildLock,
} from "@aicoop/box-gondolin";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalFailure } from "../approvals/errors.ts";
import {
  type AutoImageGroup,
  createAutoImages,
  hostClaudeVersion,
  IMAGE_AUTO_FAILURES_FILE,
  IMAGE_AUTO_RETRY_DELAYS_MS,
  IMAGE_LOCK_READY_WAIT_MS,
  type ImageRecord,
  imageAutoFailureFile,
  imageTargets,
  parseClaudeVersion,
} from "./image-auto.ts";
import { createImageBuilds, type ImageBuildRunner } from "./image-build.ts";

const MIN = 60_000;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

/** 今の作り方のベースの記録 */
const baseRecord = (extra: Partial<ImageRecord> = {}): ImageRecord => ({
  recipe: IMAGE_RECIPE,
  groupPackages: [],
  claudeCodeVersion: "2.1.300",
  builtAt: "2026-12-01T00:00:00.000Z",
  ...extra,
});
const groupRecord = (packages: string[], extra: Partial<ImageRecord> = {}): ImageRecord => ({
  recipe: IMAGE_RECIPE,
  groupPackages: [...packages].sort(),
  packages: ["bash", ...packages],
  claudeCodeVersion: "2.1.300",
  builtAt: "2026-12-01T00:00:00.000Z",
  ...extra,
});

interface Harness {
  readonly auto: ReturnType<typeof createAutoImages>;
  readonly builds: ReturnType<typeof createImageBuilds>;
  readonly calls: Array<{ group?: string; claudeVersion?: string }>;
  /** D-385：作り手に、最新に替えてよいと頼んだか（作り始めた順） */
  readonly fallbacks: boolean[];
  readonly records: Map<string, ImageRecord>;
  groups: AutoImageGroup[];
  enabled: boolean;
  version: string | null;
  /** 壁時計 */
  now: Date;
  /** 単調な時計（D-384 の5。起動し直すと 0 から） */
  mono: number;
  kicks: number;
  /** D-384：images/.auto-build-failures.json の中身（なければ null） */
  file: string | null;
  /** ファイルを書けないことにする（ディスクがいっぱいなど） */
  failWrites: boolean;
  /** 壁時計と単調な時計を、同じだけ進める */
  advance(ms: number): void;
  /** ほかのプロセスが持っている images/.build.lock（D-346 の3）。startedAt を書かなければ、いま作り始めたもの */
  lock: {
    readonly pid: number;
    readonly group: string | null;
    readonly startedAt?: string | null;
  } | null;
  /** 子の aicoop image build が読む設定（ディスク）。null なら制御サーバーの設定と同じ */
  disk: AutoImageGroup[] | null;
  /**
   * いま作っているものを終える。成功なら、作り始めたときの設定で作ったものの記録を書く（write: false なら書かない。
   * write: true なら成功でなくても書く。skip の部署は書かない）。lines は、終える前に子が出す行
   */
  finish(code: number, options?: FinishOptions): Promise<void>;
  running(): boolean;
}

interface FinishOptions {
  readonly write?: boolean;
  readonly skip?: readonly string[];
  readonly lines?: readonly string[];
}

function harness(options: {
  groups: AutoImageGroup[];
  records?: Record<string, ImageRecord>;
  enabled?: boolean;
  available?: boolean;
  version?: string | null;
  /** D-384：起動したときの images/.auto-build-failures.json の中身 */
  file?: string | null;
  /** 起動したときの壁時計 */
  now?: Date;
  /** ファイルを読むと例外になる */
  readError?: boolean;
  /** 制御サーバーが読む images/.build.lock（既定は h.lock） */
  lockHolder?: () => { readonly group: string | null; readonly startedAt: string | null } | null;
}): Harness {
  const records = new Map(Object.entries(options.records ?? {}));
  const calls: Harness["calls"] = [];
  const fallbacks: boolean[] = [];
  let resolve: ((v: { exitCode: number | null }) => void) | undefined;
  let onLine: ((line: string) => void) | undefined;
  let current: { group?: string; groups: AutoImageGroup[] } | undefined;
  const h = {
    groups: options.groups,
    enabled: options.enabled ?? true,
    version: options.version === undefined ? "2.1.332" : options.version,
    now: options.now ?? new Date("2026-12-11T00:00:00Z"),
    mono: 0,
    kicks: 0,
    lock: null,
    disk: null,
    file: options.file ?? null,
    failWrites: false,
    advance(ms: number) {
      h.now = new Date(h.now.getTime() + ms);
      h.mono += ms;
    },
  } as Harness;
  const runner: ImageBuildRunner = (input) => {
    const call = {
      ...(input.group !== undefined && { group: input.group }),
      ...(input.claudeVersion !== undefined && { claudeVersion: input.claudeVersion }),
    };
    calls.push(call);
    fallbacks.push(input.fallbackLatest === true);
    // 子の aicoop image build は、作り始めたときの設定（ディスク）で作る
    current = { ...call, groups: [...(h.disk ?? h.groups)] };
    onLine = input.onLine;
    return new Promise((r) => {
      resolve = r;
      input.signal.addEventListener("abort", () => r({ exitCode: null }));
    });
  };
  const writeRecords = (group: string | undefined, groups: readonly AutoImageGroup[]) => {
    const version = h.version ?? "2.2.0";
    if (group === undefined) {
      records.set("base", baseRecord({ claudeCodeVersion: version }));
      for (const g of groups) {
        if (g.box === "vm" && g.packages.length > 0) {
          records.set(g.id, groupRecord([...g.packages], { claudeCodeVersion: version }));
        }
      }
    } else {
      const g = groups.find((x) => x.id === group);
      records.set(group, groupRecord([...(g?.packages ?? [])], { claudeCodeVersion: version }));
    }
  };
  let auto: ReturnType<typeof createAutoImages> | undefined;
  const builds = createImageBuilds({
    home: "/home/a/.aicoop",
    platform: "linux",
    ...(options.available !== false && { runner }),
    groups: () => h.groups,
    now: () => h.now,
    logger: pino({ level: "silent" }),
    lockHolder: () => (h.lock === null ? null : { ...h.lock, startedAt: null }),
    onStarted: (view) => auto?.started(view),
    onFinished: (view, outcome) => auto?.finished(view, outcome),
  });
  auto = createAutoImages({
    builds,
    enabled: () => h.enabled,
    available: options.available !== false,
    groups: () => h.groups,
    readRecord: (group) => records.get(group ?? "base") ?? null,
    claudeVersion: async () => h.version,
    now: () => h.now,
    monotonic: () => h.mono,
    failureStore: {
      read: () => {
        if (options.readError) throw new Error("EACCES");
        return h.file;
      },
      write: (text) => {
        if (h.failWrites) throw new Error("ENOSPC");
        h.file = text;
      },
    },
    logger: pino({ level: "silent" }),
    lockHolder:
      options.lockHolder ??
      (() =>
        h.lock === null
          ? null
          : {
              group: h.lock.group,
              startedAt: h.lock.startedAt === undefined ? h.now.toISOString() : h.lock.startedAt,
            }),
    onChange: () => {
      h.kicks++;
    },
  });
  return Object.assign(h, {
    auto,
    builds,
    calls,
    fallbacks,
    records,
    async finish(code: number, finishOptions: FinishOptions = {}) {
      const done = resolve;
      const call = current;
      resolve = undefined;
      if (done === undefined || call === undefined) throw new Error("作っていません");
      for (const line of finishOptions.lines ?? []) onLine?.(line);
      if ((code === 0 && finishOptions.write !== false) || finishOptions.write === true) {
        const skip = finishOptions.skip ?? [];
        writeRecords(
          call.group,
          call.groups.filter((g) => !skip.includes(g.id)),
        );
      }
      done({ exitCode: code });
      await flush();
    },
    running: () => builds.current()?.state === "running",
  });
}

const VM_DEV: AutoImageGroup = { id: "dev", name: "開発部", box: "vm", packages: ["nodejs"] };
const VM_PLAIN: AutoImageGroup = { id: "plain", name: "調べもの", box: "vm", packages: [] };
const SRT: AutoImageGroup = { id: "design", name: "デザイン", box: "srt", packages: ["jq"] };

function failureOf(fn: () => unknown): ApprovalFailure {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApprovalFailure) return e;
    throw e;
  }
  throw new Error("失敗しませんでした");
}

describe("D-346 の2：要るイメージと、記録との比べ方", () => {
  const read = (records: Record<string, ImageRecord>) => (group: string | null) =>
    records[group ?? "base"] ?? null;

  it("vm の部署があればベース、packages のある vm の部署ごとに部署のイメージが要る", () => {
    const targets = imageTargets([VM_DEV, VM_PLAIN, SRT], read({}));
    expect(targets.map((t) => [t.group, t.status, t.reason])).toEqual([
      [null, "missing", "missing"],
      ["dev", "missing", "missing"],
    ]);
  });

  it("拒否：vm の部署がなければ、ベースも部署のイメージも要らない（srt の packages では作らない）", () => {
    expect(imageTargets([SRT, { ...SRT, id: "ops", box: "none" }], read({}))).toEqual([]);
  });

  it("記録と同じなら ready（版と作った日時も読む）", () => {
    const targets = imageTargets(
      [VM_DEV, VM_PLAIN],
      read({ base: baseRecord(), dev: groupRecord(["nodejs"]) }),
    );
    expect(targets.map((t) => t.status)).toEqual(["ready", "ready"]);
    expect(targets[0]).toMatchObject({
      claudeCodeVersion: "2.1.300",
      builtAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("packages は並べ替えて重なりを除いて比べる", () => {
    const g = { ...VM_DEV, packages: ["nodejs", "jq", "nodejs"] };
    const [, dev] = imageTargets(
      [g],
      read({ base: baseRecord(), dev: groupRecord(["jq", "nodejs"]) }),
    );
    expect(dev).toMatchObject({ status: "ready", packages: ["jq", "nodejs"] });
  });

  it("部署の packages が記録と違えば stale（packages）。足しても減らしても", () => {
    for (const recorded of [["nodejs"], ["nodejs", "jq", "go"]]) {
      const g = { ...VM_DEV, packages: ["nodejs", "jq"] };
      const [, dev] = imageTargets([g], read({ base: baseRecord(), dev: groupRecord(recorded) }));
      expect(dev, recorded.join(",")).toMatchObject({ status: "stale", reason: "packages" });
    }
  });

  it("作り方の版が古ければ stale（recipe）", () => {
    const [base] = imageTargets(
      [VM_PLAIN],
      read({ base: baseRecord({ recipe: IMAGE_RECIPE - 1 }) }),
    );
    expect(base).toMatchObject({ status: "stale", reason: "recipe" });
  });

  it("D-346 の2 拒否：作り方の版が今より新しい（新しい AIcoop で作った）記録は、同じとみなして作り直さない", () => {
    const [base, dev] = imageTargets(
      [VM_DEV],
      read({
        base: baseRecord({ recipe: IMAGE_RECIPE + 1 }),
        dev: groupRecord(["nodejs"], { recipe: IMAGE_RECIPE + 5 }),
      }),
    );
    expect(base?.status).toBe("ready");
    expect(dev?.status).toBe("ready");
  });

  it("D-346 の4：前の版の記録（recipe がない）は、browser: true なら今の作り方、なければ作り直す", () => {
    const old = { claudeCodeVersion: "2.1.1", packages: ["bash"] };
    expect(imageTargets([VM_PLAIN], read({ base: { ...old, browser: true } }))[0]?.status).toBe(
      "ready",
    );
    expect(imageTargets([VM_PLAIN], read({ base: old }))[0]).toMatchObject({
      status: "stale",
      reason: "recipe",
    });
  });

  it("D-346 の4：groupPackages のない前の版の部署の記録は、packages がすべて入っていれば同じとみなす", () => {
    const old = (packages: string[]): ImageRecord => ({ browser: true, packages });
    const [, ok] = imageTargets(
      [VM_DEV],
      read({ base: baseRecord(), dev: old(["bash", "nodejs"]) }),
    );
    expect(ok?.status).toBe("ready");
    const [, ng] = imageTargets([VM_DEV], read({ base: baseRecord(), dev: old(["bash"]) }));
    expect(ng).toMatchObject({ status: "stale", reason: "packages" });
  });
});

describe("D-346：要るイメージを自動で作る", () => {
  it("vm の部署があってベースがなければ、部署を選ばない aicoop image build（ホストの版）を作り始める", async () => {
    const h = harness({ groups: [VM_DEV, SRT] });
    await h.auto.check();
    expect(h.calls).toEqual([{ claudeVersion: "2.1.332" }]);
    expect(h.builds.current()).toMatchObject({ auto: true, group: null });
    expect(h.auto.view().targets.map((t) => [t.group, t.state])).toEqual([
      [null, "building"],
      ["dev", "building"],
    ]);
    await h.finish(0);
    expect(h.auto.view().targets.map((t) => t.state)).toEqual(["ready", "ready"]);
    // 作り終えたら、待っていたタスクを始めるように知らせる
    expect(h.kicks).toBeGreaterThan(0);
  });

  it("拒否：記録と同じなら、何度見ても作らない（起動・読み直しのたびに作り直さない）", async () => {
    const h = harness({
      groups: [VM_DEV, VM_PLAIN],
      records: { base: baseRecord(), dev: groupRecord(["nodejs"]) },
    });
    for (let i = 0; i < 3; i++) await h.auto.check();
    expect(h.calls).toEqual([]);
    expect(h.running()).toBe(false);
  });

  it("拒否：vm の部署がなければ作らない。packages のない vm の部署・srt の部署のために部署のイメージを作らない", async () => {
    const none = harness({ groups: [SRT] });
    await none.auto.check();
    expect(none.calls).toEqual([]);
    const plain = harness({ groups: [VM_PLAIN, SRT], records: { base: baseRecord() } });
    await plain.auto.check();
    expect(plain.calls).toEqual([]);
    expect(plain.auto.view().targets.map((t) => t.group)).toEqual([null]);
  });

  it("部署の packages が変わったら、その部署のイメージだけを作り直す（--group）", async () => {
    const h = harness({
      groups: [{ ...VM_DEV, packages: ["nodejs", "py3-pip"] }],
      records: { base: baseRecord(), dev: groupRecord(["nodejs"]) },
    });
    await h.auto.check();
    expect(h.calls).toEqual([{ group: "dev", claudeVersion: "2.1.332" }]);
    await h.finish(0);
    expect(h.records.get("dev")?.groupPackages).toEqual(["nodejs", "py3-pip"]);
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
  });

  it("D-346 の3：1つずつ作り、終わったら次を作る", async () => {
    const a = { ...VM_DEV, id: "a", packages: ["jq"] };
    const b = { ...VM_DEV, id: "b", packages: ["go"] };
    const h = harness({ groups: [a, b], records: { base: baseRecord() } });
    await h.auto.check();
    await h.auto.check();
    expect(h.calls).toEqual([{ group: "a", claudeVersion: "2.1.332" }]);
    expect(h.auto.view().targets.map((t) => [t.group, t.state])).toEqual([
      [null, "ready"],
      ["a", "building"],
      ["b", "queued"],
    ]);
    await h.finish(0);
    expect(h.calls.map((c) => c.group)).toEqual(["a", "b"]);
    await h.finish(0);
    expect(h.auto.view().targets.every((t) => t.state === "ready")).toBe(true);
  });

  it("D-346 の3：手で作っているあいだは自動で始めず、終わったら残りを作る", async () => {
    const a = { ...VM_DEV, id: "a", packages: ["jq"] };
    const b = { ...VM_DEV, id: "b", packages: ["go"] };
    const h = harness({ groups: [a, b], records: { base: baseRecord() } });
    h.builds.start({ group: "b" });
    await h.auto.check();
    expect(h.calls).toEqual([{ group: "b" }]);
    expect(h.auto.view().targets.find((t) => t.group === "b")?.state).toBe("building");
    await h.finish(0);
    expect(h.calls).toEqual([{ group: "b" }, { group: "a", claudeVersion: "2.1.332" }]);
  });

  it("D-348：ホストの Claude Code の版が読めなければ、最新（版を渡さない）で作る", async () => {
    const h = harness({ groups: [VM_PLAIN], version: null });
    await h.auto.check();
    expect(h.calls).toEqual([{}]);
  });

  it("D-348：ホストの版が変わっただけでは作り直さない", async () => {
    const h = harness({ groups: [VM_PLAIN], records: { base: baseRecord() } });
    h.version = "9.9.9";
    await h.auto.check();
    expect(h.calls).toEqual([]);
  });

  it("D-346 の5：images.auto_build が false なら作らず、状態は missing・stale のまま", async () => {
    const h = harness({
      groups: [VM_DEV],
      records: { dev: groupRecord(["go"]) },
      enabled: false,
    });
    await h.auto.check();
    expect(h.calls).toEqual([]);
    expect(h.auto.view()).toMatchObject({ enabled: false, available: true });
    expect(h.auto.view().targets.map((t) => t.state)).toEqual(["missing", "stale"]);
  });

  it("イメージを作れない制御サーバーでは作らない", async () => {
    const h = harness({ groups: [VM_DEV], available: false });
    await h.auto.check();
    expect(h.calls).toEqual([]);
    expect(h.auto.view()).toMatchObject({ enabled: true, available: false });
  });

  it("止めたあとは作り始めない", async () => {
    const h = harness({ groups: [VM_DEV] });
    h.auto.stop();
    await h.auto.check();
    expect(h.calls).toEqual([]);
  });
});

describe("D-349：作れなかったとき", () => {
  it("15分後と60分後に1回ずつだけやり直し、それより多くはやり直さない", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    await h.finish(1);
    expect(h.calls).toHaveLength(1);
    const [first] = h.auto.view().targets;
    expect(first).toMatchObject({ state: "failed", failures: 1 });
    expect(first?.failure).toContain("作れませんでした");
    expect(first?.retry_at).toBe(new Date(h.now.getTime() + 15 * MIN).toISOString());
    expect(IMAGE_AUTO_RETRY_DELAYS_MS).toEqual([15 * MIN, 60 * MIN]);

    h.advance(15 * MIN - 1);
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
    h.advance(1);
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
    await h.finish(1);
    expect(h.auto.view().targets[0]).toMatchObject({ state: "failed", failures: 2 });

    h.advance(60 * MIN - 1);
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
    h.advance(1);
    await h.auto.check();
    expect(h.calls).toHaveLength(3);
    await h.finish(1);
    expect(h.auto.view().targets[0]).toMatchObject({
      state: "failed",
      failures: 3,
      retry_at: null,
    });

    // それより多くはやり直さない（1日たっても、何度見ても）
    h.advance(24 * 60 * MIN);
    for (let i = 0; i < 5; i++) await h.auto.check();
    expect(h.calls).toHaveLength(3);
  });

  it("packages が変わったら、失敗の数を消して作る", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    await h.finish(1);
    expect(h.auto.view().targets[1]).toMatchObject({ group: "dev", state: "failed" });
    h.groups = [{ ...VM_DEV, packages: ["nodejs", "jq"] }];
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
    expect(h.auto.view().targets[1]).toMatchObject({ state: "building", failures: 0 });
  });

  it("手で作って失敗したときも、そのイメージの失敗として数える（続けて自動で作らない）", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() }, enabled: false });
    h.builds.start({ group: "dev" });
    h.enabled = true;
    await h.finish(1);
    expect(h.calls).toHaveLength(1);
    expect(h.auto.view().targets[1]).toMatchObject({ state: "failed", failures: 1 });
  });

  it("制御サーバーを止めて終わったものは、失敗として数えない", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    h.auto.stop();
    await h.builds.stop();
    await flush();
    expect(h.auto.view().targets[0]?.failures).toBe(0);
    // ファイルにも書かない
    expect(h.file).toBeNull();
  });

  it("もう一度作る（retry）：失敗の数を消し、すぐ作り始める", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    await h.finish(1);
    const view = h.auto.retry();
    expect(view.targets[0]).toMatchObject({ failures: 0 });
    await flush();
    expect(h.calls).toHaveLength(2);
    expect(h.builds.current()).toMatchObject({ state: "running", auto: true });
  });

  it("拒否：自動で作らない設定・作れない制御サーバーでは、もう一度作るは 409", () => {
    const off = harness({ groups: [VM_PLAIN], enabled: false });
    expect(failureOf(() => off.auto.retry()).status).toBe(409);
    const na = harness({ groups: [VM_PLAIN], available: false });
    const e = failureOf(() => na.auto.retry());
    expect(e.status).toBe(409);
    expect(e.code).toBe("unavailable");
    expect(off.calls).toEqual([]);
    expect(na.calls).toEqual([]);
  });
});

describe("D-349 の1：作り終えたのに記録が合わない・作っているあいだに変わった・部署を選ばずに作って失敗した", () => {
  it("作り終えた（0）のに記録が設定と合わなければ、作れなかったものとして数え、すぐには作り直さない（15分後に1回）", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    expect(h.calls).toEqual([{ group: "dev", claudeVersion: "2.1.332" }]);
    // 子は 0 で終わったが、記録を書かなかった（子が読んだ設定では作るものがなかった、など）
    await h.finish(0, { write: false });
    for (let i = 0; i < 5; i++) await h.auto.check();
    expect(h.calls).toHaveLength(1);
    const dev = h.auto.view().targets.find((t) => t.group === "dev");
    expect(dev).toMatchObject({ state: "failed", failures: 1 });
    expect(dev?.failure).toContain("記録が設定と合いません");
    expect(dev?.failure).toContain("aicoop reload");
    h.advance(15 * MIN);
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
  });

  it("拒否：ディスクの設定が違うまま作り終えても（packages の違う記録）、作り直しを続けない", async () => {
    const h = harness({
      groups: [VM_DEV],
      records: { base: baseRecord(), dev: groupRecord(["go"]) },
    });
    // groups.yaml（ディスク）は書き換えたが、まだ読み直していない
    h.disk = [{ ...VM_DEV, packages: ["go"] }];
    await h.auto.check();
    expect(h.calls).toEqual([{ group: "dev", claudeVersion: "2.1.332" }]);
    await h.finish(0);
    for (let i = 0; i < 5; i++) await h.auto.check();
    expect(h.calls).toHaveLength(1);
    expect(h.auto.view().targets[1]).toMatchObject({ state: "failed", failures: 1 });
  });

  it("作っているあいだに packages が変わったら、前の中身の失敗を新しい中身に数えず、新しい中身ですぐ作る", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    h.groups = [{ ...VM_DEV, packages: ["nodejs", "jq"] }];
    await h.finish(1);
    expect(h.calls).toHaveLength(2);
    expect(h.auto.view().targets[1]).toMatchObject({ state: "building", failures: 0 });
  });

  it("作っているあいだに packages が変わり、前の中身で作り終えたら、数えずに新しい中身ですぐ作り直す", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    h.groups = [{ ...VM_DEV, packages: ["nodejs", "jq"] }];
    await h.finish(0);
    expect(h.calls).toHaveLength(2);
    expect(h.auto.view().targets[1]).toMatchObject({ state: "building", failures: 0 });
    await h.finish(0);
    expect(h.auto.view().targets.map((t) => t.state)).toEqual(["ready", "ready"]);
  });

  it("部署を選ばずに作って失敗したら、ベースだけを数え、作っていないかもしれない部署は数えない（次に --group で作る）", async () => {
    const h = harness({ groups: [VM_DEV] });
    await h.auto.check();
    expect(h.calls).toEqual([{ claudeVersion: "2.1.332" }]);
    await h.finish(1);
    const [base, dev] = h.auto.view().targets;
    expect(base).toMatchObject({ state: "failed", failures: 1 });
    expect(dev?.failures).toBe(0);
    expect(h.calls).toEqual([
      { claudeVersion: "2.1.332" },
      { group: "dev", claudeVersion: "2.1.332" },
    ]);
  });
});

describe("D-346 の3：ほかのプロセスが images/.build.lock を持っているとき", () => {
  it("拒否：作り始めず、そのプロセスが作っているイメージ（部署を選んでいなければ要るものすべて）を作っているものとして扱う", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN] });
    h.lock = { pid: 4242, group: null };
    await h.auto.check();
    expect(h.calls).toEqual([]);
    expect(h.auto.view().targets.map((t) => t.state)).toEqual(["building", "building"]);
    expect(h.auto.waitOf("plain")).toBe("building");
    expect([...h.auto.blockedGroups()].sort()).toEqual(["dev", "plain"]);
    h.lock = null;
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
  });

  it("部署を選んで作っているなら、その部署のイメージだけを作っているものとして扱う（ほかは作るのを待つ）", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN] });
    h.lock = { pid: 4242, group: "dev" };
    await h.auto.check();
    expect(h.calls).toEqual([]);
    expect(h.auto.view().targets.map((t) => [t.group, t.state])).toEqual([
      [null, "queued"],
      ["dev", "building"],
    ]);
  });

  it("拒否：準備の画面から手で作り始めることもできない（409）", () => {
    const h = harness({ groups: [VM_DEV] });
    h.lock = { pid: 4242, group: null };
    const e = failureOf(() => h.builds.start({}));
    expect(e.status).toBe(409);
    expect(e.message).toContain("4242");
    expect(h.calls).toEqual([]);
  });
});

describe("D-350 の1：image_auto の出し方", () => {
  it("記録を読み直してから出す（ほかのプロセスが作り終えたものも、見たときに ready）", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    h.lock = { pid: 4242, group: null };
    await h.auto.check();
    expect(h.auto.view().targets[0]?.state).toBe("building");
    h.records.set("base", baseRecord());
    h.lock = null;
    expect(h.auto.view().targets[0]?.state).toBe("ready");
  });

  it("blocking：そのイメージを使う部署のタスクを待たせているか（D-347 と同じ判定）", async () => {
    const a = { ...VM_DEV, id: "a", packages: ["jq"] };
    const b = { ...VM_DEV, id: "b", packages: ["go"] };
    const h = harness({
      groups: [b, a],
      records: {
        base: baseRecord(),
        a: groupRecord(["jq"], { recipe: 0 }),
        b: groupRecord(["nodejs"]),
      },
    });
    await h.auto.check();
    const view = h.auto.view().targets;
    // ベースは使う部署がない（どちらも packages がある）。b は作っているので待たせる。a は前のイメージで動く
    expect(view.map((t) => [t.group, t.state, t.blocking])).toEqual([
      [null, "ready", false],
      ["b", "building", true],
      ["a", "queued", false],
    ]);
  });

  it("blocking：もう自動ではやり直さないとき、前のイメージがある部署は待たせず、ない部署は待たせ続ける", async () => {
    const h = harness({
      groups: [{ ...VM_DEV, packages: ["nodejs", "nope"] }, VM_PLAIN],
      records: { dev: groupRecord(["nodejs"]) },
    });
    await h.auto.check();
    for (let i = 0; i < 10 && h.running(); i++) {
      await h.finish(1);
      h.advance(2 * 60 * MIN);
      await h.auto.check();
    }
    expect(h.auto.view().targets.map((t) => [t.group, t.state, t.blocking])).toEqual([
      [null, "failed", true],
      ["dev", "failed", false],
    ]);
  });
});

describe("D-347：イメージを待っている部署", () => {
  it("イメージがない・作っているあいだは、その部署を待たせる（作り終えたら待たせない）", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN, SRT] });
    await h.auto.check();
    expect([...h.auto.blockedGroups()].sort()).toEqual(["dev", "plain"]);
    expect(h.auto.waitOf("dev")).toBe("building");
    expect(h.auto.waitOf("design")).toBeUndefined();
    await h.finish(0);
    expect(h.auto.blockedGroups().size).toBe(0);
    expect(h.auto.waitOf("dev")).toBeUndefined();
  });

  it("packages が変わって作り直すのを待っているあいだも待たせる（ほかを作っているあいだは queued）", async () => {
    const a = { ...VM_DEV, id: "a", packages: ["jq"] };
    const b = { ...VM_DEV, id: "b", packages: ["go"] };
    const h = harness({
      groups: [a, b],
      records: { base: baseRecord(), a: groupRecord(["nodejs"]), b: groupRecord(["nodejs"]) },
    });
    await h.auto.check();
    expect(h.auto.waitOf("a")).toBe("building");
    expect(h.auto.waitOf("b")).toBe("queued");
  });

  it("作り方の版だけが違うときは、作り直すのを待たずに前のイメージで始める（作っているあいだだけ待たせる）", async () => {
    const a = { ...VM_DEV, id: "a", packages: ["jq"] };
    const b = { ...VM_DEV, id: "b", packages: ["go"] };
    const h = harness({
      groups: [b, a, VM_PLAIN],
      records: {
        base: baseRecord(),
        a: groupRecord(["jq"], { recipe: 0 }),
        b: groupRecord(["nodejs"]),
      },
    });
    await h.auto.check();
    // b（packages が違う）を先に作り、a（作り方の版だけが違う）は待っているあいだも待たせない
    expect(h.calls).toEqual([{ group: "b", claudeVersion: "2.1.332" }]);
    expect(h.auto.waitOf("b")).toBe("building");
    expect(h.auto.waitOf("a")).toBeUndefined();
    expect(h.auto.view().targets.find((t) => t.group === "a")).toMatchObject({
      state: "queued",
      reason: "recipe",
    });
    await h.finish(0);
    // a を作っているあいだは待たせる（作り終えたら入れ替えるので）
    expect(h.calls.map((c) => c.group)).toEqual(["b", "a"]);
    expect(h.auto.waitOf("a")).toBe("building");
    expect(h.auto.waitOf("plain")).toBeUndefined();
  });

  it("もうやり直さないとき：イメージがあれば前のイメージで始め、なければ待たせ続ける（failed）", async () => {
    const h = harness({
      groups: [{ ...VM_DEV, packages: ["nodejs", "nope"] }, VM_PLAIN],
      records: { dev: groupRecord(["nodejs"]) },
    });
    await h.auto.check();
    // ベース（部署を選ばずに作る）が作れないと、数えなかった dev を --group で作る。どちらも3回ずつ作れない
    for (let i = 0; i < 10 && h.running(); i++) {
      await h.finish(1);
      h.advance(2 * 60 * MIN);
      await h.auto.check();
    }
    expect(h.running()).toBe(false);
    expect(h.calls.map((c) => c.group ?? "base")).toEqual([
      "base",
      "dev",
      "base",
      "dev",
      "base",
      "dev",
    ]);
    // ベース（ない）を使う plain は待ち続け、前のイメージがある dev は前のイメージで始める
    expect(h.auto.waitOf("plain")).toBe("failed");
    expect(h.auto.waitOf("dev")).toBeUndefined();
  });

  it("拒否：自動で作らないときは待たせない（今までどおり、実行の側が失敗にする）", async () => {
    const h = harness({ groups: [VM_DEV], enabled: false });
    await h.auto.check();
    expect(h.auto.blockedGroups().size).toBe(0);
    const na = harness({ groups: [VM_DEV], available: false });
    await na.auto.check();
    expect(na.auto.blockedGroups().size).toBe(0);
  });
});

describe("D-348：自動で作るイメージの Claude Code の版は、ホストと同じ", () => {
  it.each([
    ["2.1.3 (Claude Code)\n", "2.1.3"],
    ["2.1.332\n", "2.1.332"],
    ["  2.2.0-beta.1 (Claude Code)", "2.2.0-beta.1"],
  ])("claude --version の出力 %j から版 %s を読む", (stdout, version) => {
    expect(parseClaudeVersion(stdout)).toBe(version);
  });

  it.each([
    "",
    "Claude Code 2.1.3",
    "2.1 (Claude Code)",
    "2.1.3; rm -rf /",
    "--help",
    `2.1.3-${"x".repeat(80)}`,
  ])("拒否：読めない出力 %j では版を決めない（最新で作る）", (stdout) => {
    expect(parseClaudeVersion(stdout)).toBeNull();
  });

  it("ホストに claude がない・動かせない・終了コードが 0 でなければ null", async () => {
    const seen: Array<{ file: string; args: readonly string[] }> = [];
    const run = (code: number, stdout: string) => async (file: string, args: readonly string[]) => {
      seen.push({ file, args });
      return { code, stdout };
    };
    expect(await hostClaudeVersion({ claude: null, run: run(0, "2.1.3") })).toBeNull();
    expect(seen).toEqual([]);
    expect(
      await hostClaudeVersion({ claude: "/usr/bin/claude", run: run(0, "2.1.3 (Claude Code)") }),
    ).toBe("2.1.3");
    expect(seen).toEqual([{ file: "/usr/bin/claude", args: ["--version"] }]);
    expect(await hostClaudeVersion({ claude: "/usr/bin/claude", run: run(1, "2.1.3") })).toBeNull();
    const failing = async () => {
      throw new Error("ENOENT");
    };
    expect(await hostClaudeVersion({ claude: "/usr/bin/claude", run: failing })).toBeNull();
  });

  it("D-385：自動で作るときは、ホストの版の musl 版がなければ最新を入れるよう頼む。手で作るときは頼まない", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    expect(h.calls).toEqual([{ claudeVersion: "2.1.332" }]);
    await h.finish(0);
    h.builds.start({ claude_version: "2.1.3" });
    expect(h.calls.at(-1)).toEqual({ claudeVersion: "2.1.3" });
    expect(h.fallbacks).toEqual([true, false]);
  });

  it("D-385 拒否：ホストの版が分からず最新で作るときは、最新に替えてよいとは頼まない（版を決めずに作る）", async () => {
    const h = harness({ groups: [VM_PLAIN], version: null });
    await h.auto.check();
    expect(h.calls).toEqual([{}]);
    expect(h.fallbacks).toEqual([false]);
  });
});

describe("D-382：作っているあいだは、記録と同じイメージを使う部署も待たせる（5.5.4）", () => {
  const ready = { base: baseRecord(), dev: groupRecord(["nodejs"]) };

  it("部署を選ばずに作り直しているあいだは、vm の部署をすべて待たせ（building）、作り終えたら待たせない", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN, SRT], records: ready });
    h.builds.start({});
    expect(h.auto.waitOf("dev")).toBe("building");
    expect(h.auto.waitOf("plain")).toBe("building");
    expect(h.auto.waitOf("design")).toBeUndefined();
    expect([...h.auto.blockedGroups()].sort()).toEqual(["dev", "plain"]);
    expect(h.auto.view().targets.map((t) => [t.group, t.state, t.blocking])).toEqual([
      [null, "building", true],
      ["dev", "building", true],
    ]);
    await h.finish(0);
    expect(h.auto.blockedGroups().size).toBe(0);
    expect(h.auto.view().targets.map((t) => [t.state, t.blocking])).toEqual([
      ["ready", false],
      ["ready", false],
    ]);
  });

  it("ベースがなくて部署を選ばずに作るときも、記録と同じ部署のイメージを使う部署を待たせる", async () => {
    const h = harness({ groups: [VM_DEV], records: { dev: groupRecord(["nodejs"]) } });
    await h.auto.check();
    expect(h.calls).toEqual([{ claudeVersion: "2.1.332" }]);
    expect(h.auto.waitOf("dev")).toBe("building");
  });

  it("部署を選んで作り直しているあいだは、その部署だけを待たせる", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN], records: ready });
    h.builds.start({ group: "dev" });
    expect(h.auto.waitOf("dev")).toBe("building");
    expect(h.auto.waitOf("plain")).toBeUndefined();
    expect([...h.auto.blockedGroups()]).toEqual(["dev"]);
  });

  it("ほかのプロセスが部署を選ばずに作っているときも、記録と同じイメージを使う部署を待たせる", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN], records: ready });
    h.lock = { pid: 4242, group: null };
    await h.auto.check();
    expect(h.calls).toEqual([]);
    expect([...h.auto.blockedGroups()].sort()).toEqual(["dev", "plain"]);
    h.lock = { pid: 4242, group: "dev" };
    expect([...h.auto.blockedGroups()]).toEqual(["dev"]);
  });

  it("D-382 の5：ほかのプロセスのロックは、作り始めから上限（60分＋10分）のうちだけ、記録と同じイメージを使う部署を待たせる", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN], records: ready });
    const ago = (min: number) => new Date(h.now.getTime() - min * MIN).toISOString();
    h.lock = { pid: 4242, group: null, startedAt: ago(IMAGE_LOCK_READY_WAIT_MS / MIN - 1) };
    await h.auto.check();
    expect([...h.auto.blockedGroups()].sort()).toEqual(["dev", "plain"]);
    // 拒否：上限を過ぎたら、記録と同じイメージの部署は待たせない（PR #130 の前と同じ）
    h.lock = { pid: 4242, group: null, startedAt: ago(IMAGE_LOCK_READY_WAIT_MS / MIN + 1) };
    expect(h.auto.blockedGroups().size).toBe(0);
    expect(h.auto.waitOf("plain")).toBeUndefined();
    expect(h.auto.view().targets.map((t) => [t.group, t.state])).toEqual([
      [null, "ready"],
      ["dev", "ready"],
    ]);
    expect(h.calls).toEqual([]);
  });

  it("拒否：上限を過ぎたロックでも、ないイメージ・作り直すのを待つイメージを使う部署は今までどおり待たせる", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN], records: { base: baseRecord() } });
    h.lock = {
      pid: 4242,
      group: null,
      startedAt: new Date(h.now.getTime() - 3 * 60 * MIN).toISOString(),
    };
    await h.auto.check();
    expect([...h.auto.blockedGroups()]).toEqual(["dev"]);
    expect(h.auto.waitOf("dev")).toBe("building");
    expect(h.auto.waitOf("plain")).toBeUndefined();
  });

  it("拒否：作り始めの日時が読めない・先の日時のロックでは、記録と同じイメージの部署は待たせない", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN], records: ready });
    h.lock = { pid: 4242, group: null, startedAt: null };
    await h.auto.check();
    expect(h.auto.blockedGroups().size).toBe(0);
    h.lock = { pid: 4242, group: null, startedAt: "きのう" };
    expect(h.auto.blockedGroups().size).toBe(0);
    h.lock = {
      pid: 4242,
      group: null,
      startedAt: new Date(h.now.getTime() + 3 * 60 * MIN).toISOString(),
    };
    expect(h.auto.blockedGroups().size).toBe(0);
  });

  describe("前の起動のときのロック（images/.build.lock を本物で読む）", () => {
    let home: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "aicoop-auto-lock-"));
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));

    it("拒否：電源断・wsl --shutdown の前のロック（boot_id が違う）は、pid が使い回されていても、どの部署も待たせず、作り始められる", async () => {
      acquireImageBuildLock(home, { pid: 4242, group: null, bootId: () => "boot-before" });
      const read = (bootId: string) => () =>
        readImageBuildLock(home, { isAlive: () => true, bootId: () => bootId });
      // ロックの作り始めは本物の時計で書くので、制御サーバーの時計も本物に合わせる
      const before = harness({
        groups: [VM_DEV, VM_PLAIN],
        records: ready,
        now: new Date(),
        lockHolder: read("boot-before"),
      });
      await before.auto.check();
      expect([...before.auto.blockedGroups()].sort()).toEqual(["dev", "plain"]);
      const after = harness({
        groups: [VM_DEV, VM_PLAIN],
        records: { base: baseRecord() },
        now: new Date(),
        lockHolder: read("boot-after"),
      });
      await after.auto.check();
      expect(after.calls).toEqual([{ group: "dev", claudeVersion: "2.1.332" }]);
      expect(after.auto.waitOf("plain")).toBeUndefined();
    });
  });

  it("拒否：自動で作らない設定では、作り直しているあいだも待たせない（今までどおり）", async () => {
    const h = harness({ groups: [VM_DEV, VM_PLAIN], records: ready, enabled: false });
    h.builds.start({});
    expect(h.auto.blockedGroups().size).toBe(0);
    expect(h.auto.waitOf("dev")).toBeUndefined();
    expect(h.auto.view().targets.map((t) => t.state)).toEqual(["ready", "ready"]);
  });
});

describe("D-384：作れなかった数を images/.auto-build-failures.json に残す", () => {
  const plainFp = () => imageTargets([VM_PLAIN], () => null)[0]?.fingerprint as string;
  const devFp = (packages: string[]) =>
    imageTargets([{ ...VM_DEV, packages }], () => null)[1]?.fingerprint as string;
  const NOW = new Date("2026-12-11T00:00:00Z");
  const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
  const file = (images: Record<string, unknown>, top: Record<string, unknown> = {}) =>
    JSON.stringify({ version: 1, images, ...top });
  /** もうやり直さない（3回）ベースの行 */
  const gaveUp = (overrides: Record<string, unknown> = {}) => ({
    fingerprint: plainFp(),
    failures: 3,
    failed_at: at(-60 * MIN),
    message: "イメージを作れませんでした（終了コード 1）",
    ...overrides,
  });
  /** 起動し直す（イメージの記録・ファイル・壁時計はそのまま。単調な時計は 0 から） */
  const restart = (h: Harness) =>
    harness({
      groups: h.groups,
      records: Object.fromEntries(h.records),
      file: h.file,
      now: h.now,
    });

  it("作れなかったら、イメージごと（base・group:<部署ID>）に中身・数・日時・理由を書く", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    await h.finish(1);
    expect(JSON.parse(h.file ?? "null")).toEqual({
      version: 1,
      images: {
        "group:dev": {
          fingerprint: devFp(["nodejs"]),
          failures: 1,
          failed_at: h.now.toISOString(),
          message: expect.stringContaining("作れませんでした"),
        },
      },
    });
  });

  it("起動し直しても、数とやり直しの間を続ける（15分たつまで作らない）", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    await h.finish(1);
    h.advance(5 * MIN);
    const again = restart(h);
    await again.auto.check();
    expect(again.calls).toEqual([]);
    expect(again.auto.view().targets[0]).toMatchObject({
      state: "failed",
      failures: 1,
      retry_at: new Date(again.now.getTime() + 10 * MIN).toISOString(),
    });
    expect(again.auto.waitOf("plain")).toBe("failed");
    again.advance(10 * MIN - 1);
    await again.auto.check();
    expect(again.calls).toEqual([]);
    again.advance(1);
    await again.auto.check();
    expect(again.calls).toHaveLength(1);
    // 2回目に作れなければ、数は 2（数え直さない）
    await again.finish(1);
    expect(again.auto.view().targets[0]?.failures).toBe(2);
  });

  it("もうやり直さないイメージは、起動し直しても作らない（何度見ても、1日たっても）", async () => {
    const h = harness({ groups: [VM_PLAIN], file: file({ base: gaveUp() }), now: NOW });
    for (let i = 0; i < 3; i++) await h.auto.check();
    h.advance(24 * 60 * MIN);
    await h.auto.check();
    expect(h.calls).toEqual([]);
    expect(h.auto.view().targets[0]).toMatchObject({
      state: "failed",
      failures: 3,
      retry_at: null,
      failure: "イメージを作れませんでした（終了コード 1）",
    });
  });

  it("止めていたあいだに間が過ぎていれば、起動したらすぐやり直す", async () => {
    const h = harness({
      groups: [VM_PLAIN],
      file: file({ base: gaveUp({ failures: 1, failed_at: at(-20 * MIN) }) }),
      now: NOW,
    });
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
  });

  it("壁時計が戻っていた（未来の日時が書いてある）ときも、決まった間（15分）より長くは待たない", async () => {
    const h = harness({
      groups: [VM_PLAIN],
      file: file({ base: gaveUp({ failures: 1, failed_at: at(10 * 60 * MIN) }) }),
      now: NOW,
    });
    await h.auto.check();
    expect(h.calls).toEqual([]);
    expect(h.auto.view().targets[0]?.retry_at).toBe(at(15 * MIN));
    h.advance(15 * MIN);
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
  });

  it("拒否：中身（packages・作り方の版）が今の設定と違う行は使わず、すぐ作る（ファイルからも消す）", async () => {
    const h = harness({
      groups: [VM_DEV],
      records: { base: baseRecord() },
      file: file({
        "group:dev": gaveUp({ fingerprint: devFp(["nodejs", "old"]) }),
        base: gaveUp({ fingerprint: "0".repeat(64) }),
      }),
      now: NOW,
    });
    await h.auto.check();
    expect(h.calls).toEqual([{ group: "dev", claudeVersion: "2.1.332" }]);
    expect(h.file).toBeNull();
  });

  it.each([
    ["JSON でない", "{"],
    ["配列", "[]"],
    ["版が違う", JSON.stringify({ version: 2, images: { base: { failures: 3 } } })],
    ["知らないキーがある", "extra"],
    ["images がオブジェクトでない", "array"],
    ["大きすぎる", "big"],
  ])("拒否：ファイルが%sなら、ないものとして作り、次に書くときに書き直す", async (_label, kind) => {
    const text =
      kind === "extra"
        ? file({ base: gaveUp() }, { extra: 1 })
        : kind === "array"
          ? JSON.stringify({ version: 1, images: [gaveUp()] })
          : kind === "big"
            ? `${file({ base: gaveUp() })}${" ".repeat(256 * 1024)}`
            : kind;
    const h = harness({ groups: [VM_PLAIN], file: text, now: NOW });
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
    await h.finish(1);
    expect(JSON.parse(h.file ?? "null")).toMatchObject({
      version: 1,
      images: { base: { failures: 1 } },
    });
  });

  it("拒否：ファイルを読めないときも、ないものとして作る", async () => {
    const h = harness({ groups: [VM_PLAIN], file: file({ base: gaveUp() }), readError: true });
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
  });

  it.each([
    ["数が 0", { failures: 0 }],
    ["数が 4", { failures: 4 }],
    ["数が整数でない", { failures: 2.5 }],
    ["数が文字列", { failures: "3" }],
    ["日時が読めない", { failed_at: "きのう" }],
    ["日時が文字列でない", { failed_at: 0 }],
    ["理由が文字列でない", { message: 5 }],
    ["理由が500字を超える", { message: "あ".repeat(501) }],
    ["中身が文字列でない", { fingerprint: 1 }],
    ["中身が SHA-256 の形でない（前の形）", { fingerprint: "recipe=0;packages=" }],
    ["中身が SHA-256 の形でない（大文字）", { fingerprint: "A".repeat(64) }],
    ["中身が SHA-256 の形でない（短い）", { fingerprint: "a".repeat(63) }],
    ["知らないキーがある", { extra: true }],
  ])("拒否：形の違う行（%s）は使わず、作る", async (_label, overrides) => {
    const h = harness({
      groups: [VM_PLAIN],
      file: file({ base: gaveUp(overrides) }),
      now: NOW,
    });
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
  });

  it("拒否：キーが base・group:<部署ID> の形でない行は使わない（ほかの正しい行は使う）", async () => {
    const h = harness({
      groups: [VM_DEV],
      records: { base: baseRecord() },
      file: file({
        "group:DEV": gaveUp({ fingerprint: devFp(["nodejs"]) }),
        "group:../dev": gaveUp({ fingerprint: devFp(["nodejs"]) }),
        "group:dev": gaveUp({ fingerprint: devFp(["nodejs"]) }),
      }),
      now: NOW,
    });
    await h.auto.check();
    expect(h.calls).toEqual([]);
    expect(Object.keys(JSON.parse(h.file ?? "{}").images)).toEqual(["group:dev"]);
  });

  it("理由の文は、表示できない文字を除いてから出す", async () => {
    const h = harness({
      groups: [VM_PLAIN],
      file: file({ base: gaveUp({ message: "作れません\u001b[31mでした‮\u0000" }) }),
      now: NOW,
    });
    expect(h.auto.view().targets[0]?.failure).toBe("作れませんでした");
  });

  it("もう一度作る（retry）で、ファイルを消す", async () => {
    const h = harness({ groups: [VM_PLAIN], file: file({ base: gaveUp() }), now: NOW });
    await h.auto.check();
    expect(h.calls).toEqual([]);
    h.auto.retry();
    await flush();
    expect(h.calls).toHaveLength(1);
    expect(h.file).toBeNull();
  });

  it("作れたら、その行を消し、行がなくなればファイルを消す", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    await h.finish(1);
    expect(h.file).not.toBeNull();
    h.advance(15 * MIN);
    await h.auto.check();
    await h.finish(0);
    expect(h.file).toBeNull();
  });

  it("書けなくても（ディスクがいっぱいなど）、メモリの中では数えて続ける", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    h.failWrites = true;
    await h.auto.check();
    await h.finish(1);
    expect(h.file).toBeNull();
    expect(h.auto.view().targets[0]).toMatchObject({ state: "failed", failures: 1 });
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
  });
});

describe("D-384 の5：やり直す時刻は単調な時計で持つ（低12）", () => {
  it("壁時計が戻っても、やり直しは遅れない", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    await h.finish(1);
    h.now = new Date(h.now.getTime() - 3 * 60 * MIN);
    h.mono += 15 * MIN;
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
  });

  it("拒否：壁時計が進んでも、やり直しは早まらない（retry_at は、いまの壁時計に残りの待ち時間を足したもの）", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    await h.finish(1);
    h.now = new Date(h.now.getTime() + 3 * 60 * MIN);
    h.mono += MIN;
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
    expect(h.auto.view().targets[0]?.retry_at).toBe(
      new Date(h.now.getTime() + 14 * MIN).toISOString(),
    );
  });
});

describe("D-384：ファイルの置き場所と書き方（imageAutoFailureFile）", () => {
  let home = "";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "aicoop-image-auto-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("images/.build.lock の隣に置き、書く・読む・消す（なければ null）", () => {
    const store = imageAutoFailureFile(home);
    const path = join(home, "images", IMAGE_AUTO_FAILURES_FILE);
    expect(IMAGE_AUTO_FAILURES_FILE).toBe(".auto-build-failures.json");
    expect(store.read()).toBeNull();
    store.write('{"version":1,"images":{}}');
    expect(readFileSync(path, "utf8")).toBe('{"version":1,"images":{}}');
    expect(store.read()).toBe('{"version":1,"images":{}}');
    // 書くときの一時ファイルは残さない
    expect(readdirSync(join(home, "images"))).toEqual([IMAGE_AUTO_FAILURES_FILE]);
    store.write(null);
    expect(existsSync(path)).toBe(false);
    expect(store.read()).toBeNull();
    store.write(null);
  });

  it("拒否：大きすぎるファイルは読まない（例外）", () => {
    mkdirSync(join(home, "images"), { recursive: true });
    writeFileSync(join(home, "images", IMAGE_AUTO_FAILURES_FILE), "x".repeat(256 * 1024 + 1));
    expect(() => imageAutoFailureFile(home).read()).toThrow();
  });

  it("拒否：ふつうのファイルでないもの（フォルダ）は読まない（例外）", () => {
    mkdirSync(join(home, "images", IMAGE_AUTO_FAILURES_FILE), { recursive: true });
    expect(() => imageAutoFailureFile(home).read()).toThrow(/ふつうのファイル/);
  });

  it.skipIf(process.platform === "win32")(
    "拒否：シンボリックリンクはたどらない（読まずに例外。POSIX だけ）",
    () => {
      mkdirSync(join(home, "images"), { recursive: true });
      const target = join(home, "elsewhere.json");
      writeFileSync(target, '{"version":1,"images":{}}');
      symlinkSync(target, join(home, "images", IMAGE_AUTO_FAILURES_FILE));
      expect(() => imageAutoFailureFile(home).read()).toThrow();
    },
  );

  it.skipIf(process.platform === "win32")("0600 で書く（POSIX だけ）", () => {
    imageAutoFailureFile(home).write('{"version":1,"images":{}}');
    expect(statSync(join(home, "images", IMAGE_AUTO_FAILURES_FILE)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")(
    "拒否：書くときは、前に置かれた一時ファイルの名前（リンク）を使わず、書く先のリンクもたどらない（POSIX だけ）",
    () => {
      const dir = join(home, "images");
      mkdirSync(dir, { recursive: true });
      const victim = join(home, "victim.txt");
      writeFileSync(victim, "keep");
      const path = join(dir, IMAGE_AUTO_FAILURES_FILE);
      symlinkSync(victim, `${path}.tmp-${process.pid}`);
      symlinkSync(victim, path);
      imageAutoFailureFile(home).write('{"version":1,"images":{}}');
      expect(readFileSync(victim, "utf8")).toBe("keep");
      expect(readFileSync(path, "utf8")).toBe('{"version":1,"images":{}}');
      // 書いたあと、乱数の名前の一時ファイルは残さない（前からあったものには触れない）
      expect(readdirSync(dir).sort()).toEqual(
        [IMAGE_AUTO_FAILURES_FILE, `${IMAGE_AUTO_FAILURES_FILE}.tmp-${process.pid}`].sort(),
      );
    },
  );
});

describe("D-384 の6：中身（fingerprint）は SHA-256 にして残す", () => {
  it("作り方の版と packages の SHA-256（16進の64字）。packages の並びには左右されず、変われば違う", () => {
    const fp = (packages: string[]) =>
      imageTargets([{ ...VM_DEV, packages }], () => null)[1]?.fingerprint as string;
    const base = imageTargets([VM_PLAIN], () => null)[0]?.fingerprint as string;
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(fp(["nodejs", "jq"])).toMatch(/^[0-9a-f]{64}$/);
    expect(fp(["nodejs", "jq"])).toBe(fp(["jq", "nodejs", "jq"]));
    expect(fp(["nodejs", "jq"])).not.toBe(fp(["nodejs"]));
    // packages の名前そのものは残さない
    expect(fp(["nodejs"])).not.toContain("nodejs");
  });
});

describe("D-383 の5・D-384 の7：Alpine にない名前（終了コード 4）と、ほかのプロセスが作っていた（5）", () => {
  const missing = (groups: Record<string, string[]>) =>
    formatPackagesMissing({ branch: "v3.23", groups: new Map(Object.entries(groups)) });

  it("部署を選ばずに作って 4 なら、ない名前のある部署は、その名前を理由に残して自動ではやり直さない（ベースはできたので数えない）", async () => {
    const h = harness({ groups: [VM_DEV] });
    await h.auto.check();
    expect(h.calls).toEqual([{ claudeVersion: "2.1.332" }]);
    await h.finish(4, { write: true, skip: ["dev"], lines: [missing({ dev: ["nodejs"] })] });
    const [base, dev] = h.auto.view().targets;
    expect(base).toMatchObject({ state: "ready", failures: 0 });
    expect(dev).toMatchObject({ state: "failed", failures: 3, retry_at: null });
    expect(dev?.failure).toContain("nodejs");
    expect(dev?.failure).toContain("v3.23");
    expect(dev?.failure).toContain("groups.yaml");
    // イメージがないので、その部署のタスクは待たせたまま（決めることに出す）
    expect(h.auto.waitOf("dev")).toBe("failed");
    h.advance(24 * 60 * MIN);
    for (let i = 0; i < 3; i++) await h.auto.check();
    expect(h.calls).toHaveLength(1);
    // ファイルにも残し、起動し直してもやり直さない
    expect(JSON.parse(h.file ?? "null").images["group:dev"]).toMatchObject({
      failures: 3,
      message: expect.stringContaining("nodejs"),
    });
    const again = harness({
      groups: h.groups,
      records: Object.fromEntries(h.records),
      file: h.file,
      now: h.now,
    });
    await again.auto.check();
    expect(again.calls).toEqual([]);
    expect(again.auto.view().targets[1]).toMatchObject({ state: "failed", retry_at: null });
  });

  it("--group で 4 のときも同じ。packages を直せば（中身が変わる）、すぐ作る", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    expect(h.calls).toEqual([{ group: "dev", claudeVersion: "2.1.332" }]);
    await h.finish(4, { lines: [missing({ dev: ["nodejs"] })] });
    expect(h.auto.view().targets[1]).toMatchObject({
      state: "failed",
      failures: 3,
      retry_at: null,
    });
    h.groups = [{ ...VM_DEV, packages: ["nodejs-current"] }];
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
  });

  it("拒否：4 でも決まった1行がなければ、ふつうの失敗として数える（15分後にやり直す）", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    await h.finish(4);
    expect(h.auto.view().targets[1]).toMatchObject({
      state: "failed",
      failures: 1,
      retry_at: new Date(h.now.getTime() + 15 * MIN).toISOString(),
    });
  });

  it("拒否：決まった1行の部署が、作り始めに対象にしたものでなければ、その部署の訳としては使わない", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    await h.finish(4, { lines: [missing({ ops: ["nope"] })] });
    expect(h.auto.view().targets[1]).toMatchObject({ failures: 1 });
    expect(h.auto.view().targets[1]?.retry_at).not.toBeNull();
  });

  it("拒否：作っているあいだに packages を変えたら、ない名前の失敗として数えず、新しい中身で作る", async () => {
    const h = harness({ groups: [VM_DEV], records: { base: baseRecord() } });
    await h.auto.check();
    h.groups = [{ ...VM_DEV, packages: ["jq"] }];
    await h.finish(4, { lines: [missing({ dev: ["nodejs"] })] });
    expect(h.calls).toHaveLength(2);
    expect(h.auto.view().targets[1]).toMatchObject({ state: "building", failures: 0 });
  });

  it("5（ほかのプロセスが作っていた）は失敗に数えず、1分は作り始めない（そのあと作る）", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    await h.finish(5);
    expect(h.auto.view().targets[0]).toMatchObject({ state: "queued", failures: 0 });
    expect(h.file).toBeNull();
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
    h.advance(MIN);
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
  });

  it("5 のあとでも、もう一度作る（retry）なら、すぐ作り始める", async () => {
    const h = harness({ groups: [VM_PLAIN] });
    await h.auto.check();
    await h.finish(5);
    h.auto.retry();
    await flush();
    expect(h.calls).toHaveLength(2);
  });
});
