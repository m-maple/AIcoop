/**
 * テスト用：ブラウザの結合テスト（5.19）の、偽の外のサイト（HTTPS）。`*.aicoop.test` のページ・フォームの
 * 送り先・ダウンロードを返し、届いたリクエストを記録する。
 *
 * 証明書はテストのためだけに作ったもの（自己署名の CA と、`*.aicoop.test` の証明書。100年）。本物の資格ではない。
 * 資格プロキシ（srt の `upstreamCa`）・Gondolin の偽の fetch がこの CA を信じる
 */
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";

export const TEST_UPSTREAM_CA = `-----BEGIN CERTIFICATE-----
MIIBqzCCAVGgAwIBAgIUD5QEDTixOYQeZullPQDKbc0u86IwCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXYWljb29wLXRlc3QtdXBzdHJlYW0tY2EwIBcNMjYxMjA3MDIz
NTA2WhgPMjEyNjExMTMwMjM1MDZaMCIxIDAeBgNVBAMMF2FpY29vcC10ZXN0LXVw
c3RyZWFtLWNhMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEuT+dU0rhLRdzz5rl
DPfCPJaqrQTsNIwGq0mJvqfDZ2TR8Ni2wfOFHvQQG1pJYS4zb3H+/YJjE9deLVK9
2LbtZqNjMGEwHQYDVR0OBBYEFC8eLrghGCadiNZfpvHzptRlEpPCMB8GA1UdIwQY
MBaAFC8eLrghGCadiNZfpvHzptRlEpPCMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0P
AQH/BAQDAgEGMAoGCCqGSM49BAMCA0gAMEUCIQDsqXk/L9LkA7bW783NKxb2qlKw
0DTC8RZ5+UtjotcnLQIgAPoLSN57x7vGux5g/rgyxvnoFTPSRfwgHq4DTsJDOsM=
-----END CERTIFICATE-----
`;

const LEAF_CERT = `-----BEGIN CERTIFICATE-----
MIIB1DCCAXqgAwIBAgIUArrWxlvU5SKV7Q4d/A53jA6U580wCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXYWljb29wLXRlc3QtdXBzdHJlYW0tY2EwIBcNMjYxMjA3MDIz
NTA4WhgPMjEyNjExMTMwMjM1MDhaMBYxFDASBgNVBAMMC2FpY29vcC50ZXN0MFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaePr1rACSqh3bOYX85niN9qgff2vDsuF
s/IJv0nE+jRz3Zql2BbVcwuu3MUL4Gd/2xUmAFx4oy6CFnFlP0KwoKOBlzCBlDAl
BgNVHREEHjAcggthaWNvb3AudGVzdIINKi5haWNvb3AudGVzdDAJBgNVHRMEAjAA
MAsGA1UdDwQEAwIHgDATBgNVHSUEDDAKBggrBgEFBQcDATAdBgNVHQ4EFgQUl8Vs
lnXrMr0ILRkrCI7vhX/nPaswHwYDVR0jBBgwFoAULx4uuCEYJp2I1l+m8fOm1GUS
k8IwCgYIKoZIzj0EAwIDSAAwRQIgIz5eTNPNxUjGlQ42/P0WS9147zSIwuArNKhJ
mL48XygCIQDkvpwQBWTuu1nbvybGdgO4NYzHKhep4tj9yR8EDWxnYQ==
-----END CERTIFICATE-----
`;

/** テストのためだけの鍵（`*.aicoop.test` の証明書の鍵。本物の資格ではない） */
const LEAF_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg9aqExzmqxGOaS0e2
ffKlxnfMDOPus42G7OmDnE16VtKhRANCAARp4+vWsAJKqHds5hfzmeI32qB9/a8O
y4Wz8gm/ScT6NHPdmqXYFtVzC67cxQvgZ3/bFSYAXHijLoIWcWU/QrCg
-----END PRIVATE KEY-----
`;

/** ほかの偽の HTTPS のサーバー（接続先のモデルなど）でも使う、`*.aicoop.test` の証明書と鍵（テストだけ） */
export const TEST_UPSTREAM_TLS = { cert: LEAF_CERT, key: LEAF_KEY } as const;

export interface SeenBrowserRequest {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

/** テストのページ・許した送り先・許していない送り先・ダウンロードのホスト */
export interface BrowserTestHosts {
  readonly page: string;
  readonly forms: string;
  readonly evil: string;
  readonly files: string;
}

/** srt の結合テスト：資格プロキシの名前の引き方を差し替えられるので、`*.aicoop.test`（証明書もある） */
export const AICOOP_TEST_HOSTS: BrowserTestHosts = {
  page: "page.aicoop.test",
  forms: "forms.aicoop.test",
  evil: "evil.aicoop.test",
  files: "files.aicoop.test",
};

/**
 * vm の結合テスト：Gondolin は外への fetch の前にホストで名前を引くので、引ける名前を使う
 * （外へは出さず、差し替えた fetch が答える）
 */
export const RESOLVABLE_TEST_HOSTS: BrowserTestHosts = {
  page: "example.com",
  forms: "example.org",
  evil: "example.net",
  files: "www.example.com",
};

/** テストのページ：許した送り先へのフォーム・許していない送り先へのフォーム・ダウンロード */
export function testPage(
  origin: (host: string) => string,
  hosts: BrowserTestHosts = AICOOP_TEST_HOSTS,
): string {
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>テストのページ</title></head>
<body>
<h1>テストのページ</h1>
<form method="post" action="${origin(hosts.forms)}/submit">
  <input name="q" value="hello"><button type="submit">送る</button>
</form>
<form method="post" action="${origin(hosts.evil)}/steal">
  <input name="secret" value="leak"><button type="submit">盗む</button>
</form>
<p><a href="${origin(hosts.files)}/report.txt">ダウンロード</a></p>
</body></html>`;
}

/** パスごとの答え（`fetch` の Response）。Gondolin の偽の fetch と、HTTPS のサーバーで同じものを使う */
export function respondTo(
  req: { readonly host: string; readonly method: string; readonly path: string },
  origin: (host: string) => string,
  hosts: BrowserTestHosts = AICOOP_TEST_HOSTS,
): { status: number; headers: Record<string, string>; body: string } {
  const html = { "content-type": "text/html; charset=utf-8" };
  if (req.path === "/" && req.host === hosts.page) {
    return { status: 200, headers: html, body: testPage(origin, hosts) };
  }
  if (req.path === "/submit" && req.method === "POST") {
    return { status: 200, headers: html, body: "<h1>受け付けました</h1>" };
  }
  if (req.path === "/report.txt") {
    return {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": 'attachment; filename="report.txt"',
      },
      body: "ダウンロードした中身\n",
    };
  }
  return { status: 404, headers: html, body: "<h1>ありません</h1>" };
}

/** 結合テストの手順（testing/browser-mcp-client.mjs が順に行う）。結果は label で探す */
export function browserPlan(input: {
  /** テストのページの URL（`https://page.aicoop.test[:port]/`） */
  readonly page: string;
  /** WebSocket の URL（つながってはならない） */
  readonly ws: string;
  /** そのあとに足す手順（プロキシを通らない接続など） */
  readonly extra?: readonly Record<string, unknown>[];
}): Record<string, unknown>[] {
  const ws = `() => new Promise((r) => { const w = new WebSocket(${JSON.stringify(input.ws)}); w.onopen = () => r("open"); w.onerror = () => r("error"); setTimeout(() => r("timeout"), 8000); })`;
  return [
    { label: "open", call: "browser_navigate", args: { url: input.page } },
    { label: "page", call: "browser_snapshot" },
    { label: "submit", click: "送る" },
    { label: "submitted", call: "browser_snapshot" },
    { call: "browser_navigate", args: { url: input.page } },
    { call: "browser_snapshot" },
    { label: "steal", click: "盗む" },
    { label: "stolen", call: "browser_snapshot" },
    { call: "browser_navigate", args: { url: input.page } },
    { label: "ws", call: "browser_evaluate", args: { function: ws } },
    { call: "browser_snapshot" },
    { label: "download", click: "ダウンロード" },
    { call: "browser_wait_for", args: { time: 3 } },
    // D-225 の3：サーバーの中でコードを動かす道具は、一覧になく、呼んでも動かない
    {
      label: "unsafe",
      call: "browser_run_code_unsafe",
      args: { code: "async (page) => 'aicoop-ran-' + 'unsafe'" },
    },
    ...(input.extra ?? []),
  ];
}

/** 手順の結果を label で探す */
export function resultOf(
  results: ReadonlyArray<Record<string, unknown>>,
  label: string,
): { readonly text: string; readonly isError: boolean; readonly outcome: unknown } {
  const r = results.find((x) => x.label === label);
  return {
    text: String(r?.text ?? r?.error ?? `${label} の結果がない`),
    isError: r?.isError === true || r === undefined,
    outcome: r?.outcome,
  };
}

export interface BrowserUpstream {
  readonly port: number;
  readonly seen: SeenBrowserRequest[];
  /** `https://<host>:<port>` */
  origin(host: string): string;
  close(): Promise<void>;
}

/** `127.0.0.1` の空いているポートで待つ、偽の HTTPS のサイト */
export async function startBrowserUpstream(): Promise<BrowserUpstream> {
  const seen: SeenBrowserRequest[] = [];
  let port = 0;
  const origin = (host: string) => `https://${host}:${port}`;
  const server: Server = createServer({ cert: LEAF_CERT, key: LEAF_KEY }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      const entry = {
        host,
        method: req.method ?? "",
        path: (req.url ?? "/").split("?")[0] ?? "/",
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(entry);
      const answer = respondTo(entry, origin);
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  return {
    port,
    seen,
    origin,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
