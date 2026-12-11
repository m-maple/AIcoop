/**
 * 承認アプリ（5.8）の外枠：ログインの確かめ、ナビゲーション、制御サーバーに届かないときの表示、
 * 新しい版の知らせ。画面はハッシュの道（`#/pending` など）で切り替える。
 */
import type { RestartResponse } from "@aicoop/shared/api";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type ApiFailure, createApiClient } from "./api/client.ts";
import { DetailsPane, Sidebar, useScene } from "./components/Desk.tsx";
import { Icon } from "./components/icons.tsx";
import { RepairBanner, RepairScreen } from "./components/Repair.tsx";
import { ServerRestartingScreen } from "./components/RestartServer.tsx";
import { type ServerStopped, ServerStoppedScreen } from "./components/StopServer.tsx";
import { ErrorBox } from "./components/ui.tsx";
import { BackgroundsProvider } from "./lib/backgrounds.tsx";
import { BoardProvider, useBoard } from "./lib/board-data.tsx";
import { createSnapshotCache } from "./lib/cache.ts";
import { ChatDataProvider, useChatData } from "./lib/chat-data.tsx";
import {
  AppContext,
  type AppContextValue,
  type AppDeps,
  type Session,
  useApp,
} from "./lib/context.tsx";
import { useWide } from "./lib/layout.ts";
import {
  isLookingAtTab,
  UNSUPPORTED_NOTIFIER,
  useAttentionNotifications,
  useConversationNotifications,
} from "./lib/notify.ts";
import { PendingProvider } from "./lib/pending.tsx";
import { RepairGate, type RepairState } from "./lib/repair.tsx";
import { toFailure } from "./lib/resource.ts";
import { navigate, parseRoute, type Route, useRoute } from "./lib/router.ts";
import { AuditScreen } from "./screens/AuditScreen.tsx";
import { AutoApprovedScreen } from "./screens/AutoApprovedScreen.tsx";
import { CeoScreen } from "./screens/CeoScreen.tsx";
import {
  ChatScreen,
  ChatsScreen,
  OfficeScreen,
  TalkScreen,
} from "./screens/ConversationScreen.tsx";
import { DevicesScreen } from "./screens/DevicesScreen.tsx";
import { GrantScreen } from "./screens/GrantScreen.tsx";
import { HoldScreen } from "./screens/HoldScreen.tsx";
import { HomeScreen } from "./screens/HomeScreen.tsx";
import { HostToolsScreen } from "./screens/HostToolsScreen.tsx";
import { LocalLoginScreen } from "./screens/LocalLoginScreen.tsx";
import { LoginScreen } from "./screens/LoginScreen.tsx";
import { MemoryMemberScreen, MemoryScreen } from "./screens/MemoryScreen.tsx";
import { NewTaskScreen } from "./screens/NewTaskScreen.tsx";
import { OrgProposalScreen, OrgScreen } from "./screens/OrgScreen.tsx";
import { OverviewScreen } from "./screens/OverviewScreen.tsx";
import { PairScreen } from "./screens/PairScreen.tsx";
import { PendingScreen } from "./screens/PendingScreen.tsx";
import { SecretsScreen } from "./screens/SecretsScreen.tsx";
import { ForkScreen, NewChatScreen, SessionsScreen } from "./screens/SessionsScreen.tsx";
import { SettingsScreen } from "./screens/SettingsScreen.tsx";
import { SetupScreen } from "./screens/SetupScreen.tsx";
import { StatusScreen } from "./screens/StatusScreen.tsx";
import { TaskScreen } from "./screens/TaskScreen.tsx";
import { ToolPinScreen } from "./screens/ToolPinScreen.tsx";
import { UsageScreen } from "./screens/UsageScreen.tsx";
import { WishesScreen } from "./screens/WishesScreen.tsx";

/** 新しい版の承認アプリ（Service Worker）の知らせ。main.tsx が渡す */
export interface UpdateSignal {
  subscribe(listener: () => void): () => void;
  available(): boolean;
  apply(): void;
}

type AuthState =
  | { readonly kind: "checking" }
  | { readonly kind: "logged_out"; readonly reason: string | null }
  | { readonly kind: "logged_in"; readonly session: Session }
  /** 制御サーバーに届かず、ログインしているか確かめられない（最後に見た状態を出す） */
  | { readonly kind: "unreachable" }
  | { readonly kind: "error"; readonly error: ApiFailure };

const SESSION_ENDED =
  "ログインの期限が切れたか、この端末が取り消されました。もう一度ログインしてください";

const NO_UPDATES: UpdateSignal = {
  subscribe: () => () => {},
  available: () => false,
  apply: () => {},
};

export function App({ deps, update = NO_UPDATES }: { deps: AppDeps; update?: UpdateSignal }) {
  const [auth, setAuth] = useState<AuthState>({ kind: "checking" });
  const [reachable, setReachable] = useState(true);
  // 5.16 の2・D-76：設定の画面の「止める」のあとは、最後の画面だけを出し、制御サーバーを読まない
  const [stopped, setStopped] = useState<ServerStopped | null>(null);
  // 5.16 の2・D-114：「起動し直す」のあとは、新しい制御サーバーを待つ画面だけを出す
  const [restarting, setRestarting] = useState<RestartResponse | null>(null);
  const finishRestart = useCallback(() => setRestarting(null), []);
  const cache = useMemo(() => createSnapshotCache(deps.storage), [deps.storage]);
  const relay = deps.relay ?? null;
  // 5.8 の10・D-100：幅の広い PC の画面だけ3列（スマホは幅にかかわらず今までの形）
  const wide = useWide(deps.wideMedia, relay !== null);

  const api = useMemo(
    () =>
      createApiClient({
        fetch: deps.fetch,
        onReachable: setReachable,
        onUnauthorized: () =>
          setAuth((prev) =>
            prev.kind === "logged_out"
              ? prev
              : { kind: "logged_out", reason: prev.kind === "logged_in" ? SESSION_ENDED : null },
          ),
      }),
    [deps.fetch],
  );

  const checkSession = useCallback(async () => {
    try {
      const me = await api.me();
      setAuth({ kind: "logged_in", session: me });
    } catch (e) {
      const failure = toFailure(e);
      if (failure.status === 401) return; // onUnauthorized がログインの画面にする
      if (failure.code === "offline") {
        setAuth((prev) => (prev.kind === "logged_in" ? prev : { kind: "unreachable" }));
        return;
      }
      setAuth({ kind: "error", error: failure });
    }
  }, [api]);

  // パスキーなしのログインの道（5.8 の9の2）で開いたときは、ログインの画面が確かめる（ログインの前に /auth/me を
  // 送ると、クッキーのない 401 でログインの結果を消してしまうため）。ログインの画面はすぐにアドレスからトークンを
  // 消すので、開いたときの道を覚えておく
  const [openedWithToken] = useState(() => {
    const first = parseRoute(window.location.hash);
    return first.name === "local-login" && first.token !== null;
  });

  useEffect(() => {
    if (openedWithToken) return;
    void checkSession();
  }, [checkSession, openedWithToken]);

  // 届かないあいだは、ときどき確かめ直す
  useEffect(() => {
    if (
      auth.kind !== "unreachable" ||
      deps.pollMs === null ||
      stopped !== null ||
      restarting !== null
    )
      return;
    const timer = setInterval(() => void checkSession(), deps.pollMs);
    return () => clearInterval(timer);
  }, [auth.kind, deps.pollMs, checkSession, stopped, restarting]);

  const endSession = useCallback(
    (reason: string) => {
      cache.clear();
      setAuth({ kind: "logged_out", reason });
    },
    [cache],
  );

  const ctx: AppContextValue = useMemo(
    () => ({
      api,
      passkeys: deps.passkeys,
      now: deps.now,
      timeZone: deps.timeZone,
      pollMs: deps.pollMs,
      hiddenPollMs: deps.pollMs === null ? null : (deps.hiddenPollMs ?? null),
      notifier: deps.notifier ?? UNSUPPORTED_NOTIFIER,
      relay,
      // スマホ（中継）は SSE を使わず、取りに行く（5.17 の7の1、D-158）
      openEvents: relay === null ? (deps.openEvents ?? null) : null,
      wide,
      cache,
      storage: deps.storage,
      reachable,
      session: auth.kind === "logged_in" ? auth.session : null,
      passkeyless: auth.kind === "logged_in" && auth.session.method === "local_session",
      onLoggedIn: (session) => setAuth({ kind: "logged_in", session }),
      logout: async () => {
        try {
          await api.logout();
        } catch {
          // 届かなくても、この画面からはログアウトする（クッキーは期限で切れる）
        }
        cache.clear();
        setAuth({ kind: "logged_out", reason: "ログアウトしました" });
      },
      endSession,
      serverStopped: setStopped,
      serverRestarting: setRestarting,
      restartPollMs: deps.restartPollMs ?? 1000,
      pairingPollMs: deps.pairingPollMs ?? 1000,
    }),
    [api, deps, cache, reachable, auth, endSession, relay, wide],
  );

  const route = useRoute();

  return (
    <AppContext.Provider value={ctx}>
      {stopped !== null ? (
        <StoppedShell done={stopped} />
      ) : restarting !== null ? (
        <BareShell title="AIcoop 承認（起動し直しています）">
          <ServerRestartingScreen restart={restarting} onFinished={finishRestart} />
        </BareShell>
      ) : (
        <Shell auth={auth} route={route} update={update} onRetry={checkSession} />
      )}
    </AppContext.Provider>
  );
}

/** 「止める」のあと（D-76）：ナビゲーション・警告・読み直しのない、最後の画面だけ */
function StoppedShell({ done }: { done: ServerStopped }) {
  return (
    <BareShell title="AIcoop 承認（止めました）">
      <ServerStoppedScreen done={done} />
    </BareShell>
  );
}

/** ナビゲーション・警告のない外枠（止めたあと・起動し直すあいだ。D-76・D-114） */
function BareShell({ title, children }: { title: string; children: ReactNode }) {
  useEffect(() => {
    document.title = title;
    // 待つ画面から戻ったら（ログインの画面を含む）、元の題名に戻す（D-114）
    return () => {
      document.title = "AIcoop 承認";
    };
  }, [title]);
  return (
    <>
      <header className="header">
        <p className="brand">
          <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" width="28" height="28" />
          <span>AIcoop 承認</span>
        </p>
      </header>
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </>
  );
}

function Shell({
  auth,
  route,
  update,
  onRetry,
}: {
  auth: AuthState;
  route: Route;
  update: UpdateSignal;
  onRetry: () => Promise<void>;
}) {
  const { passkeyless, wide, relay } = useApp();
  const mainRef = useRef<HTMLElement>(null);
  const routeKey = JSON.stringify(route);
  const first = useRef(true);

  // 画面が変わったら、読み上げのために本文へフォーカスを移す（はじめの表示では移さない）
  // biome-ignore lint/correctness/useExhaustiveDependencies: 道が変わったときだけ
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    mainRef.current?.focus();
    window.scrollTo?.(0, 0);
  }, [routeKey]);

  const signedIn = auth.kind === "logged_in" || auth.kind === "unreachable";

  // 5.8 の10・D-100：幅の広い PC の画面で、道を付けずに開いたら社長室から（CEO がいなければホームへ移る）
  const openedBare = useRef(/^#?\/?$/.test(window.location.hash));
  useEffect(() => {
    if (signedIn && wide && openedBare.current) {
      openedBare.current = false;
      navigate({ name: "office" });
    }
  }, [signedIn, wide]);

  let body: ReactNode;
  if (route.name === "local-login") {
    body = <LocalLoginScreen token={route.token} />;
  } else if (route.name === "pair") {
    body = <PairScreen code={route.code} relay={route.relay} />;
  } else if (auth.kind === "checking") {
    body = (
      <p className="muted" role="status">
        ログインしているか確かめています…
      </p>
    );
  } else if (auth.kind === "logged_out") {
    body = <LoginScreen reason={auth.reason} />;
  } else if (auth.kind === "error") {
    body = (
      <>
        <h1>承認アプリを始められません</h1>
        <ErrorBox error={auth.error} />
        <button type="button" onClick={() => void onRetry()}>
          もう一度確かめる
        </button>
      </>
    );
  } else {
    body = <RoutedScreen route={route} />;
  }

  const footer = (
    <footer className="footer">
      <p>
        {passkeyless
          ? "AIcoop 承認 — 承認も却下も、確かめの窓で押したあと、PC の制御サーバーが確かめてから効きます。"
          : auth.kind === "logged_in"
            ? "AIcoop 承認 — 承認も却下も、この端末のパスキーで署名し、PC の制御サーバーが確かめてから効きます。"
            : "AIcoop 承認 — 承認も却下も、PC の制御サーバーが確かめてから効きます。"}
      </p>
    </footer>
  );

  // 5.8 の10：PC の形（左のサイドバー・真ん中・右の詳細）。D-192：背景に部屋の絵、左右はすりガラス
  const desk = (
    <Desk route={route}>
      <button
        type="button"
        className="skip-link"
        onClick={() => {
          mainRef.current?.focus();
        }}
      >
        本文へ移る
      </button>
      <Sidebar route={route} />
      <div className={chatRoute(route) ? "desk-main sheet sheet-chat" : "desk-main sheet"}>
        <Banners update={update} />
        <main
          id="main"
          ref={mainRef}
          tabIndex={-1}
          className={chatRoute(route) ? "main-chat" : "main-page"}
        >
          {body}
          {!chatRoute(route) && footer}
        </main>
      </div>
      <DetailsPane route={route} />
    </Desk>
  );

  const content = (
    <>
      <button
        type="button"
        className="skip-link"
        onClick={() => {
          mainRef.current?.focus();
        }}
      >
        本文へ移る
      </button>
      <Header signedIn={signedIn} />
      <Banners update={update} />
      {signedIn && <Nav route={route} />}
      <main id="main" ref={mainRef} tabIndex={-1}>
        {body}
      </main>
      {footer}
    </>
  );

  if (!signedIn) return content;

  // 5.16 の3・D-139：修理モードでは、知らせ・「修理」「設定」だけのナビゲーション・修理の画面にする
  // （PC の3列・判断待ち・会話は、動かない道を読むので使わない）
  const repairContent = (repair: RepairState) => (
    <>
      <button
        type="button"
        className="skip-link"
        onClick={() => {
          mainRef.current?.focus();
        }}
      >
        本文へ移る
      </button>
      <RepairTitle />
      <Header signedIn={signedIn} />
      <RepairBanner repair={repair} />
      <Banners update={update} />
      <RepairNav route={route} />
      <main id="main" ref={mainRef} tabIndex={-1}>
        {route.name === "local-login" ? (
          <LocalLoginScreen token={route.token} />
        ) : route.name === "pair" ? (
          <PairScreen code={route.code} relay={route.relay} />
        ) : route.name === "settings" ? (
          <SettingsScreen {...(route.file !== undefined && { file: route.file })} />
        ) : (
          <RepairScreen repair={repair} />
        )}
      </main>
      {footer}
    </>
  );

  const inner = (
    <>
      <SetupGuide />
      <TitleCount />
      <AttentionNotifications />
      {wide ? desk : content}
    </>
  );
  return (
    <RepairGate>
      {(repair) =>
        repair !== null ? (
          repairContent(repair)
        ) : (
          <PendingProvider>
            <BoardProvider>
              {/* D-162：スマホ（中継）でも会話の一覧と会話の画面を使う。通知はプッシュで受ける（D-161） */}
              <ChatDataProvider>
                {/* 5.18・D-199：部署の背景（絵の割り当てと、選ぶ欄） */}
                <BackgroundsProvider>
                  {relay === null && <ConversationNotifications />}
                  {inner}
                </BackgroundsProvider>
              </ChatDataProvider>
            </BoardProvider>
          </PendingProvider>
        )
      }
    </RepairGate>
  );
}

/** D-192・D-194：3列の外枠。いまの相手の部署の絵を背景に敷く（CSS のクラス。インラインの style は使わない） */
function Desk({ route, children }: { route: Route; children: ReactNode }) {
  const scene = useScene(route);
  return <div className={`desk scene scene-${scene}`}>{children}</div>;
}

/** 修理モードのタブの題名（D-139） */
function RepairTitle() {
  useEffect(() => {
    document.title = "（修理モード）AIcoop 承認";
    return () => {
      document.title = "AIcoop 承認";
    };
  }, []);
  return null;
}

/** 修理モードのナビゲーション（D-139）：修理の画面と設定の画面だけ */
function RepairNav({ route }: { route: Route }) {
  const items = [
    { href: "#/home", label: "修理", current: route.name !== "settings" },
    { href: "#/settings", label: "設定", current: route.name === "settings" },
  ];
  return (
    <nav className="nav" aria-label="画面">
      <ul>
        {items.map((item) => (
          <li key={item.href}>
            <a href={item.href} aria-current={item.current ? "page" : undefined}>
              {item.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * 5.14 の3・D-104：ログインしたあと、Claude へのログインが済んでいなければ準備の画面に案内する（開いてから
 * 1回だけ。はじめの画面（ホーム・承認待ちの一覧・社長室）のときだけ。ほかの画面へのリンクで開いたときは、そのまま）。
 * 準備の確認は、ホームの分類（BoardProvider）が読んだものを使う。読めなければ案内しない
 */
/** 会話の画面（真ん中を高さいっぱいに使う） */
function chatRoute(route: Route): boolean {
  return (
    route.name === "office" ||
    route.name === "chat" ||
    route.name === "talk" ||
    route.name === "new-chat" ||
    route.name === "fork"
  );
}

function SetupGuide() {
  const board = useBoard();
  const guided = useRef(false);
  const setup = board.setup.data;
  useEffect(() => {
    if (setup === undefined || guided.current) return;
    guided.current = true;
    const first = parseRoute(window.location.hash).name;
    // D-104：CEO と話すのに要るのは Claude へのログインだけ。ほかの段階はあとでよい
    const claude = setup.steps.find((s) => s.id === "claude");
    const needsLogin = claude !== undefined ? !claude.ok : !setup.ready;
    if (needsLogin && (first === "home" || first === "pending" || first === "office")) {
      navigate({ name: "setup" });
    }
  }, [setup]);
  return null;
}

/**
 * 5.8 の7：タブの題名に、あなたの手が要るもの（判断待ち + 対応待ち）の件数を出す。狭い画面でも PC の形でも
 * 出す（D-114：起動し直したあとの待つ画面の題名も、ここで元に戻る）
 */
function TitleCount() {
  const board = useBoard();
  const attention = board.loading ? null : board.board.attention;
  useEffect(() => {
    document.title =
      attention !== null && attention > 0 ? `（${attention}）AIcoop 承認` : "AIcoop 承認";
  }, [attention]);
  return null;
}

/** 5.8 の8の1：判断待ち・対応待ちが増えたら、タブが裏にあるときにブラウザの通知を出す */
function AttentionNotifications() {
  const app = useApp();
  const board = useBoard();
  useAttentionNotifications({
    board: board.board,
    ready: board.complete,
    notifier: app.notifier,
    storage: app.storage,
    now: app.now,
    isLooking: isLookingAtTab,
    onOpen: () => {
      window.focus();
      navigate({ name: "home" });
    },
  });
  return null;
}

/** 5.8 の8の1・D-125：会話に新しい発言が来たら、タブが裏にあるときにブラウザの通知を出す（PC だけ） */
function ConversationNotifications() {
  const app = useApp();
  const chat = useChatData();
  useConversationNotifications({
    conversations: chat?.conversations.data?.conversations,
    notifier: app.notifier,
    storage: app.storage,
    now: app.now,
    isLooking: isLookingAtTab,
    onOpen: (conversationId) => {
      window.focus();
      navigate(conversationId === null ? { name: "office" } : { name: "chat", id: conversationId });
    },
  });
  return null;
}

function Header({ signedIn }: { signedIn: boolean }) {
  const app = useApp();
  return (
    <header className="header">
      <p className="brand">
        <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" width="28" height="28" />
        <span>AIcoop 承認</span>
      </p>
      {signedIn && (
        <div className="header-session">
          {app.session !== null ? (
            // D-203：押すと端末の画面（スマホの登録・この端末の取り消し）
            <a className="quiet header-device" href="#/devices" title="端末とスマホの登録">
              ログイン中：
              <strong>{app.session.device?.name ?? "この PC（パスキーなし）"}</strong>
            </a>
          ) : (
            <span className="muted small">ログインを確かめられていません</span>
          )}
          {app.session !== null && (
            <button type="button" className="button-small" onClick={() => void app.logout()}>
              ログアウト
            </button>
          )}
        </div>
      )}
    </header>
  );
}

function Banners({ update }: { update: UpdateSignal }) {
  const app = useApp();
  const updateAvailable = useSyncExternalStore(update.subscribe, update.available, () => false);
  return (
    <>
      {!app.reachable && (
        <div className="banner banner-offline" role="alert">
          <p>
            <Icon name="alert" className="notice-icon" />
            <strong>制御サーバーに届いていません。</strong>
            表示しているのは、最後に受け取った状態です。届くまで、承認・却下はできません。 PC で
            aicoop が動いているか（aicoop start）確かめてください。
          </p>
        </div>
      )}
      {updateAvailable && (
        <div className="banner banner-update" role="status">
          <p>
            新しい版の承認アプリがあります。
            <button type="button" className="button-small" onClick={() => update.apply()}>
              読み込み直す
            </button>
          </p>
        </div>
      )}
    </>
  );
}

const NAV_ITEMS: ReadonlyArray<{
  readonly href: string;
  readonly label: string;
  readonly match: readonly Route["name"][];
  /** PC のブラウザだけ（中継から呼べない道。スマホには出さない。5.14 の6・D-88・D-117・D-201） */
  readonly pcOnly?: true;
}> = [
  { href: "#/home", label: "ホーム", match: ["home"] },
  { href: "#/overview", label: "全体図", match: ["overview"], pcOnly: true },
  {
    href: "#/pending",
    label: "決めること",
    match: ["pending", "hold", "grant", "tool-pin", "auto-approved"],
  },
  { href: "#/status", label: "稼働状況", match: ["status", "task", "new-task"] },
  { href: "#/usage", label: "利用枠", match: ["usage"] },
  { href: "#/audit", label: "記録", match: ["audit"] },
  { href: "#/devices", label: "端末", match: ["devices"] },
  { href: "#/host-tools", label: "ホストの道具", match: ["host-tools"] },
  { href: "#/ceo", label: "CEO に頼む", match: ["ceo"] },
  // 5.8 の10の1：狭い PC の画面とスマホにも会話を出す（スマホは一覧と会話の画面だけ。D-162）
  {
    href: "#/chat",
    label: "会話",
    match: ["chats", "chat", "talk", "office", "new-chat", "sessions", "fork"],
  },
  // 5.15・D-117：組織（PC のブラウザだけ。中継からは 404）
  { href: "#/org", label: "組織", match: ["org", "org-proposal"], pcOnly: true },
  // 5.14 の3・4・5（PC のブラウザだけ）
  { href: "#/setup", label: "準備", match: ["setup"], pcOnly: true },
  { href: "#/settings", label: "設定", match: ["settings"], pcOnly: true },
  { href: "#/secrets", label: "資格", match: ["secrets"], pcOnly: true },
  // D-88：社員の記憶（PC のブラウザだけ）
  { href: "#/memory", label: "記憶", match: ["memory", "memory-member"], pcOnly: true },
  // 5.20・D-288：社員の要望（PC のブラウザだけ）
  { href: "#/wishes", label: "要望", match: ["wishes"], pcOnly: true },
];

function Nav({ route }: { route: Route }) {
  const board = useBoard();
  const app = useApp();
  // D-337：決めることの件数（スマホは中継から読めるものだけ）
  const count = board.decisionCount;
  // 5.8 の7：あなたの手が要るもの（判断待ち + 対応待ち）
  const attention = board.loading ? null : board.board.attention;
  // D-124・D-162：未読の会話の数
  const chat = useChatData();
  const unread = chat?.conversations.data?.conversations.filter((c) => c.unread).length ?? 0;

  return (
    <nav className="nav" aria-label="画面">
      <ul>
        {NAV_ITEMS.filter(
          // 5.8 の4 (8)：CEO がいない（A-4）・動かせないときは「CEO に頼む」を出さない（D-33）
          (item) =>
            (item.href !== "#/ceo" || (board.status.data?.ceo ?? null) !== null) &&
            // D-162：スマホにも「会話」は出す。中継から 404 の道（組織・準備・設定・資格・記憶）は
            // 出さない（D-117・5.14 の6・D-88。D-201：押しても使えないものを並べない）
            (item.pcOnly !== true || app.relay === null),
        ).map((item) => {
          const current = item.match.includes(route.name);
          return (
            <li key={item.href}>
              <a href={item.href} aria-current={current ? "page" : undefined}>
                {item.label}
                {item.href === "#/chat" && unread > 0 && (
                  <span className="count count-attention">
                    {unread}
                    <span className="sr-only">件の会話が未読です</span>
                  </span>
                )}
                {item.href === "#/home" && attention !== null && attention > 0 && (
                  <span className="count count-attention">
                    {attention}
                    <span className="sr-only">件、あなたの手が要ります</span>
                  </span>
                )}
                {item.href === "#/pending" && count !== null && count > 0 && (
                  <span className="count">
                    {count}
                    <span className="sr-only">件</span>
                  </span>
                )}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function RoutedScreen({ route }: { route: Route }) {
  switch (route.name) {
    case "home":
      return <HomeScreen />;
    case "pending":
      return <PendingScreen />;
    case "hold":
      return <HoldScreen key={route.id} id={route.id} />;
    case "grant":
      return <GrantScreen key={route.id} id={route.id} />;
    case "tool-pin":
      return <ToolPinScreen key={route.id} id={route.id} />;
    case "auto-approved":
      return <AutoApprovedScreen key={route.id} id={route.id} />;
    case "status":
      return <StatusScreen />;
    case "task":
      return <TaskScreen key={route.id} id={route.id} />;
    case "new-task":
      return <NewTaskScreen key={route.from ?? ""} from={route.from} />;
    case "usage":
      return <UsageScreen />;
    case "audit":
      return <AuditScreen />;
    case "devices":
      return <DevicesScreen />;
    case "host-tools":
      return <HostToolsScreen />;
    case "memory":
      return <MemoryScreen />;
    case "memory-member":
      return <MemoryMemberScreen key={route.member} member={route.member} />;
    case "org":
      return <OrgScreen {...(route.hire !== undefined && { hire: route.hire })} />;
    case "org-proposal":
      return <OrgProposalScreen key={route.id} id={route.id} />;
    case "ceo":
      return <CeoScreen />;
    case "office":
      return <OfficeScreen />;
    case "overview":
      return <OverviewScreen />;
    case "chats":
      return <ChatsScreen />;
    case "chat":
      return <ChatScreen key={route.id} id={route.id} />;
    case "talk":
      return <TalkScreen key={`${route.target.kind}:${route.target.id}`} target={route.target} />;
    case "new-chat":
      return <NewChatScreen key={route.member} member={route.member} />;
    case "sessions":
      return <SessionsScreen key={route.member} member={route.member} />;
    case "fork":
      return (
        <ForkScreen
          key={`${route.member}:${route.thread}`}
          member={route.member}
          thread={route.thread}
        />
      );
    case "setup":
      return <SetupScreen />;
    case "settings":
      return <SettingsScreen {...(route.file !== undefined && { file: route.file })} />;
    case "secrets":
      // 道の ID が変わったら（決めることの別の資格の行から開いたら）、入力を作り直す
      return <SecretsScreen key={route.id ?? ""} initialId={route.id} />;
    case "wishes":
      return <WishesScreen />;
    case "pair":
      return <PairScreen code={route.code} relay={route.relay} />;
    case "local-login":
      return <LocalLoginScreen token={route.token} />;
    case "not-found":
      return (
        <>
          <h1>その画面はありません</h1>
          <p>
            アドレスが正しいか確かめてください。<a href="#/home">ホームへ</a>
          </p>
        </>
      );
  }
}
