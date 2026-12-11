import type {
  CreateConfigChangeResponse,
  CreateSecretChangeResponse,
  ImageAutoTargetView,
  ImageBuildView,
  SetupItem,
  SetupResponse,
  SetupStepId,
} from "@aicoop/shared/api";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createFakeApi, type FakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { assertOk, fakeIntent } from "../testing/intent.ts";
import { renderApp } from "../testing/render.tsx";
import { installFakeWebAuthn } from "../testing/webauthn.ts";
import { LOGIN_POLL_LIMIT_MS, LOGIN_POLL_MS } from "./SetupScreen.tsx";

const GITHUB_TOKEN = "github_pat_APPROVER_SETUP_SCREEN_TOKEN_0123456789";
const CONFIG_CHANGE = "x_01JQ0000000000000000000011";
const SECRET_CHANGE = "x_01JQ0000000000000000000012";

const CLAUDE: SetupResponse["claude"] = {
  supported: true,
  where: "wsl",
  login_command: "aicoop login",
  legacy_secret: false,
};

function setupResponse(
  over: Partial<SetupResponse> = {},
  done: readonly SetupStepId[] = [],
): SetupResponse {
  const item = (id: string, step: SetupStepId, message: string) => ({
    id,
    ok: done.includes(step),
    message,
  });
  const steps = (
    [
      [
        "company",
        [item("company:name", "company", "会社の名前が、雛形の「わたしの会社」のままです")],
      ],
      ["claude", [item("claude:login", "claude", "Claude にログインしていません")]],
      [
        "github",
        [
          item(
            "secret:github",
            "github",
            "GitHub の資格（github、github_app）が登録されていません",
          ),
          item("placeholder:your-org", "github", "雛形の「your-org」が残っています"),
        ],
      ],
      ["image", [item("image:base", "image", "vm の箱のイメージがありません")]],
    ] as const
  ).map(([id, items]) => ({ id, ok: done.includes(id), items }));
  return {
    ready: done.length === 4,
    steps,
    others: [],
    company: { name: "わたしの会社" },
    github: {
      secret_id: "github",
      secret_kind: null,
      repositories: [],
      placeholder: true,
      uses_gh: false,
      gh: null,
    },
    claude: CLAUDE,
    image_build: null,
    image_groups: [],
    ...over,
  };
}

function configChange(path: string): CreateConfigChangeResponse {
  return {
    id: CONFIG_CHANGE,
    summary: {
      files: [
        {
          path,
          before_sha256: "a".repeat(64),
          after_sha256: "b".repeat(64),
          diff: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+y\n`,
        },
      ],
    },
    warnings: [],
    expires_at: iso(NOW + 10 * 60_000),
  };
}

function setup(
  options: { setup?: SetupResponse; hash?: string; summaries?: Record<string, unknown> } = {},
) {
  const webauthn = installFakeWebAuthn();
  const api = createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /setup": ok(options.setup ?? setupResponse()),
  });
  const summaries: Record<string, unknown> = { ...options.summaries };
  fakeIntent(api, { summaryOf: (id) => summaries[id] });
  const view = renderApp({ api, hash: options.hash ?? "#/setup" });
  return { api, webauthn, summaries, container: view.container };
}

const lastBody = (api: FakeApi, path: string) =>
  [...api.calls].reverse().find((c) => c.path === path)?.body;

/** 最後に送った POST /images/build の本文（進み具合の GET と分ける） */
const postedImageBuild = (api: FakeApi) =>
  [...api.calls].reverse().find((c) => c.method === "POST" && c.path === "/images/build")?.body;

async function sign(api: FakeApi, type: "config_change" | "secret_change", id: string) {
  api.on("POST /approvals/assert", assertOk(type, id, "approve", "applied"));
  fireEvent.click(await screen.findByRole("button", { name: /保存する…/ }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: /パスキーで署名して保存する/ }));
  expect(await screen.findByText("保存しました。")).toBeTruthy();
}

describe("5.14 の3：準備の画面", () => {
  test("会社の名前 → Claude → GitHub → イメージ の順に並べ、済んだものに印を付ける", async () => {
    setup({ setup: setupResponse({}, ["company", "github"]) });
    expect(await screen.findByRole("heading", { level: 1, name: "準備" })).toBeTruthy();
    const headings = (await screen.findAllByRole("heading", { level: 2 })).map(
      (h) => h.textContent ?? "",
    );
    // D-200：済み・まだは点と言葉（記号は付けない）
    expect(headings.join("")).not.toMatch(/[✓○]/u);
    expect(headings.slice(0, 4).map((h) => h.replace(/\s*(済み|まだ)$/, ""))).toEqual([
      "1. 会社の名前",
      "2. Claude へのログイン",
      "3. GitHub",
      "4. 箱のイメージ",
    ]);
    expect(headings[0]).toContain("済み");
    expect(headings[1]).toContain("まだ");
    expect(headings[2]).toContain("済み");
    expect(headings[3]).toContain("まだ");
  });

  test("ナビに「準備」がある", async () => {
    setup();
    const nav = await screen.findByRole("navigation", { name: "画面" });
    const link = within(nav).getByRole("link", { name: "準備" });
    expect(link.getAttribute("href")).toBe("#/setup");
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  test("ログインしたあと、準備が済んでいなければ準備の画面に案内する", async () => {
    setup({ hash: "#/pending" });
    await waitFor(() => expect(window.location.hash).toBe("#/setup"));
    expect(await screen.findByRole("heading", { level: 1, name: "準備" })).toBeTruthy();
  });

  test("準備が済んでいれば、案内しない", async () => {
    const { api } = setup({
      hash: "#/pending",
      setup: setupResponse({}, ["company", "claude", "github", "image"]),
    });
    // 決めることを開いたときにも読み直す（D-337 の4）
    await waitFor(() => expect(api.count("GET /setup")).toBe(2));
    expect(window.location.hash).toBe("#/pending");
  });

  test("D-104：Claude へのログインが済んでいれば、GitHub・イメージが残っていても案内しない", async () => {
    const { api } = setup({ hash: "#/pending", setup: setupResponse({}, ["claude"]) });
    await waitFor(() => expect(api.count("GET /setup")).toBe(2));
    // 読んだ結果で案内するかを決めるまで待つ（ホームの「準備が済んでいません」が出る）
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(window.location.hash).toBe("#/pending");
  });

  test("D-104：社長室で開いても、Claude へのログインがまだなら案内する", async () => {
    setup({ hash: "#/office" });
    await waitFor(() => expect(window.location.hash).toBe("#/setup"));
  });

  test("D-104：準備の画面に、CEO と話すのに要るのは Claude へのログインだけと書く", async () => {
    setup();
    expect(
      await screen.findByText(/CEO と話すのに要るのは Claude へのログインだけです/),
    ).toBeTruthy();
    expect(
      screen.getByText(/GitHub と箱のイメージは、社員に開発などの仕事を頼むときまでに/),
    ).toBeTruthy();
  });

  test("ほかの画面へのリンクで開いたときは、案内しない", async () => {
    const { api } = setup({ hash: "#/audit" });
    api.on("GET /audit", ok({ entries: [], next_after: null }));
    await waitFor(() => expect(api.count("GET /setup")).toBe(1));
    expect(window.location.hash).toBe("#/audit");
  });
});

describe("5.14 の3の1：会社の名前", () => {
  test("名前を変える設定の変更を作り、パスキーで署名してから保存する", async () => {
    const change = configChange("aicoop.yaml");
    const { api } = setup({ summaries: { [CONFIG_CHANGE]: change.summary } });
    api.on("POST /setup/company", { status: 201, body: change });
    fireEvent.change(await screen.findByRole("textbox", { name: "会社の名前" }), {
      target: { value: " サンプル商会 " },
    });
    fireEvent.click(screen.getByRole("button", { name: "名前を変える変更を作る" }));
    expect(await screen.findByRole("figure", { name: "aicoop.yaml の差分" })).toBeTruthy();
    expect(lastBody(api, "/setup/company")).toEqual({ name: "サンプル商会" });
    await sign(api, "config_change", CONFIG_CHANGE);
    await waitFor(() => expect(api.count("GET /setup")).toBeGreaterThanOrEqual(2));
  });

  test("拒否側：改行・制御文字を含む名前は送らない", async () => {
    const { api } = setup();
    fireEvent.change(await screen.findByRole("textbox", { name: "会社の名前" }), {
      target: { value: "サンプル\x1b商会" },
    });
    fireEvent.click(screen.getByRole("button", { name: "名前を変える変更を作る" }));
    expect(await screen.findByText(/改行や制御文字は使えません/)).toBeTruthy();
    expect(api.count("POST /setup/company")).toBe(0);
  });
});

describe("5.14 の3の2・D-77・D-89：Claude へのログイン（公式の Claude Code で、オーナーが AI 社員専用の場所にログインする）", () => {
  test("ログインの手順（WSL2 の Ubuntu で aicoop login）を出し、「確かめる」で準備の確認をやり直す", async () => {
    const { api } = setup();
    const button = await screen.findByRole("button", { name: "ログインしたので確かめる" });
    expect(screen.getByText("aicoop login")).toBeTruthy();
    expect(screen.getByText(/Ubuntu/)).toBeTruthy();
    const before = api.count("GET /setup");
    fireEvent.click(button);
    await waitFor(() => expect(api.count("GET /setup")).toBe(before + 1));
  });

  test("拒否側：ログインの URL・コードを画面で受け渡さない（コードの欄も、ログインを始めるボタンもない）", async () => {
    const { api } = setup();
    await screen.findByRole("button", { name: "ログインしたので確かめる" });
    expect(screen.queryByRole("textbox", { name: /コード/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Claude にログインする" })).toBeNull();
    expect(api.calls.some((c) => c.path.startsWith("/setup/claude-login"))).toBe(false);
  });

  test("済んでいれば手順は出さず、もう一度確かめられる", async () => {
    setup({ setup: setupResponse({}, ["claude"]) });
    expect(await screen.findByRole("button", { name: "もう一度確かめる" })).toBeTruthy();
    expect(screen.queryByText("aicoop login")).toBeNull();
  });

  test("前の版の資格 anthropic が残っていれば、消して取り消すように知らせる", async () => {
    setup({ setup: setupResponse({ claude: { ...CLAUDE, legacy_secret: true } }) });
    expect(await screen.findByText(/前の版で登録した Claude のトークン/)).toBeTruthy();
    expect(screen.getByText("aicoop secret rm anthropic")).toBeTruthy();
  });

  test("macOS など、まだ使えない PC ではそう伝える", async () => {
    setup({ setup: setupResponse({ claude: { ...CLAUDE, supported: false, where: "host" } }) });
    expect(await screen.findByText(/まだ AI 社員に Claude のログインを渡せません/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "ログインしたので確かめる" })).toBeNull();
  });
});

describe("5.14 の3の2・D-105・D-107：ログインの窓を開く", () => {
  const OPENED = {
    opened: true,
    message: "ターミナルの窓を開きました。窓の中の案内に沿って、ログインしてください",
    command: "aicoop login",
  };
  afterEach(() => {
    vi.useRealTimers();
  });

  test("押すと本文 {} で窓を開くよう頼み、3秒ごとに確かめ直し、済んだら CEO と話せることを知らせて社長室へ案内する（D-104）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { api } = setup();
    api.on("POST /setup/claude/login-terminal", ok(OPENED));
    fireEvent.click(await screen.findByRole("button", { name: "ログインの窓を開く" }));
    expect(await screen.findByText(/ターミナルの窓を開きました/)).toBeTruthy();
    expect(lastBody(api, "/setup/claude/login-terminal")).toEqual({});
    expect(
      (screen.getByRole("button", { name: "ログインの窓を開く" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    const before = api.count("GET /setup");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOGIN_POLL_MS);
    });
    await waitFor(() => expect(api.count("GET /setup")).toBe(before + 1));

    api.on("GET /setup", ok(setupResponse({}, ["claude"])));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOGIN_POLL_MS);
    });
    await waitFor(() => expect(document.activeElement?.id).toBe("setup-claude-done"));
    const done = screen.getByText(/Claude にログインしました。これで CEO と話せます/);
    expect(
      within(done).getByRole("link", { name: "社長室で CEO と話す" }).getAttribute("href"),
    ).toBe("#/office");
    expect(screen.queryByRole("button", { name: "ログインの窓を開く" })).toBeNull();
    const after = api.count("GET /setup");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOGIN_POLL_MS * 3);
    });
    expect(api.count("GET /setup")).toBe(after);
  });

  test("10分たっても済まなければ、読み直しをやめて確かめるボタンへ案内する", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { api } = setup();
    api.on("POST /setup/claude/login-terminal", ok(OPENED));
    fireEvent.click(await screen.findByRole("button", { name: "ログインの窓を開く" }));
    await screen.findByText(/ターミナルの窓を開きました/);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOGIN_POLL_LIMIT_MS + LOGIN_POLL_MS);
    });
    expect(await screen.findByText(/10分たっても/)).toBeTruthy();
    const after = api.count("GET /setup");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOGIN_POLL_MS * 3);
    });
    expect(api.count("GET /setup")).toBe(after);
  });

  test("開けなかったとき（WSL2 でない）は、手順（ターミナルで aicoop login）を出し、読み直さない", async () => {
    const { api } = setup();
    api.on(
      "POST /setup/claude/login-terminal",
      ok({
        opened: false,
        message: "ターミナルで aicoop login を実行してください",
        command: "aicoop login",
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "ログインの窓を開く" }));
    expect(await screen.findByText("ターミナルで aicoop login を実行してください")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "ログインの窓を開く" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test("さっき開いたとき（409）は、理由を出す", async () => {
    const { api } = setup();
    api.on(
      "POST /setup/claude/login-terminal",
      fail(409, "invalid_state", "さっきログインの窓を開きました"),
    );
    fireEvent.click(await screen.findByRole("button", { name: "ログインの窓を開く" }));
    expect(await screen.findByText(/さっきログインの窓を開きました/)).toBeTruthy();
  });

  test("D-106：gh のログインにも窓を開くボタン。gh がなければ入れ方が返る", async () => {
    const { api } = setup({
      setup: setupResponse({
        github: {
          secret_id: "github",
          secret_kind: null,
          repositories: [],
          placeholder: true,
          uses_gh: true,
          gh: { installed: false, logged_in: false, login: null, scopes: null },
        },
      }),
    });
    api.on(
      "POST /setup/github/login-terminal",
      ok({
        opened: false,
        message:
          "GitHub CLI（gh）が入っていません。sudo apt install gh を実行してから、もう一度押してください",
        command: "sudo apt install gh",
      }),
    );
    const buttons = await screen.findAllByRole("button", { name: "ログインの窓を開く" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1] as HTMLElement);
    expect(await screen.findByText(/GitHub CLI（gh）が入っていません/)).toBeTruthy();
    expect(lastBody(api, "/setup/github/login-terminal")).toEqual({});
  });
});

describe("5.14 の3の3：GitHub", () => {
  test("資格：貼り付け欄は type=password。値を画面に残さず、資格 github の変更を作って署名する", async () => {
    const change: CreateSecretChangeResponse = {
      id: SECRET_CHANGE,
      summary: { id: "github", kind: "static_token", action: "create" },
      expires_at: iso(NOW + 10 * 60_000),
    };
    const { api, container } = setup({ summaries: { [SECRET_CHANGE]: change.summary } });
    api.on("POST /secrets/changes", { status: 201, body: change });
    const token = (await screen.findByLabelText("トークン")) as HTMLInputElement;
    expect(token.type).toBe("password");
    fireEvent.change(token, { target: { value: GITHUB_TOKEN } });
    fireEvent.click(screen.getByRole("button", { name: "GitHub の資格の変更を作る" }));
    expect(await screen.findByText(/登録します/)).toBeTruthy();
    expect(lastBody(api, "/secrets/changes")).toEqual({
      id: "github",
      kind: "static_token",
      value: { token: GITHUB_TOKEN },
    });
    expect(container.innerHTML).not.toContain(GITHUB_TOKEN);
    for (const input of Array.from(container.querySelectorAll("input"))) {
      expect(input.value).not.toContain(GITHUB_TOKEN);
    }
    await sign(api, "secret_change", SECRET_CHANGE);
  });

  test("リポジトリ：1行に1つ入れて、groups.yaml の your-org を書き換える変更を作る", async () => {
    const change = configChange("groups.yaml");
    const { api } = setup({ summaries: { [CONFIG_CHANGE]: change.summary } });
    api.on("POST /setup/github/repositories", { status: 201, body: change });
    fireEvent.change(await screen.findByRole("textbox", { name: "リポジトリ（1行に1つ）" }), {
      target: { value: "raporapo/*\n me/app \n\nme/app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "リポジトリを書き換える変更を作る" }));
    expect(await screen.findByRole("figure", { name: "groups.yaml の差分" })).toBeTruthy();
    expect(lastBody(api, "/setup/github/repositories")).toEqual({
      repositories: ["raporapo/*", "me/app"],
    });
    await sign(api, "config_change", CONFIG_CHANGE);
  });

  test.each([["*/*"], ["../x"], ["owner/re po"], ["your-org/*"], ["a/b/c"]])(
    "拒否側：リポジトリ %j は送らない",
    async (value) => {
      const { api } = setup();
      fireEvent.change(await screen.findByRole("textbox", { name: "リポジトリ（1行に1つ）" }), {
        target: { value },
      });
      fireEvent.click(screen.getByRole("button", { name: "リポジトリを書き換える変更を作る" }));
      expect(await screen.findByText(/形が違います/)).toBeTruthy();
      expect(api.count("POST /setup/github/repositories")).toBe(0);
    },
  );

  test("your-org をもう書き換えていれば、いまのリポジトリを出し、設定の画面に案内する", async () => {
    setup({
      setup: setupResponse({
        github: {
          secret_id: "github",
          secret_kind: "github_app",
          repositories: ["raporapo/*"],
          placeholder: false,
          uses_gh: false,
          gh: null,
        },
      }),
    });
    expect(await screen.findByText("raporapo/*")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "リポジトリ（1行に1つ）" })).toBeNull();
    expect(screen.getByText(/もう書き換えてあります/)).toBeTruthy();
  });
});

describe("5.14 の3の3・D-81：GitHub CLI（gh）のログイン", () => {
  const ghSetup = (gh: SetupResponse["github"]["gh"]) =>
    setupResponse({
      github: {
        secret_id: "github",
        secret_kind: null,
        repositories: [],
        placeholder: true,
        uses_gh: true,
        gh,
      },
    });

  test("D-81：gh がなければ、入れ方とログインのしかたを出し、確かめ直せる。貼り付けは「ほかの方法」に入る", async () => {
    const { api } = setup({
      setup: ghSetup({ installed: false, logged_in: false, login: null, scopes: null }),
    });
    expect(await screen.findByText("GitHub CLI でログインする（おすすめ）")).toBeTruthy();
    expect(screen.getByText("sudo apt install gh")).toBeTruthy();
    expect(screen.getByText("gh auth login")).toBeTruthy();
    expect(screen.getByText(/ほかの方法：トークン・GitHub App/)).toBeTruthy();
    const before = api.count("GET /setup");
    fireEvent.click(screen.getByRole("button", { name: "確かめ直す" }));
    await waitFor(() => expect(api.count("GET /setup")).toBeGreaterThan(before));
  });

  test("D-81：ログインしていれば、アカウント名を出す。入れ方は出さない", async () => {
    setup({
      setup: ghSetup({ installed: true, logged_in: true, login: "octocat", scopes: ["repo"] }),
    });
    expect(await screen.findByText(/アカウント octocat/)).toBeTruthy();
    expect(screen.queryByText("sudo apt install gh")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("D-83：広すぎるスコープがあれば、外し方を出す", async () => {
    setup({
      setup: ghSetup({
        installed: true,
        logged_in: true,
        login: "octocat",
        scopes: ["repo", "delete_repo", "admin:org"],
      }),
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("delete_repo");
    expect(alert.textContent).toContain("--remove-scopes delete_repo,admin:org");
  });
});

describe("5.14 の3の4：箱のイメージ", () => {
  const running = (over: Partial<ImageBuildView> = {}): ImageBuildView => ({
    id: "b1",
    state: "running",
    stage: null,
    lines: [],
    started_at: iso(NOW),
    finished_at: null,
    message: null,
    group: null,
    claude_version: null,
    auto: false,
    ...over,
  });

  test("ボタンで作り始め、段階とログを出す。作っているあいだはボタンを押せない", async () => {
    const { api } = setup();
    api.on("POST /images/build", { status: 202, body: running() });
    api.on(
      "GET /images/build",
      ok({
        build: running({
          stage: { index: 1, total: 2, label: "ベースのイメージを作っています" },
          lines: ["Building guest assets for x86_64 (alpine)"],
        }),
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "作り直す" }));
    const busy = await screen.findByRole("button", { name: "イメージを作っています…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: "進み具合を読み直す" }));
    await waitFor(() =>
      expect(document.body.textContent).toContain("段階 1/2：ベースのイメージを作っています"),
    );
    expect(screen.getByText("Building guest assets for x86_64 (alpine)")).toBeTruthy();

    api.on(
      "GET /images/build",
      ok({
        build: running({
          state: "succeeded",
          finished_at: iso(NOW),
          message: "箱のイメージを作りました。次の実行から使います",
        }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "進み具合を読み直す" }));
    expect(await screen.findByText("箱のイメージを作りました。次の実行から使います")).toBeTruthy();
    await waitFor(() => expect(api.count("GET /setup")).toBeGreaterThanOrEqual(2));
  });

  test("5.16 の7・D-150：部署と Claude Code の版を選んで作る。既定はすべてを最新で", async () => {
    const { api } = setup({
      setup: setupResponse({
        image_groups: [{ id: "dev", name: "開発部", packages: ["nodejs", "npm"] }],
      }),
    });
    api.on("POST /images/build", { status: 202, body: running() });
    api.on("GET /images/build", ok({ build: null }));
    const select = (await screen.findByRole("combobox", {
      name: "作るイメージ",
    })) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "ベースと、packages のある部署のすべて",
      "開発部（dev。nodejs・npm）",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "作り直す" }));
    await waitFor(() => expect(api.count("POST /images/build")).toBe(1));
    expect(postedImageBuild(api)).toEqual({});
  });

  test("D-150：部署と版を送る。版の形が違えば送らない（拒否側）", async () => {
    const { api } = setup({
      setup: setupResponse({
        image_groups: [{ id: "dev", name: "開発部", packages: ["nodejs"] }],
      }),
    });
    api.on("POST /images/build", { status: 202, body: running({ group: "dev" }) });
    api.on("GET /images/build", ok({ build: null }));
    fireEvent.change(await screen.findByRole("combobox", { name: "作るイメージ" }), {
      target: { value: "dev" },
    });
    const version = screen.getByRole("textbox", { name: /Claude Code の版/ });
    fireEvent.change(version, { target: { value: "2.1; rm" } });
    fireEvent.click(screen.getByRole("button", { name: "作り直す" }));
    expect((await screen.findByRole("alert")).textContent).toContain("2.1.3 のように");
    expect(api.count("POST /images/build")).toBe(0);

    fireEvent.change(version, { target: { value: " 2.1.3 " } });
    fireEvent.click(screen.getByRole("button", { name: "作り直す" }));
    await waitFor(() => expect(api.count("POST /images/build")).toBe(1));
    expect(postedImageBuild(api)).toEqual({ group: "dev", claude_version: "2.1.3" });
  });

  const target = (over: Partial<ImageAutoTargetView>): ImageAutoTargetView => ({
    group: null,
    name: null,
    packages: [],
    state: "ready",
    reason: null,
    claude_code_version: "2.1.300",
    built_at: iso(NOW),
    failure: null,
    failures: 0,
    blocking: false,
    retry_at: null,
    ...over,
  });
  const imageStep = (items: readonly SetupItem[]) =>
    setupResponse({}, ["company", "claude", "github"]).steps.map((st) =>
      st.id === "image" ? { ...st, ok: items.every((i) => i.ok || i.working), items } : st,
    );

  test("D-350 の2・3：自動で作っているあいだは、段と項目を「作っています」とし、イメージごとの状態と進み具合を出す", async () => {
    const working: SetupItem = {
      id: "image:base",
      ok: false,
      working: true,
      message: "vm の箱のイメージを、制御サーバーが自動で作っています（数分かかります）",
    };
    setup({
      setup: setupResponse({
        ready: true,
        steps: imageStep([working]),
        image_build: running({
          auto: true,
          stage: { index: 1, total: 2, label: "ベースのイメージを作っています" },
        }),
        image_auto: {
          enabled: true,
          available: true,
          targets: [
            target({ state: "building", reason: "missing", claude_code_version: null }),
            target({ group: "dev", name: "開発部", packages: ["jq"], state: "queued" }),
          ],
        },
      }),
    });
    const heading = await screen.findByRole("heading", { name: /4\. 箱のイメージ/ });
    expect(heading.textContent).toContain("作っています");
    expect(heading.textContent).not.toContain("まだ");
    const auto = screen.getByRole("list", { name: "自動で作る箱のイメージ" });
    expect(auto.textContent).toContain("ベース");
    expect(auto.textContent).toContain("作っています");
    expect(auto.textContent).toContain("開発部（dev。jq）");
    expect(auto.textContent).toContain("作るのを待っています");
    expect(document.body.textContent).toContain("制御サーバーが自動で作ります");
    expect(document.body.textContent).toContain("段階 1/2：ベースのイメージを作っています");
    // 作れなかったものがなければ、もう一度作るは出さない
    expect(screen.queryByRole("button", { name: "もう一度作る" })).toBeNull();
  });

  test("D-349 の3：作れなかったイメージには理由と「もう一度作る」を出し、押すと POST /images/auto/retry して読み直す", async () => {
    const failedItem: SetupItem = {
      id: "image:dev",
      ok: false,
      message:
        "部署 dev の箱のイメージを自動で作れませんでした：箱のイメージを作れませんでした（終了コード 1）",
      hint: "「もう一度作る」を押してください（自動ではもうやり直しません）",
    };
    const { api } = setup({
      setup: setupResponse({
        steps: imageStep([failedItem]),
        image_auto: {
          enabled: true,
          available: true,
          targets: [
            target({}),
            target({
              group: "dev",
              name: "開発部",
              packages: ["nope"],
              state: "failed",
              reason: "packages",
              failure: "箱のイメージを作れませんでした（終了コード 1）",
              failures: 3,
            }),
          ],
        },
      }),
    });
    api.on("POST /images/auto/retry", {
      status: 202,
      body: { enabled: true, available: true, targets: [] },
    });
    api.on("GET /images/build", ok({ build: null }));
    const auto = await screen.findByRole("list", { name: "自動で作る箱のイメージ" });
    expect(auto.textContent).toContain("作れませんでした");
    expect(auto.textContent).toContain("終了コード 1");
    const before = api.count("GET /setup");
    fireEvent.click(screen.getByRole("button", { name: "もう一度作る" }));
    await waitFor(() => expect(api.count("POST /images/auto/retry")).toBe(1));
    expect(lastBody(api, "/images/auto/retry")).toEqual({});
    await waitFor(() => expect(api.count("GET /setup")).toBeGreaterThan(before));
  });

  test("D-346 の5：自動で作らない設定なら、そう書き、「作り直す」で作るように言う", async () => {
    setup({
      setup: setupResponse({
        image_auto: {
          enabled: false,
          available: true,
          targets: [target({ state: "missing", reason: "missing" })],
        },
      }),
    });
    expect(await screen.findByText(/images\.auto_build が false なので/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "もう一度作る" })).toBeNull();
  });

  test("二重に作ろうとしたとき（409）・Windows（unavailable）は、理由を出す", async () => {
    const { api } = setup();
    api.on(
      "POST /images/build",
      fail(409, "unavailable", "Windows では vm の箱のイメージを作れません"),
    );
    fireEvent.click(await screen.findByRole("button", { name: "作り直す" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Windows では");
  });
});
