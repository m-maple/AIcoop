import { IMAGE_RECIPE } from "@aicoop/box-gondolin";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { ApprovalFailure } from "../approvals/errors.ts";
import {
  type AutoImageGroup,
  createAutoImages,
  hostClaudeVersion,
  IMAGE_AUTO_RETRY_DELAYS_MS,
  type ImageRecord,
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
  readonly records: Map<string, ImageRecord>;
  groups: AutoImageGroup[];
  enabled: boolean;
  version: string | null;
  now: Date;
  kicks: number;
  /** ほかのプロセスが持っている images/.build.lock（D-346 の3） */
  lock: { readonly pid: number; readonly group: string | null } | null;
  /** 子の aicoop image build が読む設定（ディスク）。null なら制御サーバーの設定と同じ */
  disk: AutoImageGroup[] | null;
  /** いま作っているものを終える。成功なら、作り始めたときの設定で作ったものの記録を書く（write: false なら書かない） */
  finish(code: number, options?: { readonly write?: boolean }): Promise<void>;
  running(): boolean;
}

function harness(options: {
  groups: AutoImageGroup[];
  records?: Record<string, ImageRecord>;
  enabled?: boolean;
  available?: boolean;
  version?: string | null;
}): Harness {
  const records = new Map(Object.entries(options.records ?? {}));
  const calls: Harness["calls"] = [];
  let resolve: ((v: { exitCode: number | null }) => void) | undefined;
  let current: { group?: string; groups: AutoImageGroup[] } | undefined;
  const h = {
    groups: options.groups,
    enabled: options.enabled ?? true,
    version: options.version === undefined ? "2.1.332" : options.version,
    now: new Date("2026-12-11T00:00:00Z"),
    kicks: 0,
    lock: null,
    disk: null,
  } as Harness;
  const runner: ImageBuildRunner = (input) => {
    const call = {
      ...(input.group !== undefined && { group: input.group }),
      ...(input.claudeVersion !== undefined && { claudeVersion: input.claudeVersion }),
    };
    calls.push(call);
    // 子の aicoop image build は、作り始めたときの設定（ディスク）で作る
    current = { ...call, groups: [...(h.disk ?? h.groups)] };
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
    onFinished: (view) => auto?.finished(view),
  });
  auto = createAutoImages({
    builds,
    enabled: () => h.enabled,
    available: options.available !== false,
    groups: () => h.groups,
    readRecord: (group) => records.get(group ?? "base") ?? null,
    claudeVersion: async () => h.version,
    now: () => h.now,
    logger: pino({ level: "silent" }),
    lockHolder: () => h.lock,
    onChange: () => {
      h.kicks++;
    },
  });
  return Object.assign(h, {
    auto,
    builds,
    calls,
    records,
    async finish(code: number, finishOptions: { readonly write?: boolean } = {}) {
      const done = resolve;
      const call = current;
      resolve = undefined;
      if (done === undefined || call === undefined) throw new Error("作っていません");
      if (code === 0 && finishOptions.write !== false) writeRecords(call.group, call.groups);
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

    const start = h.now.getTime();
    h.now = new Date(start + 15 * MIN - 1);
    await h.auto.check();
    expect(h.calls).toHaveLength(1);
    h.now = new Date(start + 15 * MIN);
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
    await h.finish(1);
    expect(h.auto.view().targets[0]).toMatchObject({ state: "failed", failures: 2 });

    const second = h.now.getTime();
    h.now = new Date(second + 60 * MIN - 1);
    await h.auto.check();
    expect(h.calls).toHaveLength(2);
    h.now = new Date(second + 60 * MIN);
    await h.auto.check();
    expect(h.calls).toHaveLength(3);
    await h.finish(1);
    expect(h.auto.view().targets[0]).toMatchObject({
      state: "failed",
      failures: 3,
      retry_at: null,
    });

    // それより多くはやり直さない（1日たっても、何度見ても）
    h.now = new Date(h.now.getTime() + 24 * 60 * MIN);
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
    h.now = new Date(h.now.getTime() + 15 * MIN);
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
      h.now = new Date(h.now.getTime() + 2 * 60 * MIN);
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
      h.now = new Date(h.now.getTime() + 2 * 60 * MIN);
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
});
