/**
 * `aicoop chat`（9.1、5.17、D-94・D-256〜D-258）：オーナーが CEO・社員・部署と話す。
 *
 * - `aicoop chat`：会話の一覧
 * - `aicoop chat <社員ID|#部署ID|会話ID>`：その相手のいちばん新しい会話（会話 ID ならその会話）の、最近の発言
 * - `aicoop chat <社員ID|#部署ID> "<発言>" [--new]`：その相手のいちばん新しい会話（なければ作る。`--new` なら
 *   新しく作る）に発言し、返事を SSE（`GET /conversations/{id}/events`）で流して出す。ターンが終わったら終わる。
 *   Ctrl+C で、そのターンを止める（`POST /conversations/{id}/stop`）
 * - `aicoop chat <会話ID> "<発言>"`：会話 ID で選んだ会話に発言する（D-256 の2）
 * - `aicoop chat <社員ID> --sessions`：社員のセッション（1対1の会話と仕事のセッション）の一覧（D-256 の1）
 * - `aicoop chat <社員ID> --fork <スレッド> "<発言>"`：仕事のセッションから分けた会話で話す（D-256 の3）
 *
 * 会話を作るときは、最初の発言と1回で送り（発言が断られたら会話は残らない）、発言のあとから流れにつなぐ（D-257）。
 * 社員の返事・道具の要約・題・スレッド・理由は、箱の中の AI や外から来た文章が入りうるので、端末の制御文字を
 * 無害化してから出す（D-258 の2）。
 */
import {
  CONVERSATION_LIMITS,
  type ConversationMessageView,
  type ConversationTurnView,
  type ConversationView,
  type CreateConversationResponse,
  type DeleteConversationsResponse,
  type GetConversationResponse,
  type ListConversationMessagesResponse,
  type ListConversationsResponse,
  type ListWorkSessionsResponse,
  newChatTitle,
  type PostConversationMessageResponse,
  type WorkSessionView,
} from "@aicoop/daemon";
import { ApiRequestError, apiFailure, DaemonClient } from "../api/client.ts";
import type { CommandInput } from "../command.ts";
import type { CliContext } from "../context.ts";
import { CliError, UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { readTimezone, requireInitialized } from "../home.ts";
import { readLine } from "../stdin.ts";
import { taskStatusLabel } from "../ui/labels.ts";
import type { Printer } from "../ui/printer.ts";
import { renderTable } from "../ui/table.ts";
import { cleanBlock, cleanLine, displayWidth, padEnd } from "../ui/text.ts";
import { formatTime } from "../ui/time.ts";

const MEMBER_OR_GROUP = /^[a-z0-9-]{1,40}$/;
/** 会話の ID（`v_` と ULID）。社員 ID（英小文字・数字・ハイフン。6.5）とは形が重ならない（D-256 の4） */
const CONVERSATION_ID = /^v_[0-9A-HJKMNP-TV-Z]{26}$/;
/** 分ける仕事のスレッド（制御サーバーの `POST /conversations/fork` と同じ：1〜200文字、制御文字なし） */
const THREAD = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u;
/** 社員のセッションの一覧で読む数（会話は会社の上限、仕事のセッションは API の上限。D-256 の1） */
const SESSIONS_LIMIT = 500;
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
  | { readonly kind: "room"; readonly group: string }
  | { readonly kind: "conversation"; readonly id: string };

function parseTarget(raw: string): Target {
  if (CONVERSATION_ID.test(raw)) return { kind: "conversation", id: raw };
  const room = raw.startsWith("#");
  const id = room ? raw.slice(1) : raw;
  if (!MEMBER_OR_GROUP.test(id)) {
    throw new UsageError(`話す相手「${cleanLine(raw)}」の形が違います`, [
      "社員と話すときは社員 ID（例：ceo・dev-implementer）、部署の部屋は # を付けた部署 ID（例：#dev）を書きます",
      "会話を選ぶときは会話の ID（v_ で始まる。aicoop chat の一覧に出ます）を書きます",
    ]);
  }
  return room ? { kind: "room", group: id } : { kind: "direct", member: id };
}

function sameTarget(c: ConversationView, target: Target): boolean {
  if (target.kind === "conversation") return c.id === target.id;
  return target.kind === "direct"
    ? c.kind === "direct" && c.member_id === target.member
    : c.kind === "room" && c.group_id === target.group;
}

function targetLabel(c: ConversationView): string {
  return c.kind === "room" ? `#${c.group_id ?? ""}` : (c.member_id ?? "");
}

/** D-256 の5：組み合わせの誤りは、制御サーバーに送らずに使い方の誤り */
function checkUsage(
  target: Target | undefined,
  message: string | undefined,
  values: CommandInput["values"],
): void {
  if (message !== undefined) {
    if (message.trim() === "")
      throw new UsageError("発言が空です", ['aicoop chat ceo "こんにちは" の形で書きます']);
    if ([...message].length > CONVERSATION_LIMITS.ownerMessageChars) {
      throw new UsageError(`発言は ${CONVERSATION_LIMITS.ownerMessageChars} 文字までです`, [
        "長い話は、いくつかの発言に分けてください",
      ]);
    }
    // D-256 の6：`aicoop chat dev-implementer v_…` は、その会話を開くつもり（発言として送らない）
    const word = message.trim();
    if (CONVERSATION_ID.test(word)) {
      throw new UsageError(`発言「${word}」は、会話の ID の形です`, [
        `その会話を開く：aicoop chat ${word}`,
        `その会話に発言する：aicoop chat ${word} "<発言>"`,
        "会話の ID だけを発言として送るときは、ほかの言葉を添えてください",
      ]);
    }
  }
  const isNew = values.new === true;
  const sessions = values.sessions === true;
  const fork = values.fork;
  if (sessions) {
    if (target?.kind !== "direct") {
      throw new UsageError("--sessions は、社員 ID と一緒に使います", [
        "aicoop chat <社員ID> --sessions  その社員との1対1の会話と、仕事のセッションの一覧",
        "部署の部屋は社員のセッションに入りません。会話の一覧は aicoop chat",
      ]);
    }
    if (message !== undefined || isNew || fork !== undefined) {
      throw new UsageError(
        "--sessions は一覧を出すだけです。発言・--new・--fork とは一緒に使えません",
        [`aicoop chat ${target.member} --sessions`],
      );
    }
    return;
  }
  if (fork !== undefined) {
    if (target?.kind !== "direct") {
      throw new UsageError("--fork は、社員 ID と一緒に使います", [
        'aicoop chat <社員ID> --fork <スレッド> "<発言>"  その社員の仕事のセッションから分けて話す',
      ]);
    }
    if (typeof fork !== "string" || !THREAD.test(fork)) {
      throw new UsageError(
        "--fork のスレッドは、1〜200文字で、改行や制御文字を含めずに書いてください",
        [`仕事のセッションのスレッドは aicoop chat ${target.member} --sessions に出ます`],
      );
    }
    if (isNew) {
      throw new UsageError("--fork と --new は一緒に使えません", [
        `仕事のセッションの続きから：aicoop chat ${target.member} --fork <スレッド> "<発言>"`,
        `新しいチャット：aicoop chat ${target.member} "<発言>" --new`,
      ]);
    }
    if (message === undefined) {
      throw new UsageError("--fork は、発言と一緒に使います", [
        `aicoop chat ${target.member} --fork ${cleanLine(fork)} "<発言>"`,
      ]);
    }
    return;
  }
  if (isNew && target?.kind === "conversation") {
    throw new UsageError("会話の ID と --new は一緒に使えません", [
      `その会話の続き：aicoop chat ${target.id} "<発言>"`,
      '新しい会話：aicoop chat <社員ID|#部署ID> "<発言>" --new',
    ]);
  }
  if (isNew && message === undefined) {
    throw new UsageError("--new は、発言と一緒に使います", [
      'aicoop chat ceo "はじめまして" --new',
    ]);
  }
}

export async function run(input: CommandInput): Promise<number> {
  const { home, values, positionals, out, err, ctx } = input;
  const rawTarget = positionals[0];
  const message = positionals[1];
  const target = rawTarget === undefined ? undefined : parseTarget(rawTarget);
  checkUsage(target, message, values);
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);
  const talkOptions: TalkOptions = { out, err, ctx, json: values.json === true };
  try {
    if (target === undefined) return await listConversations(client, input);
    if (target.kind === "direct" && values.sessions === true) {
      return await showSessions(client, target.member, input);
    }
    if (target.kind === "conversation") {
      const detail = await conversationById(client, target.id);
      const who = new Map(detail.participants.map((p) => [p.member_id, p.name]));
      if (message === undefined) return await showRecent(client, detail.conversation, input, who);
      return await talk(
        client,
        { kind: "existing", conversation: detail.conversation, who },
        message,
        talkOptions,
      );
    }
    if (target.kind === "direct" && typeof values.fork === "string" && message !== undefined) {
      // D-256 の3：題は送らない（制御サーバーの既定「<スレッド>の続き」。承認アプリと同じ）
      const member = target.member;
      return await talk(
        client,
        {
          kind: "create",
          path: "/conversations/fork",
          body: { member, thread: values.fork },
          refused: (e) => forkRefusal(e, member),
        },
        message,
        talkOptions,
      );
    }
    if (target.kind === "direct" && message !== undefined) {
      await refuseThreadAsMessage(client, target.member, message);
    }
    const conversation = values.new === true ? undefined : await latestConversation(client, target);
    if (message === undefined) {
      if (conversation === undefined) {
        // D-258 の7：--json では標準出力を JSON だけにする（最近の発言と同じ形の空）
        if (values.json === true) {
          const empty: ListConversationMessagesResponse = {
            messages: [],
            turns: [],
            proposals: [],
            assignments: [],
          };
          out.line(JSON.stringify(empty, null, 2));
          return EXIT.ok;
        }
        out.line(`${describeTarget(target)}との会話は、まだありません。`);
        out.line(`  ${out.style.cyan(`aicoop chat ${rawTarget} "<発言>"`)}  話しかける`);
        if (target.kind === "direct") sessionsHint(out, target.member);
        return EXIT.ok;
      }
      const code = await showRecent(client, conversation, input);
      if (target.kind === "direct" && values.json !== true) sessionsHint(out, target.member);
      return code;
    }
    if (conversation !== undefined) {
      return await talk(client, { kind: "existing", conversation }, message, talkOptions);
    }
    return await talk(
      client,
      {
        kind: "create",
        path: "/conversations",
        body: createBody(target, message, values.new === true),
      },
      message,
      talkOptions,
    );
  } catch (e) {
    throw chatFailure(e, home);
  }
}

/** 会話の道の断りを、利用者に見せる形にする（理由の文は無害化する。D-258 の2） */
function chatFailure(e: unknown, home: string): unknown {
  if (e instanceof ApiRequestError && e.body !== null) {
    const code = e.body.error;
    const reason = cleanLine(e.body.message);
    if (code === "unknown_member" || code === "invalid_input") {
      return new CliError(EXIT.failure, reason, ["aicoop status で社員と部署を確かめてください"]);
    }
    if (code === "invalid_state") return new CliError(EXIT.failure, reason);
  }
  return apiFailure(e, home);
}

/**
 * D-258 の3：分けるのを断られたときの理由（制御サーバーの文）と、次にすること。どれも会話は作っていない
 * （D-248 の3：会話を作らず、監査ログも書かない）
 */
function forkRefusal(e: unknown, member: string): unknown {
  if (!(e instanceof ApiRequestError) || e.body === null) return e;
  const reason = cleanLine(e.body.message);
  const notCreated = "会話は作っていません";
  const sessions = `仕事のセッションと、分けられるか：aicoop chat ${member} --sessions`;
  switch (e.status) {
    case 400:
    case 404:
      return new CliError(EXIT.failure, reason, [notCreated, sessions]);
    case 409:
      // 理由の文では分けない。会話が上限のときは --new も同じ理由で断られるので、消し方も添える
      return new CliError(EXIT.failure, reason, [
        notCreated,
        sessions,
        `新しいチャットで始める：aicoop chat ${member} "<発言>" --new`,
        "会話が上限のときは、要らない会話を消す：aicoop chat rm <会話ID>...（相手のいない会話は aicoop chat rm --orphaned）",
      ]);
    case 422:
      return new CliError(EXIT.failure, reason, [
        notCreated,
        "aicoop status で社員を確かめてください",
      ]);
    default:
      return e;
  }
}

/** D-256 の6：仕事のセッションのスレッドらしい発言（空白のない英数字・記号だけ） */
const THREAD_LIKE = /^[\x21-\x7e]{1,200}$/;

/**
 * D-256 の6：`aicoop chat dev-implementer issue-42` は、その仕事のセッションを開くつもり。発言がその社員の
 * 仕事のセッションのスレッドとぴったり同じなら、発言を送らずに使い方の誤りにする。一覧を読めなければ確かめない
 */
async function refuseThreadAsMessage(
  client: DaemonClient,
  member: string,
  message: string,
): Promise<void> {
  const word = message.trim();
  if (!THREAD_LIKE.test(word)) return;
  let work: ListWorkSessionsResponse;
  try {
    work = await client.get<ListWorkSessionsResponse>(
      `/conversations/work-sessions?member=${encodeURIComponent(member)}&limit=${SESSIONS_LIMIT}`,
    );
  } catch (e) {
    // 社員がいないなど：確かめずに今までどおり送る（送るときに制御サーバーが断る）
    if (e instanceof ApiRequestError) return;
    throw e;
  }
  if (!work.sessions.some((s) => s.thread === word)) return;
  throw new UsageError(`発言「${word}」は、「${member}」の仕事のセッションのスレッドと同じです`, [
    `その仕事のセッションの続きから話す：aicoop chat ${member} --fork ${word} "<発言>"`,
    `社員のセッションの一覧：aicoop chat ${member} --sessions`,
    "その言葉だけを発言として送るときは、ほかの言葉を添えてください",
  ]);
}

function describeTarget(target: Target): string {
  if (target.kind === "conversation") return `会話 ${target.id}`;
  return target.kind === "room" ? `部署「${target.group}」の部屋` : `「${target.member}」`;
}

function sessionsHint(out: Printer, member: string): void {
  out.line(
    out.style.dim(
      `  ほかのセッション（1対1の会話・仕事のセッション）：${out.style.cyan(`aicoop chat ${member} --sessions`)}`,
    ),
  );
}

/** D-257 の1・5：会話を作る本文。`--new` で社員と話すときだけ、題を最初の発言の1行目にする */
function createBody(
  target: Exclude<Target, { kind: "conversation" }>,
  message: string,
  isNew: boolean,
): Record<string, unknown> {
  if (target.kind === "room") return { kind: "room", group: target.group };
  const title = isNew ? newChatTitle(message) : null;
  return { kind: "direct", member: target.member, ...(title !== null && { title }) };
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
    // D-168：解雇した社員・消した部署との会話
    const orphaned = c.orphaned === true ? out.style.yellow("  相手がいません") : "";
    // D-258 の5：仕事のセッションから分けた会話
    const source =
      c.source !== null ? out.style.dim(`  ${cleanLine(c.source.thread)} から分けた会話`) : "";
    out.line(
      `${out.style.bold(cleanLine(targetLabel(c)))}  ${cleanLine(c.title)}  ${out.style.dim(`${c.id}  ${c.last_message_at}`)}${active}${orphaned}${source}`,
    );
  }
  if (res.conversations.some((c) => c.orphaned === true)) {
    out.line(
      out.style.dim(
        `  相手のいない会話は ${out.style.cyan("aicoop chat rm --orphaned")} でまとめて消せます`,
      ),
    );
  }
  out.line(
    out.style.dim(
      `  会話の続きで話す：${out.style.cyan('aicoop chat <会話ID> "<発言>"')}。社員のセッション：${out.style.cyan("aicoop chat <社員ID> --sessions")}`,
    ),
  );
  return EXIT.ok;
}

/**
 * D-256 の1・D-258 の1：社員のセッション。その社員との1対1の会話（新しい順）と、仕事のセッション（最後に使った順）。
 * 部署の部屋は入れない（D-246）
 */
async function showSessions(
  client: DaemonClient,
  member: string,
  input: CommandInput,
): Promise<number> {
  const { out, values, home } = input;
  let work: ListWorkSessionsResponse;
  try {
    work = await client.get<ListWorkSessionsResponse>(
      `/conversations/work-sessions?member=${encodeURIComponent(member)}&limit=${SESSIONS_LIMIT}`,
    );
  } catch (e) {
    if (e instanceof ApiRequestError && e.status === 404 && e.body?.error === "not_found") {
      throw new CliError(EXIT.failure, cleanLine(e.body.message), [
        "aicoop status で社員を確かめてください",
        "解雇した社員との会話は aicoop chat の一覧に出ます（相手がいません）",
      ]);
    }
    throw e;
  }
  const list = await client.get<ListConversationsResponse>(
    `/conversations?limit=${CONVERSATION_LIMITS.conversations}`,
  );
  const conversations = list.conversations.filter(
    (c) => c.kind === "direct" && c.member_id === member,
  );
  if (values.json === true) {
    out.line(
      JSON.stringify({ member_id: member, conversations, work_sessions: work.sessions }, null, 2),
    );
    return EXIT.ok;
  }
  const style = out.style;
  const tz = await readTimezone(home);
  const time = (iso: string) => formatTime(iso, tz, { noYear: true });
  out.line(style.bold(`「${member}」のセッション`));
  out.line("");
  out.line(style.bold("1対1の会話（新しい順）"));
  if (conversations.length === 0) {
    out.line("  まだ1対1の会話はありません。");
  } else {
    out.lines(
      renderTable(
        [
          { header: "会話の ID" },
          { header: "題", flex: true },
          { header: "最後の発言" },
          { header: "" },
        ],
        conversations.map((c) => [
          c.id,
          cleanLine(c.title),
          time(c.last_message_at),
          conversationMarks(c, style),
        ]),
        { style, width: out.columns },
      ).map((line) => `  ${line}`),
    );
  }
  out.line("");
  out.line(style.bold("仕事のセッション（最後に使った順）"));
  if (work.sessions.length === 0) {
    out.line("  まだ仕事のセッションはありません。");
  } else {
    out.lines(
      renderTable(
        [
          { header: "スレッド" },
          { header: "題", flex: true },
          { header: "状態" },
          { header: "最後に使った" },
          { header: "分ける" },
        ],
        work.sessions.map((s) => [
          cleanLine(s.thread),
          cleanLine(s.title),
          s.last_task === null ? style.dim("—") : taskStatusLabel(s.last_task.status, style),
          time(s.last_used_at),
          s.forkable ? style.green("できます") : style.yellow("できません"),
        ]),
        { style, width: out.columns },
      ).map((line) => `  ${line}`),
    );
    const blocked = work.sessions.filter((s) => !s.forkable);
    if (blocked.length > 0) {
      out.line("");
      out.line(style.dim("  分けられない理由："));
      for (const s of blocked) out.line(`    ${cleanLine(s.thread)}：${forkReason(s)}`);
    }
  }
  const next: readonly (readonly [string, string])[] = [
    ['aicoop chat <会話ID> "<発言>"', "1対1の会話の続きで話す"],
    [
      `aicoop chat ${member} --fork <スレッド> "<発言>"`,
      "仕事のセッションの続きから、新しい会話として話す（元の仕事のセッションには書き込みません）",
    ],
    [`aicoop chat ${member} "<発言>" --new`, "新しいチャット"],
  ];
  const width = Math.max(...next.map(([command]) => displayWidth(command)));
  out.line("");
  for (const [command, note] of next) {
    out.line(`  ${style.cyan(padEnd(command, width))}  ${style.dim(note)}`);
  }
  return EXIT.ok;
}

/** 1対1の会話の印（返事待ちの数・未読・相手がいない・分けた会話の元のスレッド。D-258 の1） */
function conversationMarks(c: ConversationView, style: Printer["style"]): string {
  const marks: string[] = [];
  if (c.active_turns > 0) marks.push(style.yellow(`返事待ち ${c.active_turns}`));
  if (c.unread) marks.push(style.cyan("未読"));
  if (c.orphaned) marks.push(style.yellow("相手がいません"));
  if (c.source !== null) marks.push(style.dim(`${cleanLine(c.source.thread)} から分けた会話`));
  return marks.join("・");
}

function forkReason(s: WorkSessionView): string {
  return s.reason === null ? "分けられません" : cleanLine(s.reason);
}

async function latestConversation(
  client: DaemonClient,
  target: Target,
): Promise<ConversationView | undefined> {
  const res = await client.get<ListConversationsResponse>("/conversations?limit=500");
  return res.conversations.find((c) => sameTarget(c, target));
}

/** D-256 の2：会話 ID で選んだ会話。知らなければ、何も送らずに終える（D-258 の3） */
async function conversationById(
  client: DaemonClient,
  id: string,
): Promise<GetConversationResponse> {
  try {
    return await client.get<GetConversationResponse>(`/conversations/${id}`);
  } catch (e) {
    if (e instanceof ApiRequestError && e.status === 404) {
      throw new CliError(EXIT.failure, `会話 ${id} はありません`, ["会話の一覧：aicoop chat"]);
    }
    throw e;
  }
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
  known?: Map<string, string>,
): Promise<number> {
  const { out, values } = input;
  const res = await client.get<ListConversationMessagesResponse>(
    `/conversations/${conversation.id}/messages?limit=500`,
  );
  if (values.json === true) {
    out.line(JSON.stringify(res, null, 2));
    return EXIT.ok;
  }
  const who = known ?? (await names(client, conversation.id));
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

/**
 * どの会話に発言するか。
 * - `existing`：ある会話。先に SSE につないでから発言する（D-94）
 * - `create`：会話を作る。最初の発言と1回で送り、そのあと発言のあとから SSE につなぐ（D-257）
 */
type Opening =
  | {
      readonly kind: "existing";
      readonly conversation: ConversationView;
      /** 参加する社員の名前（読んであれば） */
      readonly who?: Map<string, string>;
    }
  | {
      readonly kind: "create";
      readonly path: "/conversations" | "/conversations/fork";
      /** 作る要求の本文（`message` は足す） */
      readonly body: Record<string, unknown>;
      /** 作るのを断られたときの、利用者に見せる形 */
      readonly refused?: (e: unknown) => unknown;
    };

type SseEvent = { readonly event: string; readonly data: string };

async function talk(
  client: DaemonClient,
  opening: Opening,
  text: string,
  options: TalkOptions,
): Promise<number> {
  const { out, err, ctx } = options;
  const style = out.style;
  const abort = new AbortController();
  let interrupted = false;
  let offInterrupt = () => {};
  // D-257 の3：作る要求の返事を待つあいだは、2回目の Ctrl+C で待たずに終わる
  let creating = false;
  let giveUp = () => {};
  const listenInterrupt = () => {
    offInterrupt = ctx.deps.onInterrupt(() => {
      if (creating && interrupted) {
        giveUp();
        return;
      }
      interrupted = true;
      abort.abort();
      if (creating) {
        err.line(
          "会話を作る要求の返事を待っています。作られたら、そのターンを止めます（もう一度 Ctrl+C で、待たずに終わります）",
        );
      }
    });
  };
  try {
    let conversation: ConversationView;
    let posted: PostConversationMessageResponse;
    let events: AsyncIterable<SseEvent> | null = null;
    let who: Map<string, string>;
    if (opening.kind === "existing") {
      conversation = opening.conversation;
      who = opening.who ?? (await names(client, conversation.id));
      // 先につないでから発言する（返事の流れを取りこぼさない）
      events = await client.stream(`/conversations/${conversation.id}/events`, abort.signal);
      listenInterrupt();
      try {
        posted = await client.post<PostConversationMessageResponse>(
          `/conversations/${conversation.id}/messages`,
          { text },
        );
      } catch (e) {
        abort.abort();
        throw e;
      }
    } else {
      // D-257 の3：作る要求を送ったあとの Ctrl+C は、その会話のターンを止める
      listenInterrupt();
      const request = client.post<CreateConversationResponse>(opening.path, {
        ...opening.body,
        message: { text },
      });
      // 待たずに終わったあとに断られても、知らせない（もう終わっている）
      request.catch(() => {});
      const givenUp = new Promise<null>((resolve) => {
        giveUp = () => resolve(null);
      });
      let created: CreateConversationResponse | null;
      creating = true;
      try {
        created = await Promise.race([request, givenUp]);
      } catch (e) {
        throw opening.refused?.(e) ?? e;
      } finally {
        creating = false;
      }
      if (created === null) {
        err.line("会話を作る要求の返事を待たずに終わりました。");
        err.line(
          "制御サーバーが要求を受け取っていれば、会話と最初の発言が作られ、そのターンは止まらずに動きます。",
        );
        err.line(
          "  aicoop chat で会話の一覧（返事待ちの数）を確かめ、止めるときは aicoop tasks で見て aicoop cancel <タスクID>",
        );
        return EXIT.interrupted;
      }
      conversation = created.conversation;
      if (created.posted === undefined) {
        throw new CliError(
          EXIT.failure,
          `会話 ${conversation.id} を作りましたが、制御サーバーが最初の発言を受け取りませんでした`,
          [
            "aicoop と daemon の版が合っているか確かめてください（aicoop stop → aicoop start）",
            `aicoop chat ${conversation.id} "<発言>" で、その会話に発言できます`,
          ],
        );
      }
      posted = created.posted;
      if (!interrupted) {
        // D-257 の2：会話の ID は作ったあとに分かるので、発言のあとから流れにつなぐ
        try {
          events = await client.stream(
            `/conversations/${conversation.id}/events?after=${posted.message.id}`,
            abort.signal,
          );
        } catch (e) {
          if (!interrupted) throw lostStream(e, conversation.id, "返事の流れにつなげませんでした");
        }
      }
      // 名前は見出しと返事に使うだけ（読めなければ社員 ID のまま出す）
      who = await names(client, conversation.id).catch(() => new Map<string, string>());
    }
    const name = (id: string) => cleanLine(who.get(id) ?? id);
    const ours = new Set(posted.turns.map((t) => t.task_id));
    const pending = new Set(ours);
    const replies: ConversationMessageView[] = [];
    const shown = new Set<string>();
    const show = (m: ConversationMessageView) => {
      if (shown.has(m.id)) return;
      shown.add(m.id);
      replies.push(m);
      if (!options.json) printMessage(out, m, who);
    };
    if (!options.json) {
      const source =
        conversation.source !== null
          ? `。仕事のセッション「${cleanLine(conversation.source.thread)}」から分けた会話`
          : "";
      err.line(
        style.dim(
          `${cleanLine(conversation.title)}（${conversation.id}${source}）→ ${posted.turns.map((t) => name(t.member_id)).join("・")}`,
        ),
      );
    }
    let snapshot: ListConversationMessagesResponse | null = null;
    if (opening.kind === "create" && events !== null && !interrupted) {
      // D-257 の2：つなぐ前に待つのをやめる状態になったターンは、その返事をここで出して待たない
      try {
        snapshot = await client.get<ListConversationMessagesResponse>(
          `/conversations/${conversation.id}/messages?limit=500`,
        );
      } catch (e) {
        // D-257 の4：発言はもう届いている。送り直さずに、あとから読む案内を出す
        if (!interrupted) {
          throw lostStream(e, conversation.id, "返事を待つための読み直しができませんでした");
        }
      }
    }
    if (snapshot !== null) {
      const early = new Set(
        snapshot.turns
          .filter((t) => ours.has(t.task_id) && SETTLED.has(t.status))
          .map((t) => t.task_id),
      );
      for (const m of snapshot.messages) {
        if (m.author !== "owner" && m.task_id !== null && early.has(m.task_id)) show(m);
      }
      for (const id of early) pending.delete(id);
    }
    try {
      if (events !== null && pending.size > 0 && !interrupted) {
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
            err.line(
              style.dim(`  ${name(String(data.member_id))}：${cleanLine(String(data.text))}`),
            );
          } else if (raw.event === "tool" && !options.json) {
            const summary = typeof data.summary === "string" ? ` ${cleanLine(data.summary)}` : "";
            err.line(style.dim(`  ⚙ ${cleanLine(String(data.name))}${summary}`));
          } else if (raw.event === "message") {
            show(data as unknown as ConversationMessageView);
          } else if (raw.event === "turn") {
            const turn = data as unknown as ConversationTurnView;
            if (SETTLED.has(turn.status)) pending.delete(turn.task_id);
          }
          if (pending.size === 0) break;
        }
      }
    } catch {
      // D-257 の4：Ctrl+C でなく読めなくなった（制御サーバーが落ちて流れがいきなり切れたなど）ときは、
      // 「つながりが切れた」として下で会話の ID を案内する。発言はもう届いているので、送り直さない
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
        [`aicoop chat ${conversation.id} で、あとから返事を読めます`],
      );
    }
    if (options.json) {
      out.line(
        JSON.stringify(
          { conversation, message: posted.message, turns: posted.turns, replies },
          null,
          2,
        ),
      );
    }
    return EXIT.ok;
  } finally {
    offInterrupt();
    abort.abort();
  }
}

/** D-257 の4：会話を作って発言したあとに、返事を待てなかった（流れにつなげない・読み直せない） */
function lostStream(e: unknown, conversationId: string, what: string): CliError {
  const reason =
    e instanceof ApiRequestError && e.body !== null
      ? `（${cleanLine(e.body.message)}）`
      : e instanceof CliError
        ? `（${cleanLine(e.headline)}）`
        : "";
  return new CliError(EXIT.failure, `発言しました（会話 ${conversationId}）が、${what}${reason}`, [
    `aicoop chat ${conversationId} で、あとから返事を読めます`,
  ]);
}

/**
 * `aicoop chat rm <会話ID>...`・`aicoop chat rm --orphaned`（9.1、5.17 の13、D-165〜D-169）：会話を消す。
 * 端末なら、消す会話（題・相手・動いている返事）と戻せないことを出して `[y/N]` で確かめる。
 * 端末でなければ `--yes` が要る（CL-6 と同じ）
 */
export async function runRemove(input: CommandInput): Promise<number> {
  const { home, values, positionals, out, err, ctx } = input;
  const orphaned = values.orphaned === true;
  if (orphaned && positionals.length > 0) {
    throw new UsageError("会話の ID と --orphaned は、どちらか一方だけを書きます", [
      "aicoop chat rm <会話ID>...  その会話を消す",
      "aicoop chat rm --orphaned  相手のいない会話をすべて消す",
    ]);
  }
  if (!orphaned && positionals.length === 0) {
    throw new UsageError("消す会話の ID を書いてください", [
      "会話の ID（v_ で始まる）は aicoop chat の一覧に出ます",
      "相手のいない会話をまとめて消すときは aicoop chat rm --orphaned",
    ]);
  }
  for (const id of positionals) {
    if (!CONVERSATION_ID.test(id)) {
      throw new UsageError(`会話の ID「${cleanLine(id)}」の形が違います`, [
        "会話の ID は v_ で始まります（aicoop chat の一覧に出ます）",
      ]);
    }
  }
  const unique = [...new Set(positionals)];
  if (unique.length > CONVERSATION_LIMITS.deleteIds) {
    throw new UsageError(`一度に消せる会話は ${CONVERSATION_LIMITS.deleteIds} までです`);
  }
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);
  let all: readonly ConversationView[];
  try {
    all = (await client.get<ListConversationsResponse>("/conversations?limit=500")).conversations;
  } catch (e) {
    throw apiFailure(e, home);
  }
  let targets: ConversationView[];
  if (orphaned) {
    targets = all.filter((c) => c.orphaned === true);
    if (targets.length === 0) {
      if (values.json === true) out.line(JSON.stringify({ deleted: [], cancelled: [] }, null, 2));
      else out.line("相手のいない会話はありません。");
      return EXIT.ok;
    }
  } else {
    const missing = unique.filter((id) => !all.some((c) => c.id === id));
    if (missing.length > 0) {
      throw new CliError(
        EXIT.failure,
        `会話 ${missing.join("・")} はありません（何も消していません）`,
        ["会話の一覧：aicoop chat"],
      );
    }
    targets = unique.map((id) => all.find((c) => c.id === id) as ConversationView);
  }

  if (values.yes !== true) {
    if (!ctx.stdin.isTTY) {
      throw new UsageError("確かめられないので、消していません", [
        `消すなら --yes を付けてください：aicoop chat rm ${orphaned ? "--orphaned" : unique.join(" ")} --yes`,
      ]);
    }
    const active = targets.reduce((n, c) => n + c.active_turns, 0);
    err.line(`次の ${targets.length}件の会話を消します：`);
    for (const c of targets.slice(0, 20)) {
      err.line(
        `  ${cleanLine(c.title)}  ${err.style.dim(`${cleanLine(targetLabel(c))}・${c.id}`)}${c.orphaned === true ? "（相手がいません）" : ""}`,
      );
    }
    if (targets.length > 20) err.line(`  ほか ${targets.length - 20}件`);
    if (active > 0) err.line(`動いている返事 ${active}件を止めます。`);
    err.line("発言と、その会話の Claude のセッションの記録を消します。元には戻せません。");
    err.line("仕事（タスク）・監査ログ・社員の記憶は残ります。");
    err.write("よろしいですか？ [y/N] ");
    const answer = (await readLine(ctx.stdin)).trim().toLowerCase();
    if (!["y", "yes", "はい"].includes(answer)) {
      err.line("取りやめました（消していません）");
      return EXIT.failure;
    }
  }

  let result: DeleteConversationsResponse;
  try {
    result = await client.post<DeleteConversationsResponse>("/conversations/delete", {
      ids: targets.map((c) => c.id),
    });
  } catch (e) {
    if (e instanceof ApiRequestError && e.body !== null) {
      const code = e.body.error;
      if (code === "not_found" || code === "invalid_state" || code === "invalid_input") {
        throw new CliError(EXIT.failure, e.body.message);
      }
    }
    throw apiFailure(e, home);
  }
  if (values.json === true) {
    out.line(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  out.line(`${out.style.green("✓")} ${result.deleted.length}件の会話を消しました`);
  if (result.cancelled.length > 0) {
    out.line(out.style.dim(`    動いていた返事 ${result.cancelled.length}件を止めました`));
  }
  return EXIT.ok;
}
