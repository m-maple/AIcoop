import type { CreateSecretChangeResponse, SecretView, ServiceView } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { assertOk, fakeIntent } from "../testing/intent.ts";
import { renderApp } from "../testing/render.tsx";
import { installFakeWebAuthn } from "../testing/webauthn.ts";

const TOKEN = "ghp_APPROVER_SCREEN_REAL_TOKEN_9876543210";
const CHANGE_ID = "x_01JQ0000000000000000000008";
const SECRETS: SecretView[] = [
  { id: "anthropic", kind: "anthropic_oauth", updated_at: iso(NOW - 3600_000) },
  { id: "github", kind: "static_token", updated_at: iso(NOW) },
];

/** 設定の画面のサービスの一覧の1行（資格の ID・種類だけが要る。C1・D-369 の2） */
function serviceView(id: string, kind: string | null, secretId: string = id): ServiceView {
  return {
    id,
    name: null,
    builtin: true,
    file: null,
    editable: false,
    not_editable_reason: "組み込み",
    hosts: [`api.${id}.com`],
    port: null,
    scheme: null,
    network: "internet",
    secret:
      kind === null
        ? null
        : {
            id: secretId,
            env: "X_TOKEN",
            kind,
            header: "authorization",
            query: null,
            state: "missing",
          },
    operations: [],
    used_by: { roles: [], groups: [] },
    entry: null,
  };
}

const SERVICES: ServiceView[] = [
  serviceView("github", "gh_cli"),
  serviceView("kaggle", "static_token"),
  serviceView("fred", "static_token", "fred-api-key"),
];

function changeOf(summary: CreateSecretChangeResponse["summary"]): CreateSecretChangeResponse {
  return { id: CHANGE_ID, summary, expires_at: iso(NOW + 10 * 60_000) };
}

function setup(
  options: { summarySha?: string; hash?: string; services?: ServiceView[] | null } = {},
) {
  const webauthn = installFakeWebAuthn();
  let last: CreateSecretChangeResponse | null = null;
  const api = createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /secrets": ok({ secrets: SECRETS }),
    ...(options.services !== null && {
      "GET /services": ok({ services: options.services ?? SERVICES, templates: [] }),
    }),
  });
  api.on("POST /secrets/changes", (req) => {
    const body = req.body as { id: string; kind?: string; delete?: true };
    const existing = SECRETS.find((s) => s.id === body.id);
    last = changeOf(
      body.delete
        ? { id: body.id, kind: existing?.kind ?? "static_token", action: "delete" }
        : {
            id: body.id,
            kind: body.kind as SecretView["kind"],
            action: existing ? "replace" : "create",
          },
    );
    return { status: 201, body: last };
  });
  fakeIntent(api, {
    summaryOf: () => last?.summary,
    ...(options.summarySha !== undefined && { summarySha: options.summarySha }),
  });
  const view = renderApp({ api, hash: options.hash ?? "#/secrets" });
  return { api, webauthn, container: view.container };
}

const lastBody = (api: ReturnType<typeof setup>["api"]) =>
  [...api.calls].reverse().find((c) => c.path === "/secrets/changes")?.body;

describe("5.8 の4 (11)・5.14 の5：資格の画面", () => {
  test("資格の ID・種類・更新日時を一覧する（中身は出さない）", async () => {
    setup();
    expect(await screen.findByRole("heading", { level: 1, name: "資格" })).toBeTruthy();
    const table = await screen.findByRole("table");
    expect(within(table).getByText("github")).toBeTruthy();
    expect(within(table).getByText(/static_token/)).toBeTruthy();
    expect(within(table).getByText("anthropic")).toBeTruthy();
  });

  test("登録：貼り付け欄は type=password。変更を作ったら値を画面に残さず、要約は ID・種類・登録か置き換えかだけ", async () => {
    const { api, webauthn, container } = setup();
    api.on("POST /approvals/assert", assertOk("secret_change", CHANGE_ID, "approve", "applied"));
    fireEvent.change(await screen.findByRole("textbox", { name: "資格の ID" }), {
      target: { value: "github" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "種類" }), {
      target: { value: "static_token" },
    });
    const token = screen.getByLabelText("トークン") as HTMLInputElement;
    expect(token.type).toBe("password");
    expect(token.autocomplete).toBe("off");
    fireEvent.change(token, { target: { value: `  ${TOKEN}  ` } });
    fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));

    expect(await screen.findByText(/置き換えます/)).toBeTruthy();
    expect(lastBody(api)).toEqual({ id: "github", kind: "static_token", value: { token: TOKEN } });
    // 値は画面に残さない
    expect(container.innerHTML).not.toContain(TOKEN);
    for (const input of Array.from(container.querySelectorAll("input"))) {
      expect(input.value).not.toContain(TOKEN);
    }

    fireEvent.click(screen.getByRole("button", { name: /保存する…/ }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "この資格の変更を保存しますか？",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /パスキーで署名して保存する/ }));
    expect(await screen.findByText("保存しました。")).toBeTruthy();
    expect(api.calls.find((c) => c.path === "/approvals/intent")?.body).toEqual({
      type: "secret_change",
      id: CHANGE_ID,
      decision: "approve",
    });
    expect(webauthn.getCalls).toHaveLength(1);
    expect(container.innerHTML).not.toContain(TOKEN);
    await waitFor(() => expect(api.count("GET /secrets")).toBeGreaterThanOrEqual(2));
  });

  test("GitHub App：秘密鍵も type=password で受け、改行のない貼り付けを PEM の形に直して送る", async () => {
    const { api, container } = setup();
    fireEvent.change(await screen.findByRole("textbox", { name: "資格の ID" }), {
      target: { value: "github-app" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "種類" }), {
      target: { value: "github_app" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "App ID" }), { target: { value: "123" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Installation ID" }), {
      target: { value: "456" },
    });
    const key = screen.getByLabelText("秘密鍵（.pem の中身）") as HTMLInputElement;
    expect(key.type).toBe("password");
    const body = "A".repeat(70);
    // 1行の入力欄は改行を落とすので、改行のない PEM が来る
    fireEvent.change(key, {
      target: { value: `-----BEGIN RSA PRIVATE KEY-----${body}-----END RSA PRIVATE KEY-----` },
    });
    fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
    await screen.findByText(/登録します/);
    expect(lastBody(api)).toEqual({
      id: "github-app",
      kind: "github_app",
      value: {
        app_id: "123",
        installation_id: "456",
        private_key: `-----BEGIN RSA PRIVATE KEY-----\n${"A".repeat(64)}\n${"A".repeat(6)}\n-----END RSA PRIVATE KEY-----\n`,
      },
    });
    expect(container.innerHTML).not.toContain(body);
  });

  test("削除も、パスキーで署名してから", async () => {
    const { api } = setup();
    api.on("POST /approvals/assert", assertOk("secret_change", CHANGE_ID, "approve", "applied"));
    const table = await screen.findByRole("table");
    fireEvent.click(within(table).getByRole("button", { name: "github を消す…" }));
    expect(await screen.findByText(/消します/)).toBeTruthy();
    expect(lastBody(api)).toEqual({ id: "github", delete: true });
    fireEvent.click(screen.getByRole("button", { name: /保存する…/ }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: /パスキーで署名して保存する/,
      }),
    );
    expect(await screen.findByText("保存しました。")).toBeTruthy();
  });

  test("置き換え：一覧の行から、ID と種類を入れる", async () => {
    setup();
    const table = await screen.findByRole("table");
    fireEvent.click(within(table).getByRole("button", { name: "github を置き換える" }));
    expect((screen.getByRole("textbox", { name: "資格の ID" }) as HTMLInputElement).value).toBe(
      "github",
    );
    expect((screen.getByRole("combobox", { name: "種類" }) as HTMLSelectElement).value).toBe(
      "static_token",
    );
  });

  test("D-77 の拒否側：前の版の Claude のトークン（anthropic_oauth）は、消せるが置き換えられず、種類にも出ない", async () => {
    setup();
    const table = await screen.findByRole("table");
    expect(within(table).getByText(/前の版の Claude のトークン/)).toBeTruthy();
    expect(within(table).queryByRole("button", { name: "anthropic を置き換える" })).toBeNull();
    expect(within(table).getByRole("button", { name: "anthropic を消す…" })).toBeTruthy();
    const options = [
      ...(screen.getByRole("combobox", { name: "種類" }) as HTMLSelectElement).options,
    ].map((o) => o.value);
    expect(options).not.toContain("anthropic_oauth");
  });

  test("拒否側：payload の summary_sha256 が、表示している要約と違えば署名しない", async () => {
    const { api, webauthn } = setup({ summarySha: "0".repeat(64) });
    const table = await screen.findByRole("table");
    fireEvent.click(within(table).getByRole("button", { name: "github を消す…" }));
    fireEvent.click(await screen.findByRole("button", { name: /保存する…/ }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: /パスキーで署名して保存する/,
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "いま画面に表示している要約と一致しません",
    );
    expect(webauthn.getCalls).toHaveLength(0);
    expect(api.count("POST /approvals/assert")).toBe(0);
  });

  describe("D-358：画面だけで Kaggle の資格を登録する", () => {
    // 本物に見えるトークンの形をソースに書かない（実行時に組み立てる）
    const KAGGLE_TOKEN = `KGAT_${"9a8b7c6d5e4f3a2b".repeat(2)}`;

    test("「Kaggle のトークンを貼り付ける」で ID kaggle・種類 static_token が入り、作り方（新しいタブで開くリンク・Generate New Token）が出る", async () => {
      setup();
      const guides = await screen.findByRole("region", { name: "サービスの資格の作り方" });
      fireEvent.click(
        within(guides).getByRole("button", { name: "Kaggle のトークンを貼り付ける" }),
      );
      expect((screen.getByRole("textbox", { name: "資格の ID" }) as HTMLInputElement).value).toBe(
        "kaggle",
      );
      expect((screen.getByRole("combobox", { name: "種類" }) as HTMLSelectElement).value).toBe(
        "static_token",
      );
      const guide = screen.getByRole("region", { name: "Kaggle のトークンの作り方" });
      const link = within(guide).getByRole("link", { name: /Kaggle の API の設定を開く/ });
      expect(link.getAttribute("href")).toBe("https://www.kaggle.com/settings/api");
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      expect(link.getAttribute("rel")).toContain("noreferrer");
      expect(guide.textContent).toContain("Generate New Token");
      expect(guide.textContent).toContain("KGAT_");
      expect(guide.textContent).toContain("Legacy API Credentials");
      expect((screen.getByLabelText("トークン") as HTMLInputElement).type).toBe("password");
    });

    test("決めることの行から（#/secrets?id=kaggle）開くと、ID と作り方が入った状態で開き、貼り付けて変更を作れる。トークンは画面に残さない", async () => {
      const { api, container } = setup({ hash: "#/secrets?id=kaggle" });
      expect(
        ((await screen.findByRole("textbox", { name: "資格の ID" })) as HTMLInputElement).value,
      ).toBe("kaggle");
      expect(await screen.findByRole("region", { name: "Kaggle のトークンの作り方" })).toBeTruthy();
      fireEvent.change(screen.getByLabelText("トークン"), {
        target: { value: ` ${KAGGLE_TOKEN}\n` },
      });
      fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
      expect(await screen.findByText(/登録します/)).toBeTruthy();
      expect(lastBody(api)).toEqual({
        id: "kaggle",
        kind: "static_token",
        value: { token: KAGGLE_TOKEN },
      });
      expect(container.innerHTML).not.toContain(KAGGLE_TOKEN);
      for (const input of Array.from(container.querySelectorAll("input"))) {
        expect(input.value).not.toContain(KAGGLE_TOKEN);
      }
    });

    test.each([
      ["古い形の鍵（16進の32文字）", "9a8b7c6d5e4f3a2b".repeat(2), "Legacy API Credentials"],
      [
        "kaggle.json の中身",
        `{"username":"me","key":"${"9a8b7c6d5e4f3a2b".repeat(2)}"}`,
        "kaggle.json",
      ],
      ["途中で切れたトークン", `KGAT_${"9a8b7c6d5e4f3a2b".repeat(2)}`.slice(0, -4), "32文字"],
    ])(
      "拒否側：%s は変更を作らずに知らせ、貼り付けたものを画面に残さない",
      async (_what, value, words) => {
        const { api, container } = setup({ hash: "#/secrets?id=kaggle" });
        // 作り方（サービスの一覧を読んでから出る）が出てから貼り付ける
        await screen.findByRole("region", { name: "Kaggle のトークンの作り方" });
        fireEvent.change(screen.getByLabelText("トークン"), { target: { value } });
        fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain(words);
        expect(alert.textContent).toContain("入力した中身は消しました");
        expect(api.count("POST /secrets/changes")).toBe(0);
        expect(container.innerHTML).not.toContain("9a8b7c6d5e4f3a2b");
        expect((screen.getByLabelText("トークン") as HTMLInputElement).value).toBe("");
      },
    );

    test.each([
      ["kaggle の定義の資格の種類が static_token でない", [serviceView("kaggle", "google_oauth")]],
      ["kaggle の定義に資格がない", [serviceView("kaggle", null)]],
      ["サービスの一覧を読めない", null],
    ])(
      "C1 の拒否：%s ときは、作り方のボタン・作り方を出さず、トークンの形も確かめない",
      async (_what, services) => {
        const { api } = setup({ hash: "#/secrets?id=kaggle", services });
        expect(
          ((await screen.findByRole("textbox", { name: "資格の ID" })) as HTMLInputElement).value,
        ).toBe("kaggle");
        // サービスの一覧を読み終えたあとも出ない
        await waitFor(() => expect(api.count("GET /services")).toBeGreaterThanOrEqual(1));
        await new Promise((r) => setTimeout(r, 20));
        expect(screen.queryByRole("button", { name: "Kaggle のトークンを貼り付ける" })).toBeNull();
        expect(screen.queryByRole("region", { name: /トークンの作り方/ })).toBeNull();
        fireEvent.change(screen.getByLabelText("トークン"), {
          target: { value: "9a8b7c6d5e4f3a2b".repeat(2) },
        });
        fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
        expect(await screen.findByText(/登録します/)).toBeTruthy();
        expect(api.count("POST /secrets/changes")).toBe(1);
      },
    );

    test("拒否側：作り方のないサービス（github）には作り方を出さず、Kaggle の形の確かめもしない", async () => {
      const { api } = setup({ hash: "#/secrets?id=github" });
      expect(
        ((await screen.findByRole("textbox", { name: "資格の ID" })) as HTMLInputElement).value,
      ).toBe("github");
      expect(screen.queryByRole("region", { name: /トークンの作り方/ })).toBeNull();
      fireEvent.change(screen.getByLabelText("トークン"), {
        target: { value: "9a8b7c6d5e4f3a2b".repeat(2) },
      });
      fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
      expect(await screen.findByText(/置き換えます/)).toBeTruthy();
      expect(api.count("POST /secrets/changes")).toBe(1);
    });
  });

  describe("D-369：画面だけで FRED の API キーを登録する（資格の ID は fred-api-key）", () => {
    // 本物に見える鍵の形をソースに書かない（実行時に組み立てる）
    const FRED_KEY = "f0e1d2c3b4a5".repeat(3).slice(0, 32);

    test("「FRED の API キーを貼り付ける」で ID fred-api-key・種類 static_token が入り、作り方（API Keys のページ・Request API Key・無料・120回）が出る", async () => {
      setup();
      const guides = await screen.findByRole("region", { name: "サービスの資格の作り方" });
      fireEvent.click(within(guides).getByRole("button", { name: "FRED の API キーを貼り付ける" }));
      expect((screen.getByRole("textbox", { name: "資格の ID" }) as HTMLInputElement).value).toBe(
        "fred-api-key",
      );
      expect((screen.getByRole("combobox", { name: "種類" }) as HTMLSelectElement).value).toBe(
        "static_token",
      );
      const guide = screen.getByRole("region", { name: "FRED の API キーの作り方" });
      const link = within(guide).getByRole("link", { name: /FRED の API キーのページを開く/ });
      expect(link.getAttribute("href")).toBe("https://fredaccount.stlouisfed.org/apikeys");
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      expect(guide.textContent).toContain("Request API Key");
      expect(guide.textContent).toContain("無料");
      expect(guide.textContent).toContain("研究用");
      expect(guide.textContent).toContain("120回");
      // Kaggle の作り方は、FRED を選んだときには出ない
      expect(screen.queryByRole("region", { name: "Kaggle のトークンの作り方" })).toBeNull();
    });

    test("決めることの行から（#/secrets?id=fred-api-key）開くと、作り方が出て、貼り付けて変更を作れる。キーは画面に残さない", async () => {
      const { api, container } = setup({ hash: "#/secrets?id=fred-api-key" });
      expect(await screen.findByRole("region", { name: "FRED の API キーの作り方" })).toBeTruthy();
      fireEvent.change(screen.getByLabelText("トークン"), { target: { value: ` ${FRED_KEY}\n` } });
      fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
      expect(await screen.findByText(/登録します/)).toBeTruthy();
      expect(lastBody(api)).toEqual({
        id: "fred-api-key",
        kind: "static_token",
        value: { token: FRED_KEY },
      });
      expect(container.innerHTML).not.toContain(FRED_KEY);
    });

    test.each([
      ["api_key= を付けた", `api_key=${FRED_KEY}`, "api_key="],
      ["URL ごと貼った", `https://api.stlouisfed.org/fred/series?api_key=${FRED_KEY}`, "URL"],
      ["大文字にした", FRED_KEY.toUpperCase(), "大文字"],
      ["1文字欠けた", FRED_KEY.slice(1), "32文字"],
      ["JSON", `{"api_key":"${FRED_KEY}"}`, "JSON"],
    ])(
      "拒否側：%s ものは変更を作らずに知らせ、貼り付けたものを画面に残さない",
      async (_what, value, words) => {
        const { api, container } = setup({ hash: "#/secrets?id=fred-api-key" });
        await screen.findByRole("region", { name: "FRED の API キーの作り方" });
        fireEvent.change(screen.getByLabelText("トークン"), { target: { value } });
        fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain(words);
        expect(alert.textContent).toContain("入力した中身は消しました");
        expect(alert.textContent).not.toContain(FRED_KEY);
        expect(api.count("POST /secrets/changes")).toBe(0);
        expect(container.innerHTML.toLowerCase()).not.toContain(FRED_KEY);
        expect((screen.getByLabelText("トークン") as HTMLInputElement).value).toBe("");
      },
    );

    test.each([
      ["fred の定義の資格の ID が fred-api-key でない", [serviceView("fred", "static_token")]],
      [
        "fred の定義の資格の種類が static_token でない",
        [serviceView("fred", "github_app", "fred-api-key")],
      ],
      ["fred の定義に資格がない", [serviceView("fred", null)]],
      [
        "fred-api-key を使うのが fred でないサービス",
        [serviceView("fredx", "static_token", "fred-api-key")],
      ],
    ])(
      "D-369 の2 の拒否：%s ときは、FRED の作り方を出さず、キーの形も確かめない",
      async (_what, services) => {
        const { api } = setup({ hash: "#/secrets?id=fred-api-key", services });
        await waitFor(() => expect(api.count("GET /services")).toBeGreaterThanOrEqual(1));
        await new Promise((r) => setTimeout(r, 20));
        expect(screen.queryByRole("button", { name: "FRED の API キーを貼り付ける" })).toBeNull();
        expect(screen.queryByRole("region", { name: /の作り方$/ })).toBeNull();
        fireEvent.change(screen.getByLabelText("トークン"), { target: { value: "x".repeat(10) } });
        fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
        expect(await screen.findByText(/登録します/)).toBeTruthy();
        expect(api.count("POST /secrets/changes")).toBe(1);
      },
    );
  });

  test("ID の形が違えば、送らない（値も残さない）", async () => {
    const { api, container } = setup();
    fireEvent.change(await screen.findByRole("textbox", { name: "資格の ID" }), {
      target: { value: "GitHub Token" },
    });
    fireEvent.change(screen.getByLabelText("トークン"), { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole("button", { name: "変更を作る" }));
    expect(await screen.findByText(/英小文字・数字・ハイフン/)).toBeTruthy();
    expect(api.count("POST /secrets/changes")).toBe(0);
    expect(container.innerHTML).not.toContain(TOKEN);
  });
});
