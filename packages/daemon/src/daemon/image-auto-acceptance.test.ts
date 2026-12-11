/**
 * D-346〜D-350：箱のイメージを、制御サーバーが自動で作る（本物の daemon と、承認アプリと同じ HTTP の流れ）。
 *
 * - `aicoop image build` の代わりに、作り終えたらイメージの記録を書く偽物を差し込む（本物の Gondolin は動かさない）
 * - ホストの Claude Code の版（D-348）も差し込む（本物の claude は動かさない）
 * - 作れなかったあとのやり直しの間（15分・60分。D-349）は、image-auto.test.ts で確かめる
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_METADATA_FILE, IMAGE_RECIPE, imageDir } from "@aicoop/box-gondolin";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { IMAGE_AUTO_FAILURES_FILE } from "../setup/image-auto.ts";
import type { ImageBuildRunner } from "../setup/image-build.ts";
import { type Browser, browser } from "../testing/browser.ts";
import { fakeClaudeLoginNear } from "../testing/claude-login.ts";
import { writeCompanyFiles } from "../testing/company-config.ts";
import { unusedVmDriver } from "../testing/daemon.ts";
import { type FakeStartRun, fakeStartRun } from "../testing/fake-start-run.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

const HOST_VERSION = "2.1.332";

let dir: TempDir;
let home: string;
let daemon: DaemonHandle;
let owner: Browser;
let fake: FakeStartRun;

/** 偽の aicoop image build に頼んだもの */
const requests: Array<{ group?: string; claudeVersion?: string; fallbackLatest?: boolean }> = [];
let finishBuild: ((code: number) => void) | undefined;

/** D-352 の7：止められて残った作りかけ（生きていない pid のもの）と、いま動いているプロセスのもの */
let deadLeftover: string;
let liveLeftover: string;

const read = (relative: string) => readFileSync(join(home, relative), "utf8");
const bearer = (req: TestRequest) => apiRequest(daemon.port, { token: daemon.token, ...req });

function writeRecord(group: string | undefined, groupPackages: readonly string[]) {
  const d = imageDir(home, group);
  mkdirSync(d, { recursive: true });
  writeFileSync(
    join(d, IMAGE_METADATA_FILE),
    JSON.stringify({
      recipe: IMAGE_RECIPE,
      groupPackages,
      claudeCodeVersion: HOST_VERSION,
      builtAt: "2026-12-11T00:00:00.000Z",
    }),
  );
}

/** いまの groups.yaml の部署の packages */
function packagesOf(): Record<string, string[]> {
  const groups = (parse(read("groups.yaml")) as { groups: Record<string, { packages?: string[] }> })
    .groups;
  return Object.fromEntries(Object.entries(groups).map(([id, g]) => [id, g.packages ?? []]));
}

/** 作り終えたら、作ったものの記録を書く（部署を選ばなければ、ベースと packages のある部署のすべて） */
const runImageBuild: ImageBuildRunner = ({ group, claudeVersion, fallbackLatest }) => {
  requests.push({
    ...(group !== undefined && { group }),
    ...(claudeVersion !== undefined && { claudeVersion }),
    ...(fallbackLatest === true && { fallbackLatest }),
  });
  return new Promise((resolve) => {
    finishBuild = (code) => {
      finishBuild = undefined;
      if (code === 0) {
        const packages = packagesOf();
        if (group === undefined) {
          writeRecord(undefined, []);
          for (const [id, p] of Object.entries(packages)) {
            if (p.length > 0) writeRecord(id, [...p].sort());
          }
        } else {
          writeRecord(group, [...(packages[group] ?? [])].sort());
        }
      }
      resolve({ exitCode: code });
    };
  });
};

async function waitFor<T>(what: string, check: () => Promise<T | undefined> | T | undefined) {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() - start > 5000) throw new Error(`${what} を待ちきれませんでした`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function createTask(member: string) {
  const res = await bearer({
    method: "POST",
    path: "/tasks",
    body: { member, purpose: "README の誤字を直す", done_when: "直した" },
  });
  expect(res.status, res.text).toBe(201);
  return res.json.task.id as string;
}

const taskOf = async (id: string) => (await bearer({ path: `/tasks/${id}` })).json.task;

async function setDevPackages(packages: string[]) {
  const file = parse(read("groups.yaml")) as { groups: Record<string, Record<string, unknown>> };
  file.groups.dev = { ...file.groups.dev, packages };
  writeFileSync(join(home, "groups.yaml"), stringify(file));
  const res = await owner.post("/reload", {});
  expect(res.status, res.text).toBe(200);
}

beforeAll(async () => {
  dir = tempDir();
  home = join(dir.path, ".aicoop");
  // 開発部・営業部は box: vm（packages なし）
  writeCompanyFiles(home);
  deadLeftover = `${imageDir(home)}.building-99999999-ab12`;
  liveLeftover = `${imageDir(home, "dev")}.building-${process.pid}-cd34`;
  mkdirSync(deadLeftover, { recursive: true });
  mkdirSync(liveLeftover, { recursive: true });
  fake = fakeStartRun();
  daemon = await startDaemon({
    claudeLogin: fakeClaudeLoginNear(home),
    home,
    startRun: fake.startRun,
    drivers: { vm: unusedVmDriver },
    port: 0,
    setup: {
      host: {
        platform: "linux",
        arch: "x64",
        which: (command) => `/usr/bin/${command}`,
        canAccess: () => true,
        windowsHost: { isWsl: () => false, networkingMode: () => null },
      },
      runImageBuild,
      claudeVersion: async () => HOST_VERSION,
    },
  });
  owner = browser(daemon.port);
  await owner.pair(daemon.token, "オーナーのPC");
  const login = await owner.login();
  expect(login.status, login.text).toBe(200);
}, 30_000);

afterAll(async () => {
  finishBuild?.(1);
  await daemon?.stop();
  dir?.cleanup();
});

describe("D-346〜D-350：要る箱のイメージを自動で作り、そのあいだ部署の仕事は待つ", () => {
  it("D-352 の7：起動したとき、止められて残った作りかけ（名前の pid が生きていないもの）を消す。拒否：動いているプロセスのものは消さない", () => {
    expect(existsSync(deadLeftover)).toBe(false);
    expect(existsSync(liveLeftover)).toBe(true);
  });

  it("起動したらベースを（ホストの版で）作り始め、vm の部署のタスクは失敗せずに待つ。作り終えたら自動で始まる", async () => {
    await waitFor("ベースを作り始める", () => (requests.length > 0 ? true : undefined));
    // D-385：ホストの版の musl 版がなければ最新を入れるよう頼む
    expect(requests).toEqual([{ claudeVersion: HOST_VERSION, fallbackLatest: true }]);

    const id = await createTask("dev-implementer");
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.running()).toEqual([]);
    const waiting = await taskOf(id);
    expect(waiting).toMatchObject({ status: "queued", image_wait: "building" });

    // 準備の画面：作っているあいだは working（準備の残りに数えない）。自動で始めたものとして進み具合を出す
    const setup = await owner.get("/setup");
    expect(setup.status, setup.text).toBe(200);
    const image = setup.json.steps.find((s: { id: string }) => s.id === "image");
    expect(image.ok).toBe(true);
    expect(image.items.find((i: { id: string }) => i.id === "image:base")).toMatchObject({
      ok: false,
      working: true,
    });
    expect(setup.json.image_build).toMatchObject({ state: "running", auto: true, group: null });
    expect(setup.json.image_auto).toMatchObject({
      enabled: true,
      available: true,
      targets: [{ group: null, state: "building", reason: "missing" }],
    });

    finishBuild?.(0);
    await waitFor("タスクが始まる", () => (fake.running().includes(id) ? true : undefined));
    expect((await taskOf(id)).image_wait).toBeUndefined();
    await fake.finish(id);
    const after = await owner.get("/setup");
    expect(after.json.image_auto.targets).toEqual([
      expect.objectContaining({ group: null, state: "ready", claude_code_version: HOST_VERSION }),
    ]);
  });

  it("拒否：記録と同じなら、読み直しても作り直さない", async () => {
    const before = requests.length;
    expect((await owner.post("/reload", {})).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(requests).toHaveLength(before);
  });

  it("部署の packages が変わったら（読み直し）、その部署のイメージだけを作り直し、その部署の仕事だけを待たせる", async () => {
    const before = requests.length;
    await setDevPackages(["jq"]);
    await waitFor("部署のイメージを作り始める", () =>
      requests.length > before ? true : undefined,
    );
    expect(requests.at(-1)).toEqual({
      group: "dev",
      claudeVersion: HOST_VERSION,
      fallbackLatest: true,
    });

    const dev = await createTask("dev-implementer");
    const sales = await createTask("sales-researcher");
    await waitFor("営業部のタスクが始まる", () =>
      fake.running().includes(sales) ? true : undefined,
    );
    expect(await taskOf(dev)).toMatchObject({ status: "queued", image_wait: "building" });
    await fake.finish(sales);

    finishBuild?.(0);
    await waitFor("開発部のタスクが始まる", () =>
      fake.running().includes(dev) ? true : undefined,
    );
    await fake.finish(dev);
    expect(requests).toHaveLength(before + 1);
  });

  it("D-349：作れなかったら準備の画面に理由を出して待ち続け、もう一度作る（PC のブラウザのセッションだけ）で作り直す", async () => {
    const before = requests.length;
    await setDevPackages(["jq", "nope-not-in-alpine"]);
    await waitFor("作り始める", () => (requests.length > before ? true : undefined));
    finishBuild?.(1);
    const failed = await waitFor("失敗が出る", async () => {
      const res = await owner.get("/setup");
      const dev = res.json.image_auto.targets.find((t: { group: string }) => t.group === "dev");
      return dev?.state === "failed" ? res.json : undefined;
    });
    const devItem = failed.steps
      .flatMap((s: { items: Array<{ id: string }> }) => s.items)
      .find((i: { id: string }) => i.id === "image:dev");
    expect(devItem.working).toBeUndefined();
    expect(devItem.message).toContain("自動で作れませんでした");
    expect(failed.ready).toBe(false);
    // 15分たつまで、自動ではやり直さない
    expect(requests).toHaveLength(before + 1);
    // D-384：作れなかった数を images/.auto-build-failures.json に残す（起動し直しても数え直さない）
    const saved = JSON.parse(read(`images/${IMAGE_AUTO_FAILURES_FILE}`));
    expect(saved.images["group:dev"]).toMatchObject({ failures: 1 });

    // 拒否：Bearer・本文つき・Origin の違うものでは作り直さない
    expect((await bearer({ method: "POST", path: "/images/auto/retry", body: {} })).status).toBe(
      401,
    );
    expect((await owner.post("/images/auto/retry", { group: "dev" })).status).toBe(400);
    expect(
      (await owner.post("/images/auto/retry", {}, { origin: "http://evil.example" })).status,
    ).toBe(403);
    expect(requests).toHaveLength(before + 1);

    const retried = await owner.post("/images/auto/retry", {});
    expect(retried.status, retried.text).toBe(202);
    await waitFor("作り直し始める", () => (requests.length > before + 1 ? true : undefined));
    // もう一度作るで、数を消す（ファイルも消す）
    expect(existsSync(join(home, "images", IMAGE_AUTO_FAILURES_FILE))).toBe(false);
    expect(requests.at(-1)).toEqual({
      group: "dev",
      claudeVersion: HOST_VERSION,
      fallbackLatest: true,
    });
    finishBuild?.(0);
  });
});
