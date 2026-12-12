/**
 * 5.8 の10・D-100：PC の形（幅の広い画面）の、左のサイドバーと右の詳細。
 * 見た目は D-191〜D-195：すりガラスの列、文字だけのアイコンを使わない（線のアイコンと「動かせるか」の点）、
 * よく使う操作（ホーム・新しい会話・社長室・判断待ち）をいつも同じ場所に置く。
 */
import type { ConversationView, DirectoryMemberView, TaskView } from "@aicoop/shared/api";
import type { ReactNode } from "react";
import { useBackgrounds } from "../lib/backgrounds.tsx";
import { useBoard } from "../lib/board-data.tsx";
import {
  type ChatDataValue,
  findGroup,
  findMember,
  latestConversation,
  targetOf,
  useChatData,
} from "../lib/chat-data.tsx";
import { useApp } from "../lib/context.tsx";
import { actOutsideDecisions } from "../lib/decisions.ts";
import { statusLabel, TASK_STATUS_LABELS } from "../lib/labels.ts";
import { ACCESS_LABELS } from "../lib/org.ts";
import { usePending } from "../lib/pending.tsx";
import { useResource } from "../lib/resource.ts";
import { hrefOf, type Route, type TalkTarget } from "../lib/router.ts";
import { type BackgroundId, sceneOf } from "../lib/scene.ts";
import { BackgroundPicker } from "./BackgroundPicker.tsx";
import { Busy, Icon, type IconName, RunDot, Unread } from "./icons.tsx";
import { MemberSessions } from "./Sessions.tsx";
import { SetupHint } from "./SetupHint.tsx";
import { SafeText } from "./text.tsx";
import { StatusText, TimeText } from "./ui.tsx";

/** サイドバーの「そのほか」（5.8 の10の2。ホームは上に移した。D-195） */
const OTHER_ITEMS: ReadonlyArray<{
  readonly href: string;
  readonly label: string;
  readonly match: readonly Route["name"][];
}> = [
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
  // 5.8 の11の12：新しいチャット・社員のセッション・分けて話す画面は、その社員
  if (route.name === "new-chat" || route.name === "sessions" || route.name === "fork") {
    return { kind: "member", id: route.member };
  }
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

/**
 * D-194・D-199：いまの画面の背景の絵（会話なら相手の部署、ほかは社長室＝部署 ceo）。
 * API の割り当て（オーナーの選択 → CEO の割り当て）→ 既定の順
 */
export function useScene(route: Route): BackgroundId {
  const chat = useChatData();
  const assigned = useBackgrounds()?.data?.groups;
  return sceneOf(useCurrentTarget(route), chat?.directory.data, assigned);
}

/** いま真ん中に開いている会話の ID（会話の画面なら道の ID、社長室・相手の画面なら、いちばん新しく話した会話） */
function currentConversation(
  route: Route,
  chat: ChatDataValue | null,
  target: TalkTarget,
): string | null {
  if (route.name === "chat") return route.id;
  if (route.name !== "talk" && route.name !== "office") return null;
  const list = chat?.conversations.data?.conversations ?? [];
  return latestConversation(list, target)?.id ?? null;
}

function same(a: TalkTarget | null, b: TalkTarget): boolean {
  return a !== null && a.kind === b.kind && a.id === b.id;
}

function Current({ on }: { on: boolean }) {
  return on ? <span className="sr-only">（開いています）</span> : null;
}

/** サイドバーの1行（線のアイコンか点・名前・右の印） */
function NavLink({
  href,
  current,
  lead,
  children,
  end,
}: {
  href: string;
  current: boolean;
  lead: ReactNode;
  children: ReactNode;
  end?: ReactNode;
}) {
  return (
    <a className="nav-item" href={href} aria-current={current ? "page" : undefined}>
      {lead}
      <span className="nav-label">{children}</span>
      {end !== undefined && end !== null && end !== false && <span className="nav-end">{end}</span>}
    </a>
  );
}

const lead = (name: IconName) => <Icon name={name} className="nav-icon" />;

/** 件数（Geist Mono の数字だけ。判断待ちはオレンジ。D-191・D-195） */
function Count({ n, attention, label }: { n: number | null; attention?: boolean; label: string }) {
  if (n === null || n <= 0) return null;
  return (
    <span className={attention === true ? "count count-attention" : "count"}>
      {n}
      <span className="sr-only">{label}</span>
    </span>
  );
}

export function Sidebar({ route }: { route: Route }) {
  const app = useApp();
  const board = useBoard();
  const chat = useChatData();
  const dir = chat?.directory.data;
  const current = useCurrentTarget(route);
  // D-337：決めること（決めることの画面と同じ件数）と対応待ちは分けて数える
  const decide = board.decisionCount;
  // D-337 の6：決めることに数えたもの（作業ツリー・ログインと資格だけの準備）は、対応待ちに重ねて数えない
  const act = board.loading
    ? null
    : actOutsideDecisions(
        board.board.act,
        board.decisions,
        app.relay === null ? (board.setup.data ?? null) : null,
      );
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
    const key = `member:${m.member_id}`;
    return (
      <li key={m.member_id}>
        <NavLink
          href={hrefOf({ name: "talk", target: t })}
          current={on}
          lead={<RunDot runnable={m.runnable} />}
          end={
            <>
              {!m.runnable && <span className="nav-note">動かせません</span>}
              <Busy on={busy.has(key)} />
              <Unread on={unread.has(key)} />
              <Current on={on} />
            </>
          }
        >
          <SafeText text={m.name} />
        </NavLink>
      </li>
    );
  };

  const groups = (dir?.groups ?? []).filter((g) => g.id !== "ceo");
  const others = OTHER_ITEMS.filter((i) => i.match.includes(route.name));
  const officeOn =
    route.name === "office" || (ceo !== null && current?.kind === "member" && current.id === ceo);

  return (
    <aside className="sidebar glass" aria-label="サイドバー">
      <div className="sb-head">
        {/* D-203：押すと端末の画面（スマホの登録・この端末）。前は「そのほか」→「端末」 */}
        <a
          className="sb-company"
          href="#/devices"
          aria-current={route.name === "devices" ? "page" : undefined}
          title="端末とスマホの登録"
        >
          <span className="sb-name">
            {company !== undefined ? <SafeText text={company} /> : "AIcoop"}
          </span>
          <span className="sb-sub">
            {app.session !== null
              ? (app.session.device?.name ?? "この PC（パスキーなし）")
              : "ログインを確かめられていません"}
          </span>
        </a>
        {app.session !== null && (
          <button
            type="button"
            className="iconbtn"
            aria-label="ログアウト"
            title="ログアウト"
            onClick={() => void app.logout()}
          >
            <Icon name="logout" />
          </button>
        )}
      </div>
      <nav className="sb-nav" aria-label="会話と画面">
        <ul className="sb-list">
          <li>
            <NavLink href="#/home" current={route.name === "home"} lead={lead("home")}>
              ホーム
            </NavLink>
          </li>
          <li>
            <NavLink
              href={hrefOf({ name: "overview" })}
              current={route.name === "overview"}
              lead={lead("overview")}
            >
              全体図
            </NavLink>
          </li>
          <li>
            <NavLink
              href={hrefOf({ name: "chats" })}
              current={route.name === "chats"}
              lead={lead("plus")}
            >
              新しい会話
            </NavLink>
          </li>
          {ceo !== null && (
            <li>
              <NavLink
                href="#/office"
                current={officeOn}
                lead={lead("office")}
                end={
                  <>
                    <Busy on={busy.has(`member:${ceo}`)} />
                    <Unread on={unread.has(`member:${ceo}`)} />
                  </>
                }
              >
                社長室
              </NavLink>
            </li>
          )}
        </ul>

        <h2 className="sr-only">部署</h2>
        {chat?.directory.error !== undefined && dir === undefined && (
          <p className="small muted sb-error">
            部署を読めませんでした（{chat.directory.error.message}）
          </p>
        )}
        {groups.map((g) => {
          const members = (dir?.members ?? []).filter((m) => m.group_id === g.id && !m.ceo);
          if (!g.room && members.length === 0) return null;
          const t: TalkTarget = { kind: "group", id: g.id };
          const on = same(current, t);
          const key = `group:${g.id}`;
          return (
            <div key={g.id} className="sb-group">
              <h3 className="sb-group-name">
                <SafeText text={g.name} />
              </h3>
              <ul className="sb-list">
                {g.room && (
                  <li>
                    <NavLink
                      href={hrefOf({ name: "talk", target: t })}
                      current={on}
                      lead={lead("room")}
                      end={
                        <>
                          <Busy on={busy.has(key)} />
                          <Unread on={unread.has(key)} />
                          <Current on={on} />
                        </>
                      }
                    >
                      部署の部屋
                    </NavLink>
                  </li>
                )}
                {members.map(member)}
              </ul>
            </div>
          );
        })}

        <div className="sb-bottom">
          <ul className="sb-list">
            <li>
              <NavLink
                href="#/pending"
                current={["pending", "hold", "grant", "tool-pin", "auto-approved"].includes(
                  route.name,
                )}
                lead={lead("clock")}
                end={<Count n={decide} attention label="件、あなたが決めることがあります" />}
              >
                決めること
              </NavLink>
            </li>
            <li>
              <NavLink
                href="#/home"
                current={false}
                lead={lead("inbox")}
                end={<Count n={act} label="件" />}
              >
                あなたの対応待ち
              </NavLink>
            </li>
            <li>
              <NavLink
                href="#/status"
                current={["status", "task", "new-task"].includes(route.name)}
                lead={lead("list")}
              >
                仕事
              </NavLink>
            </li>
            <li>
              <NavLink
                href="#/org"
                current={["org", "org-proposal"].includes(route.name)}
                lead={lead("org")}
                end={<Count n={proposals} attention label="件の提案が承認を待っています" />}
              >
                組織
              </NavLink>
            </li>
          </ul>
          <details className="sb-more" open={others.length > 0 ? true : undefined}>
            <summary className="nav-item">
              <Icon name="more" className="nav-icon" />
              <span className="nav-label">そのほか</span>
              <Icon name="chevron" size={14} className="sb-more-chev" />
            </summary>
            <ul className="sb-list sb-more-list">
              {OTHER_ITEMS.map((item) => {
                const on = item.match.includes(route.name);
                return (
                  <li key={item.href}>
                    <a className="nav-item" href={item.href} aria-current={on ? "page" : undefined}>
                      <span className="nav-label">{item.label}</span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </details>
        </div>
      </nav>
    </aside>
  );
}

function TaskLines({ tasks }: { tasks: readonly TaskView[] }) {
  if (tasks.length === 0) return <p className="dt-text">いま動いている仕事はありません。</p>;
  return (
    <ul className="detail-tasks">
      {tasks.map((t) => (
        <li key={t.id}>
          <a className="dt-task" href={hrefOf({ name: "task", id: t.id })}>
            <SafeText text={Array.from(t.purpose).slice(0, 60).join("")} />
          </a>
          <span className="dt-task-sub">
            <StatusText status={statusLabel(TASK_STATUS_LABELS, t.status)} />・{t.member_id}
          </span>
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
        <p className="dt-text muted">記憶を読めませんでした（{memory.error.message}）</p>
      ) : m === undefined ? (
        <p className="dt-text muted">記憶を読んでいます…</p>
      ) : !m.exists || files === 0 ? (
        <p className="dt-text">まだ記憶はありません（仕事をすると、社員が自分で書き足します）。</p>
      ) : (
        <p className="dt-text">
          ファイル {files}個{m.entries_truncated && "以上"}
          {last !== null && (
            <>
              ・最後に変わった <TimeText iso={last} />
            </>
          )}
        </p>
      )}
      <a className="textlink dt-link" href={hrefOf({ name: "memory-member", member: memberId })}>
        記憶を見る・消す・戻す
      </a>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="dt-sec">
      <h3>{title}</h3>
      {children}
    </section>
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
      <aside className="details glass" aria-label="詳細">
        <div className="dt-head">
          <h2>
            <SafeText text={m.name} />
          </h2>
          <p className="dt-state">
            <RunDot runnable={m.runnable} />
            {m.runnable ? (
              "動かせます"
            ) : (
              <span>
                いま動かせません
                {m.message !== null && (
                  <>
                    ：<SafeText text={m.message} />
                  </>
                )}
                <SetupHint step={m.setup_step} />
              </span>
            )}
          </p>
        </div>
        {/* 5.8 の11の12の1・D-250：社員のセッション（社員のセッションの画面では、真ん中に出すので出さない） */}
        {route.name !== "sessions" && (
          <MemberSessions
            key={m.member_id}
            memberId={m.member_id}
            currentConversation={currentConversation(route, chat, target)}
            currentThread={route.name === "fork" ? route.thread : null}
          />
        )}
        <dl className="meta dt-meta">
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
        </dl>
        <Section title="できる操作">
          {m.permissions.length === 0 ? (
            <p className="dt-text">
              {m.ceo
                ? "外のサービスは直接使いません。道具ゲートの道具（社員に仕事を頼む・状態を見る など）で動きます。"
                : "外のサービスの操作はありません。"}
            </p>
          ) : (
            <>
              <p className="dt-text">
                {m.permissions.length}件{holds > 0 && `（うち${holds}件はあなたの承認が要ります）`}
              </p>
              <ul className="perm-list">
                {m.permissions.map((p) => (
                  <li key={p.op}>
                    <code>{p.op}</code>
                    {/* D-254 の6：読む操作か書く操作か（前の版の制御サーバーの要約には無い） */}
                    {p.access !== undefined && (
                      <span className="tag">{ACCESS_LABELS[p.access] ?? p.access}</span>
                    )}
                    {p.mode === "hold" && <span className="tag tag-attention">承認が要る</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="dt-note">役職と部署の上限からの許可です（一時権限は含みません）。</p>
        </Section>
        {/* D-199 の2：社長室（CEO との会話）の背景は、部署 ceo の背景 */}
        {m.ceo && <BackgroundPicker groupId={m.group_id} />}
        <Section title="いま動いている仕事">
          <TaskLines tasks={active.filter((t) => t.member_id === m.member_id)} />
        </Section>
        <Section title="記憶">
          <MemorySummary key={m.member_id} memberId={m.member_id} />
        </Section>
      </aside>
    );
  }

  const g = findGroup(dir, target.id);
  if (g === undefined) return null;
  const members = (dir?.members ?? []).filter((m) => m.group_id === g.id);
  return (
    <aside className="details glass" aria-label="詳細">
      <div className="dt-head dt-head-room">
        <span className="dt-room-icon">
          <Icon name="room" size={18} />
        </span>
        <div>
          <h2>
            <SafeText text={g.name} />
          </h2>
          <p className="dt-state">部署の部屋・社員 {members.length}人</p>
        </div>
      </div>
      <dl className="meta dt-meta">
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
      <Section title="社員">
        <ul className="detail-members">
          {members.map((m) => (
            <li key={m.member_id}>
              <RunDot runnable={m.runnable} />
              <a href={hrefOf({ name: "talk", target: { kind: "member", id: m.member_id } })}>
                <SafeText text={m.name} />
              </a>
              <span className="dt-role">
                {m.role_name}
                {!m.runnable && "・いま動かせません"}
              </span>
            </li>
          ))}
        </ul>
      </Section>
      {/* D-199 の2：部署の部屋の背景 */}
      <BackgroundPicker groupId={g.id} />
      <Section title="いま動いている仕事">
        <TaskLines tasks={active.filter((t) => t.group_id === g.id)} />
      </Section>
      {/* D-203：部署・社員を足すまでを近くに。CEO・役員室には雇えない（5.15 の2） */}
      {g.id !== "ceo" && g.id !== "executives" && (
        <a className="quiet dt-action" href={hrefOf({ name: "org", hire: g.id })}>
          <Icon name="plus" size={14} />
          この部署に社員を雇う
        </a>
      )}
    </aside>
  );
}
