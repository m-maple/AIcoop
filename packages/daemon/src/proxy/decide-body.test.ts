/**
 * 資格プロキシ（5.2.4）で、本文の項目で照らす照合（5.2.3 の10、D-405）と、PR を閉じる・取り込み先を変える操作
 * （D-406）を、箱から来る形のリクエスト（ヘッダーと本文のバイト列）で確かめる。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CompanyConfig,
  MAX_MATCH_BODY_BYTES,
  newId,
  type ProxiedRequest,
  type ProxyDecision,
} from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { getHold } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import { type AicoopPaths, aicoopPaths } from "../paths.ts";
import { setSecret } from "../secrets/store.ts";
import {
  type CompanyFiles,
  DEFAULT_GROUPS,
  DEFAULT_MEMBERS,
  DEFAULT_ROLES,
  loadTestCompany,
} from "../testing/company-config.ts";
import { type FakeServices, fakeServices } from "../testing/fake-services.ts";
import { PUBLIC_TEST_ADDRESS } from "../testing/lookup.ts";
import { memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import { createProxyHandler, readHoldFile } from "./decide.ts";

let tmp: TempDir;
let paths: AicoopPaths;
let db: StateDb;
let config: CompanyConfig;
let services: FakeServices;

/** 開発部：PR を閉じるのは allow、取り込み先を変えるのは hold（どちらも myorg/* だけ） */
const FILES: CompanyFiles = {
  groups: {
    ...DEFAULT_GROUPS,
    dev: {
      ...DEFAULT_GROUPS.dev,
      ceiling: [
        ...((DEFAULT_GROUPS.dev?.ceiling as unknown[]) ?? []),
        { op: "github.pr.close", params: { repo: ["myorg/*"] } },
        { op: "github.pr.update-base", params: { repo: ["myorg/*"] }, mode: "hold" },
      ],
    },
  },
  roles: {
    ...DEFAULT_ROLES,
    implementer: {
      ...DEFAULT_ROLES.implementer,
      allow: [
        ...((DEFAULT_ROLES.implementer?.allow as unknown[]) ?? []),
        { op: "github.pr.close" },
        { op: "github.pr.update-base" },
      ],
    },
  },
  members: DEFAULT_MEMBERS,
};

beforeEach(() => {
  tmp = tempDir();
  paths = aicoopPaths(join(tmp.path, ".aicoop"));
  ({ db } = memoryDb());
  config = loadTestCompany(paths.home, FILES);
  services = fakeServices();
  setSecret(paths.secrets, "github", "static_token", { token: "github_pat_REALTOKEN0123" });
  services.pulls.set("myorg/app#7", {
    title: "古い調査の PR",
    changed_files: 2,
    state: "open",
    head: { sha: "a".repeat(40), ref: "research-old" },
    base: { ref: "develop" },
  });
});
afterEach(() => tmp.cleanup());

function handler(memberId = "dev-implementer") {
  return createProxyHandler({
    db,
    paths,
    config,
    runId: newId("run"),
    taskId: newId("task"),
    memberId,
    thread: "task-x",
    active: () => true,
    fetch: services.fetch,
    lookup: async () => [PUBLIC_TEST_ADDRESS],
  });
}

/** 箱から来る PATCH。readBody を呼んだ回数を数える */
function patch(
  body: string,
  over: Partial<ProxiedRequest> = {},
): ProxiedRequest & { readonly reads: () => number } {
  const bytes = new TextEncoder().encode(body);
  let reads = 0;
  return {
    method: "PATCH",
    protocol: "https",
    host: "api.github.com",
    port: 443,
    path: "/repos/myorg/app/pulls/7",
    headers: {
      authorization: "Bearer GONDOLIN_SECRET_abc",
      "content-type": "application/json; charset=utf-8",
    },
    bodyBytes: bytes.byteLength,
    readBody: async () => {
      reads++;
      return bytes;
    },
    ...over,
    reads: () => reads,
  };
}

function bodyOf(decision: ProxyDecision): Record<string, unknown> {
  if (decision.action !== "respond") throw new Error("respond ではない");
  return JSON.parse(decision.body);
}

function lastDecision() {
  const rows = listAuditLog(db).filter((r) => r.kind === "proxy.decision");
  return JSON.parse(rows.at(-1)?.data ?? "null");
}

describe("D-405・D-406：PR を閉じる（github.pr.close）を本文で判定する", () => {
  it('本文が {"state":"closed"} なら、本文を1回読んで github.pr.close と判定し、そのまま送る', async () => {
    const req = patch('{"state":"closed"}');
    expect(await handler()(req)).toEqual({ action: "forward" });
    expect(req.reads()).toBe(1);
    expect(lastDecision()).toMatchObject({ decision: "allow", operation: "github.pr.close" });
  });

  it('開き直す {"state":"open"} も github.pr.close', async () => {
    expect(await handler()(patch('{"state":"open"}'))).toEqual({ action: "forward" });
  });

  it("拒否側：閉じるついでにタイトルを変える本文（ほかの項目がある）は deny（no_operation）", async () => {
    const decision = await handler()(patch('{"state":"closed","title":"乗っ取った"}'));
    expect(bodyOf(decision)).toEqual({ aicoop: "deny", operation: null, reason: "no_operation" });
    expect(lastDecision()).toMatchObject({ decision: "deny", reason: "no_operation" });
  });

  it("拒否側：タイトル・本文だけを変える本文は deny（no_operation）", async () => {
    for (const body of ['{"title":"x"}', '{"body":"説明を書き換える"}']) {
      expect(bodyOf(await handler()(patch(body))), body).toMatchObject({
        reason: "no_operation",
      });
    }
  });

  it("拒否側：同じ項目が2つ・入れ子・Content-Type が JSON でない・圧縮・クエリつきは deny（no_operation）", async () => {
    const cases: [string, ProxiedRequest][] = [
      ["同じ項目が2つ", patch('{"state":"open","state":"closed"}')],
      ["値が文字列でない", patch('{"state":["closed"]}')],
      [
        "フォームとして送る",
        patch('{"state":"closed"}', {
          headers: { "content-type": "application/x-www-form-urlencoded" },
        }),
      ],
      ["Content-Type がない", patch('{"state":"closed"}', { headers: {} })],
      [
        "圧縮",
        patch('{"state":"closed"}', {
          headers: { "content-type": "application/json", "content-encoding": "gzip" },
        }),
      ],
      [
        "クエリでタイトルを足す",
        patch('{"state":"closed"}', { path: "/repos/myorg/app/pulls/7?title=x" }),
      ],
    ];
    for (const [label, req] of cases) {
      expect(bodyOf(await handler()(req)), label).toMatchObject({ reason: "no_operation" });
    }
  });

  it("拒否側：違う道（/merge）・違うリポジトリは通らない", async () => {
    expect(
      bodyOf(
        await handler()(patch('{"state":"closed"}', { path: "/repos/myorg/app/pulls/7/merge" })),
      ),
    ).toMatchObject({ reason: "no_operation" });
    expect(
      bodyOf(await handler()(patch('{"state":"closed"}', { path: "/repos/other/app/pulls/7" }))),
    ).toEqual({ aicoop: "deny", operation: "github.pr.close", reason: "not_allowed" });
  });

  it("拒否側：許していない社員（レビュー担当）は deny（not_allowed）", async () => {
    expect(bodyOf(await handler("dev-reviewer")(patch('{"state":"closed"}')))).toEqual({
      aicoop: "deny",
      operation: "github.pr.close",
      reason: "not_allowed",
    });
  });

  it("D-405 の3：Content-Length で 64 KiB を超えると分かれば、本文を読まずに deny（no_operation）", async () => {
    const req = patch('{"state":"closed"}', { bodyBytes: MAX_MATCH_BODY_BYTES + 1 });
    expect(bodyOf(await handler()(req))).toMatchObject({ reason: "no_operation" });
    expect(req.reads()).toBe(0);
  });

  it("D-405 の3：本文が読めない（読むのをやめた）なら deny（no_operation）で、例外にしない", async () => {
    const req = patch('{"state":"closed"}', {
      bodyBytes: null,
      readBody: async () => {
        throw new Error("本文が大きすぎます");
      },
    });
    expect(bodyOf(await handler()(req))).toMatchObject({ reason: "no_operation" });
  });

  it("拒否側：本文を読んでいるあいだに実行が終わったら、送らない（run_not_active）", async () => {
    let active = true;
    const on = createProxyHandler({
      db,
      paths,
      config,
      runId: newId("run"),
      taskId: newId("task"),
      memberId: "dev-implementer",
      thread: "task-x",
      active: () => active,
    });
    const req = patch('{"state":"closed"}', {
      readBody: async () => {
        active = false;
        return new TextEncoder().encode('{"state":"closed"}');
      },
    });
    expect(bodyOf(await on(req))).toMatchObject({ reason: "not_allowed" });
    expect(lastDecision()).toMatchObject({ decision: "deny", reason: "run_not_active" });
  });

  it("D-405 の3：body のある照合に当たらないリクエスト（git push・PR を作る）は、今までどおり本文を読まない", async () => {
    let reads = 0;
    const readBody = async () => {
      reads++;
      return new TextEncoder().encode('{"title":"t","head":"x","base":"main"}');
    };
    const on = handler();
    expect(
      await on({
        ...patch(""),
        method: "POST",
        path: "/repos/myorg/app/pulls",
        bodyBytes: 40,
        readBody,
      }),
    ).toEqual({ action: "forward" });
    expect(
      await on({
        ...patch(""),
        method: "POST",
        host: "github.com",
        path: "/myorg/app.git/git-receive-pack",
        bodyBytes: 40,
        readBody,
      }),
    ).toEqual({ action: "forward" });
    expect(reads).toBe(0);
  });
});

describe("D-406：取り込み先を変える（github.pr.update-base）の保留と要約", () => {
  it('本文が {"base":"main"} なら保留にし、要約は github_pr_update（いまの取り込み先と新しい取り込み先）', async () => {
    const decision = await handler()(patch('{"base":"main"}'));
    expect(decision).toMatchObject({ status: 428, headers: { "X-Aicoop-Decision": "hold" } });
    const holdId = bodyOf(decision).hold_id as string;
    const hold = getHold(db, holdId);
    expect(hold).toMatchObject({ service: "github", operation: "pr.update-base" });
    expect(JSON.parse(hold?.summary ?? "null")).toEqual({
      kind: "github_pr_update",
      operation: "github.pr.update-base",
      member_id: "dev-implementer",
      change: "base",
      repo: "myorg/app",
      number: 7,
      title: "古い調査の PR",
      state: "open",
      head_ref: "research-old",
      base_ref: "develop",
      new_base_ref: "main",
      warnings: [],
    });
    // 保存した本文は、見せたものと同じ（読んだ本文のまま）
    const saved = readHoldFile(readFileSync(paths.holdFile(holdId)));
    expect(new TextDecoder().decode(saved.body)).toBe('{"base":"main"}');
    expect(saved.headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("拒否側：取り込み先を変えるついでに本文を書き換える本文は、保留にもしない（deny・no_operation）", async () => {
    const decision = await handler()(patch('{"base":"main","body":"x"}'));
    expect(bodyOf(decision)).toMatchObject({ reason: "no_operation" });
    expect(lastDecision()).toMatchObject({ decision: "deny" });
  });
});
