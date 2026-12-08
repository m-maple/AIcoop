/**
 * P4 の完了条件 S-3・S-6（1.2、5.6、5.11、5.12、14章 P4）を、本物の daemon・本物の実行（startRun）・
 * 偽の箱・偽の CEO・偽の ComfyUI（host_tools.yaml の start で本物のプロセスとして起こす。GPU は使わない）・
 * 偽の SNS（fetch の差し替え）・ソフトウェアのパスキーで、端から端まで通す。
 *
 * - S-6：オーナーが CEO に「今週は新機能の告知を優先して」と頼む → CEO が get_status を見て、マーケ部と
 *   デザイン部に assign_task → 画像AI の generate_image は ComfyUI が止まっていて道具待ち → CEO に
 *   「ComfyUIの起動が必要」→ CEO が start_host_tool → 画像AI が続きから画像を作る
 * - S-3：開発部の実装AI がリリースを終え、マーケ部に告知文を依頼（依頼票、reply_as: task）→ マーケ部長AI が
 *   受ける → SNS担当AI が告知文を書き、デザイン部にバナーを依頼（深さ2）→ 画像AI がバナーを作る →
 *   SNS担当AI の受信箱に届き、返しのタスクで投稿 → 投稿は重い操作（保留）→ マーケ部長AI の pass →
 *   オーナーの承認のあとに1回だけ送られる
 *
 * デザイン部の箱は、設計書の例（6.3）と同じ srt（P4-1。srt の箱は D-50）。偽の箱なので、srt のドライバーの中身は box-srt の結合テストで確かめる。
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, EXTERNAL_TEXT_BEGIN } from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { setSecret } from "../secrets/store.ts";
import { type Browser, browser } from "../testing/browser.ts";
import { fakeClaudeLoginNear } from "../testing/claude-login.ts";
import { fakeComfyuiTools, freePort, writePreset } from "../testing/comfyui.ts";
import { type CompanyFiles, writeCompanyFiles } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { publicTestLookup } from "../testing/lookup.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

const PLACEHOLDER = `GONDOLIN_SECRET_${"cd".repeat(24)}`;
const SNS_TOKEN = "sns-REAL-TOKEN-0123";
const TICKET_ID = /k_[0-9A-Z]{26}/;
const HOLD_ID = /h_[0-9A-Z]{26}/;
const TASK_ID = /t_[0-9A-Z]{26}/;

/** 組み込みにない SNS のサービス（6.7 の形。6.3 の例の x.post.create の代わり） */
const SNS_SERVICE = `id: sns
hosts: [api.sns.example]
secret: { env: SNS_TOKEN, kind: static_token, header: authorization }
operations:
  post.create:
    access: write
    match: [{ method: POST, path: "/v1/posts" }]
    tags: [sends_external]
`;

/** 6.3〜6.5 の例に近い P4 の会社 */
const P4_FILES: CompanyFiles = {
  groups: {
    dev: {
      name: "開発部",
      box: "vm",
      intake_member: "dev-implementer",
      can_request: ["marketing"],
      ceiling: [{ op: "github.repo.read", params: { repo: ["myorg/*"] } }],
    },
    marketing: {
      name: "マーケ部",
      box: "vm",
      intake_member: "marketing-sns",
      can_request: ["design"],
      ceiling: [{ op: "sns.post.create", mode: "hold" }],
    },
    // 設計書の例（6.3）と同じ srt（P4-1）
    design: { name: "デザイン部", box: "srt", intake_member: "design-image", can_request: [] },
    executives: { name: "役員室", box: "vm", ceiling: [] },
    ceo: { name: "CEO", box: "none", ceiling: [] },
  },
  roles: {
    implementer: { name: "実装担当", allow: [{ op: "github.repo.read" }] },
    sns: { name: "SNS担当", allow: [{ op: "sns.post.create" }] },
    image: { name: "画像担当", allow: [], tools: ["generate_image"] },
    manager: { name: "部長", allow: [] },
    ceo: { name: "CEO", model: "opus", allow: [] },
  },
  members: {
    "dev-implementer": { name: "実装AI", group: "dev", role: "implementer" },
    "marketing-sns": { name: "SNS担当AI", group: "marketing", role: "sns" },
    "design-image": { name: "画像AI", group: "design", role: "image" },
    "mgr-marketing": {
      name: "マーケ部長AI",
      group: "executives",
      role: "manager",
      manages: "marketing",
    },
    ceo: { name: "CEO AI", group: "ceo", role: "ceo" },
  },
};

interface Seen {
  readonly member: string;
  /** 動いた箱の種類 */
  readonly kind: string;
  readonly prompt: string;
  readonly notes: Record<string, unknown>;
}

let dir: TempDir;
let home: string;
let daemon: DaemonHandle;
let owner: Browser;
let port: number;
const seen: Seen[] = [];
const posts: Array<{ url: string; authorization: string | null; body: string }> = [];

const promptOf = (cmd: readonly string[]) => cmd[cmd.indexOf("-p") + 1] ?? "";
const textOf = (result: unknown) =>
  JSON.parse(
    ((result as { content: { text: string }[] }).content[0] as { text: string }).text,
  ) as Record<string, unknown>;
const imagesOf = (result: unknown) =>
  ((textOf(result).images as string[] | undefined) ?? []).map((p) =>
    p.replace(/^.*[\\/]design[\\/]work\//, "").replace(/^\/work\//, ""),
  );

const claude: FakeClaude = async (c) => {
  const prompt = promptOf(c.cmd);
  const notes: Record<string, unknown> = {};
  seen.push({ member: c.spec.memberId, kind: c.spec.kind, prompt, notes });
  c.emit(fakeEvents.init(`sess-${c.spec.memberId}-${seen.length}`));
  const write = (rel: string, text: string) => {
    const path = c.hostPath(`/work/${rel}`);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };

  switch (c.spec.memberId) {
    case "ceo": {
      if (prompt.includes("ComfyUIの起動が必要")) {
        notes.start = await c.callTool("start_host_tool", { name: "comfyui" });
        await c.reportResult("ComfyUI を起動しました");
        break;
      }
      notes.status = await c.callTool("get_status", {});
      notes.marketing = await c.callTool("assign_task", {
        group: "marketing",
        purpose: "今週は新機能の告知を優先する。告知文の下書きを作る",
        done_when: "告知文.md を files で返した",
      });
      notes.design = await c.callTool("assign_task", {
        group: "design",
        purpose: "新機能の告知バナーを作る",
        done_when: "画像を files で返した",
        thread: "weekly-banner",
      });
      await c.reportResult("マーケ部とデザイン部に振りました");
      break;
    }
    case "dev-implementer": {
      if (prompt.includes("の結果が届いた")) {
        notes.reply = true;
        await c.reportResult("告知文を受け取りました");
        break;
      }
      notes.ticket = await c.callTool("request_department", {
        to: "marketing",
        purpose: "v1.2 のリリースの告知を投稿する",
        context: "新機能：CSV の書き出し",
        done_when: "告知文を投稿し、告知文.md を files で返した",
        reply_as: "task",
      });
      await c.reportResult("リリースを終え、マーケ部に告知を依頼しました");
      break;
    }
    case "mgr-marketing": {
      const ticket = prompt.match(TICKET_ID)?.[0];
      const hold = prompt.match(HOLD_ID)?.[0];
      if (prompt.includes("依頼票") && ticket !== undefined && hold === undefined) {
        notes.review = await c.callTool("review_decision", {
          item_id: ticket,
          decision: "pass",
          comment: "マーケ部の仕事として受けます",
          assign_to: "marketing-sns",
        });
      } else {
        notes.review = await c.callTool("review_decision", {
          item_id: hold ?? "",
          decision: "pass",
          comment: "告知文とバナーに問題はありません",
        });
      }
      await c.reportResult("レビューしました");
      break;
    }
    case "marketing-sns": {
      if (prompt.includes("の結果が届いた")) {
        // S-3：デザイン部からバナーが届いた → 投稿（重い操作なので保留になる）
        const banner = prompt.match(/\/work\/inbox\/k_[0-9A-Z]{26}\/[^\s）]+\.png/)?.[0];
        notes.banner = banner;
        notes.post = await c.request({
          method: "POST",
          host: "api.sns.example",
          path: "/v1/posts",
          headers: { authorization: `Bearer ${PLACEHOLDER}`, "content-type": "application/json" },
          body: JSON.stringify({ text: "v1.2：CSV で書き出せるようになりました", image: banner }),
        });
        await c.reportResult("投稿は承認待ちです");
        break;
      }
      if (prompt.includes("依頼票")) {
        // S-3：告知文を書き、デザイン部にバナーを依頼する（深さ2）
        write("告知文.md", "v1.2：CSV で書き出せるようになりました\n");
        notes.ticket = await c.callTool("request_department", {
          to: "design",
          purpose: "v1.2 の告知バナーを作る",
          context: "CSV の書き出しの告知",
          done_when: "バナーの画像を files で返した",
          reply_as: "task",
        });
        await c.reportResult("告知文を書き、バナーを依頼しました", ["告知文.md"]);
        break;
      }
      // S-6：CEO から
      write("告知文-週.md", "今週の新機能の告知\n");
      await c.reportResult("告知文の下書きを書きました", ["告知文-週.md"]);
      break;
    }
    case "design-image": {
      notes.image = await c.callTool("generate_image", {
        preset: "banner",
        prompt: prompt.includes("v1.2") ? "v1.2 の告知バナー" : "新機能の告知バナー",
      });
      const images = imagesOf(notes.image);
      await c.reportResult(
        images.length > 0 ? "バナーを作りました" : "ComfyUI が止まっていました",
        images,
      );
      break;
    }
  }
  c.emit(fakeEvents.result());
  return 0;
};

const api = (req: TestRequest) => apiRequest(daemon.port, { token: daemon.token, ...req });

async function waitFor<T>(what: string, get: () => Promise<T | undefined>, ms = 40_000) {
  const started = Date.now();
  for (;;) {
    const value = await get();
    if (value !== undefined) return value;
    if (Date.now() - started > ms) throw new Error(`待ちきれませんでした：${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface TaskRow {
  id: string;
  member_id: string;
  trigger_kind: string;
  status: string;
  thread: string;
  purpose: string;
  source_task_id: string | null;
  ticket_id: string | null;
  result_files: string[] | null;
}

async function tasks(): Promise<TaskRow[]> {
  return (await api({ path: "/tasks" })).json.tasks as TaskRow[];
}

async function task(id: string): Promise<TaskRow> {
  return (await api({ path: `/tasks/${id}` })).json.task as TaskRow;
}

const snsFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://api.sns.example/")) {
    const headers = new Headers(init?.headers);
    posts.push({
      url,
      authorization: headers.get("authorization"),
      body: new TextDecoder().decode(init?.body as Uint8Array | undefined),
    });
    return new Response(JSON.stringify({ id: "post-1" }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

beforeAll(async () => {
  dir = tempDir();
  home = join(dir.path, ".aicoop");
  port = await freePort();
  const presets = join(dir.path, "presets");
  writePreset(presets, "banner");
  writeCompanyFiles(home, {
    ...P4_FILES,
    hostTools: fakeComfyuiTools({ port, dir: join(dir.path, "ComfyUI"), presetsDir: presets }),
  });
  mkdirSync(join(home, "services"), { recursive: true });
  writeFileSync(join(home, "services", "sns.yaml"), SNS_SERVICE);
  const paths = aicoopPaths(home);
  setSecret(paths.secrets, "sns", "static_token", { token: SNS_TOKEN });
  daemon = await startDaemon({
    claudeLogin: fakeClaudeLoginNear(home),
    home,
    startRun: createStartRun({ stopWaitMs: 2000 }),
    drivers: {
      vm: new FakeBoxDriver(claude),
      srt: new FakeBoxDriver(claude, "srt"),
      none: new FakeBoxDriver(claude, "none"),
    },
    port: 0,
    fetch: snsFetch,
    // 保留にする前・再送の直前に引く名前（D-226 の8）。本物の DNS は引かない
    lookup: publicTestLookup,
  });
  owner = browser(daemon.port);
  await owner.pair(daemon.token, "オーナーのPC");
  expect((await owner.login()).status).toBe(200);
}, 30_000);

afterAll(async () => {
  await daemon?.stop();
  dir?.cleanup();
});

describe("P4 の完了条件：S-6（オーナーが CEO に頼み、CEO が部署に振り、必要なら ComfyUI を起動する）", () => {
  it("CEO が get_status を見てマーケ部・デザイン部に振る。画像AI は道具待ちになり、CEO が ComfyUI を起動すると続きから画像を作る", async () => {
    const asked = await api({
      method: "POST",
      path: "/ceo/messages",
      body: { message: "今週は新機能の告知を優先して" },
    });
    expect(asked.status, asked.text).toBe(201);
    const ceoTask = asked.json.task.id as string;

    const first = await waitFor("CEO の1回目の完了", async () => {
      const t = await task(ceoTask);
      return t.status === "done" ? t : undefined;
    });
    expect(first.purpose).toBe("今週は新機能の告知を優先して");
    const ceo = seen.find((s) => s.member === "ceo");
    // get_status はホストの道具の状態を返す（ComfyUI はまだ止まっている）
    expect(textOf(ceo?.notes.status)).toMatchObject({
      host_tools: { available: true, tools: [{ name: "comfyui", status: "stopped" }] },
    });
    const marketingId = String(textOf(ceo?.notes.marketing).task_id);
    const designId = String(textOf(ceo?.notes.design).task_id);
    expect(marketingId).toMatch(TASK_ID);

    // 画像AI：1回目は ComfyUI が止まっていて道具待ち → CEO に起動のタスク → 起動 → 続きから
    const banner = await waitFor(
      "画像AI の完了",
      async () => {
        const t = await task(designId);
        return t.status === "done" ? t : undefined;
      },
      60_000,
    );
    expect(banner).toMatchObject({
      member_id: "design-image",
      trigger_kind: "ceo",
      source_task_id: ceoTask,
      thread: "weekly-banner",
      result_files: [`images/${designId}/1.png`],
    });
    const design = seen.filter((s) => s.member === "design-image");
    // P4-1：デザイン部は srt の箱で動く
    expect(design.map((s) => s.kind)).toEqual(design.map(() => "srt"));
    expect(design.length).toBeGreaterThan(0);
    expect(textOf(design[0]?.notes.image)).toMatchObject({ error: "host_tool_not_running" });
    expect(imagesOf(design[1]?.notes.image)).toEqual([`images/${designId}/1.png`]);
    const png = readFileSync(
      join(aicoopPaths(home).groupWork("design"), "images", designId, "1.png"),
    );
    expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");

    const startTask = (await tasks()).find((t) => t.purpose.startsWith("ComfyUIの起動が必要"));
    expect(startTask).toMatchObject({
      member_id: "ceo",
      trigger_kind: "ceo",
      purpose: `ComfyUIの起動が必要（依頼元：${designId}）`,
      source_task_id: designId,
      status: "done",
    });
    // CEO はほかの知らせでも起こされうるので、ComfyUI を起動した実行を探す
    const starter = seen.filter((s) => s.member === "ceo" && "start" in s.notes).at(-1);
    expect(starter).toBeDefined();
    expect(textOf(starter?.notes.start)).toMatchObject({
      status: "running",
      started_by: "member:ceo",
    });
    expect((await api({ path: "/status" })).json.host_tools[0]).toMatchObject({
      status: "running",
      started_by: "member:ceo",
    });

    // マーケ部の仕事も、CEO のタスクから作られて終わった
    expect(
      await waitFor("マーケ部の完了", async () => {
        const t = await task(marketingId);
        return t.status === "done" ? t : undefined;
      }),
    ).toMatchObject({ member_id: "marketing-sns", source_task_id: ceoTask });
  }, 90_000);
});

describe("P4 の完了条件：S-3（開発部 → マーケ部 → デザイン部の依頼票。投稿はオーナーの承認のあと）", () => {
  let holdId: string;
  let toMarketing: string;
  let toDesign: string;

  it("依頼票が部長のレビュー・深さ2の依頼・バナーの生成を通り、ファイルがそれぞれの依頼元の受信箱に届く", async () => {
    const created = await api({
      method: "POST",
      path: "/tasks",
      body: {
        member: "dev-implementer",
        purpose: "v1.2 をリリースして、告知をマーケ部に頼む",
        done_when: "report_result で報告した",
        thread: "release-v1.2",
      },
    });
    expect(created.status, created.text).toBe(201);

    const dev = await waitFor("実装AI の依頼", async () =>
      seen.find((s) => s.member === "dev-implementer" && s.notes.ticket !== undefined),
    );
    toMarketing = String(textOf(dev.notes.ticket).ticket_id);
    expect(textOf(dev.notes.ticket)).toMatchObject({ status: "pending_review", depth: 1 });

    // デザイン部への依頼票（SNS担当AI が出した。深さ2・部長はいないので受け手に直接）
    const ticket = await waitFor(
      "デザイン部への依頼票の done",
      async () => {
        const list = (await api({ path: "/tickets" })).json.tickets as Array<{
          id: string;
          to_group: string;
          status: string;
          depth: number;
        }>;
        const found = list.find((k) => k.to_group === "design");
        return found?.status === "done" ? found : undefined;
      },
      60_000,
    );
    toDesign = ticket.id;
    expect(ticket.depth).toBe(2);

    const marketingTicket = (await api({ path: "/tickets" })).json.tickets.find(
      (k: { id: string }) => k.id === toMarketing,
    );
    expect(marketingTicket).toMatchObject({
      status: "done",
      assigned_member: "marketing-sns",
      manager_comment: "マーケ部の仕事として受けます",
    });
    // 受け手の背景は、外から来た文章として囲まれた
    const sns = seen.find((s) => s.member === "marketing-sns" && s.prompt.includes(toMarketing));
    expect(sns?.prompt).toContain(EXTERNAL_TEXT_BEGIN);
    expect(sns?.prompt).toContain("新機能：CSV の書き出し");

    // 開発部の受信箱に告知文、マーケ部の受信箱にバナー（5.6 の5）
    const work = (g: string) => aicoopPaths(home).groupWork(g);
    expect(readFileSync(join(work("dev"), "inbox", toMarketing, "告知文.md"), "utf8")).toContain(
      "CSV",
    );
    const designTask = (await tasks()).find(
      (t) => t.ticket_id === toDesign && t.member_id === "design-image",
    );
    const bannerPath = join(
      work("marketing"),
      "inbox",
      toDesign,
      "images",
      designTask?.id ?? "",
      "1.png",
    );
    expect(readFileSync(bannerPath).subarray(1, 4).toString("latin1")).toBe("PNG");
  }, 90_000);

  it("返しのタスクで SNS担当AI が投稿すると保留になり、マーケ部長AI の pass、オーナーの承認のあとに1回だけ送られる", async () => {
    const poster = await waitFor("投稿の保留", async () =>
      seen.find((s) => s.member === "marketing-sns" && s.notes.post !== undefined),
    );
    expect(poster.prompt).toContain(`依頼 ${toDesign} の結果が届いた`);
    expect(poster.notes.banner).toMatch(
      new RegExp(`/work/inbox/${toDesign}/images/t_[0-9A-Z]{26}/1\\.png`),
    );
    expect(poster.notes.post).toMatchObject({
      status: 428,
      headers: { "X-Aicoop-Decision": "hold" },
    });
    holdId = String(JSON.parse((poster.notes.post as { body: string }).body).hold_id as string);
    expect(posts).toEqual([]);

    await waitFor("部長の pass", async () => {
      const res = await api({ path: `/holds/${holdId}` });
      return res.json.hold.status === "pending_owner" ? res.json.hold : undefined;
    });

    const summary = (await owner.get(`/holds/${holdId}`)).json.hold.summary;
    const intent = await owner.post("/approvals/intent", {
      type: "hold",
      id: holdId,
      decision: "approve",
    });
    expect(intent.status, intent.text).toBe(200);
    expect(intent.json.payload.summary_sha256).toBe(
      createHash("sha256").update(canonicalJson(summary)).digest("hex"),
    );
    const res = await owner.post("/approvals/assert", {
      payload: intent.json.payload,
      response: owner.auth.getAssertion(intent.json.options),
    });
    expect(res.status, res.text).toBe(200);

    await waitFor("再送", async () => {
      const r = await api({ path: `/holds/${holdId}` });
      return r.json.hold.status === "replayed" ? r.json.hold : undefined;
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      url: "https://api.sns.example/v1/posts",
      authorization: `Bearer ${SNS_TOKEN}`,
    });
    expect(posts[0]?.body).toContain("CSV で書き出せる");

    // 開発部の実装AI にも、返しのタスクで告知文が届いた（reply_as: task）
    const reply = await waitFor("実装AI の返しのタスク", async () =>
      (await tasks()).find(
        (t) =>
          t.member_id === "dev-implementer" && t.ticket_id === toMarketing && t.status === "done",
      ),
    );
    expect(reply.thread).toBe("release-v1.2");
  }, 60_000);
});
