/**
 * 部署の背景（5.18、D-196〜D-198）の受け入れ条件を、本物の daemon・本物の実行・偽の CEO（道具ゲートを本当に呼ぶ）と、
 * CLI と同じ HTTP の道（Bearer）で確かめる。
 *
 * - CEO の割り当ては承認なしで効き、オーナーの選択はそれより強い。「CEO に任せる」で CEO の割り当てに戻る
 * - get_org で部署ごとの背景が読める
 * - 部署を groups.yaml から消して読み直す・起動し直すと、その部署の割り当てが消える
 * - 監査ログ background.set
 *
 * 中継（スマホ）・PC のブラウザからの道は api/routes/backgrounds.test.ts。
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { listGroupBackgrounds } from "../db/backgrounds.ts";
import { openStateDb } from "../db/open.ts";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { withLaterPhaseMembers } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";

let t: TestDaemon;

/** CEO の偽の Claude Code の動き（テストごとに差し替える） */
let ceoBehavior: FakeClaude | undefined;
const toolResults: Array<{ name: string; result: CallToolResult }> = [];
const dispatch: FakeClaude = async (claude) => {
  if (claude.spec.memberId === "ceo" && ceoBehavior !== undefined) return ceoBehavior(claude);
  claude.emit(fakeEvents.init(`sess-${claude.spec.memberId}`));
  claude.emit(fakeEvents.result({ result: "わかりました" }));
  return 0;
};

/** CEO が道具を順に呼び、返事の文で終える */
function ceoCalls(calls: Array<[string, Record<string, unknown>]>): FakeClaude {
  return async (claude) => {
    claude.emit(fakeEvents.init("sess-ceo"));
    for (const [name, args] of calls) {
      toolResults.push({ name, result: await claude.callTool(name, args) });
    }
    claude.emit(fakeEvents.result({ result: "割り当てました" }));
    return 0;
  };
}

// biome-ignore lint/suspicious/noExplicitAny: テストで形を確かめるため
const parse = (r: CallToolResult): any => JSON.parse((r.content[0] as { text: string }).text);

async function waitTask(taskId: string, statuses: string[]) {
  const started = Date.now();
  for (;;) {
    const task = (await t.api({ path: `/tasks/${taskId}` })).json.task;
    if (statuses.includes(task.status)) return task;
    if (Date.now() - started > 20_000) throw new Error(`タスク ${taskId} は ${task.status} のまま`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** CEO に頼み、ターンが終わるまで待って、呼んだ道具の結果を返す */
async function ceoDoes(calls: Array<[string, Record<string, unknown>]>) {
  toolResults.length = 0;
  ceoBehavior = ceoCalls(calls);
  const res = await t.api({ method: "POST", path: "/ceo/messages", body: { message: "背景を" } });
  expect(res.status, res.text).toBe(201);
  const task = await waitTask(res.json.task.id, ["done", "done_without_report", "failed"]);
  expect(task.status).toBe("done");
  return toolResults.map((r) => ({
    name: r.name,
    isError: r.result.isError === true,
    value: parse(r.result),
  }));
}

async function groupView(id: string) {
  const res = await t.api({ path: "/backgrounds" });
  expect(res.status, res.text).toBe(200);
  return res.json.groups.find((g: { group_id: string }) => g.group_id === id);
}

async function ownerChooses(group: string, background: string | null) {
  const res = await t.api({ method: "POST", path: `/backgrounds/${group}`, body: { background } });
  expect(res.status, res.text).toBe(200);
  return res.json.group;
}

/** state.db の group_backgrounds の部署（daemon と別の接続で読む） */
function storedGroups(): string[] {
  const db = openStateDb(aicoopPaths(t.company.home).stateDb);
  try {
    return listGroupBackgrounds(db)
      .map((r) => r.groupId)
      .sort();
  } finally {
    db.close();
  }
}

async function backgroundAudits() {
  const res = await t.api({ path: "/audit?limit=1000" });
  expect(res.status, res.text).toBe(200);
  return (
    res.json.entries as Array<{ kind: string; actor: string; subject: string; data: unknown }>
  )
    .filter((e) => e.kind === "background.set")
    .map((e) => ({ actor: e.actor, subject: e.subject, data: e.data }));
}

/** groups.yaml・members.yaml から部署 design（とその社員）を消して書く（コメントは落ちる） */
function removeDesign(): { groups: string; members: string } {
  const before = { groups: t.company.read("groups.yaml"), members: t.company.read("members.yaml") };
  const groups = parseYaml(before.groups) as { groups: Record<string, unknown> };
  delete groups.groups.design;
  const members = parseYaml(before.members) as {
    members: Record<string, { group: string }>;
  };
  for (const [id, m] of Object.entries(members.members)) {
    if (m.group === "design") delete members.members[id];
  }
  t.company.write("groups.yaml", stringifyYaml(groups));
  t.company.write("members.yaml", stringifyYaml(members));
  return before;
}

const drivers = () => ({
  vm: new FakeBoxDriver(dispatch),
  none: new FakeBoxDriver(dispatch, "none"),
  srt: new FakeBoxDriver(dispatch, "srt"),
});

beforeAll(async () => {
  t = await startTestDaemon({
    // 開発部・営業部・役員室・デザイン部・CEO
    company: {
      transform: (target, text) =>
        withLaterPhaseMembers(target, text).replace(/^ {4}packages: .*\n/m, ""),
    },
    startRun: createStartRun({ stopWaitMs: 2000 }),
    daemon: { drivers: drivers() },
  });
}, 30_000);
afterAll(async () => {
  await t?.cleanup();
});

describe("5.18 の受け入れ条件・D-196〜D-198：効く順", () => {
  it("だれも決めていなければ、部署 ceo（社長室・ホーム）・executives・dev・sales・design は既定", async () => {
    const res = await t.api({ path: "/backgrounds" });
    expect(res.status, res.text).toBe(200);
    const effective = Object.fromEntries(
      res.json.groups.map((g: { group_id: string; background: string; source: string }) => [
        g.group_id,
        `${g.background}:${g.source}`,
      ]),
    );
    expect(effective).toMatchObject({
      ceo: "office:default",
      executives: "boardroom:default",
      dev: "dev:default",
      sales: "sales:default",
    });
    expect(Object.keys(effective)).toContain("design");
  });

  it("CEO が set_group_background で割り当てると、オーナーの承認なしにすぐ効く", async () => {
    const [result] = await ceoDoes([
      ["set_group_background", { group: "design", background: "studio" }],
    ]);
    expect(result).toMatchObject({
      isError: false,
      value: { ok: true, effective: "studio", set_by: "ceo" },
    });
    expect(await groupView("design")).toMatchObject({
      background: "studio",
      source: "ceo",
      ceo: "studio",
    });
  }, 30_000);

  it("オーナーが選んだ部署では、CEO の割り当ては保存されるが効かず「オーナーが選んだ背景が優先されています」と返る", async () => {
    expect(await ownerChooses("design", "lounge")).toMatchObject({
      background: "lounge",
      source: "owner",
    });
    const [result] = await ceoDoes([
      ["set_group_background", { group: "design", background: "library" }],
    ]);
    expect(result?.isError).toBe(false);
    expect(result?.value.message).toContain("オーナーが選んだ背景が優先されています");
    expect(await groupView("design")).toMatchObject({
      background: "lounge",
      source: "owner",
      owner: "lounge",
      ceo: "library",
    });
  }, 30_000);

  it("オーナーが「CEO に任せる」にすると、CEO の割り当てが効く", async () => {
    expect(await ownerChooses("design", null)).toMatchObject({
      background: "library",
      source: "ceo",
    });
  });

  it("CEO の get_org に、部署ごとの効いている背景・決めた者・CEO の割り当てと、背景の一覧が出る", async () => {
    await ownerChooses("ceo", "lounge");
    const [result] = await ceoDoes([["get_org", {}]]);
    expect(result?.isError).toBe(false);
    const backgrounds = result?.value.backgrounds;
    expect(backgrounds.choices).toHaveLength(7);
    expect(backgrounds.groups).toEqual(
      expect.arrayContaining([
        { group: "design", background: "library", set_by: "ceo", ceo_choice: "library" },
        { group: "ceo", background: "lounge", set_by: "owner", ceo_choice: null },
        { group: "dev", background: "dev", set_by: "default", ceo_choice: null },
      ]),
    );
  }, 30_000);

  it("拒否：CEO が知らない部署・背景を割り当てると invalid_input で、何も変わらない", async () => {
    const before = await t.api({ path: "/backgrounds" });
    const results = await ceoDoes([
      ["set_group_background", { group: "marketing", background: "office" }],
      ["set_group_background", { group: "dev", background: "beach" }],
    ]);
    expect(results.map((r) => [r.isError, r.value.error])).toEqual([
      [true, "invalid_input"],
      [true, "invalid_input"],
    ]);
    expect((await t.api({ path: "/backgrounds" })).json).toEqual(before.json);
  }, 30_000);

  it("監査ログ background.set に、CEO（member:ceo）とオーナー（owner:cli）の変化が残る", async () => {
    const audits = await backgroundAudits();
    expect(audits).toEqual([
      {
        actor: "member:ceo",
        subject: "design",
        data: { chooser: "ceo", background: "studio", previous: null, by: "member:ceo" },
      },
      {
        actor: "owner:cli",
        subject: "design",
        data: { chooser: "owner", background: "lounge", previous: null, by: "owner:cli" },
      },
      {
        actor: "member:ceo",
        subject: "design",
        data: { chooser: "ceo", background: "library", previous: "studio", by: "member:ceo" },
      },
      {
        actor: "owner:cli",
        subject: "design",
        data: { chooser: "owner", background: null, previous: "lounge", by: "owner:cli" },
      },
      {
        actor: "owner:cli",
        subject: "ceo",
        data: { chooser: "owner", background: "lounge", previous: null, by: "owner:cli" },
      },
    ]);
  });
});

describe("5.18 の2・D-196 の5：部署を消したら割り当ても消す", () => {
  it("groups.yaml から部署を消して読み直すと割り当てが消え、同じ ID で作り直した部署は既定になる", async () => {
    await ownerChooses("design", "office");
    expect(storedGroups()).toEqual(["ceo", "design"]);

    const before = removeDesign();
    const reloaded = await t.api({ method: "POST", path: "/reload", body: {} });
    expect(reloaded.status, reloaded.text).toBe(200);
    expect(storedGroups()).toEqual(["ceo"]);
    expect(await groupView("design")).toBeUndefined();
    // 消えた部署は選べない
    const res = await t.api({
      method: "POST",
      path: "/backgrounds/design",
      body: { background: "dev" },
    });
    expect(res.status).toBe(404);

    // 同じ ID で作り直す
    t.company.write("groups.yaml", before.groups);
    t.company.write("members.yaml", before.members);
    expect((await t.api({ method: "POST", path: "/reload", body: {} })).status).toBe(200);
    expect(await groupView("design")).toMatchObject({ source: "default", owner: null, ceo: null });
    expect(await groupView("ceo")).toMatchObject({ background: "lounge", source: "owner" });
  });

  it("止まっているあいだに groups.yaml から消えた部署の割り当ては、起動したときに消す", async () => {
    await ownerChooses("design", "sales");
    expect(storedGroups()).toEqual(["ceo", "design"]);
    await t.daemon.stop();
    removeDesign();
    const next = await startTestDaemon({
      existing: { dir: t.dir, company: t.company },
      startRun: createStartRun({ stopWaitMs: 2000 }),
      daemon: { drivers: drivers() },
    });
    t = next;
    expect(storedGroups()).toEqual(["ceo"]);
    expect(await groupView("design")).toBeUndefined();
  }, 30_000);
});
