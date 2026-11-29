/**
 * テスト用：GitHub の Webhook の見本（本物の GitHub には送らない。5.5.2・D-40）。
 *
 * 本文は GitHub の形を必要なところだけ写したもの。署名は `X-Hub-Signature-256` と同じ作り方
 * （秘密で本文の HMAC-SHA256 を取り、`sha256=` + 16進の小文字）。
 */
import { createHmac, randomUUID } from "node:crypto";
import type { GithubWebhookRequest } from "../triggers/github.ts";

export const WEBHOOK_SECRET = "whsec-test-0123456789abcdef";

export function signBody(secret: string, body: Uint8Array): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface WebhookOptions {
  readonly secret?: string;
  readonly delivery?: string;
  /** 署名を差し替える（null なら付けない） */
  readonly signature?: string | null;
  /** そのまま足すヘッダー */
  readonly headers?: Readonly<Record<string, string | readonly string[]>>;
}

/** `X-GitHub-Event` と本文から、中継が渡す形（ヘッダーと本文そのまま）を作る */
export function webhook(
  event: string,
  payload: unknown,
  opts: WebhookOptions = {},
): GithubWebhookRequest {
  const rawBody = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
  const signature =
    opts.signature === undefined
      ? signBody(opts.secret ?? WEBHOOK_SECRET, rawBody)
      : opts.signature;
  return {
    headers: {
      "content-type": "application/json",
      "user-agent": "GitHub-Hookshot/test",
      "x-github-event": event,
      "x-github-delivery": opts.delivery ?? randomUUID(),
      ...(signature !== null && { "x-hub-signature-256": signature }),
      ...opts.headers,
    },
    rawBody,
  };
}

const repository = { full_name: "myorg/app", html_url: "https://github.com/myorg/app" };
const user = { login: "outsider", type: "User" };

export function issuePayload(
  action: "opened" | "labeled",
  more: {
    readonly number?: number;
    readonly title?: string;
    readonly body?: string | null;
    readonly labels?: readonly string[];
    readonly label?: string;
    readonly repo?: string;
    readonly senderType?: string;
  } = {},
): unknown {
  const number = more.number ?? 42;
  return {
    action,
    issue: {
      number,
      title: more.title ?? "ログインできない",
      body: more.body === undefined ? "手順を書きます" : more.body,
      html_url: `https://github.com/myorg/app/issues/${number}`,
      labels: (more.labels ?? []).map((name) => ({ name })),
      user,
    },
    ...(action === "labeled" && { label: { name: more.label ?? "aicoop" } }),
    repository: { ...repository, full_name: more.repo ?? repository.full_name },
    sender: { ...user, type: more.senderType ?? "User" },
  };
}

export function issueCommentPayload(body: string, labels: readonly string[] = []): unknown {
  return {
    action: "created",
    issue: {
      number: 7,
      title: "質問",
      body: "本文",
      labels: labels.map((name) => ({ name })),
      html_url: "https://github.com/myorg/app/issues/7",
    },
    comment: { body, user },
    repository,
    sender: user,
  };
}

export function pullRequestPayload(
  action: "opened" | "synchronize",
  more: {
    readonly base?: string;
    readonly head?: string;
    readonly labels?: readonly string[];
  } = {},
): unknown {
  return {
    action,
    number: 9,
    pull_request: {
      number: 9,
      title: "直しました",
      body: "説明",
      html_url: "https://github.com/myorg/app/pull/9",
      head: { ref: more.head ?? "feature/login" },
      base: { ref: more.base ?? "main" },
      labels: (more.labels ?? []).map((name) => ({ name })),
    },
    repository,
    sender: user,
  };
}

export function pushPayload(ref: string, message = "fix: ログイン"): unknown {
  return { ref, head_commit: { message }, repository, sender: user };
}
