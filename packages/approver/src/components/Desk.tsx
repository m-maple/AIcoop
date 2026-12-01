/**
 * 5.8 の10・D-100：PC の形（幅の広い画面）の、左のサイドバーと右の詳細。
 */
import type { ConversationView, DirectoryMemberView, TaskView } from "@aicoop/shared/api";
import { useBoard } from "../lib/board-data.tsx";
import { findGroup, findMember, targetOf, useChatData } from "../lib/chat-data.tsx";
import { useApp } from "../lib/context.tsx";
import { statusLabel, TASK_STATUS_LABELS } from "../lib/labels.ts";
import { usePending } from "../lib/pending.tsx";
import { useResource } from "../lib/resource.ts";
import { hrefOf, type Route, type TalkTarget } from "../lib/router.ts";
import { SetupHint } from "./SetupHint.tsx";
import { SafeText } from "./text.tsx";
import { Badge, TimeText } from "./ui.tsx";

/** サイドバーの「そのほか」（5.8 の10の2） */
const OTHER_ITEMS: ReadonlyArray<{
  readonly href: string;
  readonly label: string;
  readonly match: readonly Route["name"][];
}> = [
  { href: "#/home", label: "ホーム", match: ["home"] },
  { href: "#/pending", label: "承認待ち", match: ["pending", "hold", "grant", "tool-pin"] },
  { href: "#/host-tools", label: "ホストの道具", match: ["host-tools"] },
  { href: "#/usage", label: "利用枠", match: ["usage"] },
  { href: "#/audit", label: "記録", match: ["audit"] },
  { href: "#/devices", label: "端末", match: ["devices"] },
  { href: "#/setup", label: "準備", match: ["setup"] },
  { href: "#/settings", label: "設定", match: ["settings"] },
  { href: "#/secrets", label: "資格", match: ["secrets"] },
  { href: "#/memory", label: "記憶", match: ["memory", "memory-member"] },
];

/** いま開いている相手（サイドバーの aria-current と、右の詳細に使う） */
export function useCurrentTarget(route: Route): TalkTarget | null {
  const chat = useChatData();
  if (route.name === "talk") return route.target;
  if (route.name === "office") {
    const ceo = chat?.directory.data?.ceo_member_id ?? null;
    return ceo === null ? null : { kind: "member", id: ceo };
  }
  if (route.name === "chat") {
    const c = chat?.conversations.data?.conversations.find((x) => x.id === route.id);
    return c === undefined ? null : targetOf(c);
  }
  return null;
}

function same(a: TalkTarget | null, b: TalkTarget): boolean {
  return a !== null && a.kind === b.kind && a.id === b.id;
}

function Current({ on }: { on: boolean }) {
  return on ? <span className="sr-only">（開いています）</span> : null;
}

/** 5.8 の11の8・D-124：未読の印（その相手の会話のどれかが未読） */
function Unread({ on }: { on: boolean }) {
  return on ? (
    <span className="sb-unread" title="未読の発言があります">
      <span aria-hidden="true">●</span>
      <span className="sr-only">未読があります</span>
    </span>
  ) : null;
}

export function Sidebar({ route }: { route: Route }) {
  const app = useApp();
  const board = useBoard();
  const chat = useChatData();
  const dir = chat?.directory.data;
  const current = useCurrentTarget(route);
  // D-119：判断待ちと対応待ちは分けて数える（ホームの2つの分類と同じ件数）
  const decide = board.loading ? null : board.board.decideCount;
  const act = board.loading ? null : board.board.actCount;
  const proposals = usePending().ownerOrgProposals.length;
  const ceo = dir?.ceo_member_id ?? board.status.data?.ceo?.member_id ?? null;
  const company = board.status.data?.company.name;
  const keysWhere = (pred: (c: ConversationView) => boolean) =>
    new Set(
      (chat?.conversations.data?.conversations ?? []).filter(pred).map((c) => {
        const t = targetOf(c);
        return t === null ? "" : `${t.kind}:${t.id}`;
      }),
    );
  const busy = keysWhere((c) => c.active_turns > 0);
  const unread = keysWhere((c) => c.unread === true);

  const member = (m: DirectoryMemberView) => {
    const t: TalkTarget = { kind: "member", id: m.member_id };
    const on = same(current, t) && route.name !== "office";
    return (
      <li key={m.member_id}>
        <a href={hrefOf({ name: "talk", target: t })} aria-current={on ? "page" : undefined}>
          <span className="sb-avatar" aria-hidden="true">
            {Array.from(m.name)[0] ?? "?"}
          </span>
          <span className="sb-label">
            <SafeText text={m.name} />
            <span className="sb-role">
              {m.role_name}
              {!m.runnable && "・いま動かせません"}
            </span>
          </span>
          {busy.has(`member:${m.member_id}`) && (
            <span className="sb-busy" title="動いているターンがあります">
              <span aria-hidden="true">▶</span>
              <span className="sr-only">動いています</span>
            </span>
          )}
          <Unread on={unread.has(`member:${m.member_id}`)} />
          <Current on={on} />
        </a>
      </li>
    );
  };

  const groups = (dir?.groups ?? []).filter((g) => g.id !== "ceo");
  const others = OTHER_ITEMS.filter((i) => i.match.includes(route.name));

  return (
    <aside className="sidebar" aria-label="サイドバー">
      <div className="sb-head">
        <p className="brand">
          <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" width="24" height="24" />
          <span>
            {company !== undefined ? <SafeText text={company} /> : "AIcoop"}
            <span className="sb-sub">AIcoop</span>
          </span>
        </p>
        <p className="sb-session small muted">
          {app.session !== null ? (
            <>
              {app.session.device?.name ?? "この PC（パスキーなし）"}
              <button type="button" className="link-button" onClick={() => void app.logout()}>
                ログアウト
              </button>
            </>
          ) : (
            "ログインを確かめられていません"
          )}
        </p>
        <a className="button-link button-small sb-new" href={hrefOf({ name: "chats" })}>
          ＋ 新しい会話
        </a>
      </div>
      <nav className="sb-nav" aria-label="会話と画面">
        {ceo !== null && (
          <ul className="sb-list">
            <li>
              <a
                href="#/office"
                aria-current={
                  route.name === "office" || (current?.kind === "member" && current.id === ceo)
                    ? "page"
                    : undefined
                }
                className="sb-office"
              >
                <span className="sb-avatar" aria-hidden="true">
                  ★
                </span>
                <span className="sb-label">
                  社長室
                  <span className="sb-role">CEO と話す</span>
                </span>
                {busy.has(`member:${ceo}`) && (
                  <span className="sb-busy">
                    <span aria-hidden="true">▶</span>
                    <span className="sr-only">動いています</span>
                  </span>
                )}
                <Unread on={unread.has(`member:${ceo}`)} />
              </a>
            </li>
          </ul>
        )}

        <h2 className="sb-section">部署</h2>
        {chat?.directory.error !== undefined && dir === undefined && (
          <p className="small muted">部署を読めませんでした（{chat.directory.error.message}）</p>
        )}
        {groups.map((g) => {
          const members = (dir?.members ?? []).filter((m) => m.group_id === g.id && !m.ceo);
          if (!g.room && members.length === 0) return null;
          const t: TalkTarget = { kind: "group", id: g.id };
          const on = same(current, t);
          return (
            <div key={g.id} className="sb-group">
              <h3 className="sb-group-name">
                <SafeText text={g.name} />
              </h3>
              <ul className="sb-list">
                {g.room && (
                  <li>
                    <a
                      href={hrefOf({ name: "talk", target: t })}
                      aria-current={on ? "page" : undefined}
                    >
                      <span className="sb-avatar sb-room" aria-hidden="true">
                        #
                      </span>
                      <span className="sb-label">
                        部署の部屋
                        <span className="sb-role">{members.length}人</span>
                      </span>
                      {busy.has(`group:${g.id}`) && (
                        <span className="sb-busy">
                          <span aria-hidden="true">▶</span>
                          <span className="sr-only">動いています</span>
                        </span>
                      )}
                      <Unread on={unread.has(`group:${g.id}`)} />
                      <Current on={on} />
                    </a>
                  </li>
                )}
                {members.map(member)}
              </ul>
            </div>
          );
        })}

        <ul className="sb-list sb-main">
          <li>
            <a href="#/home" aria-current={route.name === "home" ? "page" : undefined}>
              <span className="sb-avatar" aria-hidden="true">
                ●
              </span>
              <span className="sb-label">あなたの判断待ち</span>
              {decide !== null && decide > 0 && (
                <span className="count count-attention">
                  {decide}
                  <span className="sr-only">件</span>
                </span>
              )}
            </a>
          </li>
          <li>
            <a href="#/home">
              <span className="sb-avatar" aria-hidden="true">
                ◎
              </span>
              <span className="sb-label">あなたの対応待ち</span>
              {act !== null && act > 0 && (
                <span className="count">
                  {act}
                  <span className="sr-only">件</span>
                </span>
              )}
            </a>
          </li>
          <li>
            <a
              href="#/status"
              aria-current={
                ["status", "task", "new-task"].includes(route.name) ? "page" : undefined
              }
            >
              <span className="sb-avatar" aria-hidden="true">
                ▤
              </span>
              <span className="sb-label">仕事</span>
            </a>
          </li>
          <li>
            <a
              href="#/org"
              aria-current={["org", "org-proposal"].includes(route.name) ? "page" : undefined}
            >
              <span className="sb-avatar" aria-hidden="true">
                ⌗
              </span>
              <span className="sb-label">組織</span>
              {proposals > 0 && (
                <span className="count count-attention">
                  {proposals}
                  <span className="sr-only">件の提案が承認を待っています</span>
                </span>
              )}
            </a>
          </li>
        </ul>

        <details className="sb-more" open={others.length > 0 ? true : undefined}>
          <summary>そのほか</summary>
          <ul className="sb-list">
            {OTHER_ITEMS.map((item) => {
              const on = item.match.includes(route.name);
              return (
                <li key={item.href}>
                  <a href={item.href} aria-current={on ? "page" : undefined}>
                    <span className="sb-label">{item.label}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        </details>
      </nav>
    </aside>
  );
}

function TaskLines({ tasks }: { tasks: readonly TaskView[] }) {
  if (tasks.length === 0) return <p className="muted small">いま動いている仕事はありません。</p>;
  return (
    <ul className="detail-tasks">
      {tasks.map((t) => (
        <li key={t.id}>
          <Badge status={statusLabel(TASK_STATUS_LABELS, t.status)} />{" "}
          <a href={hrefOf({ name: "task", id: t.id })}>
            <SafeText text={Array.from(t.purpose).slice(0, 60).join("")} />
          </a>
        </li>
      ))}
    </ul>
  );
}

/** 社員の記憶（D-86〜D-88）の要約と、記憶の画面（見る・消す・戻す）へのリンク */
function MemorySummary({ memberId }: { memberId: string }) {
  const app = useApp();
  const memory = useResource(() => app.api.getMemory(memberId), {
    key: `details:memory:${memberId}`,
    poll: false,
  });
  const m = memory.data;
  const files = m?.entries.filter((e) => e.kind === "file").length ?? 0;
  const last = m?.history?.[0]?.time ?? null;
  return (
    <>
      {memory.error !== undefined ? (
        <p className="muted small">記憶を読めませんでした（{memory.error.message}）</p>
      ) : m === undefined ? (
        <p className="muted small">記憶を読んでいます…</p>
      ) : !m.exists || files === 0 ? (
        <p className="muted small">
          まだ記憶はありません（仕事をすると、社員が自分で書き足します）。
        </p>
      ) : (
        <p className="small">
          ファイル {files}個{m.entries_truncated && "以上"}
          {last !== null && (
            <>
              ・最後に変わった <TimeText iso={last} />
            </>
          )}
        </p>
      )}
      <p className="small">
        <a href={hrefOf({ name: "memory-member", member: memberId })}>記憶を見る・消す・戻す</a>
      </p>
    </>
  );
}

/** 右の詳細（5.8 の10の4）。会話でない画面では出さない（null） */
export function DetailsPane({ route }: { route: Route }) {
  const chat = useChatData();
  const board = useBoard();
  const target = useCurrentTarget(route);
  if (target === null || chat === null) return null;
  const dir = chat.directory.data;
  const active = board.activeTasks;

  if (target.kind === "member") {
    const m = findMember(dir, target.id);
    if (m === undefined) return null;
    const group = findGroup(dir, m.group_id);
    const manages = m.manages === null ? undefined : findGroup(dir, m.manages);
    const holds = m.permissions.filter((p) => p.mode === "hold").length;
    return (
      <aside className="details" aria-label="詳細">
        <h2>
          <SafeText text={m.name} />
        </h2>
        <dl className="meta">
          <dt>役職</dt>
          <dd>
            <SafeText text={m.role_name} />
          </dd>
          <dt>部署</dt>
          <dd>
            <SafeText text={group?.name ?? m.group_id} />
          </dd>
          {manages !== undefined && (
            <>
              <dt>担当</dt>
              <dd>
                <SafeText text={manages.name} />
              </dd>
            </>
          )}
          <dt>状態</dt>
          <dd>
            {m.runnable ? (
              "動かせます"
            ) : (
              <>
                <span aria-hidden="true">⚠ </span>いま動かせません
                {m.message !== null && (
                  <>
                    ：<SafeText text={m.message} />
                  </>
                )}
                <SetupHint step={m.setup_step} />
              </>
            )}
          </dd>
        </dl>
        <h3>できる操作</h3>
        {m.permissions.length === 0 ? (
          <p className="muted small">
            {m.ceo
              ? "外のサービスは直接使いません。道具ゲートの道具（社員に仕事を頼む・状態を見る など）で動きます。"
              : "外のサービスの操作はありません。"}
          </p>
        ) : (
          <>
            <p className="muted small">
              {m.permissions.length}件{holds > 0 && `（うち${holds}件はあなたの承認が要ります）`}
            </p>
            <ul className="perm-list">
              {m.permissions.map((p) => (
                <li key={p.op}>
                  <code>{p.op}</code>
                  {p.mode === "hold" && <span className="badge tone-attention">承認が要る</span>}
                </li>
              ))}
            </ul>
          </>
        )}
        <p className="muted small">役職と部署の上限からの許可です（一時権限は含みません）。</p>
        <h3>いま動いている仕事</h3>
        <TaskLines tasks={active.filter((t) => t.member_id === m.member_id)} />
        <h3>記憶</h3>
        <MemorySummary key={m.member_id} memberId={m.member_id} />
      </aside>
    );
  }

  const g = findGroup(dir, target.id);
  if (g === undefined) return null;
  const members = (dir?.members ?? []).filter((m) => m.group_id === g.id);
  return (
    <aside className="details" aria-label="詳細">
      <h2>
        <SafeText text={g.name} />
      </h2>
      <dl className="meta">
        <dt>箱</dt>
        <dd>{g.box}</dd>
        <dt>受け手</dt>
        <dd>
          {g.intake_member === null ? (
            "なし"
          ) : (
            <SafeText text={findMember(dir, g.intake_member)?.name ?? g.intake_member} />
          )}
        </dd>
      </dl>
      <h3>社員</h3>
      <ul className="detail-members">
        {members.map((m) => (
          <li key={m.member_id}>
            <a href={hrefOf({ name: "talk", target: { kind: "member", id: m.member_id } })}>
              <SafeText text={m.name} />
            </a>{" "}
            <span className="muted small">
              {m.role_name}
              {!m.runnable && "・いま動かせません"}
            </span>
          </li>
        ))}
      </ul>
      <h3>いま動いている仕事</h3>
      <TaskLines tasks={active.filter((t) => t.group_id === g.id)} />
    </aside>
  );
}
