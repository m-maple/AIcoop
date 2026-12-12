/**
 * CEO の組織の提案のうち、部署の上限の中の案は承認なしで効かせる（5.11 の7・5.15 の6・5.8 の11の6、
 * D-236〜D-240）の受け入れ条件を、本物の daemon・本物の実行・偽の CEO（道具ゲートを本当に呼ぶ）と、
 * 承認アプリと同じ HTTP の流れ（端末の登録 → ログイン）で確かめる。
 *
 * 承認を待つ案の流れ（署名・stale・却下・期限切れ）は org-acceptance.test.ts（`ceo.org_changes: approve`）。
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_CONFIG_FILE_BYTES } from "@aicoop/shared/api";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDocument, parse as parseYaml } from "yaml";
import {
  createConversation,
  getConversation,
  markConversationForked,
} from "../db/conversations.ts";
import { markLocalBrainRun } from "../db/local-brain-marks.ts";
import { openStateDb } from "../db/open.ts";
import { getSession, saveSession } from "../db/sessions.ts";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { type Browser, browser } from "../testing/browser.ts";
import { withLaterPhaseMembers } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";

/**
 * D-237 の1・D-240 の9・10：書くところ・案の状態を変えるところを1回だけ失敗させる。`unreadable` は、
 * そのパスを `after` 回読んだあとから、読めないファイル（UTF-8 でない）として扱う
 */
const fault = vi.hoisted(() => ({
  write: false,
  decide: false,
  stale: false,
  unreadable: null as { path: string; after: number } | null,
}));
vi.mock("../settings/files.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../settings/files.ts")>();
  return {
    ...actual,
    writeConfigFiles: (...args: Parameters<typeof actual.writeConfigFiles>) => {
      if (fault.write) {
        fault.write = false;
        throw new Error("テスト：書けない");
      }
      return actual.writeConfigFiles(...args);
    },
    readConfigFile: (...args: Parameters<typeof actual.readConfigFile>) => {
      const u = fault.unreadable;
      if (u !== null && args[1] === u.path) {
        if (u.after <= 0) {
          throw new actual.ConfigFileError("not_text", "テスト：UTF-8 でない");
        }
        u.after -= 1;
      }
      return actual.readConfigFile(...args);
    },
  };
});
vi.mock("../db/org-proposals.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/org-proposals.ts")>();
  return {
    ...actual,
    decideOrgProposal: (...args: Parameters<typeof actual.decideOrgProposal>) => {
      if (fault.decide && args[2] === "applied") {
        fault.decide = false;
        throw new Error("テスト：案の状態を変えられない");
      }
      if (fault.stale && args[2] === "stale") {
        fault.stale = false;
        throw new Error("テスト：stale にできない");
      }
      return actual.decideOrgProposal(...args);
    },
  };
});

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

/** CEO のタスク（会話のターンを含む）が増えるのを少し待ち、どれも動いていない形になるまで待つ */
async function waitCeoIdle(atLeast: number) {
  const started = Date.now();
  for (;;) {
    const res = await t.api({ path: "/tasks?limit=500" });
    const ceo = (res.json.tasks as Array<{ member_id: string; status: string }>).filter(
      (x) => x.member_id === "ceo",
    );
    const busy = ceo.some((x) => ["queued", "starting", "running"].includes(x.status));
    const waited = Date.now() - started;
    if (!busy && (ceo.length >= atLeast || waited > 3000)) return;
    if (waited > 20_000) throw new Error("CEO のタスクが終わりません");
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function rejectIfPending(id: string) {
  const shown = await owner.get(`/org/proposals/${id}`);
  if (shown.json.status !== "pending_owner") return;
  // 却下すると、CEO のターン（D-98）ができる。テストの CEO の動き（同じ案を出す）を走らせないよう、
  // 既定の返事だけにして、そのターンが終わるまで待つ（次のテストの道具の答えに混ざらない）
  ceoBehavior = undefined;
  const tasksBefore = await ceoTaskCount();
  const intent = await owner.post("/approvals/intent", {
    type: "org_change",
    id,
    decision: "reject",
  });
  expect(intent.status, intent.text).toBe(200);
  const response = owner.auth.getAssertion(intent.json.options as never);
  const done = await owner.post("/approvals/assert", { payload: intent.json.payload, response });
  expect(done.status, done.text).toBe(200);
  await waitCeoIdle(tasksBefore + 1);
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
  fault.write = false;
  fault.decide = false;
  fault.stale = false;
  fault.unreadable = null;
});

/** オーナーが手で設定のファイルを書き換えて読み直す。戻す関数を返す */
async function ownerEdits(edits: Record<string, string | null>): Promise<() => Promise<void>> {
  const before = new Map<string, string | null>();
  for (const [path, content] of Object.entries(edits)) {
    const absolute = join(t.company.home, path);
    let old: string | null = null;
    try {
      old = readFileSync(absolute, "utf8");
    } catch {
      old = null;
    }
    before.set(path, old);
    if (content === null) rmSync(absolute, { force: true });
    else writeFileSync(absolute, content);
  }
  const reloaded = await t.api({ method: "POST", path: "/reload" });
  expect(reloaded.status, reloaded.text).toBe(200);
  return async () => {
    for (const [path, content] of before) {
      const absolute = join(t.company.home, path);
      if (content === null) rmSync(absolute, { force: true });
      else writeFileSync(absolute, content);
    }
    await t.api({ method: "POST", path: "/reload" });
  };
}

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

  it("D-240 の13：役職の claude_tools（Claude Code の道具の付け外し）を変える案も承認なしで効き、外した道具だけを書く。付け直すと行を消す", async () => {
    const { result } = await propose("レビュー担当は Web を見なくてよい", [
      {
        type: "role_update",
        role: "reviewer",
        claude_tools: { web_search: false, web_fetch: false, bash: true },
      },
    ]);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ status: "applied", approval: "none", approval_reasons: [] });
    expect(parseYaml(read("roles.yaml")).roles.reviewer.claude_tools).toEqual({
      web_search: false,
      web_fetch: false,
    });
    const role = (await owner.get("/org")).json.roles.find(
      (r: { id: string }) => r.id === "reviewer",
    );
    expect(role.claude_tools).toEqual({ web_search: false, web_fetch: false });

    // 付け直す（全部使える形に戻す）のも承認なし。claude_tools の行を消す（D-244 の4）
    const back = await propose("やはり Web も見る", [
      { type: "role_update", role: "reviewer", claude_tools: {} },
    ]);
    expect(back.result).toMatchObject({ status: "applied", approval: "none" });
    expect(parseYaml(read("roles.yaml")).roles.reviewer).not.toHaveProperty("claude_tools");
  }, 60_000);

  it("D-240 の13（拒否側）：CEO の役職そのものの claude_tools は、CEO の案では変えられず（invalid_input）、何も書かず、何も残さない", async () => {
    const before = snapshot();
    const listBefore = (await owner.get("/org/proposals")).json.proposals.length;
    const { result } = await propose("CEO の道具を変える", [
      { type: "role_update", role: "ceo", claude_tools: { web_search: false } },
    ]);
    expect(result).toMatchObject({ error: "invalid_input" });
    expect(result.message).toContain("役職「ceo」は CEO の提案では変えられません");
    expect(snapshot()).toEqual(before);
    expect((await owner.get("/org/proposals")).json.proposals.length).toBe(listBefore);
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
    [
      "役職で外へ送る操作を止めずに（mode: allow）使えるようにする（D-240 の6）",
      [
        {
          type: "role_update",
          role: "researcher",
          allow: [{ op: "web.read" }, { op: "web.send", params: { host: ["api.example.com"] } }],
        },
      ],
      /外へ送る操作「web\.send」を止めずに/,
    ],
    [
      "外へ送る操作を持つ役職を作る（D-240 の6）",
      [
        {
          type: "role_create",
          role: "web-reader",
          name: "Web を読む役職",
          allow: [{ op: "web.read" }],
          instructions: "読む\n",
        },
      ],
      /外へ送る操作「web\.read」を止めずに/,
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

  it("D-264 の5：頭が接続先の社員が仕事をした部署（state.db の記録）に Claude の頭の社員を雇う案は、承認を待ち、要約に ⚠ が出る", async () => {
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    try {
      markLocalBrainRun(db, {
        groupId: "sales",
        memberId: "sales-gone",
        endpointId: "strata",
        at: "2026-12-01T00:00:00.000Z",
      });
      const before = snapshot();
      const { result } = await propose("営業に人を足す", [
        { type: "hire", member: "sales-new", name: "新AI", group: "sales", role: "researcher" },
      ]);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ status: "pending_owner", approval: "owner" });
      expect(result.approval_reasons).toEqual([
        "接続先のモデルの社員が仕事をした部署「sales」に、Claude の頭の社員（sales-new）を入れる（ローカルのモデルだけが読んでいた作業フォルダ・記憶が Anthropic へ送られうる）",
      ]);
      expect(snapshot()).toEqual(before);
      expect(result.alerts).toContain(
        "⚠ 接続先のモデルの社員が仕事をした部署「sales」に、Claude の頭の社員（sales-new）が入ります。その社員が作業フォルダに残したものは Anthropic へ送られます",
      );
      await rejectIfPending(result.proposal_id);
      expect(snapshot()).toEqual(before);
    } finally {
      // ほかのテストの採用に響かないよう、テストで足した記録だけを外す（本番では消さない）
      db.sqlite.prepare("DELETE FROM local_brain_marks").run();
      db.close();
    }
  }, 60_000);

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

  it("D-310〜D-312：web.read を読むサイトの名前で絞る役職の案は受けて承認を待ち、答えの ⚠ に「制限なし」でなく宛先が出る", async () => {
    const before = snapshot();
    const { result } = await propose("公開データを集める役職を作る", [
      {
        type: "role_create",
        role: "data-reader",
        name: "公開データ担当",
        allow: [{ op: "web.read", params: { host: ["www.boj.or.jp", "api.gdeltproject.org"] } }],
        instructions: "読む\n",
      },
      { type: "hire", member: "sales-data", name: "データAI", group: "sales", role: "data-reader" },
    ]);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ status: "pending_owner", approval: "owner" });
    const alerts: string[] = result.alerts;
    const added = alerts.find((a) => a.includes("sales-data") && a.includes("web.read"));
    expect(added).toContain("宛先：www.boj.or.jp・api.gdeltproject.org");
    expect(added).not.toContain("制限なし");
    expect(alerts.some((a) => a.includes("制限のない web.read"))).toBe(false);
    expect(snapshot()).toEqual(before);
    // GET /org の操作の一覧に、宛先を名前の形だけで書く印（D-311）
    const org = await owner.get("/org");
    const read = org.json.catalog.operations.find((o: { op: string }) => o.op === "web.read");
    expect(read).toMatchObject({ host_named: true });
    await rejectIfPending(result.proposal_id);
    expect(snapshot()).toEqual(before);
  }, 60_000);

  it("拒否側（D-311・D-316・D-317）：web.read の宛先に *・*.com・IP・*.go.jp・*.amazonaws.com・*.nip.io を書いた案は invalid_input で、何も書かず、何も残さない", async () => {
    const before = snapshot();
    const listBefore = (await owner.get("/org/proposals")).json.proposals.length;
    for (const host of ["*", "*.com", "1.2.3.4", "*.go.jp", "*.amazonaws.com", "*.nip.io"]) {
      const { result } = await propose("読む先を試す", [
        {
          type: "role_update",
          role: "researcher",
          allow: [{ op: "web.read", params: { host: [host] } }],
        },
      ]);
      expect(result, host).toMatchObject({ error: "invalid_input" });
      expect(result.message, host).toContain("example.com か *.example.com");
    }
    expect(snapshot()).toEqual(before);
    expect((await owner.get("/org/proposals")).json.proposals.length).toBe(listBefore);
  }, 60_000);

  it("拒否側（D-316〜D-318）：オーナーの組織の画面からの変更（POST /org/changes）でも、web.read の宛先の *.amazonaws.com・*.nip.io・空の一覧は 422 で、何も書かない", async () => {
    const before = snapshot();
    for (const host of [["*.amazonaws.com"], ["*.nip.io"], []]) {
      const res = await owner.post("/org/changes", {
        changes: [
          {
            type: "role_update",
            role: "researcher",
            allow: [{ op: "web.read", params: { host } }],
          },
        ],
      });
      expect(res.status, JSON.stringify(host)).toBe(422);
      expect(res.json.message, JSON.stringify(host)).toMatch(
        /example\.com か \*\.example\.com|空の一覧/,
      );
    }
    expect(snapshot()).toEqual(before);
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

  it("D-237・D-248 の8：承認なしで効いた案で役職が変わる社員は、sessions の行が消え、まだ分けていない会話の元のセッション ID が外れる（分けた会話は残る）", async () => {
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    try {
      // いまの役職で、仕事のセッションから会話を分けた（まだ最初のターンの前）
      const role = parseYaml(read("members.yaml")).members["sales-mailer"].role as string;
      const SID = "0b1c2d3e-0000-4000-8000-000000000044";
      saveSession(db, { memberId: "sales-mailer", thread: "mail-9", sessionId: SID });
      const source = {
        thread: "mail-9",
        taskId: null,
        sessionId: SID,
        groupId: "sales",
        roleId: role,
      };
      const pending = createConversation(db, {
        kind: "direct",
        memberId: "sales-mailer",
        title: "mail-9の続き",
        source,
      });
      const done = createConversation(db, {
        kind: "direct",
        memberId: "sales-mailer",
        title: "mail-9の続き",
        source,
      });
      markConversationForked(db, done.id, SID);

      const { result } = await propose("役職を変える（承認なし）", [
        { type: "update", member: "sales-mailer", role: "researcher" },
      ]);
      expect(result.status, JSON.stringify(result)).toBe("applied");
      expect(result.approval).toBe("none");
      expect(getSession(db, "sales-mailer", "mail-9")).toBeUndefined();
      expect(getConversation(db, pending.id)).toMatchObject({
        sourceThread: "mail-9",
        sourceSessionId: null,
      });
      expect(getConversation(db, done.id)?.sourceSessionId).toBe(SID);

      // ほかのテストのために元に戻す
      const res = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
      expect(res.status, res.text).toBe(200);
      expect(parseYaml(read("members.yaml")).members["sales-mailer"].role).toBe(role);
    } finally {
      db.close();
    }
  }, 60_000);

  it("D-238 の3・D-248 の8：戻して役職が変わる社員は、sessions の行が消え、まだ分けていない会話の元のセッション ID が外れる（分けた会話は残る）", async () => {
    const { result } = await propose("役職を変える（あとで戻す）", [
      { type: "update", member: "sales-mailer", role: "researcher" },
    ]);
    expect(result.status, JSON.stringify(result)).toBe("applied");
    expect(parseYaml(read("members.yaml")).members["sales-mailer"].role).toBe("researcher");
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    try {
      // 効いたあとの役職で、仕事のセッションから会話を分けた（まだ最初のターンの前）
      const SID = "0b1c2d3e-0000-4000-8000-000000000043";
      saveSession(db, { memberId: "sales-mailer", thread: "mail-8", sessionId: SID });
      const source = {
        thread: "mail-8",
        taskId: null,
        sessionId: SID,
        groupId: "sales",
        roleId: "researcher",
      };
      const pending = createConversation(db, {
        kind: "direct",
        memberId: "sales-mailer",
        title: "mail-8の続き",
        source,
      });
      const done = createConversation(db, {
        kind: "direct",
        memberId: "sales-mailer",
        title: "mail-8の続き",
        source,
      });
      markConversationForked(db, done.id, SID);

      const res = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
      expect(res.status, res.text).toBe(200);
      expect(parseYaml(read("members.yaml")).members["sales-mailer"].role).not.toBe("researcher");
      expect(getSession(db, "sales-mailer", "mail-8")).toBeUndefined();
      expect(getConversation(db, pending.id)).toMatchObject({
        sourceThread: "mail-8",
        sourceSessionId: null,
      });
      expect(getConversation(db, done.id)?.sourceSessionId).toBe(SID);
    } finally {
      db.close();
    }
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

describe("D-240 の7：部署の上限で絞れない力を持つ役職に就ける案は、承認を待つ（拒否側）", () => {
  it("オーナーが作った「人への依頼」（can_request_humans）を持つ役職に採用する案は pending_owner で、ファイルは変わらない", async () => {
    const doc = parseDocument(read("roles.yaml"));
    doc.setIn(["roles", "liaison"], { name: "窓口担当", allow: [], can_request_humans: true });
    const restore = await ownerEdits({
      "roles.yaml": doc.toString(),
      "prompts/roles/liaison.md": "人に頼む\n",
    });
    try {
      const before = snapshot();
      const { result } = await propose("窓口を置く", [
        { type: "hire", member: "sales-liaison", name: "窓口AI", group: "sales", role: "liaison" },
      ]);
      expect(result, JSON.stringify(result)).toMatchObject({
        status: "pending_owner",
        approval: "owner",
      });
      expect(result.approval_reasons.join("\n")).toMatch(
        /社員「sales-liaison」を、部署の上限で絞れない人への依頼（can_request_humans）を持つ役職「liaison」に就ける/,
      );
      expect(snapshot()).toEqual(before);
      await rejectIfPending(result.proposal_id);
    } finally {
      await restore();
    }
  }, 60_000);
});

describe("D-240 の9：大きすぎる案・読めないファイル（拒否側）", () => {
  it(`書くファイルが ${MAX_CONFIG_FILE_BYTES / 1024} KiB を超える案は invalid_input で、何も書かず、何も残さない`, async () => {
    const roles = read("roles.yaml");
    const pad = MAX_CONFIG_FILE_BYTES - Buffer.byteLength(roles, "utf8") - 300;
    const restore = await ownerEdits({ "roles.yaml": `${roles}# ${"x".repeat(pad)}\n` });
    try {
      const before = snapshot();
      const listBefore = (await owner.get("/org/proposals")).json.proposals.length;
      const { result } = await propose("役職を作る（大きい）", [
        {
          type: "role_create",
          role: "big-role",
          name: "大きい役職",
          allow: [
            {
              op: "github.repo.read",
              params: { repo: [`me/${"a".repeat(190)}`, `me/${"b".repeat(190)}`] },
            },
          ],
          instructions: "大きい\n",
        },
      ]);
      expect(result).toMatchObject({ error: "invalid_input" });
      expect(JSON.stringify(result)).toContain("roles.yaml の新しい中身が大きすぎます");
      expect(snapshot()).toEqual(before);
      expect(() => read("prompts/roles/big-role.md")).toThrow();
      expect((await owner.get("/org/proposals")).json.proposals.length).toBe(listBefore);
    } finally {
      await restore();
    }
  }, 60_000);

  it("案を作るとき、書くことになる今のファイルが読めない（UTF-8 でない）なら invalid_input で、何も書かず、何も残さない", async () => {
    const path = "prompts/members/sales-unread.md";
    const absolute = join(t.company.home, path);
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x0a]);
    writeFileSync(absolute, bytes);
    try {
      const before = snapshot();
      const listBefore = (await owner.get("/org/proposals")).json.proposals.length;
      const { result } = await propose("採用する（読めない指示書の場所）", [
        {
          type: "hire",
          member: "sales-unread",
          name: "読めない場所のAI",
          group: "sales",
          role: "researcher",
          instructions: "指示書\n",
        },
      ]);
      expect(result, JSON.stringify(result)).toMatchObject({ error: "invalid_input" });
      expect(JSON.stringify(result)).toContain(`${path} を読めないので`);
      // 読めないファイルを「ない」と取り違えて上書きしない
      expect(readFileSync(absolute).equals(bytes)).toBe(true);
      expect(snapshot()).toEqual(before);
      expect((await owner.get("/org/proposals")).json.proposals.length).toBe(listBefore);
    } finally {
      rmSync(absolute, { force: true });
    }
  }, 60_000);

  it("書く直前の確かめで、今のファイルが読めなくなっていたら、何も書かずに stale（system が決めた）", async () => {
    const before = snapshot();
    // 案を作るとき（1回目）は読め、書く直前の確かめ（2回目）で読めない
    fault.unreadable = { path: "members.yaml", after: 1 };
    const { result } = await propose("名前を変える（書く直前に読めない）", [
      { type: "update", member: "sales-researcher", name: "調査AI（読めない）" },
    ]);
    fault.unreadable = null;
    expect(result, JSON.stringify(result)).toMatchObject({ status: "stale", approval: "none" });
    expect(snapshot()).toEqual(before);
    const shown = await owner.get(`/org/proposals/${result.proposal_id}`);
    expect(shown.json).toMatchObject({ status: "stale", decided_by: "system" });
    const audit = await auditOf(result.proposal_id);
    expect(audit.some((e) => e.kind === "config.change")).toBe(false);
  }, 60_000);

  it("案が消したファイルの場所に、読めないファイル（UTF-8 でない）が置かれていたら、戻すと 409 で、そのファイルを書き換えない", async () => {
    const hired = await propose("採用する（読めないファイル）", [
      {
        type: "hire",
        member: "sales-md",
        name: "指示書のあるAI",
        group: "sales",
        role: "researcher",
        instructions: "指示書\n",
      },
    ]);
    expect(hired.result.status, JSON.stringify(hired.result)).toBe("applied");
    // 解雇の案は、社員の指示書を消す（書いたあとの SHA-256 は null）
    const { result } = await propose("解雇する（読めないファイル）", [
      { type: "fire", member: "sales-md" },
    ]);
    expect(result.status, JSON.stringify(result)).toBe("applied");
    const path = "prompts/members/sales-md.md";
    expect((await owner.get(`/org/proposals/${result.proposal_id}`)).json.applied_paths).toContain(
      path,
    );
    const absolute = join(t.company.home, path);
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x0a]);
    writeFileSync(absolute, bytes);
    try {
      const res = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
      expect(res.status, res.text).toBe(409);
      expect(res.json.message).toContain(path);
      expect(readFileSync(absolute).equals(bytes)).toBe(true);
      expect((await owner.get(`/org/proposals/${result.proposal_id}`)).json.status).toBe("applied");
    } finally {
      rmSync(absolute, { force: true });
    }
    // 読めないファイルを除けば、戻せる
    const again = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
    expect(again.status, again.text).toBe(200);
    expect(read(path)).toBe("指示書\n");
    const back = await owner.post(`/org/proposals/${hired.result.proposal_id}/revert`);
    expect(back.status, back.text).toBe(200);
    expect(read("members.yaml")).not.toContain("sales-md");
  }, 60_000);

  it("案が消すファイルは、重ねた設定の検証でも消したものとして読む：ほかの社員が使う指示書を消す解雇は invalid_input で、何も書かず、何も残さない", async () => {
    const hired = await propose("採用する（共有の指示書）", [
      {
        type: "hire",
        member: "sales-shared",
        name: "共有の指示書のAI",
        group: "sales",
        role: "researcher",
        instructions: "共有\n",
      },
    ]);
    expect(hired.result.status, JSON.stringify(hired.result)).toBe("applied");
    // オーナーが、ほかの社員にもその指示書を使わせる
    const doc = parseDocument(read("members.yaml"));
    doc.setIn(["members", "sales-researcher", "prompt"], "members/sales-shared.md");
    const restore = await ownerEdits({ "members.yaml": doc.toString() });
    try {
      const before = snapshot();
      const listBefore = (await owner.get("/org/proposals")).json.proposals.length;
      const { result } = await propose("解雇する（共有の指示書）", [
        { type: "fire", member: "sales-shared" },
      ]);
      expect(result, JSON.stringify(result)).toMatchObject({ error: "invalid_input" });
      expect(JSON.stringify(result)).toContain("sales-shared.md");
      expect(snapshot()).toEqual(before);
      expect(read("prompts/members/sales-shared.md")).toBe("共有\n");
      expect((await owner.get("/org/proposals")).json.proposals.length).toBe(listBefore);
    } finally {
      await restore();
    }
    const back = await owner.post(`/org/proposals/${hired.result.proposal_id}/revert`);
    expect(back.status, back.text).toBe(200);
    expect(read("members.yaml")).not.toContain("sales-shared");
  }, 60_000);
});

describe("D-237 の1・D-240 の10：書けない・案の状態を変えられないときは、何も書かずに stale（拒否側）", () => {
  it("ファイルを書けなければ、何も書かずに stale（system が決めた）。承認を待つ案には残さない", async () => {
    const before = snapshot();
    fault.write = true;
    const { result } = await propose("名前を変える（書けない）", [
      { type: "update", member: "sales-researcher", name: "調査AI（書けない）" },
    ]);
    expect(fault.write).toBe(false);
    expect(result, JSON.stringify(result)).toMatchObject({ status: "stale", approval: "none" });
    expect(snapshot()).toEqual(before);
    const shown = await owner.get(`/org/proposals/${result.proposal_id}`);
    expect(shown.json).toMatchObject({ status: "stale", decided_by: "system" });
    const pending = await owner.get("/org/proposals?status=pending_owner");
    expect(pending.json.proposals.some((p: { id: string }) => p.id === result.proposal_id)).toBe(
      false,
    );
    const audit = await auditOf(result.proposal_id);
    expect(audit.some((e) => e.kind === "config.change")).toBe(false);
  }, 60_000);

  it("書いたあと案を applied にできなければ、書いたファイルを元に戻し、読み直して stale。pending_owner のまま残さない", async () => {
    const before = snapshot();
    fault.decide = true;
    const { result } = await propose("名前を変える（状態を変えられない）", [
      { type: "update", member: "sales-researcher", name: "調査AI（状態）" },
    ]);
    expect(fault.decide).toBe(false);
    expect(result, JSON.stringify(result)).toMatchObject({ status: "stale", approval: "none" });
    expect(snapshot()).toEqual(before);
    const shown = await owner.get(`/org/proposals/${result.proposal_id}`);
    expect(shown.json).toMatchObject({ status: "stale", decided_by: "system" });
    // 読み直した設定も元のまま
    const org = await owner.get("/org");
    const member = org.json.members.find((m: { id: string }) => m.id === "sales-researcher");
    expect(member.name).not.toBe("調査AI（状態）");
    // 書いたことの監査ログは、取り消した状態の変更と一緒に残さない
    const audit = await auditOf(result.proposal_id);
    expect(audit.some((e) => e.kind === "config.change")).toBe(false);
  }, 60_000);

  it("書けなかったあと stale にもできなければ、案を残さない（pending_owner・approval: none の案を残さない）。CEO には断りを返す", async () => {
    const before = snapshot();
    const listBefore = (await owner.get("/org/proposals")).json.proposals.length;
    fault.write = true;
    fault.stale = true;
    const { result } = await propose("名前を変える（書けず、stale にもできない）", [
      { type: "update", member: "sales-researcher", name: "調査AI（残らない）" },
    ]);
    expect(fault.write).toBe(false);
    expect(fault.stale).toBe(false);
    expect(result, JSON.stringify(result)).toHaveProperty("error");
    expect(snapshot()).toEqual(before);
    const all = (await owner.get("/org/proposals")).json.proposals as Array<{
      status: string;
      approval: string;
    }>;
    expect(all.some((p) => p.status === "pending_owner" && p.approval === "none")).toBe(false);
    expect(all.length).toBe(listBefore);
    // あなたの判断待ちにも入らない
    expect((await owner.get("/org")).json.pending_proposals).toBe(
      all.filter((p) => p.status === "pending_owner").length,
    );
  }, 60_000);
});

describe("D-238 の2・3：元に戻せないとき（拒否側）", () => {
  it("戻すと設定が通らない（作った役職をオーナーが社員に使った）なら、何も書かずに 422", async () => {
    const { result } = await propose("役職を作る（臨時）", [
      { type: "role_create", role: "temp-role", name: "臨時の役職", instructions: "臨時\n" },
    ]);
    expect(result.status, JSON.stringify(result)).toBe("applied");
    const doc = parseDocument(read("members.yaml"));
    doc.setIn(["members", "sales-temp-user"], {
      name: "臨時の役職のAI",
      group: "sales",
      role: "temp-role",
    });
    const restore = await ownerEdits({ "members.yaml": doc.toString() });
    let restored = false;
    try {
      const before = snapshot();
      const res = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
      expect(res.status, res.text).toBe(422);
      expect(res.json.error).toBe("config_invalid");
      expect(snapshot()).toEqual(before);
      expect(read("prompts/roles/temp-role.md")).toBe("臨時\n");
      expect((await owner.get(`/org/proposals/${result.proposal_id}`)).json.status).toBe("applied");
      await restore();
      restored = true;
      const again = await owner.post(`/org/proposals/${result.proposal_id}/revert`);
      expect(again.status, again.text).toBe(200);
      expect(read("roles.yaml")).not.toContain("temp-role");
    } finally {
      if (!restored) await restore();
    }
  }, 60_000);

  it("あとの案が同じファイルを書いていたら 409 で、その案の ID を出す。新しい案から戻せば戻せる", async () => {
    const first = await propose("名前を変える（先）", [
      { type: "update", member: "sales-researcher", name: "調査AI（先）" },
    ]);
    const second = await propose("名前を変える（後）", [
      { type: "update", member: "dev-reviewer", name: "レビューAI（後）" },
    ]);
    expect(first.result.status).toBe("applied");
    expect(second.result.status).toBe("applied");
    const res = await owner.post(`/org/proposals/${first.result.proposal_id}/revert`);
    expect(res.status, res.text).toBe(409);
    expect(res.json.message).toContain("members.yaml");
    expect(res.json.message).toContain(
      `あとで同じファイルを書いた案：${second.result.proposal_id}`,
    );
    expect(res.json.message).toContain("新しい案から順に戻してください");
    const later = await owner.post(`/org/proposals/${second.result.proposal_id}/revert`);
    expect(later.status, later.text).toBe(200);
    const earlier = await owner.post(`/org/proposals/${first.result.proposal_id}/revert`);
    expect(earlier.status, earlier.text).toBe(200);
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

describe("5.8 の16・D-378 の3：承認を自動にする設定（auto_approve.org_proposals）", () => {
  it("承認が要る案（部署を作る）も、出したその場で承認されて効き、答え・会話・記録にそう出る。CEO のターンは作らない", async () => {
    const aicoop = read("aicoop.yaml");
    const before = snapshot();
    // 雛形（aicoop init）の auto_approve の表の値を書き換える（オーナーが手で書き換えるのと同じ）
    expect(aicoop).toContain("  org_proposals: false\n");
    writeFileSync(
      join(t.company.home, "aicoop.yaml"),
      aicoop.replace("  org_proposals: false\n", "  org_proposals: true\n"),
    );
    expect((await t.api({ method: "POST", path: "/reload" })).status).toBe(200);
    try {
      const { result, said } = await propose("運用部を作る", [
        { type: "group_create", group: "ops", name: "運用部" },
      ]);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ status: "applied", approval: "owner" });
      expect(result.message).toContain("承認が自動なので、すぐ承認されて効きました");
      expect(read("groups.yaml")).toContain("運用部");
      const listed = await messagesOf(said.conversation_id);
      const notice = listed.messages.find(
        (m: { proposal_id: string | null }) => m.proposal_id === result.proposal_id,
      );
      expect(notice.body).toContain("承認を自動にする設定で、すぐ承認されて効きました");
      const audit = await auditOf(result.proposal_id);
      expect(audit.find((e) => e.kind === "approval")).toMatchObject({
        actor: "auto_approve",
        data: { method: "auto_approve", decision: "approve" },
      });
      // D-378 の3：CEO への「承認されました」のターンは作らない（答えで分かるため）
      const tasks = await ceoTaskCount();
      await new Promise((r) => setTimeout(r, 300));
      expect(await ceoTaskCount()).toBe(tasks);
      // 判断待ちには残らない
      const pending = await owner.get("/org/proposals?status=pending_owner");
      expect(pending.json.proposals.some((p: { id: string }) => p.id === result.proposal_id)).toBe(
        false,
      );
    } finally {
      for (const [i, path] of ORG_FILES.entries()) {
        writeFileSync(join(t.company.home, path), before[i] as string);
      }
      writeFileSync(join(t.company.home, "aicoop.yaml"), aicoop);
      await t.api({ method: "POST", path: "/reload" });
    }
  }, 60_000);

  it("拒否側：自動にしていない（既定）なら、同じ案は今までどおり承認を待つ", async () => {
    const before = snapshot();
    const { result } = await propose("運用部を作る", [
      { type: "group_create", group: "ops", name: "運用部" },
    ]);
    expect(result).toMatchObject({ status: "pending_owner", approval: "owner" });
    expect(result.message).not.toContain("承認が自動");
    expect(snapshot()).toEqual(before);
    await rejectIfPending(result.proposal_id);
  }, 60_000);
});

describe("5.8 の16・D-389 の3：外へ送るものを外す設定（auto_approve.except_external_sends）と組織の提案", () => {
  /** 組織の提案を自動にして（外へ送るものを外すかは except）、fn のあとで設定と組織のファイルを戻す */
  async function withAutoOrg(except: boolean, fn: () => Promise<void>) {
    const aicoop = read("aicoop.yaml");
    const before = snapshot();
    expect(aicoop).toContain("  org_proposals: false\n");
    expect(aicoop).toContain("  except_external_sends: true\n");
    writeFileSync(
      join(t.company.home, "aicoop.yaml"),
      aicoop
        .replace("  org_proposals: false\n", "  org_proposals: true\n")
        .replace("  except_external_sends: true\n", `  except_external_sends: ${except}\n`),
    );
    expect((await t.api({ method: "POST", path: "/reload" })).status).toBe(200);
    try {
      await fn();
    } finally {
      for (const [i, path] of ORG_FILES.entries()) {
        writeFileSync(join(t.company.home, path), before[i] as string);
      }
      writeFileSync(join(t.company.home, "aicoop.yaml"), aicoop);
      await t.api({ method: "POST", path: "/reload" });
    }
  }

  /** 営業部の調査担当が web.send を保留なしで（mode: allow）使えるようになる案 */
  const OPEN_SEND = [
    {
      type: "group_update",
      group: "sales",
      ceiling: [{ op: "web.read" }, { op: "web.send", params: { host: ["api.example.com"] } }],
    },
    {
      type: "role_update",
      role: "researcher",
      allow: [{ op: "web.read" }, { op: "web.send", params: { host: ["api.example.com"] } }],
    },
  ];

  it("拒否される側：社員が保留なしで外へ送れるようになる案は、自動にせずオーナーを待ち、理由が GET /auto-approve の kept に出る", async () => {
    await withAutoOrg(true, async () => {
      const before = snapshot();
      const { result } = await propose("調査担当に API へ送らせたい", OPEN_SEND);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ status: "pending_owner", approval: "owner" });
      expect(result.message).not.toContain("承認が自動");
      expect(snapshot()).toEqual(before);
      // 見回り（2秒ごと）のあとも待ったまま
      await new Promise((r) => setTimeout(r, 2500));
      const shown = await owner.get(`/org/proposals/${result.proposal_id}`);
      expect(shown.json.status).toBe("pending_owner");
      const view = await owner.get("/auto-approve");
      expect(view.status, view.text).toBe(200);
      const kept = (
        view.json.kept as Array<{ subject_type: string; subject_id: string; reason: string }>
      ).find((k) => k.subject_id === result.proposal_id);
      expect(kept?.subject_type).toBe("org_change");
      expect(kept?.reason).toContain("sales-researcher");
      expect(kept?.reason).toContain("web.send");
      await rejectIfPending(result.proposal_id);
    });
  }, 60_000);

  it("外へ送る操作を足しても、保留（mode: hold）でしか使えない案は、今までどおりすぐ承認されて効く", async () => {
    await withAutoOrg(true, async () => {
      const { result } = await propose("調査担当にメールの送信を、保留つきで", [
        {
          type: "group_update",
          group: "sales",
          ceiling: [{ op: "web.read" }, { op: "gmail.message.send", mode: "hold" }],
        },
        {
          type: "role_update",
          role: "researcher",
          allow: [{ op: "web.read" }, { op: "gmail.message.send" }],
        },
      ]);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ status: "applied", approval: "owner" });
      expect(read("groups.yaml")).toContain("gmail.message.send");
    });
  }, 60_000);

  it("D-388 の1：except_external_sends を false にしていれば、保留なしで外へ送れるようになる案もすぐ承認されて効く", async () => {
    await withAutoOrg(false, async () => {
      const { result } = await propose("調査担当に API へ送らせたい", OPEN_SEND);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ status: "applied", approval: "owner" });
      expect(read("roles.yaml")).toContain("web.send");
    });
  }, 60_000);
});
