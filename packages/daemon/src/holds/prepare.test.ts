import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import type { CompanyConfig } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setSecret } from "../secrets/store.ts";
import { loadTestCompany, P2_FILES } from "../testing/company-config.ts";
import {
  base64url,
  type FakePull,
  type FakeServices,
  fakeServices,
  rfc2822,
} from "../testing/fake-services.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import type { SavedHoldRequest } from "./hold-file.ts";
import { prepareHold } from "./prepare.ts";

const NOW = new Date("2026-11-28T00:00:00.000Z");
let tmp: TempDir;
let home: string;
let secretsPath: string;
let config: CompanyConfig;
let services: FakeServices;

beforeEach(() => {
  tmp = tempDir();
  home = join(tmp.path, ".aicoop");
  secretsPath = join(home, "secrets.json");
  config = loadTestCompany(home, P2_FILES);
  services = fakeServices();
  setSecret(secretsPath, "gmail", "google_oauth", {
    client_id: "cid",
    client_secret: "csecret",
    refresh_token: "1//refresh-REAL",
  });
  setSecret(secretsPath, "github", "static_token", { token: "github_pat_REALTOKEN0123" });
});
afterEach(() => tmp.cleanup());

const enc = (text: string) => new TextEncoder().encode(text);

function saved(over: Partial<SavedHoldRequest> = {}): SavedHoldRequest {
  return {
    method: "POST",
    url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    headers: { "content-type": "application/json" },
    body: new Uint8Array(),
    auth: { header: "authorization", template: "Bearer GONDOLIN_SECRET_****" },
    ...over,
  };
}

function prepare(
  operationId: string,
  request: SavedHoldRequest,
  params: Record<string, string> = {},
  memberId = "sales-mailer",
) {
  const operation = config.catalog.getOperation(operationId);
  if (operation === undefined) throw new Error(operationId);
  return prepareHold({
    config,
    operation,
    params,
    memberId,
    request,
    secretsPath,
    fetch: services.fetch,
    now: NOW,
  });
}

describe("5.7.1 の2：保留の要約（gmail_message）", () => {
  it("messages/send：本文の raw（base64url の RFC 2822）から、宛先・件名・本文のテキストを読む", async () => {
    const mail = rfc2822({
      to: "yamada@customer.example",
      cc: "c@customer.example",
      bcc: "boss@example.co.jp",
      subject: "お見積りのご案内",
      body: "山田様\r\n\r\nお見積りをお送りします。",
    });
    const body = enc(JSON.stringify({ raw: base64url(mail), threadId: "thread-9" }));
    const result = await prepare("gmail.message.send", saved({ body }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.summary).toEqual({
      kind: "gmail_message",
      operation: "gmail.message.send",
      member_id: "sales-mailer",
      source: "message",
      draft_id: null,
      from: ["sales@example.co.jp"],
      to: ["yamada@customer.example"],
      cc: ["c@customer.example"],
      bcc: ["boss@example.co.jp"],
      subject: ["お見積りのご案内"],
      body_kind: "text",
      body_text: "山田様\n\nお見積りをお送りします。",
      body_truncated: false,
      attachments: [],
      warnings: [],
    });
    // 送るリクエストは変えない
    expect(result.request.body).toEqual(body);
    // 資格は使わない
    expect(services.calls).toEqual([]);
  });

  it("本文のテキストは先頭4000文字まで", async () => {
    const mail = rfc2822({ to: "a@example.com", subject: "s", body: "あ".repeat(5000) });
    const result = await prepare(
      "gmail.message.send",
      saved({ body: enc(JSON.stringify({ raw: base64url(mail) })) }),
    );
    if (!result.ok) throw new Error("ok ではない");
    const summary = result.summary as { body_text: string; body_truncated: boolean };
    expect([...summary.body_text]).toHaveLength(4000);
    expect(summary.body_truncated).toBe(true);
  });

  it("drafts/send：本物の資格で下書きを取ってきて要約し、送るリクエストを、その時点の中身の messages/send に固める", async () => {
    services.drafts.set("r-123", {
      mail: rfc2822({ to: "client@example.com", subject: "ご挨拶", body: "よろしくお願いします" }),
      threadId: "thread-7",
    });
    const result = await prepare(
      "gmail.message.send",
      saved({
        url: "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send",
        body: enc(JSON.stringify({ id: "r-123" })),
      }),
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.summary).toMatchObject({
      kind: "gmail_message",
      source: "draft",
      draft_id: "r-123",
      to: ["client@example.com"],
      subject: ["ご挨拶"],
      body_text: "よろしくお願いします",
    });
    // 下書きは本物の資格（Google のアクセストークン）で取る
    const get = services.calls.find((c) => c.url.includes("/drafts/r-123"));
    expect(get?.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/drafts/r-123?format=raw");
    expect(get?.headers.authorization).toBe(`Bearer ${services.issued[0]}`);
    // 承認のあとで下書きを書き換えられても、要約と同じ中身を送る
    expect(result.request.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    expect(result.request.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(new TextDecoder().decode(result.request.body))).toEqual({
      raw: base64url(services.drafts.get("r-123")?.mail ?? ""),
      threadId: "thread-7",
    });
    expect(result.request.auth).toEqual({
      header: "authorization",
      template: "Bearer GONDOLIN_SECRET_****",
    });
  });

  it("拒否：下書きを取れない（無い・通信できない・ID の形が違う）なら、保留にしない（ok: false）", async () => {
    const draftsSend = (body: unknown) =>
      saved({
        url: "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send",
        body: enc(JSON.stringify(body)),
      });
    expect((await prepare("gmail.message.send", draftsSend({ id: "missing" }))).ok).toBe(false);
    expect((await prepare("gmail.message.send", draftsSend({ id: "../x" }))).ok).toBe(false);
    expect((await prepare("gmail.message.send", draftsSend({}))).ok).toBe(false);
    services.offline = true;
    services.drafts.set("r-1", { mail: rfc2822({ to: "a@b.c", subject: "s", body: "b" }) });
    expect((await prepare("gmail.message.send", draftsSend({ id: "r-1" }))).ok).toBe(false);
  });

  it("raw が読めなければ、指定なしの要約（メソッド・URL・本文の先頭2KB）に警告を付ける", async () => {
    const result = await prepare("gmail.message.send", saved({ body: enc("not json") }));
    if (!result.ok) throw new Error("ok ではない");
    expect(result.summary).toMatchObject({
      kind: "default",
      method: "POST",
      url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      body_head: "not json",
    });
    expect(result.summary.warnings[0]).toMatch(/メール/);
  });
});

describe("5.7.1 の2：保留の要約（指定なし）", () => {
  it("メソッド・URL・本文の先頭2KB。UTF-8 として読めなければ base64", async () => {
    const custom = loadTestCompany(home, {
      ...P2_FILES,
      groups: {
        ...P2_FILES.groups,
        dev: {
          ...(P2_FILES.groups?.dev as object),
          ceiling: [{ op: "github.pr.create", mode: "hold" }],
        },
      },
    });
    config = custom;
    const text = "x".repeat(3000);
    const result = await prepare(
      "github.pr.create",
      saved({ url: "https://api.github.com/repos/myorg/app/pulls", body: enc(text) }),
      { repo: "myorg/app" },
      "dev-implementer",
    );
    if (!result.ok) throw new Error("ok ではない");
    expect(result.summary).toEqual({
      kind: "default",
      operation: "github.pr.create",
      member_id: "dev-implementer",
      method: "POST",
      url: "https://api.github.com/repos/myorg/app/pulls",
      body_bytes: 3000,
      body_head: "x".repeat(2048),
      body_head_encoding: "text",
      body_truncated: true,
      warnings: [],
    });
    const binary = await prepare(
      "github.pr.create",
      saved({
        url: "https://api.github.com/repos/myorg/app/pulls",
        body: new Uint8Array([0xff, 0xfe]),
      }),
      { repo: "myorg/app" },
      "dev-implementer",
    );
    if (!binary.ok) throw new Error("ok ではない");
    expect(binary.summary).toMatchObject({ body_head: "//4=", body_head_encoding: "base64" });
  });
});

describe("5.7.1 の2：保留の要約（github_pr_merge）", () => {
  const merge = (body: unknown) =>
    saved({
      method: "PUT",
      url: "https://api.github.com/repos/myorg/app/pulls/7/merge",
      body: enc(body === undefined ? "" : JSON.stringify(body)),
    });

  beforeEach(() => {
    services.pulls.set("myorg/app#7", {
      title: "ログイン画面を直す",
      changed_files: 3,
      head: { sha: "a".repeat(40), ref: "fix-login" },
      base: { ref: "main" },
    });
  });

  it("リポジトリ・PR 番号と、本物の資格で取った PR のタイトルと変更ファイル数。sha を付けて、見たときの head でだけマージさせる", async () => {
    const result = await prepare(
      "github.pr.merge",
      merge({ merge_method: "squash" }),
      { repo: "myorg/app" },
      "dev-implementer",
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.summary).toEqual({
      kind: "github_pr_merge",
      operation: "github.pr.merge",
      member_id: "dev-implementer",
      repo: "myorg/app",
      number: 7,
      title: "ログイン画面を直す",
      changed_files: 3,
      head_sha: "a".repeat(40),
      head_ref: "fix-login",
      base_ref: "main",
      merge_method: "squash",
      warnings: [],
    });
    const get = services.calls.find((c) => c.url.endsWith("/pulls/7"));
    expect(get?.headers.authorization).toBe("Bearer github_pat_REALTOKEN0123");
    expect(JSON.parse(new TextDecoder().decode(result.request.body))).toEqual({
      merge_method: "squash",
      sha: "a".repeat(40),
    });
  });

  it("GitHub App なら、PR を読むトークンは、そのリポジトリだけ・読む権限だけにする", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    setSecret(secretsPath, "github", "github_app", {
      app_id: 1,
      installation_id: 2,
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const result = await prepare(
      "github.pr.merge",
      merge({}),
      { repo: "myorg/app" },
      "dev-implementer",
    );
    expect(result.ok).toBe(true);
    const issue = services.calls.find((c) => c.url.endsWith("/access_tokens"));
    expect(JSON.parse(issue?.body ?? "null")).toEqual({
      permissions: { pull_requests: "read", metadata: "read" },
      repositories: ["app"],
    });
  });

  it("本文に sha が書いてあれば変えず、いまの head と違えば警告する", async () => {
    const result = await prepare(
      "github.pr.merge",
      merge({ sha: "b".repeat(40) }),
      { repo: "myorg/app" },
      "dev-implementer",
    );
    if (!result.ok) throw new Error(result.message);
    expect(JSON.parse(new TextDecoder().decode(result.request.body))).toEqual({
      sha: "b".repeat(40),
    });
    expect(result.summary.warnings[0]).toMatch(/sha/);
  });

  it("本文が空でも、sha を付けた JSON にする", async () => {
    const result = await prepare(
      "github.pr.merge",
      merge(undefined),
      { repo: "myorg/app" },
      "dev-implementer",
    );
    if (!result.ok) throw new Error(result.message);
    expect(JSON.parse(new TextDecoder().decode(result.request.body))).toEqual({
      sha: "a".repeat(40),
    });
    expect(result.request.headers["content-type"]).toBe("application/json");
  });

  it("拒否：PR を取れない（無い・通信できない）・本文が JSON でないなら、保留にしない", async () => {
    const missing = saved({
      method: "PUT",
      url: "https://api.github.com/repos/myorg/app/pulls/8/merge",
      body: enc("{}"),
    });
    expect(
      (await prepare("github.pr.merge", missing, { repo: "myorg/app" }, "dev-implementer")).ok,
    ).toBe(false);
    expect(
      (
        await prepare(
          "github.pr.merge",
          saved({
            method: "PUT",
            url: "https://api.github.com/repos/myorg/app/pulls/7/merge",
            body: enc("["),
          }),
          { repo: "myorg/app" },
          "dev-implementer",
        )
      ).ok,
    ).toBe(false);
    services.offline = true;
    expect(
      (await prepare("github.pr.merge", merge({}), { repo: "myorg/app" }, "dev-implementer")).ok,
    ).toBe(false);
  });
});

describe("5.7.1 の2・D-406 の5：保留の要約（github_pr_update）", () => {
  const update = (body: string, path = "/repos/myorg/app/pulls/7") =>
    saved({
      method: "PATCH",
      url: `https://api.github.com${path}`,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: enc(body),
    });
  const run = (operationId: string, request: SavedHoldRequest) =>
    prepare(operationId, request, { repo: "myorg/app" }, "dev-implementer");

  beforeEach(() => {
    services.pulls.set("myorg/app#7", {
      title: "古い調査の PR",
      changed_files: 2,
      state: "open",
      head: { sha: "a".repeat(40), ref: "research-old" },
      base: { ref: "develop" },
    });
  });

  it("閉じる：リポジトリ・PR 番号・何をするかと、本物の資格で取ったタイトル・いまの状態・取り込み先。本文は変えない", async () => {
    const request = update('{"state":"closed"}');
    const result = await run("github.pr.close", request);
    if (!result.ok) throw new Error(result.message);
    expect(result.summary).toEqual({
      kind: "github_pr_update",
      operation: "github.pr.close",
      member_id: "dev-implementer",
      change: "close",
      repo: "myorg/app",
      number: 7,
      title: "古い調査の PR",
      state: "open",
      head_ref: "research-old",
      base_ref: "develop",
      new_base_ref: null,
      warnings: [],
    });
    expect(result.request).toEqual(request);
    const get = services.calls.find((c) => c.method === "GET" && c.url.endsWith("/pulls/7"));
    expect(get?.headers.authorization).toBe("Bearer github_pat_REALTOKEN0123");
  });

  it("開き直す（state: open）は change: reopen。いまと同じ状態にするものには注意を添える", async () => {
    const reopen = await run("github.pr.close", update('{"state":"open"}'));
    if (!reopen.ok) throw new Error(reopen.message);
    expect(reopen.summary).toMatchObject({ change: "reopen", state: "open" });
    expect(reopen.summary.warnings).toEqual(["この PR はもう開いています（変わりません）"]);

    services.pulls.set("myorg/app#7", {
      ...(services.pulls.get("myorg/app#7") as FakePull),
      state: "closed",
    });
    const close = await run("github.pr.close", update('{"state":"closed"}'));
    if (!close.ok) throw new Error(close.message);
    expect(close.summary.warnings).toEqual(["この PR はもう閉じています（変わりません）"]);
  });

  it("取り込み先を変える：change: base と新しい取り込み先。いまと同じなら注意を添える", async () => {
    const result = await run("github.pr.update-base", update('{"base":"main"}'));
    if (!result.ok) throw new Error(result.message);
    expect(result.summary).toMatchObject({
      kind: "github_pr_update",
      operation: "github.pr.update-base",
      change: "base",
      base_ref: "develop",
      new_base_ref: "main",
      warnings: [],
    });
    const same = await run("github.pr.update-base", update('{"base":"develop"}'));
    if (!same.ok) throw new Error(same.message);
    expect(same.summary.warnings).toEqual(["取り込み先は、もう develop です（変わりません）"]);
  });

  it("D-406 の5：見えない文字・空白のあるブランチの名前には注意を添える（見た目で取り違えないように）", async () => {
    const result = await run("github.pr.update-base", update('{"base":"main\\u200b"}'));
    if (!result.ok) throw new Error(result.message);
    expect(result.summary.warnings).toEqual([
      "新しい取り込み先のブランチの名前に、空白か見えない文字があります。名前を確かめてください",
    ]);
  });

  it("GitHub App なら、PR を読むトークンは、そのリポジトリだけ・読む権限だけにする", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    setSecret(secretsPath, "github", "github_app", {
      app_id: 1,
      installation_id: 2,
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    expect((await run("github.pr.close", update('{"state":"closed"}'))).ok).toBe(true);
    const issue = services.calls.find((c) => c.url.endsWith("/access_tokens"));
    expect(JSON.parse(issue?.body ?? "null")).toEqual({
      permissions: { pull_requests: "read", metadata: "read" },
      repositories: ["app"],
    });
  });

  it("拒否側：PR を取れない（無い・通信できない）なら、保留にしない", async () => {
    expect(
      (await run("github.pr.close", update('{"state":"closed"}', "/repos/myorg/app/pulls/8"))).ok,
    ).toBe(false);
    services.offline = true;
    expect((await run("github.pr.close", update('{"state":"closed"}'))).ok).toBe(false);
  });

  it("拒否側：本文・道が操作の形と違う（判定を通らないはずのもの）なら、保留にしない", async () => {
    for (const body of [
      '{"title":"x"}',
      '{"state":"closed","title":"x"}',
      '{"state":"merged"}',
      "{",
    ]) {
      expect((await run("github.pr.close", update(body))).ok, body).toBe(false);
    }
    expect((await run("github.pr.update-base", update('{"state":"closed"}'))).ok).toBe(false);
    expect(
      (await run("github.pr.close", update('{"state":"closed"}', "/repos/myorg/app/pulls/7?x=1")))
        .ok,
    ).toBe(false);
    expect(
      (
        await prepare(
          "github.pr.close",
          update('{"state":"closed"}'),
          { repo: "other/app" },
          "dev-implementer",
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await run(
          "github.pr.close",
          saved({
            method: "PATCH",
            url: "https://api.github.com/repos/myorg/app/pulls/7",
            headers: { "content-type": "text/plain" },
            body: enc('{"state":"closed"}'),
          }),
        )
      ).ok,
    ).toBe(false);
  });
});
