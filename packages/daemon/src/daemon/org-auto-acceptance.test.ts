/**
 * CEO の組織の提案のうち、部署の上限の中の案は承認なしで効かせる（5.11 の7・5.15 の6・5.8 の11の6、
 * D-236〜D-240）の受け入れ条件を、本物の daemon・本物の実行・偽の CEO（道具ゲートを本当に呼ぶ）と、
 * 承認アプリと同じ HTTP の流れ（端末の登録 → ログイン）で確かめる。
 *
 * 承認を待つ案の流れ（署名・stale・却下・期限切れ）は org-acceptance.test.ts（`ceo.org_changes: approve`）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createStartRun } from "../run/execute.ts";
import { type Browser, browser } from "../testing/browser.ts";
import { withLaterPhaseMembers } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";

let t: TestDaemon;
let owner: Browser;

let ceoBehavior: FakeClaude | undefined;
const toolResults: Array<{ name: string; result: CallToolResult }> = [];
const dispatch: FakeClaude = async (claude) => {
  if (claude.spec.memberId === "ceo" && ceoBehavior !== undefined) return ceoBehavior(claude);
  claude.emit(fakeEvents.init(`sess-${claude.spec.memberId}`));
  claude.emit(fakeEvents.result({ result: "わかりました" }));
  return 0;
};

function ceoCalls(
  calls: Array<[string, Record<string, unknown>]>,
  reply = "変えました",
): FakeClaude {
  return async (claude) => {
    claude.emit(fakeEvents.init("sess-ceo"));
    for (const [name, args] of calls) {
      toolResults.push({ name, result: await claude.callTool(name, args) });
    }
    claude.emit(fakeEvents.result({ result: reply }));
    return 0;
  };
}

// biome-ignore lint/suspicious/noExplicitAny: テストで形を確かめるため
const parse = (r: CallToolResult): any => JSON.parse((r.content[0] as { text: string }).text);
const read = (relative: string) => readFileSync(join(t.company.home, relative), "utf8");
const ORG_FILES = ["groups.yaml", "roles.yaml", "members.yaml", "triggers.yaml"];
const snapshot = () => ORG_FILES.map(read);

async function waitTask(taskId: string, statuses: string[]) {
  const started = Date.now();
  for (;;) {
    const task = (await t.api({ path: `/tasks/${taskId}` })).json.task;
    if (statuses.includes(task.status)) return task;
    if (Date.now() - started > 20_000) throw new Error(`タスク ${taskId} は ${task.status} のまま`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function say(message: string) {
  const res = await t.api({ method: "POST", path: "/ceo/messages", body: { message } });
  expect(res.status, res.text).toBe(201);
  await waitTask(res.json.task.id, ["done", "done_without_report", "failed"]);
  return res.json as { conversation_id: string; task: { id: string }; message_id: string };
}

/** CEO に案を1つ出させて、道具の答えと会話を返す */
async function propose(reason: string, changes: unknown[]) {
  toolResults.length = 0;
  ceoBehavior = ceoCalls([["propose_org_change", { reason, changes }]]);
  const said = await say(reason);
  return { result: parse(toolResults[0]?.result as CallToolResult), said };
}

async function messagesOf(conversationId: string) {
  const res = await t.api({ path: `/conversations/${conversationId}/messages?limit=500` });
  expect(res.status, res.text).toBe(200);
  return res.json;
}

async function auditOf(subject: string) {
  const res = await t.api({ path: "/audit?limit=1000" });
  expect(res.status, res.text).toBe(200);
  return (
    res.json.entries as Array<{ actor: string; kind: string; subject: string; data: unknown }>
  ).filter((e) => e.subject === subject);
}

async function ceoTaskCount(): Promise<number> {
  const res = await t.api({ path: "/tasks?limit=500" });
  return (res.json.tasks as Array<{ member_id: string }>).filter((x) => x.member_id === "ceo")
    .length;
}

async function rejectIfPending(id: string) {
  const shown = await owner.get(`/org/proposals/${id}`);
  if (shown.json.status !== "pending_owner") return;
  const intent = await owner.post("/approvals/intent", {
    type: "org_change",
    id,
    decision: "reject",
  });
  expect(intent.status, intent.text).toBe(200);
  const response = owner.auth.getAssertion(intent.json.options as never);
  const done = await owner.post("/approvals/assert", { payload: intent.json.payload, response });
  expect(done.status, done.text).toBe(200);
}

beforeAll(async () => {
  t = await startTestDaemon({
    company: {
      transform: (target, text) => {
        const next = withLaterPhaseMembers(target, text).replace(/^ {4}packages: .*\n/m, "");
        // D-236 の(d)を確かめるため、開発部は「必ず部長を通す」にしておく
        return target === "groups.yaml"
          ? next.replace('    name: "開発部"\n', '    name: "開発部"\n    require_review: true\n')
          : next;
      },
    },
    startRun: createStartRun({ stopWaitMs: 2000 }),
    daemon: {
      drivers: {
        vm: new FakeBoxDriver(dispatch),
        none: new FakeBoxDriver(dispatch, "none"),
        srt: new FakeBoxDriver(dispatch, "srt"),
      },
    },
  });
  owner = browser(t.daemon.port);
  await owner.pair(t.daemon.token, "オーナーのPC");
  const login = await owner.login();
  expect(login.status, login.text).toBe(200);
}, 30_000);
afterAll(async () => {
  await t?.cleanup();
});
beforeEach(() => {
  ceoBehavior = undefined;
});

describe("5.11 の7・D-236・D-237：部署の上限の中の案は、承認なしですぐ効く", () => {
  it("採用と役職の変更は答えで applied・approval none になり、書いて読み直し、会話に差分のカードが出る。CEO のターンは作らない", async () => {
    const { result, said } = await propose("調査を厚くしたい\n2行目は出さない", [
      {
        type: "hire",
        member: "sales-researcher-2",
        name: "調査AI 2",
        group: "sales",
        role: "researcher",
        instructions: "丁寧に調べる",
      },
      { type: "role_update", role: "reviewer", model: "opus", instructions: "# 新しいやり方\n" },
    ]);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ status: "applied", approval: "none", approval_reasons: [] });
    expect(result.message).toContain("部署の上限の中なので、承認なしで効きました");
    // 会話のターン（このタスク）は終わっている。ここから CEO のタスクが増えないこと
    const tasksBefore = await ceoTaskCount();

    // 書いた（承認を待たない）
    expect(parseYaml(read("members.yaml")).members["sales-researcher-2"]).toMatchObject({
      group: "sales",
      role: "researcher",
    });
    expect(read("prompts/members/sales-researcher-2.md")).toBe("丁寧に調べる\n");
    expect(read("prompts/roles/reviewer.md")).toBe("# 新しいやり方\n");
    const org = await owner.get("/org");
    expect(org.json.members.some((m: { id: string }) => m.id === "sales-researcher-2")).toBe(true);
    expect(org.json.ceo_org_changes).toBe("auto_within_ceiling");
    // あなたの判断待ちには入らない（D-240 の2）
    expect(org.json.pending_proposals).toBe(0);
    const pending = await owner.get("/org/proposals?status=pending_owner");
    expect(pending.json.proposals).toEqual([]);

    // 会話：「承認なしで効きました」の system の発言と、効いた案（差分の要約つき）
    const listed = await messagesOf(said.conversation_id);
    const notice = listed.messages.find(
      (m: { proposal_id: string | null }) => m.proposal_id === result.proposal_id,
    );
    expect(notice).toMatchObject({ author: "system" });
    expect(notice.body).toBe(
      `組織の提案 ${result.proposal_id} を出しました。部署の上限の中なので、オーナーの承認なしで効きました：調査を厚くしたい`,
    );
    const card = listed.proposals.find((p: { id: string }) => p.id === result.proposal_id);
    expect(card).toMatchObject({
      status: "applied",
      approval: "none",
      approval_reasons: [],
      decided_by: "member:ceo",
      reverted_at: null,
    });
    // 戻すファイルはパスだけ出す（書く前の中身は返さない）
    expect([...card.applied_paths].sort()).toEqual([
      "members.yaml",
      "prompts/members/sales-researcher-2.md",
      "prompts/roles/reviewer.md",
      "roles.yaml",
    ]);
    expect(card).not.toHaveProperty("applied_files");
    expect(
      card.summary.permissions.some(
        (p: { member_id: string }) => p.member_id === "sales-researcher-2",
      ),
    ).toBe(true);

    // 監査ログ（D-237 の5）：CEO が作って効かせ、approval: none。承認（approval）の行はない
    const audit = await auditOf(result.proposal_id);
    expect(
      audit
        .filter((e) => e.kind === "org_proposal.state")
        .map(({ actor, kind, subject, data }) => ({ actor, kind, subject, data })),
    ).toEqual([
      {
        actor: "member:ceo",
        kind: "org_proposal.state",
        subject: result.proposal_id,
        data: { from: null, to: "pending_owner", by: "member:ceo", approval: "none" },
      },
      {
        actor: "member:ceo",
        kind: "org_proposal.state",
        subject: result.proposal_id,
        data: { from: "pending_owner", to: "applied", by: "member:ceo", approval: "none" },
      },
    ]);
    const change = audit.find((e) => e.kind === "config.change");
    expect(change?.actor).toBe("member:ceo");
    expect(audit.some((e) => e.kind === "approval")).toBe(false);

    // CEO のターン・タスクは作らない（利用枠を使わない。D-237 の3）
    await new Promise((r) => setTimeout(r, 300));
    expect(await ceoTaskCount()).toBe(tasksBefore);
    const after = await messagesOf(said.conversation_id);
    expect(after.turns.some((x: { message_id: string }) => x.message_id === notice.id)).toBe(false);
  }, 60_000);

  it("CEO の get_status の最近の案に approval が出る", async () => {
    toolResults.length = 0;
    ceoBehavior = ceoCalls([
      [
        "propose_org_change",
        {
          reason: "名前を変える",
          changes: [{ type: "update", member: "sales-researcher", name: "調査AI（改）" }],
        },
      ],
      ["get_status", {}],
    ]);
    await say("名前を変えて");
    const proposed = parse(toolResults[0]?.result as CallToolResult);
    expect(proposed.status).toBe("applied");
    const status = parse(toolResults[1]?.result as CallToolResult);
    expect(status.org_proposals.recent[0]).toMatchObject({
      proposal_id: proposed.proposal_id,
      status: "applied",
      approval: "none",
    });
  }, 30_000);
});

describe("5.11 の7・D-236：承認が要る案は、今までどおり承認を待ち、設定は変わらない（拒否側）", () => {
  it.each<[string, unknown[], RegExp]>([
    [
      "部署の上限（ceiling）を広げる",
      [
        {
          type: "group_update",
          group: "sales",
          ceiling: [{ op: "web.read" }, { op: "gmail.message.read" }],
        },
      ],
      /上限（ceiling）/,
    ],
    [
      "箱の種類を vm から srt にする",
      [{ type: "group_update", group: "sales", box: "srt" }],
      /箱の種類（box）/,
    ],
    [
      "必ず部長を通す（require_review）をやめる",
      [{ type: "group_update", group: "dev", require_review: false }],
      /require_review/,
    ],
    ["部署を作る", [{ type: "group_create", group: "ops", name: "運用部" }], /部署「ops」を作る/],
    [
      "採用と上限の変更が混ざった案（案ごと承認を待つ）",
      [
        {
          type: "hire",
          member: "sales-mixed",
          name: "混ざりAI",
          group: "sales",
          role: "researcher",
        },
        { type: "group_update", group: "sales", cpus: 4 },
      ],
      /cpus/,
    ],
  ])(
    "%s 案は pending_owner・approval owner と理由を返し、ファイルは変わらない",
    async (_label, changes, reason) => {
      const before = snapshot();
      const { result, said } = await propose("案を試す", changes);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.status).toBe("pending_owner");
      expect(result.approval).toBe("owner");
      expect(result.approval_reasons.join("\n")).toMatch(reason);
      expect(snapshot()).toEqual(before);
      expect(read("members.yaml")).not.toContain("sales-mixed");
      // 承認を待つ案は、判断待ちに入る
      const pending = await owner.get("/org/proposals?status=pending_owner");
      const shown = pending.json.proposals.find((p: { id: string }) => p.id === result.proposal_id);
      expect(shown).toMatchObject({ approval: "owner", status: "pending_owner" });
      // 会話の発言は、承認を待つ文
      const listed = await messagesOf(said.conversation_id);
      const notice = listed.messages.find(
        (m: { proposal_id: string | null }) => m.proposal_id === result.proposal_id,
      );
      expect(notice.body).toContain("オーナーの承認を待っています");
      // 監査ログは CEO が作った1行だけ（approval: owner）
      const audit = await auditOf(result.proposal_id);
      expect(audit.map((e) => [e.kind, e.data])).toEqual([
        [
          "org_proposal.state",
          { from: null, to: "pending_owner", by: "member:ceo", approval: "owner" },
        ],
      ]);
      await rejectIfPending(result.proposal_id);
      expect(snapshot()).toEqual(before);
    },
    60_000,
  );

  it("誤りのある案（ない役職への採用・上限の中でも検証に通らない案）は効かせず、理由を CEO に返し、何も残さない", async () => {
    const before = snapshot();
    const listBefore = (await owner.get("/org/proposals")).json.proposals.length;
    const bad = await propose("誤りを試す", [
      { type: "hire", member: "x-ai", name: "X", group: "sales", role: "no-such-role" },
    ]);
    expect(bad.result).toMatchObject({ error: "invalid_input" });
    expect(bad.result.message).toContain("no-such-role");
    const invalid = await propose("誤りを試す2", [
      { type: "role_update", role: "reviewer", allow: [{ op: "no.such.op" }] },
    ]);
    expect(invalid.result).toMatchObject({ error: "invalid_input" });
    expect(snapshot()).toEqual(before);
    expect((await owner.get("/org/proposals")).json.proposals.length).toBe(listBefore);
  }, 60_000);
});

describe("D-237 の2：案の数の上限", () => {
  it("承認を待つ案が5件あっても、承認なしで効く案は出せる。承認が要る案は not_allowed で、何も残さない", async () => {
    /** 部署を作る案（承認が要る）を、1回の実行で出せる3件までに分けて出す */
    const createGroups = (from: number, n: number): Array<[string, Record<string, unknown>]> =>
      Array.from({ length: n }, (_, i) => [
        "propose_org_change",
        {
          reason: `部署を作る${from + i}`,
          changes: [{ type: "group_create", group: `lim${from + i}`, name: `部${from + i}` }],
        },
      ]);
    const ids: string[] = [];
    for (const [from, n] of [
      [0, 3],
      [3, 2],
    ] as const) {
      toolResults.length = 0;
      ceoBehavior = ceoCalls(createGroups(from, n));
      await say("部署を作って");
      for (const r of toolResults) ids.push(parse(r.result).proposal_id);
    }
    expect((await owner.get("/org")).json.pending_proposals).toBe(5);
    try {
      const auto = await propose("名前を変える（上限）", [
        { type: "update", member: "sales-researcher", name: "調査AI（上限）" },
      ]);
      expect(auto.result.status).toBe("applied");
      const before = (await owner.get("/org/proposals")).json.proposals.length;
      const refused = await propose("もう1つ部署", [
        { type: "group_create", group: "lim-over", name: "上限超え" },
      ]);
      expect(refused.result).toMatchObject({ error: "not_allowed" });
      expect(refused.result.message).toContain("承認を待つ組織の提案が5件あります");
      expect((await owner.get("/org/proposals")).json.proposals.length).toBe(before);
    } finally {
      for (const id of ids) await rejectIfPending(id);
    }
  }, 120_000);
});

describe("5.15 の6・D-238：承認なしで効いた案を元に戻す", () => {
  it("戻すと、書いたファイルが書く前の中身になり（作ったファイルは消え）、状態は reverted、会話と監査ログに残る", async () => {
    const before = snapshot();
    const { result, said } = await propose("採用して解雇する", [
      {
        type: "hire",
        member: "sales-temp",
        name: "臨時AI",
        group: "sales",
        role: "researcher",
        instructions: "臨時\n",
      },
      { type: "fire", member: "dev-reviewer" },
    ]);
    expect(result.status, JSON.stringify(result)).toBe("applied");
    expect(read("members.yaml")).not.toContain("dev-reviewer:");
    const tasksBefore = await ceoTaskCount();

    const res = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.proposal).toMatchObject({
      id: result.proposal_id,
      status: "reverted",
      reverted_by: expect.stringMatching(/^owner:/),
    });
    expect(snapshot()).toEqual(before);
    expect(() => read("prompts/members/sales-temp.md")).toThrow();
    const org = await owner.get("/org");
    const ids = org.json.members.map((m: { id: string }) => m.id);
    expect(ids).toContain("dev-reviewer");
    expect(ids).not.toContain("sales-temp");

    // 会話に「オーナーが元に戻しました」。CEO のターンは作らない
    const listed = await messagesOf(said.conversation_id);
    const notices = listed.messages.filter(
      (m: { proposal_id: string | null }) => m.proposal_id === result.proposal_id,
    );
    expect(notices.map((m: { body: string }) => m.body)).toContain(
      `オーナーが組織の提案 ${result.proposal_id} を元に戻しました`,
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(await ceoTaskCount()).toBe(tasksBefore);

    // 監査ログ：applied → reverted（オーナー）と、reverted: true の config.change
    const audit = await auditOf(result.proposal_id);
    const last = audit.filter((e) => e.kind === "org_proposal.state").at(-1);
    expect(last?.data).toEqual({
      from: "applied",
      to: "reverted",
      by: last?.actor,
      approval: "none",
    });
    expect(last?.actor).toMatch(/^owner:/);
    const changes = audit.filter((e) => e.kind === "config.change");
    expect(changes).toHaveLength(2);
    expect(changes[1]?.data).toMatchObject({ change: result.proposal_id, reverted: true });

    // もう一度は戻せない（409）
    const again = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
    expect(again.status).toBe(409);
  }, 60_000);

  it("拒否：あいだにファイルが変わっていたら、何も書かずに 409（あいだに設定が変わったので戻せません）", async () => {
    const { result } = await propose("名前を変える2", [
      { type: "update", member: "sales-researcher", name: "調査AI（改2）" },
    ]);
    expect(result.status).toBe("applied");
    // オーナーが members.yaml を手で変えて読み直す
    const edited = `${read("members.yaml")}# オーナーのメモ\n`;
    writeFileSync(join(t.company.home, "members.yaml"), edited);
    expect((await t.api({ method: "POST", path: "/reload" })).status).toBe(200);

    const res = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
    expect(res.status, res.text).toBe(409);
    expect(res.json.message).toContain("あいだに設定が変わったので戻せません");
    expect(res.json.message).toContain("members.yaml");
    expect(read("members.yaml")).toBe(edited);
    expect((await owner.get(`/org/proposals/${result.proposal_id}`)).json.status).toBe("applied");
  }, 60_000);

  it("拒否：オーナーが承認した案・承認を待つ案は戻せない（409）。ない案は 404", async () => {
    const { result } = await propose("部署を作る", [
      { type: "group_create", group: "ops2", name: "運用部2" },
    ]);
    expect(result.status).toBe("pending_owner");
    const res = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
    expect(res.status).toBe(409);
    await rejectIfPending(result.proposal_id);
    expect((await owner.post(`/org/proposals/${result.proposal_id}/revert`)).status).toBe(409);
    expect((await owner.post("/org/proposals/o_nope/revert")).status).toBe(404);
  }, 60_000);

  it("拒否：CLI の Bearer からは戻せない（401）", async () => {
    const { result } = await propose("名前を変える3", [
      { type: "update", member: "sales-researcher", name: "調査AI（改3）" },
    ]);
    const res = await t.api({
      method: "POST",
      path: `/org/proposals/${result.proposal_id}/revert`,
    });
    expect(res.status).toBe(401);
    expect((await owner.get(`/org/proposals/${result.proposal_id}`)).json.status).toBe("applied");
  }, 60_000);
});

describe("6.2・D-239：ceo.org_changes: approve に変えると、すべての案が承認を待つ", () => {
  it("上限の中の採用でも pending_owner で、理由は設定。ファイルは変わらない。GET /org に設定が出る", async () => {
    const aicoop = read("aicoop.yaml");
    writeFileSync(
      join(t.company.home, "aicoop.yaml"),
      aicoop.replace("org_changes: auto_within_ceiling", "org_changes: approve"),
    );
    expect((await t.api({ method: "POST", path: "/reload" })).status).toBe(200);
    try {
      expect((await owner.get("/org")).json.ceo_org_changes).toBe("approve");
      const before = snapshot();
      const { result } = await propose("調査を増やす", [
        {
          type: "hire",
          member: "sales-approve",
          name: "承認AI",
          group: "sales",
          role: "researcher",
        },
      ]);
      expect(result).toMatchObject({
        status: "pending_owner",
        approval: "owner",
        approval_reasons: [
          "設定（aicoop.yaml の ceo.org_changes: approve）で、すべての案をオーナーが承認します",
        ],
      });
      expect(snapshot()).toEqual(before);
      await rejectIfPending(result.proposal_id);
    } finally {
      writeFileSync(join(t.company.home, "aicoop.yaml"), aicoop);
      await t.api({ method: "POST", path: "/reload" });
    }
  }, 60_000);
});
