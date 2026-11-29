/**
 * 5.5.1 [P3: github]・5.5.2・D-40 を、本物の daemon（偽の実行）で通す。
 * 中継の受け口のかわりに `DaemonHandle.handleGithubWebhook` を直接呼ぶ（本物の GitHub・中継は使わない）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { aicoopPaths } from "../paths.ts";
import { setSecret } from "../secrets/store.ts";
import { createTestCompany } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { issuePayload, WEBHOOK_SECRET, webhook } from "../testing/github-webhooks.ts";
import { tempDir } from "../testing/state-db.ts";

const TRIGGERS = `triggers:
  - id: "dev-issue"
    type: github
    events: ["issues.labeled"]
    filter: { repository: "myorg/app", label: "aicoop" }
    member: "dev-implementer"
    thread: "issue-{{issue.number}}"
    task:
      purpose: "Issue #{{issue.number}} を実装してPRを出す"
      context: "{{issue.title}}\\n{{issue.body}}"
      done_when: "PRが作成された"
`;

let t: TestDaemon | undefined;
afterEach(async () => {
  await t?.cleanup();
  t = undefined;
});

function makeCompany() {
  const dir = tempDir();
  const company = createTestCompany(dir.path, { files: { "triggers.yaml": TRIGGERS } });
  company.write(
    "aicoop.yaml",
    company.read("aicoop.yaml").replace('url: ""', 'url: "https://relay.example.com"'),
  );
  setSecret(aicoopPaths(company.home).secrets, "github-webhook", "static_token", {
    token: WEBHOOK_SECRET,
  });
  return { dir, company };
}

describe("5.5.1 [P3: github] の受け入れ（D-40）", () => {
  it("署名の合う Webhook でタスクができ、順番待ちから実行が始まる。/status の github トリガーは enabled", async () => {
    t = await startTestDaemon({ existing: makeCompany() });
    const status = await t.api({ path: "/status" });
    expect(
      (status.json as { triggers: { id: string; enabled: boolean }[] }).triggers.find(
        (x) => x.id === "dev-issue",
      )?.enabled,
    ).toBe(true);

    const handle = t.daemon.handleGithubWebhook;
    if (handle === undefined) throw new Error("handleGithubWebhook がない");
    const result = handle(webhook("issues", issuePayload("labeled"), { delivery: "d-1" }));
    expect(result.status).toBe("accepted");
    const fake = t.fake;
    await vi.waitFor(() => expect(fake.runs).toHaveLength(1));
    const tasks = await t.api({ path: "/tasks" });
    expect((tasks.json as { tasks: { trigger_kind: string; thread: string }[] }).tasks).toEqual([
      expect.objectContaining({ trigger_kind: "github", thread: "issue-42" }),
    ]);
  });

  it("署名が合わないものはタスクにならない。配達IDは制御サーバーを起動し直しても覚えている", async () => {
    const existing = makeCompany();
    t = await startTestDaemon({ existing });
    const handle = t.daemon.handleGithubWebhook;
    if (handle === undefined) throw new Error("handleGithubWebhook がない");
    expect(handle(webhook("issues", issuePayload("labeled"), { secret: "wrong" })).status).toBe(
      "rejected",
    );
    const request = webhook("issues", issuePayload("labeled"), { delivery: "same" });
    expect(handle(request).status).toBe("accepted");
    await t.daemon.stop();

    t = await startTestDaemon({ existing });
    const again = t.daemon.handleGithubWebhook;
    if (again === undefined) throw new Error("handleGithubWebhook がない");
    expect(again(request)).toEqual({ status: "rejected", reason: "replayed", deliveryId: "same" });
  });
});
