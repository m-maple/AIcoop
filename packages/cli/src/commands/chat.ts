/**
 * `aicoop chat`（9.1、5.17、D-94）：オーナーが CEO・社員・部署と話す。
 *
 * - `aicoop chat`：会話の一覧
 * - `aicoop chat <社員ID|#部署ID>`：その相手のいちばん新しい会話の、最近の発言
 * - `aicoop chat <社員ID|#部署ID> "<発言>" [--new]`：その相手のいちばん新しい会話（なければ作る。`--new` なら
 *   新しく作る）に発言し、返事を SSE（`GET /conversations/{id}/events`）で流して出す。ターンが終わったら終わる。
 *   Ctrl+C で、そのターンを止める（`POST /conversations/{id}/stop`）
 *
 * 社員の返事・道具の要約は、箱の中の AI が書いた文なので、端末の制御文字を無害化してから出す。
 */
import {
  CONVERSATION_LIMITS,
  type ConversationMessageView,
  type ConversationTurnView,
  type ConversationView,
  type CreateConversationResponse,
  type GetConversationResponse,
  type ListConversationMessagesResponse,
  type ListConversationsResponse,
  type PostConversationMessageResponse,
} from "@aicoop/daemon";
import { ApiRequestError, apiFailure, DaemonClient } from "../api/client.ts";
import type { CommandInput } from "../command.ts";
import type { CliContext } from "../context.ts";
import { CliError, UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { requireInitialized } from "../home.ts";
import type { Printer } from "../ui/printer.ts";
import { cleanBlock, cleanLine } from "../ui/text.ts";

const MEMBER_OR_GROUP = /^[a-z0-9-]{1,40}$/;
/** ターンが待つのをやめる状態（終わり・利用枠待ち・道具待ち） */
const SETTLED = new Set([
  "done",
  "done_without_report",
  "failed",
  "timeout",
  "cancelled",
  "waiting_limit",
  "blocked_host_tool",
]);

type Target =
  | { readonly kind: "direct"; readonly member: string }
  | { readonly kind: "room"; readonly group: string };

function parseTarget(raw: string): Target {
  const room = raw.startsWith("#");
  const id = room ? raw.slice(1) : raw;
  if (!MEMBER_OR_GROUP.test(id)) {
    throw new UsageError(`話す相手「${cleanLine(raw)}」の形が違います`, [
      "社員と話すときは社員 ID（例：ceo・dev-implementer）、部署の部屋は # を付けた部署 ID（例：#dev）を書きます",
    ]);
  }
  return room ? { kind: "room", group: id } : { kind: "direct", member: id };
}

function sameTarget(c: ConversationView, target: Target): boolean {
  return target.kind === "direct"
    ? c.kind === "direct" && c.member_id === target.member
    : c.kind === "room" && c.group_id === target.group;
}

function targetLabel(c: ConversationView): string {
  return c.kind === "room" ? `#${c.group_id ?? ""}` : (c.member_id ?? "");
}

export async function run(input: CommandInput): Promise<number> {
  const { home, values, positionals, out, err, ctx } = input;
  const rawTarget = positionals[0];
  const message = positionals[1];
  const target = rawTarget === undefined ? undefined : parseTarget(rawTarget);
  if (message !== undefined) {
    if (message.trim() === "")
      throw new UsageError("発言が空です", ['aicoop chat ceo "こんにちは" の形で書きます']);
    if ([...message].length > CONVERSATION_LIMITS.ownerMessageChars) {
      throw new UsageError(`発言は ${CONVERSATION_LIMITS.ownerMessageChars} 文字までです`, [
        "長い話は、いくつかの発言に分けてください",
      ]);
    }
  }
  if (values.new === true && message === undefined) {
    throw new UsageError("--new は、発言と一緒に使います", [
      'aicoop chat ceo "はじめまして" --new',
    ]);
  }
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);
  try {
    if (target === undefined) return await listConversations(client, input);
    const conversation = values.new === true ? undefined : await latestConversation(client, target);
    if (message === undefined) {
      if (conversation === undefined) {
        out.line(`${describeTarget(target)}との会話は、まだありません。`);
        out.line(`  ${out.style.cyan(`aicoop chat ${rawTarget} "<発言>"`)}  話しかける`);
        return EXIT.ok;
      }
      return await showRecent(client, conversation, input);
    }
    const chosen = conversation ?? (await createConversation(client, target));
    return await talk(client, chosen, message, { out, err, ctx, json: values.json === true });
  } catch (e) {
    if (e instanceof ApiRequestError && e.body !== null) {
      const code = e.body.error;
      if (code === "unknown_member" || code === "invalid_input") {
        throw new CliError(EXIT.failure, e.body.message, [
          "aicoop status で社員と部署を確かめてください",
        ]);
      }
      if (code === "invalid_state") throw new CliError(EXIT.failure, e.body.message);
    }
    throw apiFailure(e, home);
  }
}

function describeTarget(target: Target): string {
  return target.kind === "room" ? `部署「${target.group}」の部屋` : `「${target.member}」`;
}

async function listConversations(client: DaemonClient, input: CommandInput): Promise<number> {
  const { out, values } = input;
  const res = await client.get<ListConversationsResponse>("/conversations?limit=100");
  if (values.json === true) {
    out.line(JSON.stringify(res.conversations, null, 2));
    return EXIT.ok;
  }
  if (res.conversations.length === 0) {
    out.lines([
      "会話は、まだありません。",
      `  ${out.style.cyan('aicoop chat ceo "一緒に会社を作ろう"')}  CEO に話しかける`,
      `  ${out.style.cyan('aicoop chat "#dev" "@dev-reviewer 見て"')}  部署の部屋で社員を呼ぶ`,
    ]);
    return EXIT.ok;
  }
  for (const c of res.conversations) {
    const active = c.active_turns > 0 ? out.style.yellow(`  返事待ち ${c.active_turns}`) : "";
    out.line(
      `${out.style.bold(cleanLine(targetLabel(c)))}  ${cleanLine(c.title)}  ${out.style.dim(c.last_message_at)}${active}`,
    );
  }
  return EXIT.ok;
}

async function latestConversation(
  client: DaemonClient,
  target: Target,
): Promise<ConversationView | undefined> {
  const res = await client.get<ListConversationsResponse>("/conversations?limit=500");
  return res.conversations.find((c) => sameTarget(c, target));
}

async function createConversation(client: DaemonClient, target: Target): Promise<ConversationView> {
  const body =
    target.kind === "direct"
      ? { kind: "direct", member: target.member }
      : { kind: "room", group: target.group };
  return (await client.post<CreateConversationResponse>("/conversations", body)).conversation;
}

async function names(client: DaemonClient, id: string): Promise<Map<string, string>> {
  const detail = await client.get<GetConversationResponse>(`/conversations/${id}`);
  return new Map(detail.participants.map((p) => [p.member_id, p.name]));
}

function printMessage(out: Printer, m: ConversationMessageView, who: Map<string, string>): void {
  const style = out.style;
  const name = (id: string | null) => cleanLine(id === null ? "" : (who.get(id) ?? id));
  const body = cleanBlock(m.body);
  if (m.author === "owner") {
    out.line(
      `${style.bold("あなた")}${m.to === null ? "" : style.dim(`（→ ${m.to.map((id) => name(id)).join("・")}）`)}`,
    );
  } else if (m.author === "member") {
    out.line(style.bold(style.green(name(m.member_id))));
  } else {
    out.line(style.dim(`（${name(m.member_id)}）`));
  }
  for (const line of body.split("\n"))
    out.line(`  ${m.author === "system" ? style.dim(line) : line}`);
}

async function showRecent(
  client: DaemonClient,
  conversation: ConversationView,
  input: CommandInput,
): Promise<number> {
  const { out, values } = input;
  const res = await client.get<ListConversationMessagesResponse>(
    `/conversations/${conversation.id}/messages?limit=500`,
  );
  if (values.json === true) {
    out.line(JSON.stringify(res, null, 2));
    return EXIT.ok;
  }
  const who = await names(client, conversation.id);
  out.line(out.style.dim(`${cleanLine(conversation.title)}（${conversation.id}）`));
  for (const m of res.messages.slice(-20)) printMessage(out, m, who);
  return EXIT.ok;
}

interface TalkOptions {
  readonly out: Printer;
  readonly err: Printer;
  readonly ctx: CliContext;
  readonly json: boolean;
}

async function talk(
  client: DaemonClient,
  conversation: ConversationView,
  text: string,
  options: TalkOptions,
): Promise<number> {
  const { out, err, ctx } = options;
  const style = out.style;
  const who = await names(client, conversation.id);
  const name = (id: string) => cleanLine(who.get(id) ?? id);
  // 先につないでから発言する（返事の流れを取りこぼさない）
  const abort = new AbortController();
  const events = await client.stream(`/conversations/${conversation.id}/events`, abort.signal);
  let interrupted = false;
  const offInterrupt = ctx.deps.onInterrupt(() => {
    interrupted = true;
    abort.abort();
  });
  try {
    let posted: PostConversationMessageResponse;
    try {
      posted = await client.post<PostConversationMessageResponse>(
        `/conversations/${conversation.id}/messages`,
        { text },
      );
    } catch (e) {
      abort.abort();
      throw e;
    }
    const ours = new Set(posted.turns.map((t) => t.task_id));
    const pending = new Set(ours);
    if (!options.json) {
      err.line(
        style.dim(
          `${cleanLine(conversation.title)}（${conversation.id}）→ ${posted.turns.map((t) => name(t.member_id)).join("・")}`,
        ),
      );
    }
    const replies: ConversationMessageView[] = [];
    try {
      for await (const raw of events) {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(raw.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        // この発言のターンのものだけ（ほかの画面・CLI からの発言の流れは出さない）
        const taskId = typeof data.task_id === "string" ? data.task_id : "";
        if (!ours.has(taskId)) continue;
        if (raw.event === "text" && !options.json) {
          err.line(style.dim(`  ${name(String(data.member_id))}：${cleanLine(String(data.text))}`));
        } else if (raw.event === "tool" && !options.json) {
          const summary = typeof data.summary === "string" ? ` ${cleanLine(data.summary)}` : "";
          err.line(style.dim(`  ⚙ ${cleanLine(String(data.name))}${summary}`));
        } else if (raw.event === "message") {
          const m = data as unknown as ConversationMessageView;
          replies.push(m);
          if (!options.json) printMessage(out, m, who);
        } else if (raw.event === "turn") {
          const turn = data as unknown as ConversationTurnView;
          if (SETTLED.has(turn.status)) pending.delete(turn.task_id);
        }
        if (pending.size === 0) break;
      }
    } catch (e) {
      if (!interrupted) throw e;
    }
    if (interrupted) {
      const stopped = await client.post<{ cancelled: string[] }>(
        `/conversations/${conversation.id}/stop`,
        {},
      );
      err.line(
        stopped.cancelled.length > 0
          ? `止めました（${stopped.cancelled.length} 件）`
          : "止めるターンは、もうありませんでした",
      );
      return EXIT.interrupted;
    }
    if (pending.size > 0) {
      throw new CliError(
        EXIT.failure,
        "返事を待っているあいだに、制御サーバーとのつながりが切れました",
        [
          `aicoop chat ${conversation.kind === "room" ? `"#${conversation.group_id ?? ""}"` : (conversation.member_id ?? "")} で、あとから返事を読めます`,
        ],
      );
    }
    if (options.json)
      out.line(JSON.stringify({ message: posted.message, turns: posted.turns, replies }, null, 2));
    return EXIT.ok;
  } finally {
    offInterrupt();
    abort.abort();
  }
}
