/**
 * CEO と会社を作る（5.11 の7・5.15・5.17 の10、D-96〜D-99）の受け入れ条件を、本物の daemon・本物の実行・
 * 偽の CEO（道具ゲートを本当に呼ぶ）と、承認アプリと同じ HTTP の流れ（端末の登録 → ログイン → 署名）で確かめる。
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "@aicoop/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  createConversation,
  getConversation,
  markConversationForked,
} from "../db/conversations.ts";
import { openStateDb } from "../db/open.ts";
import { getSession, saveSession } from "../db/sessions.ts";
import { createTicket, getTicket } from "../db/tickets.ts";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { type Browser, browser } from "../testing/browser.ts";
import { withLaterPhaseMembers } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";

const HOUR = 3600_000;
let offset = 0;
let t: TestDaemon;
let owner: Browser;

/** CEO の偽の Claude Code の動き（テストごとに差し替える） */
let ceoBehavior: FakeClaude | undefined;
const toolResults: Array<{ name: string; result: CallToolResult }> = [];
/** 社員ごとの、止めておく動き（解雇のあとの後始末を確かめる） */
const blockers = new Map<string, Promise<void>>();
/** 社員ごとの、偽の Claude Code の動き（依頼票を出すなど。D-182） */
const memberBehaviors = new Map<string, FakeClaude>();
const dispatch: FakeClaude = async (claude) => {
  if (claude.spec.memberId === "ceo" && ceoBehavior !== undefined) return ceoBehavior(claude);
  const behavior = memberBehaviors.get(claude.spec.memberId);
  if (behavior !== undefined) return behavior(claude);
  const blocker = blockers.get(claude.spec.memberId);
  if (blocker !== undefined) await blocker;
  claude.emit(fakeEvents.init(`sess-${claude.spec.memberId}`));
  claude.emit(fakeEvents.result({ result: "わかりました" }));
  return 0;
};

/** CEO が道具を順に呼び、返事の文で終える */
function ceoCalls(
  calls: Array<[string, Record<string, unknown>]>,
  reply = "案を出しました",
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
const sha = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const read = (relative: string) => readFileSync(join(t.company.home, relative), "utf8");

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

async function messagesOf(conversationId: string) {
  const res = await t.api({ path: `/conversations/${conversationId}/messages?limit=500` });
  expect(res.status, res.text).toBe(200);
  return res.json;
}

async function decideProposal(id: string, decision: "approve" | "reject") {
  const shown = await owner.get(`/org/proposals/${id}`);
  expect(shown.status, shown.text).toBe(200);
  const p = shown.json;
  const intent = await owner.post("/approvals/intent", { type: "org_change", id, decision });
  expect(intent.status, intent.text).toBe(200);
  // 承認アプリが表示する要約（{ proposal_id, reason, summary }）のハッシュと一致する
  expect(intent.json.payload.summary_sha256).toBe(
    sha({ proposal_id: p.id, reason: p.reason, summary: p.summary }),
  );
  const response = owner.auth.getAssertion(intent.json.options as never);
  return owner.post("/approvals/assert", { payload: intent.json.payload, response });
}

const MARKETING = [
  {
    type: "group_create",
    group: "growth",
    name: "グロース部",
    ceiling: [{ op: "web.read" }],
  },
  {
    type: "role_create",
    role: "growth-sns",
    name: "SNS担当",
    allow: [{ op: "web.read" }],
    instructions: "# SNS担当のやり方\n投稿の案を作る。\n",
  },
  {
    type: "hire",
    member: "growth-sns-ai",
    name: "SNS AI",
    group: "growth",
    role: "growth-sns",
    intake: true,
  },
];

beforeAll(async () => {
  t = await startTestDaemon({
    company: {
      // このファイルは、承認を待つ案の流れ（署名・stale・却下・期限切れ）を確かめる。
      // 承認なしで効く案（D-236〜D-238）は org-auto-acceptance.test.ts
      transform: (target, text) => {
        const base = withLaterPhaseMembers(target, text)
          .replace(/^ {4}packages: .*\n/m, "")
          .replace("org_changes: auto_within_ceiling", "org_changes: approve");
        // D-264 の2：get_org に出す接続先（ID と名前だけ）を確かめるため、1つ登録しておく
        return target === "aicoop.yaml"
          ? `${base}\nmodel_endpoints:\n  strata: { name: "Strata", url: "http://192.168.1.20:8080/strata-path", secret: "strata-key" }\n`
          : base;
      },
    },
    startRun: createStartRun({ stopWaitMs: 2000 }),
    daemon: {
      drivers: {
        vm: new FakeBoxDriver(dispatch),
        none: new FakeBoxDriver(dispatch, "none"),
        srt: new FakeBoxDriver(dispatch, "srt"),
      },
      now: () => new Date(Date.now() + offset),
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

describe("D-99：CEO の get_org", () => {
  it("部署・役職・社員と役職の雛形を返し、資格の中身・ID は返さない", async () => {
    toolResults.length = 0;
    ceoBehavior = ceoCalls([["get_org", {}]]);
    await say("会社の形を見て");
    const value = parse(toolResults[0]?.result as CallToolResult);
    expect(value.groups.map((g: { id: string }) => g.id)).toContain("dev");
    expect(
      value.members.find((m: { id: string }) => m.id === "dev-implementer").permissions.length,
    ).toBeGreaterThan(0);
    expect(value.role_templates.length).toBeGreaterThan(3);
    expect(value.roles.find((r: { id: string }) => r.id === "ceo").instructions_excerpt).toContain(
      "CEO",
    );
    expect(value.catalog.operations.some((o: { op: string }) => o.op === "web.read")).toBe(true);
    expect(JSON.stringify(value)).not.toMatch(/GITHUB_TOKEN|secrets\.json|ghp_/);
    // D-264 の2：モデルの接続先は ID と名前だけ（URL・鍵の資格の ID は返さない）。役職の頭は endpoint
    expect(value.model_endpoints).toEqual([{ id: "strata", name: "Strata" }]);
    expect(JSON.stringify(value)).not.toMatch(/192\.168\.1\.20|strata-path|strata-key/);
    expect(value.roles.find((r: { id: string }) => r.id === "implementer").endpoint).toBeNull();
  }, 30_000);
});

describe("5.11 の7・D-96・D-98：会話の中で CEO が部署・役職を作って雇う案を出し、オーナーが承認する", () => {
  it("承認するまで設定は変わらず、承認で書き、会話に結果と CEO のターンが残る", async () => {
    const groupsBefore = read("groups.yaml");
    toolResults.length = 0;
    ceoBehavior = ceoCalls([
      [
        "propose_org_change",
        { reason: "SNS で発信するために、グロース部を作りたい", changes: MARKETING },
      ],
    ]);
    const first = await say("SNS で発信したい");
    const proposed = parse(toolResults[0]?.result as CallToolResult);
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    expect(proposed.proposal_id).toMatch(/^o_/);
    expect(proposed.alerts.some((a: string) => a.startsWith("⚠") && a.includes("web.read"))).toBe(
      true,
    );

    // 承認するまで、ファイルは変わらない
    expect(read("groups.yaml")).toBe(groupsBefore);
    expect(read("members.yaml")).not.toContain("growth-sns-ai");

    // 会話に、案の ID つきの system の発言と、案のいまの姿
    const listed = await messagesOf(first.conversation_id);
    const notice = listed.messages.find(
      (m: { proposal_id: string | null }) => m.proposal_id === proposed.proposal_id,
    );
    expect(notice).toMatchObject({ author: "system" });
    expect(listed.proposals[0]).toMatchObject({
      id: proposed.proposal_id,
      status: "pending_owner",
      conversation_id: first.conversation_id,
    });
    expect(listed.proposals[0].summary.permissions[0].member_id).toBe("growth-sns-ai");

    // CLI の Bearer からは、組織の道は使えない（PC のブラウザのセッションだけ）
    expect((await t.api({ path: "/org/proposals" })).status).toBe(401);
    expect((await t.api({ path: "/org" })).status).toBe(401);

    // 決まったあとの CEO のターンの返事
    ceoBehavior = ceoCalls([], "グロース部に仕事を振ります");
    const decided = await decideProposal(proposed.proposal_id, "approve");
    expect(decided.status, decided.text).toBe(200);
    expect(decided.json.subject_status).toBe("applied");

    // 書いた：コメントと、変えない行はそのまま
    const groups = read("groups.yaml");
    expect(groups.startsWith(groupsBefore.trimEnd().split("\n").slice(0, 30).join("\n"))).toBe(
      true,
    );
    expect(parseYaml(groups).groups.growth).toMatchObject({
      name: "グロース部",
      intake_member: "growth-sns-ai",
    });
    expect(read("prompts/roles/growth-sns.md")).toContain("SNS担当のやり方");
    const org = await owner.get("/org");
    expect(org.status).toBe(200);
    const hired = org.json.members.find((m: { id: string }) => m.id === "growth-sns-ai");
    expect(hired.permissions.map((p: { op: string }) => p.op)).toEqual(["web.read"]);

    // 会話に結果が残り、CEO のターンができる（D-98）
    const started = Date.now();
    for (;;) {
      const after = await messagesOf(first.conversation_id);
      const result = after.messages.find(
        (m: { proposal_id: string | null; body: string }) =>
          m.proposal_id === proposed.proposal_id && m.body.includes("効きました"),
      );
      const reply = after.messages.find(
        (m: { author: string; body: string }) =>
          m.author === "member" && m.body === "グロース部に仕事を振ります",
      );
      if (result !== undefined && reply !== undefined) {
        expect(after.proposals[0].status).toBe("applied");
        expect(after.turns.some((x: { message_id: string }) => x.message_id === result.id)).toBe(
          true,
        );
        break;
      }
      if (Date.now() - started > 20_000) throw new Error(JSON.stringify(after.messages));
      await new Promise((r) => setTimeout(r, 50));
    }
    const audit = await t.api({ path: "/audit?limit=1000" });
    const kinds = (audit.json.entries as Array<{ kind: string; subject: string }>).filter(
      (e) => e.subject === proposed.proposal_id,
    );
    expect(kinds.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["org_proposal.state", "config.change", "approval"]),
    );
  }, 60_000);
});

describe("D-96：CEO の提案で断るもの（拒否側）。何も残らない", () => {
  const cases: Array<[string, unknown[]]> = [
    ["部署を消す", [{ type: "group_delete", group: "sales" }]],
    ["CEO を解雇する", [{ type: "fire", member: "ceo" }]],
    ["部長を対象にする", [{ type: "update", member: "mgr-dev", name: "x" }]],
    [
      "役員室に雇う",
      [{ type: "hire", member: "x1", name: "x", group: "executives", role: "researcher" }],
    ],
    [
      "E-005（push を hold にする上限）",
      [
        {
          type: "group_update",
          group: "dev",
          ceiling: [{ op: "github.git.push", mode: "hold", params: { repo: ["your-org/*"] } }],
        },
      ],
    ],
    ["トリガーの変更", [{ type: "trigger_create", id: "x" }]],
  ];
  it("どれも invalid_input で、org_proposals にもファイルにも何も残らない", async () => {
    const before = (await owner.get("/org/proposals")).json.proposals.length;
    const files = ["groups.yaml", "roles.yaml", "members.yaml"].map(read);
    toolResults.length = 0;
    ceoBehavior = ceoCalls(
      cases.map(
        ([, changes]) =>
          ["propose_org_change", { reason: "試す", changes }] as [string, Record<string, unknown>],
      ),
    );
    await say("いろいろ試して");
    expect(toolResults).toHaveLength(cases.length);
    toolResults.forEach((r, i) => {
      const value = parse(r.result);
      expect(value.error, `${cases[i]?.[0]}：${JSON.stringify(value)}`).toBe("invalid_input");
    });
    expect((await owner.get("/org/proposals")).json.proposals.length).toBe(before);
    expect(["groups.yaml", "roles.yaml", "members.yaml"].map(read)).toEqual(files);
  }, 30_000);
});

describe("5.11 の7：stale・却下・期限切れは、どれも設定を変えない", () => {
  async function propose(
    reason: string,
    changes: unknown[],
  ): Promise<{ id: string; conversation: string }> {
    toolResults.length = 0;
    ceoBehavior = ceoCalls([["propose_org_change", { reason, changes }]]);
    const said = await say(reason);
    const value = parse(toolResults[0]?.result as CallToolResult);
    expect(value.ok, JSON.stringify(value)).toBe(true);
    return { id: value.proposal_id, conversation: said.conversation_id };
  }

  it("承認を待つあいだに役職の allow が変わったら、承認しても書かずに stale", async () => {
    const p = await propose("調査担当を増やす", [
      {
        type: "hire",
        member: "sales-researcher-2",
        name: "調査AI 2",
        group: "sales",
        role: "researcher",
      },
    ]);
    // オーナーが roles.yaml の researcher の allow を変えて読み直す（増える操作が変わる）
    const roles = read("roles.yaml");
    writeFileSync(
      join(t.company.home, "roles.yaml"),
      roles.replace(
        '  researcher:\n    name: "調査担当"\n    allow:\n      - { op: "web.read" }',
        '  researcher:\n    name: "調査担当"\n    allow:\n      - { op: "web.read" }\n      - { op: "gmail.message.read" }',
      ),
    );
    expect(read("roles.yaml")).not.toBe(roles);
    const reload = await t.api({ method: "POST", path: "/reload" });
    expect(reload.status, reload.text).toBe(200);
    const members = read("members.yaml");
    const decided = await decideProposal(p.id, "approve");
    expect(decided.status, decided.text).toBe(200);
    expect(decided.json.subject_status).toBe("stale");
    expect(read("members.yaml")).toBe(members);
    writeFileSync(join(t.company.home, "roles.yaml"), roles);
    await t.api({ method: "POST", path: "/reload" });
  }, 60_000);

  it("却下は rejected で、設定を変えない", async () => {
    const p = await propose("名前を変える", [
      { type: "update", member: "sales-researcher", name: "リサーチAI" },
    ]);
    const members = read("members.yaml");
    const decided = await decideProposal(p.id, "reject");
    expect(decided.json.subject_status).toBe("rejected");
    expect(read("members.yaml")).toBe(members);
  }, 60_000);

  it("5.7.4・D-392〜D-394：CEO が withdraw_request で取り下げると withdrawn になり、会話に知らせ、オーナーは承認できず、設定は変わらない。2回目は断る", async () => {
    const p = await propose("名前を変える案（取り下げる）", [
      { type: "update", member: "sales-researcher", name: "取り下げAI" },
    ]);
    const members = read("members.yaml");
    toolResults.length = 0;
    ceoBehavior = ceoCalls(
      [
        ["withdraw_request", { id: p.id, reason: "名前はそのままでよいと分かった" }],
        ["withdraw_request", { id: p.id, reason: "もう一度" }],
      ],
      "取り下げました",
    );
    await say("さっきの案は取り下げて");
    const first = parse(toolResults[0]?.result as CallToolResult);
    expect(first).toMatchObject({ ok: true, id: p.id, kind: "org_change", status: "withdrawn" });
    const second = toolResults[1]?.result as CallToolResult;
    expect(second.isError).toBe(true);
    expect(parse(second).message).toContain("取り下げ");

    const got = await owner.get(`/org/proposals/${p.id}`);
    expect(got.json).toMatchObject({
      status: "withdrawn",
      withdrawn_by: "member:ceo",
      withdrawn_reason: "名前はそのままでよいと分かった",
    });
    const intent = await owner.post("/approvals/intent", {
      type: "org_change",
      id: p.id,
      decision: "approve",
    });
    expect(intent.status).toBe(409);
    expect(intent.text).toContain("取り下げた");
    expect(read("members.yaml")).toBe(members);
    const listed = await messagesOf(p.conversation);
    expect(
      listed.messages.some(
        (m: { proposal_id: string | null; body: string }) =>
          m.proposal_id === p.id && m.body.includes("CEO が取り下げました"),
      ),
    ).toBe(true);
  }, 60_000);

  it("72時間を過ぎたら expired になり、会話に知らせ、承認できない", async () => {
    const p = await propose("期限を試す", [
      { type: "update", member: "sales-researcher", name: "期限AI" },
    ]);
    offset += 73 * HOUR;
    try {
      // 8時間でログインが切れるので、ログインし直す
      expect((await owner.login()).status).toBe(200);
      const got = await owner.get(`/org/proposals/${p.id}`);
      expect(got.json.status).toBe("expired");
      const intent = await owner.post("/approvals/intent", {
        type: "org_change",
        id: p.id,
        decision: "approve",
      });
      expect(intent.status).toBe(409);
      const listed = await messagesOf(p.conversation);
      expect(
        listed.messages.some(
          (m: { proposal_id: string | null; body: string }) =>
            m.proposal_id === p.id && m.body.includes("期限"),
        ),
      ).toBe(true);
    } finally {
      offset -= 73 * HOUR;
      expect((await owner.login()).status).toBe(200);
    }
  }, 60_000);
});

describe("5.15 の5・D-97：オーナーのフォーム（POST /org/changes）", () => {
  it("設定の変更（config_change）になり、要約に組織の要約が付き、署名で書く", async () => {
    const res = await owner.post("/org/changes", {
      changes: [{ type: "update", member: "sales-researcher", name: "市場調査AI" }],
    });
    expect(res.status, res.text).toBe(201);
    expect(res.json.summary.org.changes[0]).toMatchObject({
      type: "update",
      target: "sales-researcher",
    });
    expect(res.json.summary.files[0].path).toBe("members.yaml");
    const intent = await owner.post("/approvals/intent", {
      type: "config_change",
      id: res.json.id,
      decision: "approve",
    });
    expect(intent.json.payload.summary_sha256).toBe(sha(res.json.summary));
    const response = owner.auth.getAssertion(intent.json.options as never);
    const done = await owner.post("/approvals/assert", { payload: intent.json.payload, response });
    expect(done.status, done.text).toBe(200);
    expect(parseYaml(read("members.yaml")).members["sales-researcher"].name).toBe("市場調査AI");
  }, 30_000);

  it("5.15 の4：解雇を書いたあと、その社員の queued のタスクは cancelled、動いているタスクは最後まで動く", async () => {
    let release = () => {};
    blockers.set(
      "design-image",
      new Promise<void>((r) => {
        release = r;
      }),
    );
    const post = (purpose: string) =>
      t.api({
        method: "POST",
        path: "/tasks",
        body: { member: "design-image", purpose, done_when: "済" },
      });
    const running = await post("1つめ");
    expect(running.status, running.text).toBe(201);
    await waitTask(running.json.task.id, ["running"]);
    const queued = await post("2つめ");
    expect(queued.json.task.status).toBe("queued");

    const res = await owner.post("/org/changes", {
      changes: [{ type: "fire", member: "design-image" }],
    });
    expect(res.status, res.text).toBe(201);
    expect(res.json.summary.files.map((f: { path: string }) => f.path)).toContain("members.yaml");
    const intent = await owner.post("/approvals/intent", {
      type: "config_change",
      id: res.json.id,
      decision: "approve",
    });
    const response = owner.auth.getAssertion(intent.json.options as never);
    const done = await owner.post("/approvals/assert", { payload: intent.json.payload, response });
    expect(done.status, done.text).toBe(200);
    expect(parseYaml(read("members.yaml")).members["design-image"]).toBeUndefined();
    expect((await t.api({ path: `/tasks/${queued.json.task.id}` })).json.task.status).toBe(
      "cancelled",
    );
    expect((await t.api({ path: `/tasks/${running.json.task.id}` })).json.task.status).toBe(
      "running",
    );
    release();
    blockers.delete("design-image");
    await waitTask(running.json.task.id, ["done", "done_without_report"]);
  }, 60_000);

  it("拒否：CEO・人間の社員・役員室を対象にする変更は作れない（422）", async () => {
    const ceo = await owner.post("/org/changes", { changes: [{ type: "fire", member: "ceo" }] });
    expect(ceo.status).toBe(422);
    const exec = await owner.post("/org/changes", {
      changes: [{ type: "group_update", group: "executives", ceiling: [{ op: "web.read" }] }],
    });
    expect(exec.status).toBe(422);
    const bad = await owner.post("/org/changes", { changes: [{ type: "hire" }] });
    expect(bad.status).toBe(400);
  });
});

describe("D-120：CEO の get_status に組織の提案", () => {
  it("承認を待つ数と、新しい案の ID・状態・時刻・変更の数を返す。理由と変更の中身は返さない", async () => {
    toolResults.length = 0;
    ceoBehavior = ceoCalls([
      [
        "propose_org_change",
        {
          reason: "秘密の理由：レビューを増やしたい",
          changes: [
            {
              type: "hire",
              member: "dev-reviewer-status",
              name: "レビューAI 2",
              group: "dev",
              role: "reviewer",
            },
          ],
        },
      ],
      ["get_status", {}],
    ]);
    await say("レビューを増やして");
    const proposed = parse(toolResults[0]?.result as CallToolResult);
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    const status = parse(toolResults[1]?.result as CallToolResult);
    expect(status.org_proposals.pending_owner).toBeGreaterThanOrEqual(1);
    expect(status.org_proposals.recent[0]).toEqual({
      proposal_id: proposed.proposal_id,
      status: "pending_owner",
      approval: "owner",
      changes: 1,
      created_at: expect.any(String),
      expires_at: expect.any(String),
      decided_at: null,
    });
    expect(JSON.stringify(status.org_proposals)).not.toContain("秘密");
    expect(JSON.stringify(status.org_proposals)).not.toContain("dev-reviewer-status");
    // 後のテストに残さない
    expect((await decideProposal(proposed.proposal_id, "reject")).status).toBe(200);
  }, 30_000);
});

/** オーナーのフォームの変更を作って、その場で承認する */
async function ownerApply(changes: unknown[]) {
  const res = await owner.post("/org/changes", { changes });
  expect(res.status, res.text).toBe(201);
  const intent = await owner.post("/approvals/intent", {
    type: "config_change",
    id: res.json.id,
    decision: "approve",
  });
  expect(intent.status, intent.text).toBe(200);
  const response = owner.auth.getAssertion(intent.json.options as never);
  const done = await owner.post("/approvals/assert", { payload: intent.json.payload, response });
  expect(done.status, done.text).toBe(200);
  return res.json;
}

describe("D-126・D-127・D-132：トリガーのフォーム（POST /org/changes・GET /org/cron）", () => {
  const PURPOSE = "週の計画を立てる（CEO には見せない目的）";

  it("cron のトリガーを作って承認すると triggers.yaml に足し、GET /org に中身と次の3回が出る", async () => {
    const created = await ownerApply([
      {
        type: "trigger_create",
        trigger: "weekly-plan",
        trigger_type: "cron",
        member: "sales-researcher",
        schedule: "0 9 * * 1",
        task: { purpose: PURPOSE, done_when: "md がある" },
      },
    ]);
    expect(created.summary.org.changes[0]).toMatchObject({
      type: "trigger_create",
      target_kind: "trigger",
      target: "weekly-plan",
    });
    expect(created.summary.files.map((f: { path: string }) => f.path)).toEqual(["triggers.yaml"]);
    expect(parseYaml(read("triggers.yaml")).triggers.at(-1)).toMatchObject({
      id: "weekly-plan",
      type: "cron",
      schedule: "0 9 * * 1",
    });
    const org = await owner.get("/org");
    const trigger = org.json.triggers.find((x: { id: string }) => x.id === "weekly-plan");
    expect(trigger.task.purpose).toBe(PURPOSE);
    expect(trigger.next_runs).toHaveLength(3);
    expect(org.json.catalog.timezone).toBe("Asia/Tokyo");
    expect(org.json.catalog.github_events.length).toBe(6);
  }, 30_000);

  it("enabled だけの trigger_update で無効にできる", async () => {
    await ownerApply([{ type: "trigger_update", trigger: "weekly-plan", enabled: false }]);
    const t1 = parseYaml(read("triggers.yaml")).triggers.find(
      (x: { id: string }) => x.id === "weekly-plan",
    );
    expect(t1.enabled).toBe(false);
    const org = await owner.get("/org");
    expect(org.json.triggers.find((x: { id: string }) => x.id === "weekly-plan").next_runs).toEqual(
      [],
    );
  }, 30_000);

  it("CEO の get_org には、トリガーの中身（目的など）を含めない（D-99）", async () => {
    toolResults.length = 0;
    ceoBehavior = ceoCalls([["get_org", {}]]);
    await say("会社の形をもう一度見て");
    const got = toolResults.find((r) => r.name === "get_org");
    const value = parse(got?.result as CallToolResult);
    const trigger = value.triggers.find((x: { id: string }) => x.id === "weekly-plan");
    expect(trigger).toEqual({
      id: "weekly-plan",
      type: "cron",
      member: "sales-researcher",
      enabled: false,
    });
    expect(JSON.stringify(value)).not.toContain(PURPOSE);
  }, 30_000);

  it("GET /org/cron は次の3回か、読めない理由を返す。schedule がなければ 400、Bearer は 401", async () => {
    const ok = await owner.get(`/org/cron?schedule=${encodeURIComponent("0 9 * * 1-5")}`);
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.next_runs).toHaveLength(3);
    const bad = await owner.get(`/org/cron?schedule=${encodeURIComponent("61 * * * *")}`);
    expect(bad.json).toMatchObject({ ok: false, timezone: "Asia/Tokyo" });
    expect(bad.json.error).toMatch(/分/);
    expect((await owner.get("/org/cron")).status).toBe(400);
    expect((await t.api({ path: "/org/cron?schedule=0%209%20*%20*%20*" })).status).toBe(401);
  });

  it("拒否：読めない cron 式・外の人の変数を目的に書いたトリガーは作れない（422）", async () => {
    const cron = await owner.post("/org/changes", {
      changes: [
        {
          type: "trigger_create",
          trigger: "bad-cron",
          trigger_type: "cron",
          member: "sales-researcher",
          schedule: "61 * * * *",
          task: { purpose: "p", done_when: "d" },
        },
      ],
    });
    expect(cron.status).toBe(422);
    expect(cron.text).toContain("E-007");
    const external = await owner.post("/org/changes", {
      changes: [
        {
          type: "trigger_create",
          trigger: "bad-github",
          trigger_type: "github",
          member: "dev-implementer",
          events: ["issues.opened"],
          task: { purpose: "{{issue.body}} をする", done_when: "d" },
        },
      ],
    });
    expect(external.status).toBe(422);
    expect(external.text).toContain("E-013");
  });
});

describe("5.15 の4・D-248 の8：異動・役職の変更で、まだ分けていない会話の元を外す", () => {
  it("役職を変えると、その社員の sessions の行が消え、まだ分けていない会話の元のセッション ID が外れる（分けた会話と会話の元の表示は残る）", async () => {
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    try {
      const SID = "0b1c2d3e-0000-4000-8000-000000000042";
      saveSession(db, { memberId: "sales-mailer", thread: "mail-7", sessionId: SID });
      const source = {
        thread: "mail-7",
        taskId: null,
        sessionId: SID,
        groupId: "sales",
        roleId: "mail-writer",
      };
      const pending = createConversation(db, {
        kind: "direct",
        memberId: "sales-mailer",
        title: "mail-7の続き",
        source,
      });
      const done = createConversation(db, {
        kind: "direct",
        memberId: "sales-mailer",
        title: "mail-7の続き",
        source,
      });
      markConversationForked(db, done.id, SID);

      await ownerApply([{ type: "update", member: "sales-mailer", role: "researcher" }]);
      expect(parseYaml(read("members.yaml")).members["sales-mailer"].role).toBe("researcher");
      expect(getSession(db, "sales-mailer", "mail-7")).toBeUndefined();
      expect(getConversation(db, pending.id)).toMatchObject({
        sourceThread: "mail-7",
        sourceSessionId: null,
      });
      expect(getConversation(db, done.id)?.sourceSessionId).toBe(SID);
      const view = await t.api({ path: `/conversations/${pending.id}` });
      expect(view.json.conversation.source).toMatchObject({ thread: "mail-7" });
    } finally {
      db.close();
    }
  }, 60_000);

  it("5.11 の7・D-248 の8：CEO の案（役職の変更）をオーナーが承認すると、その社員の sessions の行が消え、まだ分けていない会話の元のセッション ID が外れる（分けた会話は残る）", async () => {
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    try {
      const role = parseYaml(read("members.yaml")).members["sales-mailer"].role as string;
      const next = role === "researcher" ? "mail-writer" : "researcher";
      const SID = "0b1c2d3e-0000-4000-8000-000000000045";
      saveSession(db, { memberId: "sales-mailer", thread: "mail-10", sessionId: SID });
      const source = {
        thread: "mail-10",
        taskId: null,
        sessionId: SID,
        groupId: "sales",
        roleId: role,
      };
      const pending = createConversation(db, {
        kind: "direct",
        memberId: "sales-mailer",
        title: "mail-10の続き",
        source,
      });
      const done = createConversation(db, {
        kind: "direct",
        memberId: "sales-mailer",
        title: "mail-10の続き",
        source,
      });
      markConversationForked(db, done.id, SID);

      toolResults.length = 0;
      ceoBehavior = ceoCalls([
        [
          "propose_org_change",
          {
            reason: "メールの担当の役職を変えたい",
            changes: [{ type: "update", member: "sales-mailer", role: next }],
          },
        ],
      ]);
      await say("メールの担当の役職を変えたい");
      const proposed = parse(toolResults[0]?.result as CallToolResult);
      expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
      expect(proposed.status).toBe("pending_owner");
      // 承認するまでは、何も外さない
      expect(getSession(db, "sales-mailer", "mail-10")?.sessionId).toBe(SID);
      expect(getConversation(db, pending.id)?.sourceSessionId).toBe(SID);

      const decided = await decideProposal(proposed.proposal_id, "approve");
      expect(decided.status, decided.text).toBe(200);
      expect(decided.json.subject_status).toBe("applied");
      expect(parseYaml(read("members.yaml")).members["sales-mailer"].role).toBe(next);
      expect(getSession(db, "sales-mailer", "mail-10")).toBeUndefined();
      expect(getConversation(db, pending.id)).toMatchObject({
        sourceThread: "mail-10",
        sourceSessionId: null,
      });
      expect(getConversation(db, done.id)?.sourceSessionId).toBe(SID);
    } finally {
      db.close();
    }
  }, 60_000);
});

describe("D-128・D-129：部長の解雇と、レビュー待ちの回し直し", () => {
  it("部長を解雇すると、その部長のレビューを待っていた依頼票は受け手に渡る", async () => {
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    try {
      const ticket = createTicket(db, {
        fromGroup: "dev",
        fromMember: "dev-implementer",
        fromTaskId: "t_01JD0000000000000000000000",
        fromThread: "x",
        toGroup: "sales",
        purpose: "調べてほしい",
        context: "",
        doneWhen: "md がある",
        replyAs: "file",
        depth: 1,
        status: "pending_review",
      });
      const res = await ownerApply([{ type: "fire", member: "mgr-sales" }]);
      expect(res.summary.org.changes[0]).toMatchObject({ type: "fire", target: "mgr-sales" });
      expect(parseYaml(read("members.yaml")).members["mgr-sales"]).toBeUndefined();
      expect(getTicket(db, ticket.id)).toMatchObject({
        status: "accepted",
        assignedMember: "sales-researcher",
      });
    } finally {
      db.close();
    }
  }, 60_000);

  it("部長を雇い直せる（group: executives・role: manager・manages）", async () => {
    await ownerApply([
      {
        type: "hire",
        member: "mgr-sales2",
        name: "営業部長AI 2",
        group: "executives",
        role: "manager",
        manages: "sales",
      },
    ]);
    expect(parseYaml(read("members.yaml")).members["mgr-sales2"]).toMatchObject({
      role: "manager",
      manages: "sales",
    });
    const org = await owner.get("/org");
    expect(org.json.groups.find((g: { id: string }) => g.id === "sales").manager).toBe(
      "mgr-sales2",
    );
  }, 30_000);
});

describe("D-130：部署の部屋の会話は、部署を消すのを止めずに案内する", () => {
  it("部屋の会話があっても変更は作れ、要約の alerts に会話が残ることを出す", async () => {
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    try {
      createConversation(db, { kind: "room", groupId: "design", title: "デザイン部" });
    } finally {
      db.close();
    }
    const org = await owner.get("/org");
    expect(org.json.groups.find((g: { id: string }) => g.id === "design").rooms).toBe(1);
    const res = await owner.post("/org/changes", {
      changes: [{ type: "group_delete", group: "design" }],
    });
    expect(res.status, res.text).toBe(201);
    expect(
      res.json.summary.org.alerts.some((a: string) =>
        a.includes("部署「design」の部屋の会話（1件）は残り"),
      ),
    ).toBe(true);
  });
});

describe("D-182〜D-184：「必ず部長を通す」（require_review）を組織の画面と CEO の提案で変える", () => {
  /** 開発部の社員が、営業部の社員を指定して依頼票を出す（request_department の返事を返す） */
  async function devAsksSales(): Promise<{ direct: boolean; status: string; ticket_id: string }> {
    let value: { direct: boolean; status: string; ticket_id: string } | undefined;
    memberBehaviors.set("dev-implementer", async (claude) => {
      claude.emit(fakeEvents.init("sess-dev-implementer"));
      const r = await claude.callTool("request_department", {
        to: "sales",
        member: "sales-researcher",
        purpose: "競合の価格を調べてほしい",
        done_when: "md がある",
      });
      value = parse(r);
      claude.emit(fakeEvents.result({ result: "依頼しました" }));
      return 0;
    });
    try {
      const res = await t.api({
        method: "POST",
        path: "/tasks",
        body: { member: "dev-implementer", purpose: "営業部に頼む", done_when: "済" },
      });
      expect(res.status, res.text).toBe(201);
      await waitTask(res.json.task.id, ["done", "done_without_report", "failed"]);
    } finally {
      memberBehaviors.delete("dev-implementer");
    }
    if (value === undefined) throw new Error("request_department を呼べませんでした");
    expect(value.ticket_id, JSON.stringify(value)).toMatch(/^k_/);
    return value;
  }

  const salesRequireReview = () =>
    parseYaml(read("groups.yaml")).groups.sales.require_review as boolean | undefined;

  beforeAll(async () => {
    // 開発部から営業部へ依頼票を出せるようにする（営業部には担当の部長がいる）
    await ownerApply([{ type: "group_update", group: "dev", can_request: ["sales"] }]);
    const org = await owner.get("/org");
    const sales = org.json.groups.find((g: { id: string }) => g.id === "sales");
    expect(sales.manager).not.toBeNull();
    expect(sales.require_review).toBe(false);
  }, 30_000);

  it("D-182：フォームでオンにすると groups.yaml のその行だけを書き、指定つきの依頼票が部長のレビューに回る。オフに戻すと直接に戻る", async () => {
    expect(await devAsksSales()).toMatchObject({ direct: true, status: "accepted" });

    const before = read("groups.yaml");
    const on = await ownerApply([{ type: "group_update", group: "sales", require_review: true }]);
    expect(on.summary.org.changes[0].fields).toEqual([
      { key: "require_review", before: false, after: true },
    ]);
    expect(on.summary.org.alerts).toEqual([]);
    expect(on.summary.files.map((f: { path: string }) => f.path)).toEqual(["groups.yaml"]);
    const after = read("groups.yaml");
    expect(salesRequireReview()).toBe(true);
    // 変えたのは require_review の1行だけ（コメント・並び・ほかの項目はそのまま）
    const added = after.split("\n").filter((line) => !before.split("\n").includes(line));
    expect(added).toEqual(["    require_review: true"]);
    const org = await owner.get("/org");
    expect(org.json.groups.find((g: { id: string }) => g.id === "sales").require_review).toBe(true);

    expect(await devAsksSales()).toMatchObject({ direct: false, status: "pending_review" });

    // D-184：やめる向きは ⚠ で先に見せる
    const off = await ownerApply([{ type: "group_update", group: "sales", require_review: false }]);
    expect(off.summary.org.changes[0].fields).toEqual([
      { key: "require_review", before: true, after: false },
    ]);
    expect(off.summary.org.alerts).toHaveLength(1);
    expect(off.summary.org.alerts[0]).toContain("部署「sales」の「必ず部長を通す」をやめます");
    expect(salesRequireReview()).toBe(false);
    expect(await devAsksSales()).toMatchObject({ direct: true, status: "accepted" });
  }, 60_000);

  it("D-183：CEO の提案は、承認を待つあいだと却下では効かず、承認で効く。get_org に require_review が出る", async () => {
    const propose = async () => {
      toolResults.length = 0;
      ceoBehavior = ceoCalls([
        [
          "propose_org_change",
          {
            reason: "営業部は外の文章を多く読むので、指定つきの依頼も部長に見てもらう",
            changes: [{ type: "group_update", group: "sales", require_review: true }],
          },
        ],
      ]);
      await say("営業部への依頼は部長に見てもらって");
      const value = parse(toolResults[0]?.result as CallToolResult);
      expect(value.ok, JSON.stringify(value)).toBe(true);
      expect(value.alerts).toEqual([]);
      return value.proposal_id as string;
    };
    const groups = read("groups.yaml");

    // 承認を待つあいだは効かない
    const first = await propose();
    const shown = await owner.get(`/org/proposals/${first}`);
    expect(shown.json.summary.changes[0].fields).toEqual([
      { key: "require_review", before: false, after: true },
    ]);
    expect(read("groups.yaml")).toBe(groups);
    expect(await devAsksSales()).toMatchObject({ direct: true });

    // 却下しても効かない
    ceoBehavior = ceoCalls([], "わかりました");
    const rejected = await decideProposal(first, "reject");
    expect(rejected.json.subject_status).toBe("rejected");
    expect(read("groups.yaml")).toBe(groups);
    expect(await devAsksSales()).toMatchObject({ direct: true });

    // 承認で効く
    const second = await propose();
    ceoBehavior = ceoCalls([], "わかりました");
    const approved = await decideProposal(second, "approve");
    expect(approved.json.subject_status).toBe("applied");
    expect(salesRequireReview()).toBe(true);
    expect(await devAsksSales()).toMatchObject({ direct: false, status: "pending_review" });

    // CEO の get_org にも出る（D-183 の4）
    toolResults.length = 0;
    ceoBehavior = ceoCalls([["get_org", {}]]);
    await say("会社の形を見て");
    const org = parse(toolResults[0]?.result as CallToolResult);
    expect(org.groups.find((g: { id: string }) => g.id === "sales")).toMatchObject({
      require_review: true,
    });

    // D-184：CEO がやめる案を出すと、返事と要約の alerts に ⚠ が出る（却下して残さない）
    toolResults.length = 0;
    ceoBehavior = ceoCalls([
      [
        "propose_org_change",
        {
          reason: "直接の依頼を受けたい",
          changes: [{ type: "group_update", group: "sales", require_review: false }],
        },
      ],
    ]);
    await say("やっぱり直接受けたい");
    const off = parse(toolResults[0]?.result as CallToolResult);
    expect(off.ok, JSON.stringify(off)).toBe(true);
    expect(off.alerts[0]).toContain("部署「sales」の「必ず部長を通す」をやめます");
    ceoBehavior = ceoCalls([], "わかりました");
    expect((await decideProposal(off.proposal_id, "reject")).json.subject_status).toBe("rejected");
    expect(salesRequireReview()).toBe(true);

    // 後のテストに残さない
    await ownerApply([{ type: "group_update", group: "sales", require_review: false }]);
  }, 90_000);

  it("拒否：ceo・executives の require_review は、CEO の提案でもオーナーのフォームでも変えられず、何も残らない", async () => {
    const proposals = (await owner.get("/org/proposals")).json.proposals.length;
    const groups = read("groups.yaml");
    toolResults.length = 0;
    ceoBehavior = ceoCalls(
      ["ceo", "executives"].map(
        (group) =>
          [
            "propose_org_change",
            { reason: "試す", changes: [{ type: "group_update", group, require_review: true }] },
          ] as [string, Record<string, unknown>],
      ),
    );
    await say("CEO と役員室も部長を通して");
    // 前のテストで決めた案の知らせの CEO のターンも、同じ動きで道具を呼ぶことがある（どれも断られる）
    expect(toolResults.length).toBeGreaterThanOrEqual(2);
    for (const r of toolResults) {
      expect(parse(r.result).error, JSON.stringify(parse(r.result))).toBe("invalid_input");
    }
    expect((await owner.get("/org/proposals")).json.proposals.length).toBe(proposals);
    for (const group of ["ceo", "executives"]) {
      const res = await owner.post("/org/changes", {
        changes: [{ type: "group_update", group, require_review: true }],
      });
      expect(res.status, res.text).toBe(422);
      expect(res.text).toContain("require_review");
    }
    expect(read("groups.yaml")).toBe(groups);
  }, 30_000);
});
