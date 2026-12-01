/**
 * ローカルAPI の道：会話（5.17、9.2、D-92〜D-95）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /conversations?limit=` | 会話の一覧（最後に発言が足された順） |
 * | `POST /conversations` | 会話を作る（direct：社員1人、room：部署の部屋） |
 * | `GET /conversations/directory` | 会話の相手の一覧（部署と AI の社員。5.8 の10、D-103） |
 * | `GET /conversations/{id}` | 会話と、参加する社員 |
 * | `GET /conversations/{id}/messages?after=&limit=` | 発言（古い順）とターン |
 * | `POST /conversations/{id}/messages` | 発言する（宛先ごとにターンを作る） |
 * | `POST /conversations/{id}/stop` | 終わっていないターンを止める |
 * | `POST /conversations/{id}/seen` | オーナーが見た最後の発言を進める（D-124） |
 * | `POST /conversations/delete` | 会話を消す（`{ ids }`。動いているターンは止めてから。D-165〜D-167） |
 * | `GET /conversations/{id}/events?after=` | Server-Sent Events（message・turn・text・tool・proposal・assignment） |
 *
 * どれも CLI の Bearer と PC のブラウザのセッションだけ（`requirePcOwner`）。中継（スマホ）から来たものは、
 * 道がないもの（404）とする（D-93）。
 */
import type {
  ConversationDirectoryResponse,
  ConversationEvent,
  CreateConversationResponse,
  DeleteConversationsResponse,
  GetConversationResponse,
  ListConversationMessagesResponse,
  ListConversationsResponse,
  PostConversationMessageResponse,
  SeenConversationResponse,
  StopConversationResponse,
} from "@aicoop/shared/api";
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Logger } from "pino";
import {
  ConversationError,
  type ConversationListener,
  type ConversationService,
} from "../../conversations/service.ts";
import { actorOf, requirePcOwner } from "../auth.ts";

export interface ConversationRoutesOptions {
  readonly conversations: ConversationService;
  readonly logger: Logger;
  /** 本文を JSON として読む（server.ts の readJson） */
  readonly readJson: (c: Context) => Promise<unknown>;
  /** SSE のコメントの行を送る間隔（ミリ秒、既定 15000。テストで短くする） */
  readonly pingMs?: number;
}

const ID = /^[a-z]_[0-9A-HJKMNP-TV-Z]{26}$/;

function intParam(value: string | undefined, name: string, max: number, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > max) {
    throw new ConversationError(400, "invalid_input", `${name} は1〜${max}の整数にしてください`);
  }
  return Number(value);
}

function afterParam(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (!ID.test(value) || !value.startsWith("m_")) {
    throw new ConversationError(400, "invalid_input", "after は発言の ID（m_...）にしてください");
  }
  return value;
}

export function registerConversationRoutes(api: Hono, options: ConversationRoutesOptions): void {
  const { conversations, logger, readJson } = options;
  const pingMs = options.pingMs ?? 15_000;

  api.use("/conversations", requirePcOwner);
  api.use("/conversations/*", requirePcOwner);

  api.get("/conversations", (c) => {
    const limit = intParam(c.req.query("limit"), "limit", 500, 100);
    const body: ListConversationsResponse = { conversations: conversations.list(limit) };
    return c.json(body);
  });

  api.post("/conversations", async (c) => {
    const req = await readJson(c);
    const body: CreateConversationResponse = {
      conversation: conversations.create(req as never),
    };
    return c.json(body, 201);
  });

  // `/conversations/:id` より先に置く（directory を会話の ID として読まない）
  api.get("/conversations/directory", (c) => {
    const body: ConversationDirectoryResponse = conversations.directory(new Date());
    return c.json(body);
  });

  api.get("/conversations/:id", (c) => {
    const body: GetConversationResponse = conversations.get(c.req.param("id"));
    return c.json(body);
  });

  api.get("/conversations/:id/messages", (c) => {
    const after = afterParam(c.req.query("after"));
    const body: ListConversationMessagesResponse = conversations.messages(c.req.param("id"), {
      ...(after !== undefined && { after }),
      limit: intParam(c.req.query("limit"), "limit", 500, 200),
    });
    return c.json(body);
  });

  api.post("/conversations/:id/messages", async (c) => {
    const req = await readJson(c);
    const body: PostConversationMessageResponse = conversations.post(
      c.req.param("id"),
      req as never,
      actorOf(c),
    );
    return c.json(body, 201);
  });

  api.post("/conversations/:id/stop", async (c) => {
    const raw = await c.req.text();
    let taskId: string | undefined;
    if (raw.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new ConversationError(400, "invalid_input", "本文を JSON として読めません");
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new ConversationError(
          400,
          "invalid_input",
          "本文は {} か { task_id } にしてください",
        );
      }
      const b = parsed as Record<string, unknown>;
      if (Object.keys(b).some((k) => k !== "task_id")) {
        throw new ConversationError(400, "invalid_input", "書けるのは task_id だけです");
      }
      if (b.task_id !== undefined) {
        if (typeof b.task_id !== "string") {
          throw new ConversationError(400, "invalid_input", "task_id はタスクの ID にしてください");
        }
        taskId = b.task_id;
      }
    }
    const body: StopConversationResponse = await conversations.stop(
      c.req.param("id"),
      taskId,
      actorOf(c),
    );
    return c.json(body);
  });

  // 5.17 の13・D-165〜D-167：会話を消す。スマホの会話を中継につないだあとも、中継からは 404 のまま
  // （`/conversations/*` の requirePcOwner をゆるめても、ここで弾く）
  api.post("/conversations/delete", requirePcOwner, async (c) => {
    const req = await readJson(c);
    const body: DeleteConversationsResponse = await conversations.deleteMany(
      req as never,
      actorOf(c),
    );
    return c.json(body);
  });

  // 5.17 の12・D-124：オーナーが見た最後の発言
  api.post("/conversations/:id/seen", async (c) => {
    const req = await readJson(c);
    const body: SeenConversationResponse = conversations.seen(c.req.param("id"), req as never);
    return c.json(body);
  });

  // 5.17 の4・D-93：Server-Sent Events
  api.get("/conversations/:id/events", (c) => {
    const id = c.req.param("id");
    const after = afterParam(c.req.query("after"));
    // 先に、つなぎの上限と会話があることを確かめる（だめなら JSON の失敗を返す）。
    // つないでから出た出来事は、送り終えるまでためておく
    const queue: ConversationEvent[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    const listener: ConversationListener = {
      event(event) {
        queue.push(event);
        wake?.();
      },
      close() {
        closed = true;
        wake?.();
      },
    };
    const unsubscribe = conversations.subscribe(id, listener);
    let replayed: ConversationEvent[];
    try {
      replayed =
        after === undefined
          ? []
          : conversations
              .messages(id, { after, limit: 500 })
              .messages.map((m) => ({ event: "message", data: m }) as const);
    } catch (error) {
      unsubscribe();
      throw error;
    }
    const sentMessages = new Set(
      replayed.flatMap((e) => (e.event === "message" ? [e.data.id] : [])),
    );

    return streamSSE(
      c,
      async (stream) => {
        stream.onAbort(() => {
          closed = true;
          wake?.();
        });
        const send = (event: ConversationEvent) =>
          stream.writeSSE({ event: event.event, data: JSON.stringify(event.data) });
        try {
          for (const event of replayed) await send(event);
          let lastPing = Date.now();
          while (!closed) {
            const event = queue.shift();
            if (event !== undefined) {
              // 読み直した発言と同じものは、2回送らない
              if (event.event === "message" && sentMessages.has(event.data.id)) continue;
              await send(event);
              continue;
            }
            const waitMs = Math.max(0, pingMs - (Date.now() - lastPing));
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, waitMs);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            wake = null;
            if (!closed && queue.length === 0 && Date.now() - lastPing >= pingMs) {
              await stream.write(": ping\n\n");
              lastPing = Date.now();
            }
          }
        } finally {
          unsubscribe();
        }
      },
      async (error) => {
        logger.warn({ err: error }, "会話の流れを送れませんでした");
        unsubscribe();
      },
    );
  });
}
