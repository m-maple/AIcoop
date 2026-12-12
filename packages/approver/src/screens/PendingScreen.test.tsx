import type {
  ApprovalPayload,
  HoldView,
  SetupItem,
  SetupResponse,
  WorktreeAttentionView,
} from "@aicoop/shared/api";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { canonicalJson, sha256Base64Url, sha256Hex } from "../lib/canonical.ts";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi, type FakeRequest, fail, ok } from "../testing/fake-api.ts";
import {
  COMPANY_ID,
  grantView,
  HOUR,
  holdView,
  id,
  iso,
  MAIL_HOLD,
  MANAGER_GRANT,
  MANAGER_HOLD,
  MERGE_HOLD,
  MIN,
  NOW,
  orgProposal,
  PUSH_GRANT,
} from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";
import { installFakeWebAuthn } from "../testing/webauthn.ts";

const LOGIN: SetupItem = {
  id: "claude:login",
  ok: false,
  message: "Claude にログインしていません",
};
const GMAIL: SetupItem = {
  id: "secret:gmail",
  ok: false,
  message: "Gmail の資格（gmail、google_oauth）が登録されていません（sales-writer が使います）",
};

function setupResponse(items: readonly SetupItem[], others: readonly SetupItem[]): SetupResponse {
  return {
    ready: false,
    steps: [{ id: "claude", ok: false, items }],
    others,
    company: { name: "わたしの会社" },
    github: {
      secret_id: "github",
      secret_kind: null,
      repositories: [],
      placeholder: false,
      uses_gh: false,
      gh: null,
    },
    claude: { supported: true, where: "wsl", login_command: "aicoop login", legacy_secret: false },
    image_build: null,
    image_groups: [],
  };
}

const WORKTREE: WorktreeAttentionView = {
  id: "wt-42",
  member_id: "dev-coder",
  thread_key: "fix-login",
  branch: "aicoop/dev-coder/fix-login",
  repos: [
    {
      repo: "app",
      status: "main_dirty",
      text: "共有のツリーに、コミットしていない変更があります",
    },
  ],
  task_id: id("t", 9),
  at: iso(NOW - 3 * HOUR),
};

const W002_PROPOSAL = orgProposal({
  id: id("o", 2),
  expires_at: iso(NOW + 20 * MIN),
  summary: {
    ...orgProposal().summary,
    alerts: [
      "⚠ SNS AI（growth-sns-ai）が web.read を使えるようになります（制限なし）",
      "⚠ 新しい警告 W-002：グロース部は web.read で持ち出せます",
    ],
    new_warnings: [
      { code: "W-002", message: "グロース部は web.read で持ち出せます", source: "groups.yaml" },
    ],
  },
});

const ALL_ROUTES = {
  "GET /holds": ok({ holds: [holdView(MAIL_HOLD), holdView(MERGE_HOLD), MANAGER_HOLD] }),
  "GET /grants": ok({ grants: [PUSH_GRANT, MANAGER_GRANT] }),
  "GET /org/proposals": ok({ proposals: [W002_PROPOSAL] }),
  "GET /setup": ok(setupResponse([LOGIN], [GMAIL])),
  "GET /decisions/worktrees": ok({ worktrees: [WORKTREE] }),
};

async function list(count: number): Promise<HTMLElement[]> {
  const region = await screen.findByRole("region", { name: `いま決めること（${count}件）` });
  return within(region).getAllByRole("listitem");
}

function relayOf(api: FakeApi): RelayClient {
  return {
    fetch: api.fetch,
    paired: () => true,
    beginPairing: () => {},
    onPaired: () => () => {},
    subscribePush: async () => {},
    forget: () => {},
  };
}

describe("5.8 の14・D-330〜D-332：決めることの一覧", () => {
  test("見出しは「決めること」。保留・申請・組織の提案・ログイン・資格・作業ツリーを1つの一覧に、期限の近い順→ログイン→資格→期限のないものの古い順で並べ、件数を出す", async () => {
    renderApp({ routes: ALL_ROUTES });
    expect(await screen.findByRole("heading", { level: 1, name: "決めること" })).toBeTruthy();
    const rows = await list(7);
    expect(rows.map((r) => r.querySelector(".row-kind")?.textContent)).toEqual([
      "CEO の組織の提案", // 20分後
      "保留", // マージ（30分後）
      "保留", // メール（70時間後）
      "ログイン",
      "資格",
      "作業ツリー", // 3時間前
      "一時権限の申請", // 10分前
    ]);
    expect(rows[1]?.textContent).toContain("myorg/app #12「README の誤字を直す」");
    expect(rows[1]?.querySelector(".deadline.level-urgent")?.textContent).toContain("30分後に期限");
    expect(rows[2]?.textContent).toContain("宛先 client@example.com");
    // 記号・絵文字を使わない（D-193・D-200）
    for (const row of rows) expect(row.textContent).not.toMatch(/[⚠◷◔✕✓]/u);
    // 部長のレビュー待ちは並べない（D-330 の3）
    expect(screen.queryByText(/部長のレビュー待ち/)).toBeNull();
  });

  test("D-332：組織の提案の行は、先に確かめることの先頭（注意の線のアイコン）とほかの件数・新しく出る警告の数・CEO の書いた理由を出し、押すと組織の提案の詳細を開く（行から決めない）", async () => {
    renderApp({ routes: ALL_ROUTES });
    const row = (await list(7))[0];
    expect(row?.querySelector(".risk .icon-alert")).not.toBeNull();
    expect(row?.querySelector(".risk")?.textContent).toContain(
      "SNS AI（growth-sns-ai）が web.read を使えるようになります（制限なし）",
    );
    expect(row?.textContent).toContain("ほか 1件");
    expect(row?.textContent).toContain("新しく出る警告 1件");
    expect(row?.textContent).toContain(
      "CEO の書いた理由：SNS で発信するために、グロース部を作って SNS 担当を雇いたいです。",
    );
    expect(row?.querySelector("a")?.getAttribute("href")).toBe(`#/org/proposals/${id("o", 2)}`);
    expect(within(row as HTMLElement).queryAllByRole("button")).toHaveLength(0);
  });

  test("D-332・D-333 の3：ログイン・資格の行は制御サーバーの文を出し、準備の画面・資格の画面を開く。作業ツリーの行はタスクを開く", async () => {
    renderApp({ routes: ALL_ROUTES });
    const rows = await list(7);
    expect(rows[3]?.textContent).toContain("Claude にログインしていません");
    expect(rows[3]?.querySelector("a")?.getAttribute("href")).toBe("#/setup");
    expect(rows[4]?.textContent).toContain("sales-writer が使います");
    expect(rows[4]?.querySelector("a")?.getAttribute("href")).toBe("#/secrets?id=gmail");
    // 作り方のないサービスには、作る場所を書かない
    expect(rows[4]?.textContent).not.toContain("Generate New Token");
    expect(rows[5]?.textContent).toContain("共有のツリーに、コミットしていない変更があります");
    expect(rows[5]?.textContent).toContain("dev-coder");
    expect(
      within(rows[5] as HTMLElement)
        .getByRole("link", { name: "タスクを開く" })
        .getAttribute("href"),
    ).toBe(`#/tasks/${id("t", 9)}`);
  });

  const KAGGLE_ITEM: SetupItem = {
    id: "secret:kaggle",
    ok: false,
    message: "Kaggle の資格（kaggle、static_token）が登録されていません（calc-trainer が使います）",
    secret_guide: "kaggle",
  };
  const onlySetup = (item: SetupItem) => ({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /org/proposals": ok({ proposals: [] }),
    "GET /setup": ok(setupResponse([], [item])),
    "GET /decisions/worktrees": ok({ worktrees: [] }),
  });

  test("D-358 の2：Kaggle の資格の行は、トークンを作る場所を書き、ID kaggle を入れた資格の画面を開く", async () => {
    renderApp({ routes: onlySetup(KAGGLE_ITEM) });
    const [row] = await list(1);
    expect(row?.textContent).toContain("calc-trainer が使います");
    expect(row?.textContent).toContain("Generate New Token");
    expect(row?.querySelector("a")?.getAttribute("href")).toBe("#/secrets?id=kaggle");
    // 行は1つのリンクなので、中にリンクを入れない
    expect(row?.querySelectorAll("a")).toHaveLength(1);
  });

  const { secret_guide: _noGuide, ...KAGGLE_NO_GUIDE } = KAGGLE_ITEM;
  test.each<[string, SetupItem, string]>([
    [
      "制御サーバーが作り方を出してよいと言っていない（定義の資格の種類が違う）",
      KAGGLE_NO_GUIDE,
      "#/secrets?id=kaggle",
    ],
    [
      "作り方の ID が行の資格と違う",
      { ...KAGGLE_ITEM, id: "secret:lanllm" },
      "#/secrets?id=lanllm",
    ],
  ])("C1 の拒否：%s ときは、作り方を書かない", async (_what, item, href) => {
    renderApp({ routes: onlySetup(item) });
    const [row] = await list(1);
    expect(row?.textContent).not.toContain("Generate New Token");
    expect(row?.querySelector("a")?.getAttribute("href")).toBe(href);
  });

  test("D-332 の2：一時権限の申請は、社員の書いた理由を前置きつきで80文字までと、制限なしを注意の線で出す", async () => {
    const long = "あ".repeat(100);
    renderApp({
      routes: {
        "GET /holds": ok({ holds: [] }),
        "GET /grants": ok({ grants: [grantView({ params: {}, reason: long })] }),
      },
    });
    const row = (await list(1))[0];
    expect(row?.textContent).toContain(`社員の書いた理由：${"あ".repeat(80)}…`);
    expect(row?.textContent).not.toContain("あ".repeat(81));
    expect(row?.querySelector(".risk")?.textContent).toContain("パラメーターの制限なし");
  });

  test("D-330 の3：部長のレビュー待ち・期限切れ・決まったものだけなら、「いま、あなたが決めることはありません」", async () => {
    renderApp({
      routes: {
        "GET /holds": ok({
          holds: [MANAGER_HOLD, { ...holdView(MERGE_HOLD), expires_at: iso(NOW - MIN) }],
        }),
        "GET /grants": ok({ grants: [MANAGER_GRANT] }),
      },
    });
    const region = await screen.findByRole("region", { name: "いま決めること（0件）" });
    expect(region.textContent).toContain("いま、あなたが決めることはありません");
  });

  test("一時権限の申請を読めなくても、保留は出す（読めなかったことを言う）", async () => {
    renderApp({
      routes: {
        "GET /holds": ok({ holds: [holdView(MAIL_HOLD)] }),
        "GET /grants": fail(500, "internal", "制御サーバーの中でエラーが起きました"),
      },
    });
    expect(await screen.findByText(/宛先 client@example.com/)).toBeTruthy();
    const alert = screen.getAllByRole("alert").find((a) => /一時権限の申請/.test(a.textContent));
    expect(alert?.textContent).toContain("一時権限の申請を読み込めませんでした");
  });

  test("一覧の要約の見えない文字は印にする", async () => {
    renderApp({
      routes: {
        "GET /holds": ok({
          holds: [
            holdView({
              ...MAIL_HOLD,
              summary: { ...(MAIL_HOLD.summary as object), subject: "請求\u{202E}書" },
            }),
          ],
        }),
        "GET /grants": ok({ grants: [] }),
      },
    });
    expect(await screen.findByText(/件名「請求\[U\+202E\]書」/)).toBeTruthy();
  });

  test("D-349 の2・3：自動で作れなかった箱のイメージの行は、理由と「もう一度作る」と準備の画面へのリンクを出す。押すと POST /images/auto/retry", async () => {
    const withImage: SetupResponse = {
      ...setupResponse([], []),
      image_auto: {
        enabled: true,
        available: true,
        targets: [
          {
            group: "dev",
            name: "開発部",
            packages: ["py3-pip"],
            state: "failed",
            reason: "packages",
            claude_code_version: null,
            built_at: null,
            failure: "箱のイメージを作れませんでした（終了コード 1）",
            failures: 3,
            blocking: true,
            retry_at: null,
          },
        ],
      },
    };
    const { api } = renderApp({
      routes: {
        "GET /holds": ok({ holds: [] }),
        "GET /grants": ok({ grants: [] }),
        "GET /setup": ok(withImage),
      },
    });
    const row = (await list(1))[0] as HTMLElement;
    expect(row.querySelector(".row-kind")?.textContent).toBe("箱のイメージ");
    expect(row.textContent).toContain("開発部（dev）の箱のイメージを作れませんでした");
    expect(row.textContent).toContain("終了コード 1");
    expect(row.textContent).toContain("この部署の仕事は待っています");
    expect(within(row).getByRole("link", { name: "準備の画面を開く" }).getAttribute("href")).toBe(
      "#/setup",
    );
    api.on("POST /images/auto/retry", {
      status: 202,
      body: { enabled: true, available: true, targets: [] },
    });
    const before = api.count("GET /setup");
    fireEvent.click(within(row).getByRole("button", { name: "もう一度作る" }));
    await waitFor(() => expect(api.count("POST /images/auto/retry")).toBe(1));
    await waitFor(() => expect(api.count("GET /setup")).toBeGreaterThan(before));
  });

  test("D-349 の2：待たせていない（前のイメージで動いている）なら、待っているとは出さず、前のイメージで動いていると出す", async () => {
    const running: SetupResponse = {
      ...setupResponse([], []),
      image_auto: {
        enabled: true,
        available: true,
        targets: [
          {
            group: "dev",
            name: "開発部",
            packages: ["py3-pip"],
            state: "failed",
            reason: "packages",
            claude_code_version: "2.1.300",
            built_at: "2026-12-01T00:00:00.000Z",
            failure: "箱のイメージを作れませんでした（終了コード 1）",
            failures: 3,
            blocking: false,
            retry_at: null,
          },
        ],
      },
    };
    renderApp({
      routes: {
        "GET /holds": ok({ holds: [] }),
        "GET /grants": ok({ grants: [] }),
        "GET /setup": ok(running),
      },
    });
    const row = (await list(1))[0] as HTMLElement;
    expect(row.textContent).toContain(
      "前のイメージ（新しい packages は入っていない）で動いています",
    );
    expect(row.textContent).not.toContain("待っています");
  });

  test("D-337 の4：決めることを開くと、準備の確認を読み直す", async () => {
    const { api } = renderApp({ routes: ALL_ROUTES });
    await list(7);
    await waitFor(() => expect(api.count("GET /setup")).toBeGreaterThanOrEqual(2));
  });
});

/** 承認の intent を、表示した要約の SHA-256 で返す */
function onIntent(api: FakeApi, summaries: Record<string, unknown>) {
  api.on("POST /approvals/intent", async (req) => {
    const body = req.body as { type: "hold" | "grant"; id: string; decision: string };
    const payload = {
      ...body,
      company_id: COMPANY_ID,
      summary_sha256: await sha256Hex(canonicalJson(summaries[body.id])),
      issued_at: iso(NOW),
      expires_at: iso(NOW + 2 * MIN),
      nonce: "bm9uY2U",
    } as ApprovalPayload;
    return ok({
      payload,
      options: {
        challenge: await sha256Base64Url(canonicalJson(payload)),
        allowCredentials: [{ id: "Y3JlZC0x", type: "public-key" }],
        userVerification: "required",
      },
    });
  });
  api.on("POST /approvals/assert", (req: FakeRequest) => {
    const body = req.body as { payload: { type: string; id: string; decision: string } };
    return ok({
      approval: {
        id: "a_01JQ0000000000000000000009",
        subject_type: body.payload.type,
        subject_id: body.payload.id,
        decision: body.payload.decision,
        device_id: "d_01JQ0000000000000000000001",
        verified_at: iso(NOW),
      },
      subject_status: body.payload.decision === "approve" ? "active" : "rejected",
    });
  });
}

describe("5.8 の14の4・D-333：一覧の行から決める", () => {
  test("一時権限の申請を行から承認：詳細と同じ確かめの窓に要約の全体を出し、パスキーで署名し、一覧の上に結果を出す", async () => {
    const webauthn = installFakeWebAuthn();
    const api = createFakeApi({
      "GET /holds": ok({ holds: [] }),
      "GET /grants": ok({ grants: [PUSH_GRANT] }),
    });
    onIntent(api, { [PUSH_GRANT.id]: PUSH_GRANT.summary });
    renderApp({ api });
    const row = (await list(1))[0] as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /承認する…/ }));
    const dialog = await screen.findByRole("alertdialog", { name: "この一時権限を承認しますか？" });
    // 署名の対象の要約の全体（詳細の画面の要約の欄と同じもの）
    expect(within(dialog).getByRole("heading", { name: "要約：一時権限" })).toBeTruthy();
    expect(
      within(dialog).getByRole("region", { name: "外から来た文章：理由" }).textContent,
    ).toContain("初めの版を push したい");
    expect(dialog.textContent).toContain("24時間");
    fireEvent.click(within(dialog).getByRole("button", { name: /パスキーで署名して承認する/ }));
    const done = await screen.findByText(/一時権限の申請を承認しました/);
    expect(done.closest("[role=status]")?.textContent).toContain("a_01JQ0000000000000000000009");
    expect(webauthn.getCalls).toHaveLength(1);
    expect(api.calls.find((c) => c.path === "/approvals/intent")?.body).toEqual({
      type: "grant",
      id: PUSH_GRANT.id,
      decision: "approve",
    });
  });

  test("元のリクエストを確かめる決まりのない保留（PR のマージ）は、行から承認できる（確かめの窓には要約の全体）", async () => {
    installFakeWebAuthn();
    const api = createFakeApi({
      "GET /holds": ok({ holds: [holdView(MERGE_HOLD)] }),
      "GET /grants": ok({ grants: [] }),
    });
    onIntent(api, { [MERGE_HOLD.id]: MERGE_HOLD.summary });
    renderApp({ api });
    const row = (await list(1))[0] as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /承認する…/ }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "このPR のマージを承認しますか？",
    });
    expect(within(dialog).getByRole("heading", { name: /要約：/ })).toBeTruthy();
    expect(dialog.textContent).toContain("1回だけ送ります");
    expect(dialog.textContent).toContain("0123456789abcdef0123456789abcdef01234567");
    fireEvent.click(within(dialog).getByRole("button", { name: /パスキーで署名して承認する/ }));
    expect(await screen.findByText(/保留を承認しました/)).toBeTruthy();
  });

  test("拒否側（10.2）：元のリクエストの全体を開くまで承認できない保留（メール）は、行に「承認する」を出さず、却下と「開いて決める」だけ", async () => {
    renderApp({
      routes: {
        "GET /holds": ok({ holds: [holdView(MAIL_HOLD)] }),
        "GET /grants": ok({ grants: [] }),
      },
    });
    const row = (await list(1))[0] as HTMLElement;
    expect(within(row).queryByRole("button", { name: /承認する/ })).toBeNull();
    expect(within(row).getByRole("button", { name: /却下する…/ })).toBeTruthy();
    expect(within(row).getByRole("link", { name: "開いて決める" }).getAttribute("href")).toBe(
      `#/pending/hold/${MAIL_HOLD.id}`,
    );
  });

  test("拒否側：要約のない保留（この端末の控えだけ）・期限の読めない保留は、行から決められない（開いて決める）", async () => {
    const noSummary: HoldView = { ...holdView(MERGE_HOLD), summary: null };
    const oddDeadline: HoldView = { ...holdView(MERGE_HOLD), id: id("h", 7), expires_at: "?" };
    renderApp({
      routes: {
        "GET /holds": ok({ holds: [noSummary, oddDeadline] }),
        "GET /grants": ok({ grants: [] }),
      },
    });
    for (const row of await list(2)) {
      expect(within(row).queryAllByRole("button")).toHaveLength(0);
      expect(within(row).getByRole("link", { name: "開いて決める" })).toBeTruthy();
    }
  });
});

describe("D-333 の1・5：行から決めるときの拒否側と、署名の途中", () => {
  /** 保留の一覧の読み込みだけを、届かない形で失敗させる */
  const holdsOffline = () => {
    throw new TypeError("Failed to fetch");
  };
  const buttonsOf = (row: HTMLElement) =>
    within(row)
      .queryAllByRole("button")
      .map((b) => b as HTMLButtonElement);

  test("拒否側：最新の状態を読めていない（stale）行は、承認欄を残したまま押せなくし、理由を出す", async () => {
    const api = createFakeApi({
      "GET /holds": ok({ holds: [holdView(MERGE_HOLD)] }),
      "GET /grants": ok({ grants: [] }),
    });
    renderApp({ api, pollMs: 20 });
    const row = (await list(1))[0] as HTMLElement;
    expect(buttonsOf(row).every((b) => !b.disabled)).toBe(true);
    api.on("GET /holds", holdsOffline);
    await waitFor(() =>
      expect(row.textContent).toContain(
        "最新の状態を確かめられていないので、承認・却下はできません",
      ),
    );
    expect(buttonsOf(row).length).toBeGreaterThan(0);
    expect(buttonsOf(row).every((b) => b.disabled)).toBe(true);
  });

  test("拒否側：制御サーバーに届かないときは、行の承認・却下を押せない", async () => {
    const api = createFakeApi({
      "GET /holds": ok({ holds: [holdView(MERGE_HOLD)] }),
      "GET /grants": ok({ grants: [PUSH_GRANT] }),
    });
    renderApp({ api, pollMs: 20 });
    const rows = await list(2);
    api.offline = true;
    await waitFor(() => expect(rows[0]?.textContent).toContain("届いていないので"));
    for (const row of rows) {
      expect(buttonsOf(row).length).toBeGreaterThan(0);
      expect(buttonsOf(row).every((b) => b.disabled)).toBe(true);
    }
  });

  test("拒否側：確かめの窓を開いているあいだに期限が切れたら、窓を閉じ、決めない", async () => {
    let now = NOW;
    const api = createFakeApi({
      "GET /holds": ok({ holds: [holdView(MERGE_HOLD)] }),
      "GET /grants": ok({ grants: [] }),
    });
    renderApp({ api, pollMs: 20, now: () => now });
    const row = (await list(1))[0] as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /承認する…/ }));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    now = NOW + 31 * MIN; // 期限は30分後
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByRole("button", { name: /パスキーで署名して承認する/ })).toBeNull();
    expect(api.count("POST /approvals/intent")).toBe(0);
  });

  test("署名の途中で最新を読めなくなっても、承認欄は残り、結果を出す。決めたあとは同じ件を2回押せない", async () => {
    const webauthn = installFakeWebAuthn();
    const api = createFakeApi({
      "GET /holds": ok({ holds: [holdView(MERGE_HOLD)] }),
      "GET /grants": ok({ grants: [] }),
    });
    onIntent(api, { [MERGE_HOLD.id]: MERGE_HOLD.summary });
    renderApp({ api, pollMs: 20 });
    const held = webauthn.holdNextGet();
    const row = (await list(1))[0] as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /承認する…/ }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: /パスキーで署名して承認する/,
      }),
    );
    expect(await within(row).findByText(/2\/3：パスキーで署名してください/)).toBeTruthy();
    // 署名しているあいだに、保留の一覧の読み込みが届かなくなる
    api.on("GET /holds", holdsOffline);
    await waitFor(() =>
      expect(
        screen.getAllByRole("status").some((s) => /の時点で受け取った状態/.test(s.textContent)),
      ).toBe(true),
    );
    expect(within(row).getByText(/2\/3：パスキーで署名してください/)).toBeTruthy();
    api.on("GET /holds", ok({ holds: [holdView(MERGE_HOLD)] }));
    held.release();
    expect(await screen.findByText(/保留を承認しました/)).toBeTruthy();
    expect(api.count("POST /approvals/assert")).toBe(1);
    // 読み直しで同じ件がまだ待っていると来ても、行に承認・却下は戻らない
    await waitFor(() => expect(api.count("GET /holds")).toBeGreaterThan(3));
    const again = (await list(1))[0] as HTMLElement;
    expect(within(again).queryByRole("button", { name: /承認する|却下する/ })).toBeNull();
  });

  test("署名の途中で一覧から外れても（期限切れ）、行を残して失敗を出す", async () => {
    const webauthn = installFakeWebAuthn();
    let now = NOW;
    const api = createFakeApi({
      "GET /holds": ok({ holds: [holdView(MERGE_HOLD)] }),
      "GET /grants": ok({ grants: [] }),
    });
    onIntent(api, { [MERGE_HOLD.id]: MERGE_HOLD.summary });
    api.on("POST /approvals/assert", fail(409, "not_pending", "この保留は承認を待っていません"));
    renderApp({ api, pollMs: 20, now: () => now });
    const held = webauthn.holdNextGet();
    const row = (await list(1))[0] as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /承認する…/ }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: /パスキーで署名して承認する/,
      }),
    );
    expect(await within(row).findByText(/2\/3：パスキーで署名してください/)).toBeTruthy();
    now = NOW + 31 * MIN;
    await screen.findByRole("region", { name: "いま決めること（0件）" });
    held.release();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("もうあなたの承認を待っていません");
    expect(row.isConnected).toBe(true);
    expect(buttonsOf(row).every((b) => b.disabled)).toBe(true);
  });
});

describe("D-336：スマホ（中継）の決めること", () => {
  test("拒否側：組織の提案・ログイン・資格は、読めても並べず数えない。保留・申請・作業ツリー（見るだけ）は並べる", async () => {
    const api = createFakeApi(ALL_ROUTES);
    renderApp({ api, relay: relayOf(api) });
    const rows = await list(4);
    expect(rows.map((r) => r.querySelector(".row-kind")?.textContent)).toEqual([
      "保留",
      "保留",
      "作業ツリー",
      "一時権限の申請",
    ]);
    expect(rows[2]?.textContent).toContain(
      "PC で、共有のツリーとコマンドの設定を手当てしてください",
    );
    expect(screen.queryByText(/Claude にログインしていません/)).toBeNull();
    expect(screen.queryByText(/sales-writer が使います/)).toBeNull();
    expect(screen.queryByText(/CEO の書いた理由/)).toBeNull();
    expect(api.count("GET /org/proposals")).toBe(0);
    // 上のナビゲーションの件数も同じ数
    const nav = screen.getByRole("navigation", { name: "画面" });
    expect(within(nav).getByRole("link", { name: /決めること/ }).textContent).toContain("4");
  });

  test("D-336：拒否側：スマホの作業ツリーの行は見るだけ。操作はタスクを開くだけで、「確認した」も出さない", async () => {
    const api = createFakeApi(ALL_ROUTES);
    renderApp({ api, relay: relayOf(api) });
    const row = (await list(4))[2] as HTMLElement;
    expect(within(row).queryAllByRole("button")).toHaveLength(0);
    expect(within(row).getByRole("link", { name: "タスクを開く" })).toBeTruthy();
  });
});

describe("D-334 の6・D-332：作業ツリーの手当ての読み込み", () => {
  const base = { "GET /holds": ok({ holds: [] }), "GET /grants": ok({ grants: [] }) };

  test("届かない（offline）ときは赤い知らせを出さない（最新でない知らせと重ねない）", async () => {
    const { api } = renderApp({
      routes: {
        ...base,
        "GET /decisions/worktrees": () => {
          throw new TypeError("Failed to fetch");
        },
      },
    });
    await screen.findByRole("region", { name: "いま決めること（0件）" });
    await waitFor(() => expect(api.count("GET /decisions/worktrees")).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByText(/作業ツリーの手当てを読み込めませんでした/)).toBeNull();
  });

  test("拒否側：制御サーバーのエラーは、今までどおり読めなかったと言う", async () => {
    renderApp({
      routes: {
        ...base,
        "GET /decisions/worktrees": fail(500, "internal", "制御サーバーの中でエラーが起きました"),
      },
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("作業ツリーの手当てを読み込めませんでした");
  });

  test("50件を超えて切ったときは、ほかの件数を出す", async () => {
    renderApp({
      routes: {
        ...base,
        "GET /decisions/worktrees": ok({ worktrees: [WORKTREE], omitted: 5 }),
      },
    });
    const region = await screen.findByRole("region", { name: "いま決めること（1件）" });
    expect(region.textContent).toContain("作業ツリーの手当てが、ほかに 5 件あります");
  });
});

describe("D-202・D-330 の4：決めることの画面の「最近決めたもの」（たたんで出す）", () => {
  const DECIDED_HOLD = holdView({ ...MERGE_HOLD, id: id("h", 8), status: "replayed" });
  const REJECTED_GRANT = grantView({ id: id("g", 8), status: "rejected" });
  /** 決まった状態を問い合わせたときだけ、決まったものを返す */
  const routes = {
    "GET /holds": (req: FakeRequest) =>
      ok({
        holds: (req.query.get("status") ?? "").includes("replayed")
          ? [DECIDED_HOLD]
          : [holdView(MAIL_HOLD)],
      }),
    "GET /grants": (req: FakeRequest) =>
      ok({
        grants: (req.query.get("status") ?? "").includes("rejected") ? [REJECTED_GRANT] : [],
      }),
  };

  async function openRecent(): Promise<HTMLElement> {
    const details = (
      await screen.findByText("最近決めたもの", { selector: "summary *, summary" })
    ).closest("details") as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    return screen.findByRole("region", { name: /最近決めたもの/ });
  }

  test("開くまで読まない。開くと、決まった保留・一時権限の申請を状態（点と言葉）と一緒に並べ、詳細へのリンクにする", async () => {
    const { api } = renderApp({ routes });
    await list(1);
    const decidedCalls = () =>
      api.calls.filter(
        (c) => c.path === "/holds" && (c.query.get("status") ?? "").includes("approved"),
      );
    expect(decidedCalls()).toHaveLength(0);
    const recent = await openRecent();
    await waitFor(() => expect(within(recent).getAllByRole("link")).toHaveLength(2));
    const links = within(recent).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href")).sort()).toEqual(
      [`#/pending/grant/${id("g", 8)}`, `#/pending/hold/${id("h", 8)}`].sort(),
    );
    expect(recent.textContent).toContain("送信済み");
    expect(recent.textContent).toContain("却下");
    expect(decidedCalls()[0]?.query.get("status")?.split(",").sort()).toEqual(
      ["approved", "expired", "rejected", "replay_failed", "replayed", "withdrawn"].sort(),
    );
    // 決めることの一覧には決まったものが混ざらない
    const owner = screen.getByRole("region", { name: /いま決めること/ });
    expect(owner.textContent).not.toContain("送信済み");
  });

  test("5.7.4・D-397：取り下げた保留・申請も「取り下げ」として並べ、誰が取り下げたかを書く", async () => {
    const withdrawnHold = holdView({
      ...MERGE_HOLD,
      id: id("h", 9),
      status: "withdrawn",
      withdrawn_at: iso(NOW - MIN),
      withdrawn_by: `member:${MERGE_HOLD.member_id}`,
      withdrawn_reason: "間違えた",
    });
    const withdrawnGrant = grantView({
      id: id("g", 9),
      status: "withdrawn",
      decided_by: null,
      withdrawn_at: iso(NOW - MIN),
      withdrawn_by: "member:ceo",
      withdrawn_reason: "要らなくなった",
    });
    renderApp({
      routes: {
        "GET /holds": (req: FakeRequest) =>
          ok({
            holds: (req.query.get("status") ?? "").includes("withdrawn")
              ? [withdrawnHold]
              : [holdView(MAIL_HOLD)],
          }),
        "GET /grants": (req: FakeRequest) =>
          ok({
            grants: (req.query.get("status") ?? "").includes("withdrawn") ? [withdrawnGrant] : [],
          }),
      },
    });
    const recent = await openRecent();
    await waitFor(() => expect(within(recent).getAllByRole("link")).toHaveLength(2));
    const [holdRow, grantRow] = [
      within(recent).getByRole("link", { name: /取り下げ.*出した AI/ }),
      within(recent).getByRole("link", { name: /取り下げ.*CEO/ }),
    ];
    expect(holdRow.getAttribute("href")).toBe(`#/pending/hold/${id("h", 9)}`);
    expect(grantRow.getAttribute("href")).toBe(`#/pending/grant/${id("g", 9)}`);
    // 理由（AI が書いた文）は一覧には出さない（詳細で囲んで見せる）
    expect(recent.textContent).not.toContain("要らなくなった");
  });

  test("スマホ（中継）でも見られる（読むだけ。承認・却下のボタンは出さない）", async () => {
    const api = createFakeApi();
    for (const [route, handler] of Object.entries(routes)) api.on(route, handler);
    renderApp({ api, relay: relayOf(api) });
    const recent = await openRecent();
    await waitFor(() => expect(within(recent).getAllByRole("link")).toHaveLength(2));
    expect(within(recent).queryAllByRole("button")).toHaveLength(0);
  });
});
