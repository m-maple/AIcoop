import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import {
  broadGhScopes,
  createGhCli,
  type GhRun,
  type GhRunResult,
  parseGhStatusJson,
  parseGhStatusText,
} from "./gh-cli.ts";

const REAL = "gho_REALTOKEN0123456789abcdef";

function fakeRun(answer: (args: readonly string[]) => GhRunResult): {
  run: GhRun;
  calls: (readonly string[])[];
} {
  const calls: (readonly string[])[] = [];
  return {
    calls,
    run: async (args) => {
      calls.push(args);
      return answer(args);
    },
  };
}

const ok = (stdout: string, stderr = ""): GhRunResult => ({
  kind: "exited",
  code: 0,
  stdout,
  stderr,
});

describe("gh のトークン（5.2.8 の4、D-81）", () => {
  it("D-81：gh auth token --hostname github.com を動かし、前後の空白を除いた値を返す", async () => {
    const { run, calls } = fakeRun(() => ok(`${REAL}\n`));
    const gh = createGhCli({ run });
    expect(await gh.token("github.com")).toEqual({ ok: true, token: REAL });
    expect(calls).toEqual([["auth", "token", "--hostname", "github.com"]]);
  });

  it("D-81：毎回 gh に聞く（とっておかない。ログアウトがすぐ効く）", async () => {
    let n = 0;
    const { run } = fakeRun(() =>
      n++ === 0 ? ok(REAL) : { kind: "exited", code: 1, stdout: "", stderr: "no token" },
    );
    const gh = createGhCli({ run });
    expect((await gh.token("github.com")).ok).toBe(true);
    expect(await gh.token("github.com")).toEqual({ ok: false, reason: "not_logged_in" });
  });

  it.each<[string, GhRunResult, string]>([
    ["gh がない", { kind: "not_found" }, "not_installed"],
    ["時間切れ", { kind: "timeout" }, "timeout"],
    [
      "ログインしていない（終了コード 1）",
      { kind: "exited", code: 1, stdout: "", stderr: `x ${REAL}` },
      "not_logged_in",
    ],
    ["ほかの失敗（終了コード 4）", { kind: "exited", code: 4, stdout: REAL, stderr: "" }, "failed"],
    ["空の出力", ok("\n"), "bad_output"],
    ["空白を含む出力", ok(`${REAL} ${REAL}`), "bad_output"],
    ["複数行の出力", ok(`${REAL}\n${REAL}\n`), "bad_output"],
    ["制御文字を含む出力", ok(`${REAL}\u001b[0m`), "bad_output"],
    ["短すぎる出力", ok("abc"), "bad_output"],
  ])(
    "拒否側：%s ならトークンを返さず、理由だけを返す（出力は含めない）",
    async (_name, result, reason) => {
      const { run } = fakeRun(() => result);
      const got = await createGhCli({ run }).token("github.com");
      expect(got).toEqual({ ok: false, reason });
      expect(JSON.stringify(got)).not.toContain("REALTOKEN");
    },
  );

  it("拒否側：ホスト名に見えないもの（引数に紛れる - など）は、gh を動かさずに断る", async () => {
    const { run, calls } = fakeRun(() => ok(REAL));
    const gh = createGhCli({ run });
    for (const host of ["--help", "github.com --x", "", "a/b", "github.com\n"]) {
      expect((await gh.token(host)).ok, host).toBe(false);
    }
    expect(calls).toEqual([]);
  });
});

describe("gh のログインの状態（5.14 の3の3、D-83）", () => {
  const SUCCESS_JSON = JSON.stringify({
    hosts: {
      "github.com": [
        {
          state: "success",
          active: true,
          host: "github.com",
          login: "octocat",
          tokenSource: "keyring",
          scopes: "'gist', 'read:org', 'repo', 'workflow'",
          token: REAL,
          gitProtocol: "https",
        },
        {
          state: "success",
          active: false,
          host: "github.com",
          login: "other",
          scopes: "'delete_repo'",
        },
      ],
    },
  });

  it("D-83：--json の出力から、使っているアカウントの名前とスコープだけを読む（トークンの欄は読まない）", () => {
    const status = parseGhStatusJson(SUCCESS_JSON, "github.com");
    expect(status).toEqual({
      loggedIn: true,
      login: "octocat",
      scopes: ["gist", "read:org", "repo", "workflow"],
    });
    expect(JSON.stringify(status)).not.toContain("REALTOKEN");
  });

  it("D-83：ログインしていない・失敗しているアカウントは、ログインしていないとする", () => {
    expect(parseGhStatusJson(JSON.stringify({ hosts: {} }), "github.com")).toEqual({
      loggedIn: false,
      login: null,
      scopes: null,
    });
    const failed = JSON.stringify({
      hosts: { "github.com": [{ state: "error", active: true, login: "", error: REAL }] },
    });
    expect(parseGhStatusJson(failed, "github.com")).toEqual({
      loggedIn: false,
      login: null,
      scopes: null,
    });
  });

  it("D-83：スコープの欄がない（fine-grained のトークンなど）なら、スコープは null", () => {
    const fine = JSON.stringify({
      hosts: { "github.com": [{ state: "success", active: true, login: "octocat" }] },
    });
    expect(parseGhStatusJson(fine, "github.com")).toEqual({
      loggedIn: true,
      login: "octocat",
      scopes: null,
    });
  });

  it("拒否側：JSON でない・形の違う出力は null（文字の出力を読む方へ回す）", () => {
    expect(parseGhStatusJson("unknown flag: --json", "github.com")).toBeNull();
    expect(parseGhStatusJson(JSON.stringify([1]), "github.com")).toBeNull();
  });

  it("D-83：古い gh の文字の出力から、アカウントの名前とスコープを読む", () => {
    const text = [
      "github.com",
      "  ✓ Logged in to github.com account octocat (/home/u/.config/gh/hosts.yml)",
      "  - Active account: true",
      "  - Git operations protocol: https",
      "  - Token: gho_************************************",
      "  - Token scopes: 'gist', 'read:org', 'repo'",
    ].join("\n");
    expect(parseGhStatusText(text)).toEqual({
      loggedIn: true,
      login: "octocat",
      scopes: ["gist", "read:org", "repo"],
    });
    const older =
      "github.com\n  ✓ Logged in to github.com as octocat (oauth_token)\n  ✓ Token scopes: repo, read:org\n";
    expect(parseGhStatusText(older)).toEqual({
      loggedIn: true,
      login: "octocat",
      scopes: ["repo", "read:org"],
    });
  });

  it("拒否側：文字の出力に失敗の印があれば、ログインしていないとする", () => {
    expect(
      parseGhStatusText("You are not logged into any GitHub hosts. To log in, run: gh auth login"),
    ).toEqual({
      loggedIn: false,
      login: null,
      scopes: null,
    });
    expect(
      parseGhStatusText(
        "github.com\n  X Failed to log in to github.com account octocat (keyring)\n  - The token is invalid.",
      ),
    ).toEqual({ loggedIn: false, login: null, scopes: null });
  });

  it("D-83：status は --json を先に試し、読めなければ文字の出力を読む。gh がなければ installed: false", async () => {
    const { run, calls } = fakeRun((args) =>
      args.includes("--json")
        ? { kind: "exited", code: 1, stdout: "", stderr: "unknown flag: --json" }
        : {
            kind: "exited",
            code: 0,
            stdout: "",
            stderr: "  ✓ Logged in to github.com as octocat (x)\n  ✓ Token scopes: repo\n",
          },
    );
    expect(await createGhCli({ run }).status("github.com")).toEqual({
      installed: true,
      loggedIn: true,
      login: "octocat",
      scopes: ["repo"],
    });
    expect(calls[0]).toEqual(["auth", "status", "--hostname", "github.com", "--json", "hosts"]);
    const none = fakeRun(() => ({ kind: "not_found" }));
    expect(await createGhCli({ run: none.run }).status("github.com")).toEqual({
      installed: false,
      loggedIn: false,
      login: null,
      scopes: null,
    });
  });

  it("D-83：広すぎるスコープ（delete_repo・admin:*・site_admin・write:org・user・delete:packages）を取り出す。workflow は別", () => {
    expect(
      broadGhScopes([
        "repo",
        "gist",
        "read:org",
        "workflow",
        "delete_repo",
        "admin:org",
        "admin:public_key",
        "user",
        "user:email",
        "write:org",
        "site_admin",
        "delete:packages",
      ]),
    ).toEqual({
      dangerous: [
        "delete_repo",
        "admin:org",
        "admin:public_key",
        "user",
        "write:org",
        "site_admin",
        "delete:packages",
      ],
      workflow: true,
    });
    expect(broadGhScopes(["repo", "read:org", "gist"])).toEqual({ dangerous: [], workflow: false });
  });
});

describe("gh を本当に子のプロセスで動かす（シェルを通さない。D-81）", () => {
  let tmp: TempDir;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  /** 偽の gh（node のスクリプト）。受けた引数と環境変数の一部を標準エラーに返す */
  function fakeGh(body: string): { command: string; prefixArgs: string[] } {
    const script = join(tmp.path, "fake-gh.mjs");
    writeFileSync(script, body);
    return { command: process.execPath, prefixArgs: [script] };
  }

  it("D-81：引数はシェルを通さずそのまま渡り、GH_PROMPT_DISABLED などが付く", async () => {
    const gh = fakeGh(
      `const a = process.argv.slice(2);
       if (a.join(" ") === "auth token --hostname github.com" && process.env.GH_PROMPT_DISABLED === "1" && process.env.GH_NO_UPDATE_NOTIFIER === "1") {
         process.stdout.write("${REAL}\\n");
       } else { process.exit(9); }`,
    );
    expect(await createGhCli(gh).token("github.com")).toEqual({ ok: true, token: REAL });
  });

  it("拒否側：答えない gh は時間で打ち切る", async () => {
    const gh = fakeGh("setTimeout(() => {}, 60_000);");
    const started = Date.now();
    expect(await createGhCli({ ...gh, timeoutMs: 300 }).token("github.com")).toEqual({
      ok: false,
      reason: "timeout",
    });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("拒否側：見つからないコマンドは not_installed", async () => {
    expect(
      await createGhCli({ command: join(tmp.path, "no-such-gh") }).token("github.com"),
    ).toEqual({ ok: false, reason: "not_installed" });
  });
});
