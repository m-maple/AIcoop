import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, LOCAL_ME, NOW, OTHER_DEVICE, THIS_DEVICE } from "../testing/fixtures.ts";
import { go, renderApp } from "../testing/render.tsx";

const REVOKED = {
  ...OTHER_DEVICE,
  id: "d_01JQ0000000000000000000003",
  name: "古いPC",
  revoked_at: iso(NOW - 60_000),
};

const RELAY_URL = "https://relay.example.test";
const RELAY_OK = {
  configured: true,
  registered: true,
  connected: true,
  url: RELAY_URL,
  hook_url: `${RELAY_URL}/v1/hooks/c_01JD6V8X3S0Q5W7KQ9M2T4R6YB/${"h".repeat(43)}`,
};
const QR_URL = `${RELAY_URL}/app/#/pair?relay=1&c=c_01JD6V8X3S0Q5W7KQ9M2T4R6YB&k=${"A".repeat(43)}&code=ABCDE-FGHJK`;
const CODE = "ABCDE-FGHJK";
const PHONE = {
  id: "d_01JQ0000000000000000000009",
  name: "オーナーのスマホ",
  kind: "phone",
  created_at: iso(NOW),
  revoked_at: null,
} as const;

function setup() {
  const api = createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /devices": ok({ devices: [THIS_DEVICE, OTHER_DEVICE, REVOKED] }),
    "GET /relay": ok({ relay: RELAY_OK }),
  });
  renderApp({ api, hash: "#/devices" });
  return api;
}

function pairingStatus(status: string, extra: Record<string, unknown> = {}) {
  return ok({
    status,
    expires_at: iso(NOW + 10 * 60_000),
    device_name: null,
    confirm_code: null,
    cancel_reason: null,
    ...extra,
  });
}

/** 端末の画面（PC のブラウザ）。kind の登録を始めると、`polls` 回目からパスキーが作られた状態になる */
function setupPairing(
  kind: "relay" | "local",
  options: { relay?: object; polls?: number; me?: typeof LOCAL_ME } = {},
) {
  let reads = 0;
  const api = createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /devices": ok({ devices: [THIS_DEVICE] }),
    "GET /relay": ok({ relay: options.relay ?? RELAY_OK }),
    [`POST /pairing/${kind}`]: {
      status: 201,
      body: {
        code: CODE,
        expires_at: iso(NOW + 10 * 60_000),
        url: kind === "relay" ? QR_URL : "http://localhost:7070/app/#/pair",
      },
    },
    [`GET /pairing/${kind}/${CODE}`]: () => {
      reads++;
      return reads >= (options.polls ?? 2)
        ? pairingStatus("registered", { device_name: "オーナーのスマホ", confirm_code: "482913" })
        : pairingStatus("waiting");
    },
    [`POST /pairing/${kind}/${CODE}/activate`]: ok({ device: PHONE }),
    [`POST /pairing/${kind}/${CODE}/cancel`]: ok({ ok: true }),
  });
  renderApp({ api, hash: "#/devices", ...(options.me !== undefined && { me: options.me }) });
  return api;
}

const PHONE_BUTTON = "スマホを登録する（QR コードを出す）";

async function startPhone(api: FakeApi) {
  const section = await screen.findByRole("region", { name: "スマホを登録する" });
  const button = await within(section).findByRole("button", { name: PHONE_BUTTON });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
  await waitFor(() => expect(api.count("POST /pairing/relay")).toBe(1));
  return section;
}

describe("5.8 の4 (6) 端末：一覧・取り消し（確かめてから）・「この端末」の印", () => {
  test("一覧に「この端末」の印と、取り消し済みの端末。このPCのブラウザの登録の欄", async () => {
    setup();
    const list = await screen.findByRole("list", { name: "端末の一覧" });
    const items = within(list).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("自宅のPC（Edge）");
    expect(items[0]?.textContent).toContain("この端末");
    expect(items[1]?.textContent).not.toContain("この端末");
    expect(items[2]?.textContent).toContain("取り消し済み");
    expect(within(items[2] as HTMLElement).queryByRole("button")).toBeNull();
    expect(screen.getByRole("region", { name: "このPCのブラウザを登録する" })).toBeTruthy();
  });

  test("ほかの端末を取り消す：確かめの窓 → POST /devices/{id}/revoke → 読み直す", async () => {
    const api = setup();
    api.on(`POST /devices/${OTHER_DEVICE.id}/revoke`, () => {
      api.on(
        "GET /devices",
        ok({ devices: [THIS_DEVICE, { ...OTHER_DEVICE, revoked_at: iso(NOW) }, REVOKED] }),
      );
      return ok({ device: { ...OTHER_DEVICE, revoked_at: iso(NOW) } });
    });
    fireEvent.click(await screen.findByRole("button", { name: "「仕事のノートPC」を取り消す…" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "「仕事のノートPC」を取り消しますか？",
    });
    expect(dialog.textContent).toContain("元に戻せません");
    fireEvent.click(within(dialog).getByRole("button", { name: "取り消す" }));
    await waitFor(() => expect(api.count(`POST /devices/${OTHER_DEVICE.id}/revoke`)).toBe(1));
    await waitFor(() => expect(screen.getAllByText(/取り消し済み/)).toHaveLength(2));
  });

  test("この端末を取り消すと、すぐにログアウトする（そのことを先に言う）", async () => {
    const api = setup();
    api.on(
      `POST /devices/${THIS_DEVICE.id}/revoke`,
      ok({ device: { ...THIS_DEVICE, revoked_at: iso(NOW) } }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "「自宅のPC（Edge）」を取り消す…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("この端末です。取り消すと、すぐにログアウトします");
    fireEvent.click(within(dialog).getByRole("button", { name: "取り消す" }));
    expect(await screen.findByRole("heading", { name: "パスキーでログイン" })).toBeTruthy();
    expect(screen.getByText(/この端末を取り消しました/)).toBeTruthy();
  });
});

describe("5.16 の6の1・D-145・D-146：端末の画面からスマホを登録する（aicoop pair と同じ）", () => {
  test("いちばん上の「スマホを登録する」で QR コード（承認アプリの中で描いたもの）・コード・URL を出し、スマホでパスキーが作られたら確認コードを出す。「スマホと同じ」で有効にする", async () => {
    const api = setupPairing("relay");
    const first = (await screen.findAllByRole("region"))[0];
    expect(first?.getAttribute("aria-labelledby")).toBe("phone-pair-heading");
    const section = await startPhone(api);
    // QR コードは SVG（外の画像・サービスを使わない）
    const qr = await within(section).findByRole("img", { name: "スマホの登録の QR コード" });
    expect(qr.tagName.toLowerCase()).toBe("svg");
    expect(section.querySelector("img")).toBeNull();
    expect(section.textContent).toContain(CODE);
    expect(section.textContent).toContain(QR_URL);
    // パスキーが作られると、端末の名前と確認コード
    const confirm = await within(section).findByRole("region", { name: "確認コード" });
    expect(confirm.textContent).toContain("482 913");
    expect(confirm.textContent).toContain("オーナーのスマホ");
    expect(api.count(`POST /pairing/relay/${CODE}/activate`)).toBe(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "スマホと同じ" }));
    await waitFor(() => expect(api.count(`POST /pairing/relay/${CODE}/activate`)).toBe(1));
    expect(await within(section).findByText(/を登録しました/)).toBeTruthy();
    expect(section.textContent).toContain("パスキーでログイン");
    // 有効にしたあとは、画面を離れても取り消さない
    await go("#/pending");
    expect(api.count(`POST /pairing/relay/${CODE}/cancel`)).toBe(0);
  });

  test("拒否：確認コードが違うと「違う（取り消す）」で取り消し、有効にしない", async () => {
    const api = setupPairing("relay");
    const section = await startPhone(api);
    const confirm = await within(section).findByRole("region", { name: "確認コード" });
    fireEvent.click(within(confirm).getByRole("button", { name: "違う（取り消す）" }));
    await waitFor(() => expect(api.count(`POST /pairing/relay/${CODE}/cancel`)).toBe(1));
    expect(await within(section).findByText(/確認コードが違ったので、取りやめました/)).toBeTruthy();
    expect(api.count(`POST /pairing/relay/${CODE}/activate`)).toBe(0);
  });

  test("拒否：パスキーが作られる前は「同じ」を出さない。「やめる」で取り消す", async () => {
    const api = setupPairing("relay", { polls: 1_000_000 });
    const section = await startPhone(api);
    await waitFor(() => expect(api.count(`GET /pairing/relay/${CODE}`)).toBeGreaterThan(1));
    expect(within(section).queryByRole("button", { name: "スマホと同じ" })).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "やめる" }));
    await waitFor(() => expect(api.count(`POST /pairing/relay/${CODE}/cancel`)).toBe(1));
    expect(api.count(`POST /pairing/relay/${CODE}/activate`)).toBe(0);
  });

  test("D-146 の3：登録の途中で画面を離れると取り消す", async () => {
    const api = setupPairing("relay", { polls: 1_000_000 });
    await startPhone(api);
    await go("#/pending");
    await waitFor(() => expect(api.count(`POST /pairing/relay/${CODE}/cancel`)).toBe(1));
    expect(api.count(`POST /pairing/relay/${CODE}/activate`)).toBe(0);
  });

  test("D-146 の4：期限が切れたら理由を出し、やり直せる", async () => {
    const api = setupPairing("relay");
    api.on(`GET /pairing/relay/${CODE}`, pairingStatus("expired"));
    const section = await startPhone(api);
    expect(await within(section).findByText(/期限（10分）が切れました/)).toBeTruthy();
    expect(within(section).getByRole("button", { name: `もう一度：${PHONE_BUTTON}` })).toBeTruthy();
  });

  test("D-146 の4：ほかで登録が始まったら（superseded）、その理由を出す", async () => {
    const api = setupPairing("relay");
    api.on(
      `GET /pairing/relay/${CODE}`,
      pairingStatus("cancelled", { cancel_reason: "superseded" }),
    );
    const section = await startPhone(api);
    expect(
      await within(section).findByText(/ほかの場所（CLI・ほかのタブ）で登録が始まった/),
    ).toBeTruthy();
  });

  test("拒否：有効にできなかったら（期限切れなど）エラーを出し、有効になったとは言わない", async () => {
    const api = setupPairing("relay");
    api.on(
      `POST /pairing/relay/${CODE}/activate`,
      fail(404, "pairing_invalid", "ペアリングのコードが違うか、期限が切れています"),
    );
    const section = await startPhone(api);
    const confirm = await within(section).findByRole("region", { name: "確認コード" });
    fireEvent.click(within(confirm).getByRole("button", { name: "スマホと同じ" }));
    expect(await within(section).findByRole("alert")).toBeTruthy();
    expect(within(section).queryByText(/を登録しました/)).toBeNull();
  });

  test("D-148：中継を使う設定でなければ、スマホの登録は押せず、設定の画面へ案内する", async () => {
    const api = setupPairing("relay", {
      relay: {
        ...RELAY_OK,
        configured: false,
        registered: false,
        connected: false,
        url: "",
        hook_url: null,
      },
    });
    const section = await screen.findByRole("region", { name: "スマホを登録する" });
    expect(await within(section).findByText(/relay\.url に中継の URL/)).toBeTruthy();
    const button = within(section).getByRole("button", { name: PHONE_BUTTON });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    const relay = screen.getByRole("region", { name: "中継" });
    expect(within(relay).getByRole("link", { name: "設定の画面" }).getAttribute("href")).toBe(
      "#/settings",
    );
    expect(api.count("POST /pairing/relay")).toBe(0);
  });

  test("D-148：中継につながっていなければ、注意を出す", async () => {
    setupPairing("relay", { relay: { ...RELAY_OK, connected: false } });
    const section = await screen.findByRole("region", { name: "スマホを登録する" });
    expect(await within(section).findByText(/いま中継につながっていません/)).toBeTruthy();
  });

  test("D-145：パスキーなしのセッション（aicoop open）でも、スマホを登録できる", async () => {
    const api = setupPairing("relay", { me: LOCAL_ME });
    const section = await startPhone(api);
    const confirm = await within(section).findByRole("region", { name: "確認コード" });
    fireEvent.click(within(confirm).getByRole("button", { name: "スマホと同じ" }));
    await waitFor(() => expect(api.count(`POST /pairing/relay/${CODE}/activate`)).toBe(1));
  });
});

describe("5.16 の6の2・D-147：このPCのブラウザのパスキーを登録する（aicoop pair --local と同じ）", () => {
  test("登録の画面の URL（コードつき）を出して新しいタブで開けるようにし、確認コードの「同じ」で有効にする", async () => {
    const api = setupPairing("local");
    const section = await screen.findByRole("region", { name: "このPCのブラウザを登録する" });
    fireEvent.click(
      await within(section).findByRole("button", { name: "このPCのパスキーを登録する" }),
    );
    const link = await within(section).findByRole("link", { name: "新しいタブで開く" });
    expect(link.getAttribute("href")).toBe(`http://localhost:7070/app/#/pair?code=${CODE}`);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    const confirm = await within(section).findByRole("region", { name: "確認コード" });
    fireEvent.click(within(confirm).getByRole("button", { name: "登録の画面と同じ" }));
    await waitFor(() => expect(api.count(`POST /pairing/local/${CODE}/activate`)).toBe(1));
    expect(api.count("POST /pairing/relay")).toBe(0);
  });
});

describe("5.16 の6の3・D-148：中継の状態と登録（aicoop relay status・relay register と同じ）", () => {
  test("状態（URL・登録・接続・Webhook の URL）を出す", async () => {
    setup();
    const relay = await screen.findByRole("region", { name: "中継" });
    const facts = await within(relay).findByLabelText("中継の状態");
    expect(facts.textContent).toContain(RELAY_URL);
    expect(facts.textContent).toContain("済み");
    expect(facts.textContent).toContain("つながっています");
    expect(facts.textContent).toContain("/v1/hooks/");
    expect(within(relay).queryByRole("button", { name: "中継に登録する" })).toBeNull();
  });

  test("登録がまだなら、合言葉（パスワードの欄）つきで登録する。送ったら欄を空にし、スマホの登録を押せるようになる", async () => {
    const api = setupPairing("relay", {
      relay: { ...RELAY_OK, registered: false, connected: false, hook_url: null },
    });
    api.on("POST /relay/register", () => {
      api.on("GET /relay", ok({ relay: RELAY_OK }));
      return { status: 201, body: { relay: RELAY_OK } };
    });
    const phone = await screen.findByRole("region", { name: "スマホを登録する" });
    expect(
      await within(phone).findByText(/先に、下の「中継」で会社を登録してください/),
    ).toBeTruthy();
    const relay = screen.getByRole("region", { name: "中継" });
    const input = within(relay).getByLabelText(/登録の合言葉/) as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.change(input, { target: { value: "ひみつの合言葉" } });
    fireEvent.click(within(relay).getByRole("button", { name: "中継に登録する" }));
    await waitFor(() => expect(api.count("POST /relay/register")).toBe(1));
    expect(api.calls.find((c) => c.path === "/relay/register")?.body).toEqual({
      registration_secret: "ひみつの合言葉",
    });
    expect(await within(relay).findByText(/中継に会社を登録しました/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("ひみつの合言葉");
    const button = within(phone).getByRole("button", { name: PHONE_BUTTON });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  });

  test("合言葉が空なら本文に入れない。登録できなくても、欄を空にしてエラーを出す", async () => {
    const api = setupPairing("relay", {
      relay: { ...RELAY_OK, registered: false, connected: false, hook_url: null },
    });
    api.on(
      "POST /relay/register",
      fail(409, "invalid_state", "中継が、会社の登録の合言葉を求めています"),
    );
    const relay = await screen.findByRole("region", { name: "中継" });
    fireEvent.click(await within(relay).findByRole("button", { name: "中継に登録する" }));
    await waitFor(() => expect(api.count("POST /relay/register")).toBe(1));
    expect(api.calls.find((c) => c.path === "/relay/register")?.body).toEqual({});
    expect(await within(relay).findByRole("alert")).toBeTruthy();
    const input = within(relay).getByLabelText(/登録の合言葉/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "違う合言葉" } });
    fireEvent.click(within(relay).getByRole("button", { name: "中継に登録する" }));
    await waitFor(() => expect(api.count("POST /relay/register")).toBe(2));
    await waitFor(() => expect(input.value).toBe(""));
  });
});

describe("D-149：スマホ（中継から開いた承認アプリ）の端末の画面", () => {
  test("スマホの登録・このPCの登録・中継の欄を出さず、中継の状態も読まない。PC でできると案内する", async () => {
    const api = createFakeApi({
      "GET /holds": ok({ holds: [] }),
      "GET /grants": ok({ grants: [] }),
      "GET /devices": ok({ devices: [THIS_DEVICE] }),
    });
    const relay: RelayClient = {
      fetch: api.fetch,
      paired: () => true,
      beginPairing: () => {},
      onPaired: () => () => {},
      subscribePush: async () => {},
      forget: () => {},
    };
    renderApp({ api, hash: "#/devices", relay });
    await screen.findByRole("list", { name: "端末の一覧" });
    expect(screen.queryByRole("region", { name: "スマホを登録する" })).toBeNull();
    expect(screen.queryByRole("region", { name: "このPCのブラウザを登録する" })).toBeNull();
    expect(screen.queryByRole("region", { name: "中継" })).toBeNull();
    expect(screen.getByText(/PC の承認アプリの端末の画面でできます/)).toBeTruthy();
    expect(api.count("GET /relay")).toBe(0);
  });
});
