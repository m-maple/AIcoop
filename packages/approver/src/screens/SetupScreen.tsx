/**
 * 準備の画面（5.14 の3）：会社の名前 → Claude へのログイン → GitHub → 箱のイメージ の順に並べ、
 * 済んだ項目に印を付ける。何度でも開き直せる（`#/setup`）。項目は `aicoop check` の「準備の確認」と同じ。
 *
 * - 設定・資格を変えるものは、どれも変更を作ってからパスキーで署名して保存する（ConfigChangeReview・
 *   SecretChangeReview。5.14 の4の3・5）
 * - Claude へのログイン：オーナーがホストで、AI 社員専用の場所に公式の Claude Code でログインする手順（`aicoop login`。D-89）を出し、
 *   「確かめる」で準備の確認をやり直す。ログインの URL・コード・トークンはこの画面に来ない（D-77）
 * - 「ログインの窓を開く」（D-105・D-106）：WSL2 なら制御サーバーが Windows の側に窓を開く。開いたら3秒ごとに
 *   準備の確認を読み直し（10分まで）、済んだら次の段へ移る（D-107）
 * - GitHub の資格の欄は type=password で、React の状態に入れず、送る前に空にする（資格の画面と同じ。ST-25）
 * - 箱のイメージは、要るものを制御サーバーが自動で作る（D-346）。この段は、イメージごとの状態と進み具合を出し、
 *   作れなかったものに「もう一度作る」を出す（D-349・D-350 の3）。手で作り直すこともできる（D-150）
 * - PC のブラウザだけ（5.14 の6）
 */
import {
  type ApprovalAssertResponse,
  CLAUDE_VERSION_PATTERN,
  type CreateConfigChangeResponse,
  type CreateSecretChangeResponse,
  type ImageAutoState,
  type ImageAutoTargetView,
  type ImageAutoView,
  type ImageBuildRequest,
  type ImageBuildView,
  type ImageGroupView,
  isRepositoryPattern,
  type LoginTerminalResponse,
  MAX_COMPANY_NAME_CHARS,
  MAX_SETUP_REPOSITORIES,
  type SecretKindName,
  type SetupClaudeView,
  type SetupItem,
  type SetupResponse,
  type SetupStep,
  type SetupStepId,
} from "@aicoop/shared/api";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { ConfigChangeReview, SecretChangeReview } from "../components/ChangeReview.tsx";
import { Icon } from "../components/icons.tsx";
import { SafeText } from "../components/text.tsx";
import { ErrorBox, LoadFailed, Loading, StatusText, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import type { StatusLabel } from "../lib/labels.ts";
import { toFailure, useResource } from "../lib/resource.ts";
import { kindLabel, SECRET_FIELDS, secretValue } from "../lib/secret-form.ts";
import { signPhrase } from "../lib/sign-words.ts";

const STEP_TITLE: Readonly<Record<SetupStepId, string>> = {
  company: "会社の名前",
  claude: "Claude へのログイン",
  github: "GitHub",
  image: "箱のイメージ",
};

/** 雛形の会社の名前（D-30。daemon の DEFAULT_COMPANY_NAME と同じ） */
const PLACEHOLDER_COMPANY_NAME = "わたしの会社";

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * 段の「済み・まだ」（D-200：点と言葉。記号は使わない）。制御サーバーが自動で進めているだけのもの
 * （箱のイメージを作っている。D-350 の2）は「作っています」
 */
function StepMark({ ok, working = false }: { readonly ok: boolean; readonly working?: boolean }) {
  return (
    <StatusText
      status={
        working
          ? { label: "作っています", tone: "active" }
          : ok
            ? { label: "済み", tone: "ok" }
            : { label: "まだ", tone: "wait" }
      }
    />
  );
}

/** D-350 の2：段が、自動で進めているだけで済んでいる（オーナーのすることはない） */
const stepWorking = (step: SetupStep | undefined) =>
  step?.ok === true && step.items.some((i) => !i.ok && i.working === true);

function Items({ items }: { readonly items: readonly SetupItem[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="setup-items">
      {items.map((item) => {
        const working = !item.ok && item.working === true;
        return (
          <li
            key={item.id}
            className={
              item.ok ? "setup-item is-ok" : working ? "setup-item is-working" : "setup-item"
            }
          >
            <span className="status-dot" aria-hidden="true" />
            <span>
              <span className="sr-only">
                {item.ok ? "済み：" : working ? "作っています：" : "まだ："}
              </span>
              <SafeText text={item.message} />
              {!item.ok && item.hint !== undefined && (
                <span className="muted small">
                  {" "}
                  （<SafeText text={item.hint} />）
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Step({
  n,
  id,
  data,
  children,
}: {
  readonly n: number;
  readonly id: SetupStepId;
  readonly data: SetupResponse;
  readonly children: ReactNode;
}) {
  const step = data.steps.find((s) => s.id === id);
  const headingId = `setup-${id}-heading`;
  return (
    <section className="setup-step" aria-labelledby={headingId}>
      <h2 id={headingId} tabIndex={-1}>
        {n}. {STEP_TITLE[id]} <StepMark ok={step?.ok ?? false} working={stepWorking(step)} />
      </h2>
      <Items items={step?.items ?? []} />
      {children}
    </section>
  );
}

export function SetupScreen() {
  const app = useApp();
  const setup = useResource(() => app.api.setup(), { key: "setup", poll: false });
  const data = setup.data;
  const reload = () => void setup.reload();

  return (
    <>
      <h1>準備</h1>
      <p className="lead">
        AI
        社員が動けるように、上から順に用意します。済んだものには「済み」が付きます。あとから何度でも、この画面を開き直せます。
      </p>
      <p className="notice notice-ok">
        CEO と話すのに要るのは Claude へのログインだけです。GitHub
        と箱のイメージは、社員に開発などの仕事を頼むときまでに済ませれば大丈夫です。
      </p>
      {data === undefined ? (
        setup.error !== undefined ? (
          <LoadFailed error={setup.error} what="準備の確認" />
        ) : (
          <Loading what="準備の確認" />
        )
      ) : (
        <>
          {data.ready ? (
            <p className="notice notice-ok" role="status">
              <Icon name="check" className="notice-icon" />
              準備ができています。<a href="#/status">稼働状況</a>
              で、AI 社員の仕事を見られます。
            </p>
          ) : (
            <ol className="setup-overview" aria-label="準備の進み具合">
              {data.steps.map((s, i) => (
                <li key={s.id}>
                  {/* D-203：押すと、その段へ移る（道は変えない） */}
                  <button
                    type="button"
                    className="setup-jump"
                    onClick={() => {
                      const h = document.getElementById(`setup-${s.id}-heading`);
                      h?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                      h?.focus();
                    }}
                  >
                    <span className="setup-jump-n">{i + 1}</span>
                    <span className="setup-jump-label">{STEP_TITLE[s.id]}</span>
                    <StepMark ok={s.ok} working={stepWorking(s)} />
                  </button>
                </li>
              ))}
            </ol>
          )}
          <Step n={1} id="company" data={data}>
            <CompanyForm current={data.company.name} onSaved={reload} />
          </Step>
          <Step n={2} id="claude" data={data}>
            <ClaudeLogin
              claude={data.claude}
              ok={data.steps.find((s) => s.id === "claude")?.ok ?? false}
              onCheck={reload}
            />
          </Step>
          <Step n={3} id="github" data={data}>
            <GitHubForms data={data} onSaved={reload} />
          </Step>
          <Step n={4} id="image" data={data}>
            <ImageBuild
              initial={data.image_build}
              groups={data.image_groups}
              auto={data.image_auto}
              onFinished={reload}
            />
          </Step>
          {data.others.length > 0 && (
            <section aria-labelledby="setup-others-heading">
              <h2 id="setup-others-heading">ほかの準備</h2>
              <Items items={data.others} />
              <p className="muted small">
                ほかのサービスの資格は、<a href="#/secrets">資格</a>の画面で登録します。
              </p>
            </section>
          )}
        </>
      )}
    </>
  );
}

// ---- 1. 会社の名前 ----

function CompanyForm({
  current,
  onSaved,
}: {
  readonly current: string;
  readonly onSaved: () => void;
}) {
  const app = useApp();
  const field = useId();
  const [name, setName] = useState(current === PLACEHOLDER_COMPANY_NAME ? "" : current);
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [change, setChange] = useState<CreateConfigChangeResponse | null>(null);

  const submit = async () => {
    const value = name.trim();
    setProblem(null);
    setFailure(null);
    if (value === "") return setProblem("会社の名前を入れてください");
    if (CONTROL.test(value)) return setProblem("会社の名前に、改行や制御文字は使えません");
    if ([...value].length > MAX_COMPANY_NAME_CHARS) {
      return setProblem(`会社の名前は${MAX_COMPANY_NAME_CHARS}文字までにしてください`);
    }
    if (value === current) return setProblem("いまの名前と同じです");
    setBusy(true);
    try {
      setChange(await app.api.setupCompany({ name: value }));
    } catch (e) {
      setFailure(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p>
        承認アプリに出す会社の名前です（<code>aicoop.yaml</code> の <code>company.name</code>
        ）。いまは「
        <SafeText text={current} />
        」です。
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="field">
          <label htmlFor={field}>会社の名前</label>
          <input
            id={field}
            type="text"
            value={name}
            maxLength={MAX_COMPANY_NAME_CHARS * 2}
            autoComplete="organization"
            onChange={(e) => {
              setName(e.target.value);
              setChange(null);
            }}
          />
        </div>
        <button type="submit" disabled={busy}>
          名前を変える変更を作る
        </button>
      </form>
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          {problem}
        </p>
      )}
      {failure !== null && <ErrorBox error={failure} title="変更を作れませんでした" />}
      {change !== null && (
        <ConfigChangeReview
          key={change.id}
          id={change.id}
          summary={change.summary}
          warnings={change.warnings}
          expiresAt={change.expires_at}
          onSettled={(r: ApprovalAssertResponse | null) => {
            if (r !== null) onSaved();
          }}
        />
      )}
    </>
  );
}

// ---- 2. Claude へのログイン ----

/**
 * D-77：オーナーがホストで公式の Claude Code に自分でログインする手順を出し、「確かめる」で準備の確認をやり直す。
 * ログインの URL・コード・トークンは、この画面に出さず、受け取らない
 */
function ClaudeLogin({
  claude,
  ok,
  onCheck,
}: {
  readonly claude: SetupClaudeView;
  readonly ok: boolean;
  readonly onCheck: () => void;
}) {
  if (!claude.supported) {
    return (
      <p className="muted">
        この PC（macOS など）では、まだ AI 社員に Claude のログインを渡せません（macOS の Claude
        Code はログインをキーチェーンに置くため）。いまは Linux か、Windows の WSL2 で aicoop
        を動かしてください。
      </p>
    );
  }
  return (
    <>
      <p>
        AI 社員は、オーナーが<strong>公式の Claude Code</strong>
        で、AI 社員専用の場所にログインしたものを使います（オーナー個人の Claude Code
        のログインとは別です）。AIcoop はトークンを受け取りません。
      </p>
      <LoginWindowButton target="claude" ok={ok} onCheck={onCheck} next={CLAUDE_DONE_ID} />
      {!ok && (
        <ol>
          <li>
            {claude.where === "wsl"
              ? "Windows のスタートメニューから「Ubuntu」を開きます（AIcoop が動いている WSL2 の中です）。"
              : "AIcoop を動かしているこの PC で、ターミナルを開きます。"}
          </li>
          <li>
            <code>{claude.login_command}</code> を実行し、開いたブラウザで Claude
            のアカウントにログインします（AI 社員専用のログインの場所に保存されます）。
          </li>
          <li>終わったら、下の「ログインしたので確かめる」を押します。</li>
        </ol>
      )}
      {claude.legacy_secret && (
        <p className="notice notice-warn" role="note">
          前の版で登録した Claude のトークン（資格 <code>anthropic</code>
          ）が残っています。いまは使いません。
          <a href="#/secrets">資格</a>の画面か <code>aicoop secret rm anthropic</code>{" "}
          で消し、Claude のアカウントの設定で、そのトークンを取り消してください。
        </p>
      )}
      <button type="button" className={ok ? "secondary" : "primary"} onClick={onCheck}>
        {ok ? "もう一度確かめる" : "ログインしたので確かめる"}
      </button>
    </>
  );
}

/** D-107：窓を開いたあと、準備の確認を読み直す間隔と、読み直す長さ */
export const LOGIN_POLL_MS = 3000;
export const LOGIN_POLL_LIMIT_MS = 10 * 60 * 1000;

type WindowState =
  | { readonly kind: "idle" }
  | { readonly kind: "opening" }
  | { readonly kind: "waiting"; readonly message: string }
  | { readonly kind: "manual"; readonly response: LoginTerminalResponse }
  | { readonly kind: "timeout" }
  | { readonly kind: "failed"; readonly error: ApiFailure }
  /** 窓でのログインが済んだ（Claude のときは、CEO と話せることを知らせる。D-104） */
  | { readonly kind: "done" };

/** Claude のログインが済んだ知らせの id（済んだらここへフォーカスを移す） */
const CLAUDE_DONE_ID = "setup-claude-done";

/**
 * D-105〜D-107：「ログインの窓を開く」。ログインそのものは窓の中の公式の Claude Code・gh がするので、
 * この画面は窓を開くよう頼み、済むまで準備の確認を読み直すだけ
 */
function LoginWindowButton({
  target,
  ok,
  onCheck,
  next,
}: {
  readonly target: "claude" | "github";
  readonly ok: boolean;
  readonly onCheck: () => void;
  /** 済んだら移る先の id（Claude は済んだ知らせ、GitHub は次の段の見出し） */
  readonly next: string;
}) {
  const app = useApp();
  const [state, setState] = useState<WindowState>({ kind: "idle" });
  const waiting = state.kind === "waiting";
  // 読み直すたびに onCheck は作り直されるので、読み直しの時計は作り直さない
  const check = useRef(onCheck);
  check.current = onCheck;

  useEffect(() => {
    if (!waiting || ok) return;
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - started >= LOGIN_POLL_LIMIT_MS) {
        window.clearInterval(timer);
        setState({ kind: "timeout" });
        return;
      }
      check.current();
    }, LOGIN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [waiting, ok]);

  useEffect(() => {
    if (!waiting || !ok) return;
    setState({ kind: "done" });
  }, [waiting, ok]);

  useEffect(() => {
    if (state.kind === "done") document.getElementById(next)?.focus();
  }, [state.kind, next]);

  const open = async () => {
    setState({ kind: "opening" });
    try {
      const res = await app.api.openLoginTerminal(target);
      setState(
        res.opened ? { kind: "waiting", message: res.message } : { kind: "manual", response: res },
      );
    } catch (e) {
      setState({ kind: "failed", error: toFailure(e) });
    }
  };

  if (ok) {
    // D-104：CEO と話すのに要るのは Claude へのログインだけなので、済んだら社長室へ案内する
    if (state.kind !== "done" || target !== "claude") return null;
    return (
      <p className="notice notice-ok" role="status" id={CLAUDE_DONE_ID} tabIndex={-1}>
        <Icon name="check" className="notice-icon" />
        Claude にログインしました。これで CEO と話せます：<a href="#/office">社長室で CEO と話す</a>
        。GitHub と箱のイメージは、社員に仕事を頼むときまでに済ませれば大丈夫です。
      </p>
    );
  }
  return (
    <div className="setup-sub">
      <button
        type="button"
        className="primary"
        onClick={() => void open()}
        disabled={state.kind === "opening" || waiting}
      >
        ログインの窓を開く
      </button>
      {state.kind === "waiting" && (
        <p className="notice notice-info" role="status">
          <SafeText text={state.message} />
        </p>
      )}
      {state.kind === "manual" && (
        <p className="notice notice-warn" role="status">
          <SafeText text={state.response.message} />（<code>{state.response.command}</code>）
        </p>
      )}
      {state.kind === "timeout" && (
        <p className="notice notice-warn" role="status">
          10分たっても、ログインを確かめられませんでした。窓でログインが済んだら、確かめるボタンを押してください。
        </p>
      )}
      {state.kind === "failed" && (
        <ErrorBox error={state.error} title="ログインの窓を開けませんでした" />
      )}
    </div>
  );
}

// ---- 3. GitHub ----

const GITHUB_KINDS: ReadonlyArray<SecretKindName> = ["static_token", "github_app"];

function GitHubForms({
  data,
  onSaved,
}: {
  readonly data: SetupResponse;
  readonly onSaved: () => void;
}) {
  const secretForm = (
    <GitHubSecretForm
      secretId={data.github.secret_id}
      current={data.github.secret_kind}
      onSaved={onSaved}
    />
  );
  return (
    <>
      {data.github.uses_gh ? (
        <>
          <GhLoginPanel gh={data.github.gh} onRecheck={onSaved} />
          <details className="setup-sub">
            <summary>ほかの方法：トークン・GitHub App を貼り付ける</summary>
            {secretForm}
          </details>
        </>
      ) : (
        secretForm
      )}
      <RepositoriesForm
        placeholder={data.github.placeholder}
        current={data.github.repositories}
        onSaved={onSaved}
      />
    </>
  );
}

/** 広すぎるスコープ（D-83。daemon の broadGhScopes と同じ） */
const BROAD_SCOPES = new Set(["delete_repo", "site_admin", "write:org", "user", "delete:packages"]);

/** D-81：GitHub CLI（gh）のログインを使う道。トークンはこの画面にも daemon の応答にも出ない */
function GhLoginPanel({
  gh,
  onRecheck,
}: {
  readonly gh: SetupResponse["github"]["gh"];
  readonly onRecheck: () => void;
}) {
  const broad = (gh?.scopes ?? []).filter((s) => BROAD_SCOPES.has(s) || s.startsWith("admin:"));
  return (
    <div className="setup-sub">
      <h3>GitHub CLI でログインする（おすすめ）</h3>
      {gh === null ? (
        <p>GitHub CLI（gh）のログインを確かめられませんでした。</p>
      ) : !gh.installed ? (
        <p>GitHub CLI（gh）が入っていません。</p>
      ) : !gh.logged_in ? (
        <p>GitHub CLI（gh）は入っていますが、github.com にログインしていません。</p>
      ) : (
        <p className="notice notice-ok">
          <Icon name="check" className="notice-icon" />
          GitHub CLI のログイン{gh.login !== null && <>（アカウント {gh.login}）</>}
          でつながっています。AIcoop はトークンを写さず、使うときに gh から受け取ります。
        </p>
      )}
      {(gh === null || !gh.logged_in) && (
        <ol>
          {(gh === null || !gh.installed) && (
            <li>
              Ubuntu（AIcoop が動いている場所）のターミナルで <code>sudo apt install gh</code>{" "}
              を実行する
            </li>
          )}
          <li>
            同じターミナルで <code>gh auth login</code>{" "}
            を実行し、GitHub.com・HTTPS・ブラウザでログインを選ぶ
          </li>
          <li>終わったら「確かめ直す」を押す</li>
        </ol>
      )}
      <LoginWindowButton
        target="github"
        ok={gh?.logged_in === true}
        onCheck={onRecheck}
        next="setup-image-heading"
      />
      {gh?.logged_in === true && broad.length > 0 && (
        <p className="notice notice-error" role="alert">
          トークンに、AI に要らない強いスコープ（{broad.join("・")}）があります。Ubuntu で{" "}
          <code>gh auth refresh -h github.com --remove-scopes {broad.join(",")}</code>{" "}
          を実行して外してください。
        </p>
      )}
      {gh?.logged_in === true && broad.length === 0 && gh.scopes?.includes("workflow") === true && (
        <p className="muted small">
          トークンに workflow スコープがあります（gh auth login の既定）。許可したリポジトリへの
          push で .github/workflows/ も書き換えられます。外すなら{" "}
          <code>gh auth refresh -h github.com --remove-scopes workflow</code>。
        </p>
      )}
      <p className="muted small">
        gh のトークンはあなたの全部のリポジトリに使えるので、AIcoop
        は下で許可したリポジトリへのリクエストにだけ付けます。
      </p>
      <button type="button" onClick={onRecheck}>
        確かめ直す
      </button>
    </div>
  );
}

function GitHubSecretForm({
  secretId,
  current,
  onSaved,
}: {
  readonly secretId: string;
  readonly current: SecretKindName | null;
  readonly onSaved: () => void;
}) {
  const app = useApp();
  const kindField = useId();
  const fieldId = useId();
  const [kind, setKind] = useState<SecretKindName>(
    current === "github_app" ? "github_app" : "static_token",
  );
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [change, setChange] = useState<CreateSecretChangeResponse | null>(null);

  const submit = async () => {
    const values: Record<string, string> = {};
    for (const f of SECRET_FIELDS[kind]) {
      const el = inputs.current[f.key];
      values[f.key] = el?.value ?? "";
      if (el) el.value = "";
    }
    setProblem(null);
    setFailure(null);
    setChange(null);
    const empty = SECRET_FIELDS[kind].filter((f) => (values[f.key] ?? "").trim() === "");
    if (empty.length > 0) {
      return setProblem(
        `${empty.map((f) => f.label).join("・")}が空です。入力した中身は消しました`,
      );
    }
    setBusy(true);
    try {
      setChange(
        await app.api.createSecretChange({
          id: secretId,
          kind,
          value: secretValue(kind, values),
        }),
      );
    } catch (e) {
      setFailure(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="setup-sub">
      <h3>資格</h3>
      <p>
        {current === null ? (
          "GitHub の資格は、まだ登録されていません。"
        ) : (
          <>いまは {kindLabel(current)} が登録されています。置き換えるなら、下に貼り付けます。</>
        )}{" "}
        fine-grained の個人用トークン（static_token）か、GitHub App（github_app）を使います。
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        autoComplete="off"
      >
        <div className="field">
          <label htmlFor={kindField}>資格の種類</label>
          <select
            id={kindField}
            value={kind}
            onChange={(e) => setKind(e.target.value as SecretKindName)}
          >
            {GITHUB_KINDS.map((k) => (
              <option key={k} value={k}>
                {kindLabel(k)}
              </option>
            ))}
          </select>
        </div>
        {SECRET_FIELDS[kind].map((f) => (
          <div className="field" key={`${kind}-${f.key}`}>
            <label htmlFor={`${fieldId}-${f.key}`}>{f.label}</label>
            <input
              id={`${fieldId}-${f.key}`}
              ref={(el) => {
                inputs.current[f.key] = el;
              }}
              type={f.secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              data-1p-ignore=""
              data-lpignore="true"
            />
            {f.hint !== undefined && <p className="muted small">{f.hint}</p>}
          </div>
        ))}
        <button type="submit" disabled={busy}>
          GitHub の資格の変更を作る
        </button>
        <p className="muted small">
          押すと、入力した中身はすぐにこの画面から消します。{signPhrase(app.passkeyless)}
          するまで資格は変わりません。
        </p>
      </form>
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          {problem}
        </p>
      )}
      {failure !== null && <ErrorBox error={failure} title="変更を作れませんでした" />}
      {change !== null && (
        <SecretChangeReview
          key={change.id}
          id={change.id}
          summary={change.summary}
          expiresAt={change.expires_at}
          onSettled={(r) => {
            if (r !== null) onSaved();
          }}
        />
      )}
    </div>
  );
}

function RepositoriesForm({
  placeholder,
  current,
  onSaved,
}: {
  readonly placeholder: boolean;
  readonly current: readonly string[];
  readonly onSaved: () => void;
}) {
  const app = useApp();
  const field = useId();
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [change, setChange] = useState<CreateConfigChangeResponse | null>(null);

  const submit = async () => {
    const list = text
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter((s) => s !== "");
    setProblem(null);
    setFailure(null);
    if (list.length === 0) return setProblem("リポジトリを1つ以上入れてください");
    if (list.length > MAX_SETUP_REPOSITORIES) {
      return setProblem(`リポジトリは ${MAX_SETUP_REPOSITORIES} 個までです`);
    }
    const bad = list.filter((r) => !isRepositoryPattern(r));
    if (bad.length > 0) {
      return setProblem(
        `形が違います：${bad.slice(0, 3).join("、")}。owner/repo か owner/*（owner は GitHub のユーザー名か組織名）で書いてください。*/*・../・空白・your-org は使えません`,
      );
    }
    setBusy(true);
    try {
      setChange(await app.api.setupRepositories({ repositories: [...new Set(list)] }));
    } catch (e) {
      setFailure(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="setup-sub">
      <h3>AI が触ってよいリポジトリ</h3>
      {current.length > 0 && (
        <p>
          いまの部署の上限：
          {current.map((r, i) => (
            <span key={r}>
              {i > 0 && "、"}
              <code>
                <SafeText text={r} />
              </code>
            </span>
          ))}
        </p>
      )}
      {placeholder ? (
        <>
          <p>
            <code>groups.yaml</code> の雛形の <code>your-org/*</code>{" "}
            を、ここに入れたリポジトリに書き換えます。1行に1つ、<code>owner/repo</code>
            （1つのリポジトリ）か <code>owner/*</code>（そのユーザー・組織のすべて）で書きます。
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="field">
              <label htmlFor={field}>リポジトリ（1行に1つ）</label>
              <textarea
                id={field}
                rows={3}
                value={text}
                spellCheck={false}
                autoCapitalize="off"
                placeholder="例：my-name/my-app"
                onChange={(e) => {
                  setText(e.target.value);
                  setChange(null);
                }}
              />
            </div>
            <button type="submit" disabled={busy}>
              リポジトリを書き換える変更を作る
            </button>
          </form>
        </>
      ) : (
        <p className="muted small">
          雛形の <code>your-org</code> は、もう書き換えてあります。変えるときは、
          <a href="#/settings">設定</a>の画面で <code>groups.yaml</code> を書き換えてください。
        </p>
      )}
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          {problem}
        </p>
      )}
      {failure !== null && <ErrorBox error={failure} title="変更を作れませんでした" />}
      {change !== null && (
        <ConfigChangeReview
          key={change.id}
          id={change.id}
          summary={change.summary}
          warnings={change.warnings}
          expiresAt={change.expires_at}
          onSettled={(r) => {
            if (r !== null) {
              setText("");
              onSaved();
            }
          }}
        />
      )}
    </div>
  );
}

// ---- 4. 箱のイメージ ----

/** 画面に出すログの行の数 */
const SHOWN_LINES = 30;

/** 「作るイメージ」の既定（ベースと、packages のある部署のすべて。D-150） */
const ALL_GROUPS = "";

/** 自動で作るイメージの状態の言葉（D-350 の1） */
const IMAGE_AUTO_LABEL: Readonly<Record<ImageAutoState, StatusLabel>> = {
  ready: { label: "できています", tone: "ok" },
  missing: { label: "ありません", tone: "wait" },
  stale: { label: "作り直しが要ります", tone: "wait" },
  queued: { label: "作るのを待っています", tone: "muted" },
  building: { label: "作っています", tone: "active" },
  failed: { label: "作れませんでした", tone: "bad" },
};

/** 違う理由（D-346 の2） */
const IMAGE_AUTO_REASON: Readonly<Record<string, string>> = {
  missing: "まだありません",
  packages: "部署の packages が変わりました",
  recipe: "作り方が新しくなりました（今のイメージは、作り直すまで使えます）",
};

/** D-349・D-350 の3：自動で作る箱のイメージの、イメージごとの状態。作れなかったものには「もう一度作る」 */
function AutoImages({
  auto,
  onRetried,
}: {
  readonly auto: ImageAutoView;
  readonly onRetried: () => void;
}) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const targets: readonly ImageAutoTargetView[] = Array.isArray(auto.targets) ? auto.targets : [];
  const failed = targets.some((t) => t.state === "failed");
  const retry = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await app.api.retryImageAuto();
      onRetried();
    } catch (e) {
      setFailure(toFailure(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {auto.enabled ? (
        <p>
          要る箱のイメージ（vm の部署があればベース、packages のある部署ごとのもの）は、ない・部署の
          packages
          が変わったときに、制御サーバーが自動で作ります（数分かかります）。あなたのすることはありません。作っているあいだ、そのイメージを使う部署の仕事は待ち、できたら自動で始まります。
        </p>
      ) : (
        <p className="notice">
          <Icon name="info" className="notice-icon" />
          aicoop.yaml の images.auto_build が false
          なので、制御サーバーは自動では作りません。下の「作り直す」で作ってください。
        </p>
      )}
      {auto.enabled && !auto.available && (
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          この制御サーバーは箱のイメージを作れません（Windows では、WSL2 の中で aicoop start
          で起こした制御サーバーが作ります）。
        </p>
      )}
      {targets.length > 0 && (
        <ul className="setup-items" aria-label="自動で作る箱のイメージ">
          {targets.map((t) => (
            <li
              key={t.group ?? "(base)"}
              className={t.state === "ready" ? "setup-item is-ok" : "setup-item"}
            >
              <span className="status-dot" aria-hidden="true" />
              <span>
                {t.group === null ? (
                  "ベース"
                ) : (
                  <>
                    <SafeText text={t.name ?? t.group} />（<SafeText text={t.group} />
                    {t.packages.length > 0 && (
                      <>
                        。
                        <SafeText text={t.packages.join("・")} />
                      </>
                    )}
                    ）
                  </>
                )}
                ：<StatusText status={IMAGE_AUTO_LABEL[t.state] ?? IMAGE_AUTO_LABEL.missing} />
                {t.claude_code_version !== null && (
                  <span className="muted small">
                    {" "}
                    Claude Code <SafeText text={t.claude_code_version} />
                  </span>
                )}
                {t.state !== "ready" && t.reason !== null && t.state !== "failed" && (
                  <span className="muted small">（{IMAGE_AUTO_REASON[t.reason] ?? t.reason}）</span>
                )}
                {t.state === "failed" && (
                  <span className="small">
                    {" "}
                    <SafeText text={t.failure ?? "箱のイメージを作れませんでした"} />
                    {t.retry_at !== null ? (
                      <>
                        。<TimeText iso={t.retry_at} /> にもう一度、自動で作ります
                      </>
                    ) : (
                      "。自動ではもうやり直しません"
                    )}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {failed && auto.enabled && (
        <p>
          <button
            type="button"
            className="button-primary"
            disabled={busy}
            onClick={() => void retry()}
          >
            もう一度作る
          </button>{" "}
          <span className="muted small">
            ネットワーク・ディスクの空き・KVM を確かめてから押してください。部署の packages
            の名前の打ち間違い（Alpine にないもの）でも作れません。
          </span>
        </p>
      )}
      {failure !== null && <ErrorBox error={failure} title="もう一度作れませんでした" />}
    </>
  );
}

function ImageBuild({
  initial,
  groups,
  auto,
  onFinished,
}: {
  readonly initial: ImageBuildView | null;
  readonly groups: readonly ImageGroupView[];
  /** 自動で作る状態（前の版の制御サーバーは書かない。D-350 の1） */
  readonly auto: ImageAutoView | undefined;
  readonly onFinished: () => void;
}) {
  const app = useApp();
  /** 自動で作っている・作るのを待っているものがあれば、進み具合を見続ける（D-350 の3） */
  const autoActive =
    auto !== undefined &&
    Array.isArray(auto.targets) &&
    auto.targets.some((t) => t.state === "building" || t.state === "queued");
  const [started, setStarted] = useState<ImageBuildView | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [group, setGroup] = useState(ALL_GROUPS);
  const [version, setVersion] = useState("");
  const [versionError, setVersionError] = useState<string | null>(null);
  const groupId = useId();
  const versionId = useId();
  const [busy, setBusy] = useState(false);
  const running = (started ?? initial)?.state === "running";
  const lastState = useRef<ImageBuildView["state"] | null>(initial?.state ?? null);
  const lastId = useRef<string | null>(initial?.id ?? null);
  const progress = useResource(
    async () => {
      const { build } = await app.api.imageBuild();
      // 作り終えた・次のイメージ（自動で作るもの）を作り始めたら、準備の確認を読み直す
      const finished =
        lastState.current === "running" && build !== null && build.state !== "running";
      const next = build !== null && lastId.current !== null && build.id !== lastId.current;
      if (finished || next) onFinished();
      lastState.current = build?.state ?? null;
      lastId.current = build?.id ?? lastId.current;
      return build;
    },
    { key: `image-build-${started?.id ?? "none"}`, poll: running || autoActive },
  );
  const build = progress.data ?? started ?? initial;

  const start = async () => {
    // D-150：版は 2.1.3 の形だけ（空なら最新）。部署は一覧から選んだものだけ
    const v = version.trim();
    if (v !== "" && v !== "latest" && !CLAUDE_VERSION_PATTERN.test(v)) {
      setVersionError("Claude Code の版は 2.1.3 のように書いてください（空なら最新）");
      return;
    }
    setVersionError(null);
    const req: ImageBuildRequest = {
      ...(group !== ALL_GROUPS && groups.some((g) => g.id === group) && { group }),
      ...(v !== "" && v !== "latest" && { claude_version: v }),
    };
    setBusy(true);
    setFailure(null);
    try {
      const view = await app.api.startImageBuild(req);
      lastState.current = view.state;
      setStarted(view);
    } catch (e) {
      setFailure(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {auto !== undefined && <AutoImages auto={auto} onRetried={onFinished} />}
      <h3>手で作り直す</h3>
      <p>
        作り直したいとき（Claude Code の版を変えたいときなど）は、ここから作れます（
        <code>aicoop image build</code> と同じこと。数分かかります）。
      </p>
      <div className="field">
        <label htmlFor={groupId}>作るイメージ</label>
        <select
          id={groupId}
          value={group}
          disabled={busy || build?.state === "running"}
          onChange={(e) => setGroup(e.target.value)}
        >
          <option value={ALL_GROUPS}>ベースと、packages のある部署のすべて</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}（{g.id}。{g.packages.join("・")}）
            </option>
          ))}
        </select>
        <p className="muted small">
          部署の packages を変えたときは、その部署だけを作り直せます（
          <code>aicoop image build --group</code> と同じ）。
        </p>
      </div>
      <div className="field">
        <label htmlFor={versionId}>Claude Code の版（空なら最新）</label>
        <input
          id={versionId}
          type="text"
          value={version}
          placeholder="例：2.1.3"
          spellCheck={false}
          autoComplete="off"
          disabled={busy || build?.state === "running"}
          onChange={(e) => setVersion(e.target.value)}
        />
      </div>
      {versionError !== null && (
        <p className="notice notice-error" role="alert">
          {versionError}
        </p>
      )}
      <button
        type="button"
        className="button-primary"
        disabled={busy || build?.state === "running"}
        onClick={() => void start()}
      >
        {build?.state === "running" ? "イメージを作っています…" : "作り直す"}
      </button>
      {failure !== null && <ErrorBox error={failure} title="イメージを作り始められませんでした" />}
      {build !== null && build !== undefined && (
        <div className="setup-build" aria-live="polite">
          {build.state === "running" ? (
            <p role="status">
              {build.stage !== null ? (
                <>
                  段階 {build.stage.index}/{build.stage.total}：
                  <SafeText text={build.stage.label} />
                </>
              ) : (
                "作り始めました…"
              )}{" "}
              <button type="button" className="button-small" onClick={() => void progress.reload()}>
                進み具合を読み直す
              </button>
            </p>
          ) : (
            <p
              className={`notice ${build.state === "succeeded" ? "notice-ok" : "notice-error"}`}
              role="status"
            >
              <Icon
                name={build.state === "succeeded" ? "check" : "alert"}
                className="notice-icon"
              />
              <SafeText text={build.message ?? ""} />
            </p>
          )}
          {build.lines.length > 0 && (
            <details open={build.state !== "succeeded"}>
              <summary>ログ（最後の {Math.min(build.lines.length, SHOWN_LINES)} 行）</summary>
              <pre className="data">
                {build.lines.slice(-SHOWN_LINES).map((line, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                  <span key={i}>
                    <SafeText text={line} />
                    {"\n"}
                  </span>
                ))}
              </pre>
            </details>
          )}
        </div>
      )}
    </>
  );
}
