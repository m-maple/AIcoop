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
 * | `GET /conversations/{id}/updates?cursor=&wait=` | 出来事の取りに行き（スマホの中継用。D-158） |
 *
 * CLI の Bearer と PC のブラウザのセッションからは、すべてを受ける。中継（スマホ）からは、一覧・詳細・発言の一覧・
 * 発言・止める・既読・取りに行きだけを受け、会話を作る・相手の一覧・SSE・会話を消すは、道がないもの（404。
 * `requirePcOwner`）とする（D-157）。中継には組織の提案の姿を返さない（D-159）。スマホからの発言と取りに行きには
 * 上限がある（D-160）。
 */
import {
  CONVERSATION_LIMITS,
  type ConversationDirectoryResponse,
  type ConversationEvent,
  type ConversationUpdatesResponse,
  type CreateConversationResponse,
  type DeleteConversationsResponse,
  type GetConversationResponse,
  type ListConversationMessagesResponse,
  type ListConversationsResponse,
  type PostConversationMessageResponse,
  type SeenConversationResponse,
  type StopConversationResponse,
} from "@aicoop/shared/api";
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Logger } from "pino";
import { createRelayChatLimits } from "../../conversations/rate-limit.ts";
import {
  ConversationError,
  type ConversationListener,
  type ConversationService,
} from "../../conversations/service.ts";
import { createUpdatesHub } from "../../conversations/updates.ts";
import { actorOf, callerOf, requirePcOwner } from "../auth.ts";

export interface ConversationRoutesOptions {
  readonly conversations: ConversationService;
  readonly logger: Logger;
  /** 本文を JSON として読む（server.ts の readJson） */
  readonly readJson: (c: Context) => Promise<unknown>;
  /** SSE のコメントの行を送る間隔（ミリ秒、既定 15000。テストで短くする） */
  readonly pingMs?: number;
  /** 時計（スマホからの発言の上限。D-160） */
  readonly now?: () => Date;
}

/** 中継から来た要求なら、その端末（D-157） */
function relayDevice(c: Context): string | null {
  const caller = callerOf(c);
  return caller?.kind === "relay" ? caller.deviceId : null;
}

/** 中継には、組織の提案の姿を渡さない（D-159、T-16） */
const notProposal = (e: ConversationEvent) => e.event !== "proposal";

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
  const now = options.now ?? (() => new Date());
  const updates = createUpdatesHub({ conversations });
  const limits = createRelayChatLimits({ now: () => now().getTime() });

  api.get("/conversations", (c) => {
    const limit = intParam(c.req.query("limit"), "limit", 500, 100);
    const body: ListConversationsResponse = { conversations: conversations.list(limit) };
    return c.json(body);
  });

  // D-157：会話を作るのは PC だけ（中継は 404）
  api.post("/conversations", requirePcOwner, async (c) => {
    const req = await readJson(c);
    const body: CreateConversationResponse = {
      conversation: conversations.create(req as never),
    };
    return c.json(body, 201);
  });

  // `/conversations/:id` より先に置く（directory を会話の ID として読まない）
  // D-157：相手の一覧（社員ごとの有効な許可の要約を含む）は PC だけ（中継は 404）
  api.get("/conversations/directory", requirePcOwner, (c) => {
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
    // D-159：中継には組織の提案の姿を返さない（発言の proposal_id は残す）
    return c.json(relayDevice(c) !== null ? { ...body, proposals: [] } : body);
  });

  api.post("/conversations/:id/messages", async (c) => {
    const req = await readJson(c);
    // D-160：スマホからの発言は、端末ごとに10分で20回まで（受け付けたものだけ数える）
    const device = relayDevice(c);
    if (device !== null && !limits.canPost(device)) {
      throw new ConversationError(
        429,
        "rate_limited",
        "スマホからの発言が多すぎます。少し待ってから送ってください",
      );
    }
    const body: PostConversationMessageResponse = conversations.post(
      c.req.param("id"),
      req as never,
      actorOf(c),
    );
    if (device !== null) limits.posted(device);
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

  // 5.17 の7の1・D-158：出来事の取りに行き（スマホの中継用。PC・CLI からも呼べる）
  api.get("/conversations/:id/updates", async (c) => {
    const cursor = c.req.query("cursor");
    const waitRaw = c.req.query("wait");
    let wait: number = CONVERSATION_LIMITS.updatesWaitSeconds;
    if (waitRaw !== undefined && waitRaw !== "") {
      if (!/^\d{1,2}$/.test(waitRaw) || Number(waitRaw) > CONVERSATION_LIMITS.updatesWaitSeconds) {
        throw new ConversationError(
          400,
          "invalid_input",
          `wait は0〜${CONVERSATION_LIMITS.updatesWaitSeconds}の整数（秒）にしてください`,
        );
      }
      wait = Number(waitRaw);
    }
    const device = relayDevice(c);
    if (device !== null && !limits.beginPoll(device)) {
      throw new ConversationError(
        409,
        "invalid_state",
        `取りに行きが多すぎます（1つの端末で同時に ${CONVERSATION_LIMITS.relayUpdatesPerDevice} 本まで）。ほかの画面を閉じてください`,
      );
    }
    try {
      const body: ConversationUpdatesResponse = await updates.poll(c.req.param("id"), {
        cursor: cursor === "" ? undefined : cursor,
        waitMs: wait * 1000,
        signal: c.req.raw.signal,
        ...(device !== null && { include: notProposal }),
      });
      return c.json(body);
    } finally {
      if (device !== null) limits.endPoll(device);
    }
  });

  // 5.17 の4・D-93：Server-Sent Events（中継からは 404。D-157）
  api.get("/conversations/:id/events", requirePcOwner, (c) => {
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
