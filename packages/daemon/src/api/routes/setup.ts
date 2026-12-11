/**
 * ローカルAPI の道：準備の画面（9.2、5.14 の3）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /setup` | 準備の確認を、4つの段階（会社の名前 → Claude → GitHub → イメージ）に分けたもの |
 * | `POST /setup/company` | `{name}`：aicoop.yaml の company.name を書き換える設定の変更（署名を待つ） |
 * | `POST /setup/github/repositories` | `{repositories}`：groups.yaml の your-org を書き換える設定の変更（署名を待つ） |
 * | `POST /setup/claude/login-terminal` | WSL2 なら、Windows の側にターミナルの窓を開き、`aicoop login --pause` を動かす（D-105） |
 * | `POST /setup/github/login-terminal` | 同じく `aicoop login --github --pause`（D-106） |
 * | `POST /images/build` / `GET /images/build` | 箱のイメージを作る（同時に1つ。`{group?, claude_version?}`。D-150）・進み具合 |
 * | `POST /images/auto/retry` | 自動で作れなかったイメージの失敗の数を消し、すぐ作り始める（本文は空か `{}`。D-349 の3） |
 *
 * どれも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、P3 の中継から来たものは 404）。
 * GitHub の資格は、資格の画面と同じ `POST /secrets/changes` で登録する。
 * Claude へのログインは、オーナーがホストで公式の Claude Code に自分でログインする（D-77）。ログインの窓を開く道
 * （D-105・D-106）は窓を開くだけで、窓の画面・入力・トークン・URL・コードを受け取らない。ログインしたかは
 * `GET /setup` が確かめ直す。
 */
import type { ApiError } from "@aicoop/shared/api";
import { type Context, Hono } from "hono";
import type { Logger } from "pino";
import type { LoginTarget } from "../../setup/login-terminal.ts";
import type { Setup } from "../../setup/service.ts";
import { requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface SetupRoutesOptions {
  readonly setup: Setup;
  readonly logger: Logger;
}

export function setupRoutes(options: SetupRoutesOptions): Hono {
  const { setup } = options;
  const app = new Hono();
  app.use("/setup", requireLocalSession);
  app.use("/setup/*", requireLocalSession);
  app.use("/images/*", requireLocalSession);

  app.get("/setup", async (c) => c.json(await setup.status()));
  app.post("/setup/company", async (c) => c.json(setup.proposeCompanyName(await jsonBody(c)), 201));
  app.post("/setup/github/repositories", async (c) =>
    c.json(setup.proposeRepositories(await jsonBody(c)), 201),
  );

  const loginTerminal = (target: LoginTarget) => async (c: Context) => {
    if (!(await emptyBody(c))) {
      const body: ApiError = { error: "invalid_input", message: "本文は {} にしてください" };
      return c.json(body, 400);
    }
    const res = setup.openLoginTerminal(target);
    // 窓を開いたことだけを書く（監査ログには書かない。設定・資格を変えないので。D-105 の6）
    if (res.opened) options.logger.info({ target }, "ログインの窓を開きました（D-105）");
    return c.json(res);
  };
  app.post("/setup/claude/login-terminal", loginTerminal("claude"));
  app.post("/setup/github/login-terminal", loginTerminal("github"));

  // D-150：本文は空・{}・{ group?, claude_version? }
  app.post("/images/build", async (c) => {
    const raw = await c.req.text();
    const body = raw.trim() === "" ? undefined : await jsonBody(c);
    return c.json(setup.images.start(body), 202);
  });
  app.get("/images/build", (c) => c.json({ build: setup.images.current() }));
  // D-349 の3：設定・権限を変えないので署名は要らない（POST /images/build と同じ）
  app.post("/images/auto/retry", async (c) => {
    if (!(await emptyBody(c))) {
      const body: ApiError = { error: "invalid_input", message: "本文は {} にしてください" };
      return c.json(body, 400);
    }
    const view = setup.retryAutoImages();
    options.logger.info("自動で作れなかった箱のイメージを、もう一度作ります（D-349）");
    return c.json(view, 202);
  });

  return withErrors(app, options.logger);
}

/** 本文は {} か空（D-105 の1）。オーナーの入力を受けない */
async function emptyBody(c: Context): Promise<boolean> {
  const raw = await c.req.text();
  if (raw.trim() === "") return true;
  try {
    const body: unknown = JSON.parse(raw);
    return (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      Object.keys(body).length === 0
    );
  } catch {
    return false;
  }
}
