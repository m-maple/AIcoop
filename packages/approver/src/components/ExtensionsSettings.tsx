/**
 * 5.14 の4の6・5.3.10・D-220：設定の画面の「MCP サーバーとプラグイン」。
 *
 * - 登録したものの行：状態（使える・承認を待っている・入れていない・中身が違う）、取ってくる元、使っている役職
 * - 「入れる」：daemon がホストで取ってくる（オーナーが押したときだけ）。入れたあとの中身（ハッシュ・ファイル・部品と
 *   動かないもの）を見て「承認して使えるようにする」
 * - 「登録する」のフォーム（MCP サーバーは手元の npm かリモートの URL、プラグインは git・コミット・名前）、「消す」
 * - 登録・承認・消すは設定の変更（署名）。設定の画面と同じ確かめの欄（ConfigChangeReview）で差分を見て決める
 * - 付け外しは組織の画面の役職のフォーム（MCP サーバーは道具、プラグインはプラグインのチェック）
 *
 * 拡張の道のない daemon（404）・スマホ（中継は 404）では出さない。設定の画面には1行で差し込む。
 */
import type {
  ApprovalAssertResponse,
  CreateConfigChangeResponse,
  ExtensionChangeRequest,
  ExtensionKind,
  ExtensionState,
  InstalledExtensionView,
  McpEnvInput,
  McpServerExtensionView,
  PluginComponentsView,
  PluginExtensionView,
} from "@aicoop/shared/api";
import { useId, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import type { StatusLabel } from "../lib/labels.ts";
import { toFailure, useResource } from "../lib/resource.ts";
import { formatBytes } from "../lib/summary.ts";
import { FormShell } from "../screens/OrgForms.tsx";
import { ConfigChangeReview } from "./ChangeReview.tsx";
import { Icon } from "./icons.tsx";
import { Row } from "./Row.tsx";
import { SafeText } from "./text.tsx";
import { ErrorBox, StatusText, TimeText } from "./ui.tsx";
import "./ExtensionsSettings.css";

const STATE_LABELS: Readonly<Record<ExtensionState, StatusLabel>> = {
  ready: { label: "使える", tone: "ok" },
  unapproved: { label: "承認を待っている", tone: "attention" },
  not_installed: { label: "入れていない", tone: "muted" },
  changed: { label: "中身が違う", tone: "bad" },
  remote: { label: "リモート", tone: "muted" },
};

const DISABLED_LABELS: Readonly<Record<string, string>> = {
  hooks: "フック",
  mcp_servers: "MCP サーバー",
  lsp_servers: "LSP サーバー",
  monitors: "モニター",
};

type Panel =
  | { readonly kind: "none" }
  | { readonly kind: "register"; readonly what: ExtensionKind }
  | { readonly kind: "change"; readonly change: CreateConfigChangeResponse };

/** 入れた・失敗したことの知らせ */
type Note =
  | { readonly kind: "installed"; readonly what: ExtensionKind; readonly id: string }
  | { readonly kind: "error"; readonly title: string; readonly error: ApiFailure };

export function ExtensionsSettings() {
  const app = useApp();
  const headingId = useId();
  const res = useResource(() => app.api.extensions(), { key: "extensions", poll: false });
  const [panel, setPanel] = useState<Panel>({ kind: "none" });
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);

  // 拡張の道のない daemon・スマホ（中継は 404）では出さない
  if (app.relay !== null) return null;
  if (res.data === undefined) {
    if (res.error?.status === 404) return null;
    if (res.error !== undefined) {
      return (
        <section aria-labelledby={headingId}>
          <h2 id={headingId}>MCP サーバーとプラグイン</h2>
          <ErrorBox error={res.error} title="MCP サーバーとプラグインを読めませんでした" />
        </section>
      );
    }
    return null;
  }
  const data = res.data;

  const change = async (req: ExtensionChangeRequest, label: string) => {
    setBusy(label);
    setNote(null);
    try {
      setPanel({ kind: "change", change: await app.api.createExtensionChange(req) });
    } catch (e) {
      setNote({ kind: "error", title: `${label}の変更を作れませんでした`, error: toFailure(e) });
    } finally {
      setBusy(null);
    }
  };

  const install = async (what: ExtensionKind, id: string) => {
    setBusy(`install:${what}:${id}`);
    setNote(null);
    try {
      await app.api.installExtension({ kind: what, id });
      setNote({ kind: "installed", what, id });
      await res.reload();
    } catch (e) {
      setNote({ kind: "error", title: `「${id}」を入れられませんでした`, error: toFailure(e) });
    } finally {
      setBusy(null);
    }
  };

  const onSettled = (_response: ApprovalAssertResponse | null) => {
    setPanel({ kind: "none" });
    void res.reload();
  };

  const locked = busy !== null || panel.kind === "change";

  return (
    <section aria-labelledby={headingId} className="ext-settings">
      <h2 id={headingId}>MCP サーバーとプラグイン</h2>
      <p>
        一度登録して「入れる」と、中身を見て承認できます。承認したものは、組織の画面の役職のフォームで、
        付けたり外したりできます。daemon が取ってくるのはあなたが「入れる」を押したときだけで、
        中身が変われば、承認し直すまで使いません。資格は社員にもサーバーにも渡さず、資格プロキシが判断します。
      </p>

      {note?.kind === "error" && <ErrorBox error={note.error} title={note.title} />}
      {note?.kind === "installed" && (
        <p className="notice" role="status">
          <Icon name="info" className="notice-icon" />「{note.id}
          」を入れました。中身を確かめて「承認して使えるようにする」を押すと使えます。
        </p>
      )}

      <div className="ext-head">
        <h3>MCP サーバー</h3>
        <button
          type="button"
          className="button-small"
          disabled={locked}
          onClick={() => setPanel({ kind: "register", what: "mcp" })}
        >
          <Icon name="plus" size={14} />
          登録する
        </button>
      </div>
      {data.mcp.length === 0 ? (
        <p className="empty">MCP サーバーは登録されていません。</p>
      ) : (
        <ul className="rows">
          {data.mcp.map((m) => (
            <li key={m.id}>
              <ExtensionRow
                what="mcp"
                id={m.id}
                state={m.state}
                source={mcpSource(m)}
                usedBy={m.used_by}
                installed={m.installed}
                approvedSha={m.sha256}
                busy={busy}
                locked={locked}
                installing={data.installing}
                onInstall={() => void install("mcp", m.id)}
                onApprove={(sha256) =>
                  void change({ op: "approve", kind: "mcp", id: m.id, sha256 }, "承認")
                }
                onRemove={() => void change({ op: "remove", kind: "mcp", id: m.id }, "消す")}
              />
            </li>
          ))}
        </ul>
      )}

      <div className="ext-head">
        <h3>プラグイン</h3>
        <button
          type="button"
          className="button-small"
          disabled={locked}
          onClick={() => setPanel({ kind: "register", what: "plugin" })}
        >
          <Icon name="plus" size={14} />
          登録する
        </button>
      </div>
      {data.plugins.length === 0 ? (
        <p className="empty">プラグインは登録されていません。</p>
      ) : (
        <ul className="rows">
          {data.plugins.map((p) => (
            <li key={p.id}>
              <ExtensionRow
                what="plugin"
                id={p.id}
                state={p.state}
                source={pluginSource(p)}
                usedBy={p.used_by}
                installed={p.installed}
                approvedSha={p.sha256}
                busy={busy}
                locked={locked}
                installing={data.installing}
                onInstall={() => void install("plugin", p.id)}
                onApprove={(sha256) =>
                  void change({ op: "approve", kind: "plugin", id: p.id, sha256 }, "承認")
                }
                onRemove={() => void change({ op: "remove", kind: "plugin", id: p.id }, "消す")}
              />
            </li>
          ))}
        </ul>
      )}

      {panel.kind === "register" && panel.what === "mcp" && (
        <McpServerForm
          services={data.services}
          taken={data.mcp.map((m) => m.id)}
          busy={busy !== null}
          onSubmit={(req) => void change(req, "登録")}
          onCancel={() => setPanel({ kind: "none" })}
        />
      )}
      {panel.kind === "register" && panel.what === "plugin" && (
        <PluginForm
          taken={data.plugins.map((p) => p.id)}
          busy={busy !== null}
          onSubmit={(req) => void change(req, "登録")}
          onCancel={() => setPanel({ kind: "none" })}
        />
      )}
      {panel.kind === "change" && (
        <ConfigChangeReview
          key={panel.change.id}
          id={panel.change.id}
          summary={panel.change.summary}
          warnings={panel.change.warnings}
          expiresAt={panel.change.expires_at}
          onSettled={onSettled}
        />
      )}
    </section>
  );
}

function mcpSource(m: McpServerExtensionView): string {
  if (m.transport === "http") {
    return `リモート：${m.url ?? ""}${m.secret ? `（資格 ${m.secret}）` : ""}`;
  }
  const env = (m.env ?? [])
    .map((e) => (e.secret_of !== null ? `${e.name}＝${e.secret_of} の資格` : e.name))
    .join("・");
  const services = (m.services ?? []).join("・");
  return [
    `npm：${m.npm ?? ""}${m.bin ? `（${m.bin}）` : ""}`,
    services !== "" ? `通信：${services}` : "通信：なし",
    ...(env !== "" ? [`環境変数：${env}`] : []),
  ].join("・");
}

function pluginSource(p: PluginExtensionView): string {
  return `${p.git}・${p.commit.slice(0, 12)}${p.plugin !== p.id ? `・${p.plugin}` : ""}`;
}

function ExtensionRow({
  what,
  id,
  state,
  source,
  usedBy,
  installed,
  approvedSha,
  busy,
  locked,
  installing,
  onInstall,
  onApprove,
  onRemove,
}: {
  readonly what: ExtensionKind;
  readonly id: string;
  readonly state: ExtensionState;
  readonly source: string;
  readonly usedBy: readonly string[];
  readonly installed: readonly InstalledExtensionView[];
  readonly approvedSha: string | null;
  readonly busy: string | null;
  readonly locked: boolean;
  readonly installing: { readonly kind: ExtensionKind; readonly id: string } | null;
  readonly onInstall: () => void;
  readonly onApprove: (sha256: string) => void;
  readonly onRemove: () => void;
}) {
  const latest = installed[0];
  const waiting = latest !== undefined && latest.sha256 !== approvedSha;
  const nowInstalling =
    busy === `install:${what}:${id}` || (installing?.kind === what && installing.id === id);
  return (
    <Row
      kind={<StatusText status={STATE_LABELS[state]} />}
      title={<span className="mono">{id}</span>}
      sub={<SafeText text={source} />}
      end={latest !== undefined ? <TimeText iso={latest.installed_at} /> : undefined}
    >
      <span className="row-sub">
        {usedBy.length > 0 ? `使っている役職：${usedBy.join("・")}` : "使っている役職はありません"}
      </span>
      {state === "changed" && (
        <span className="row-sub row-error">
          承認したときから中身が変わったので、使っていません。もう一度入れて、承認し直してください。
        </span>
      )}
      {waiting && latest !== undefined && <InstalledDetail what={what} installed={latest} />}
      <span className="row-actions">
        {state !== "remote" && (
          <button
            type="button"
            className="button-small"
            disabled={locked || installing !== null}
            onClick={onInstall}
          >
            {nowInstalling ? "入れています…" : latest === undefined ? "入れる" : "入れ直す"}
          </button>
        )}
        {waiting && latest !== undefined && (
          <button
            type="button"
            className="button-small ext-approve"
            disabled={locked}
            onClick={() => onApprove(latest.sha256)}
          >
            承認して使えるようにする
          </button>
        )}
        <button
          type="button"
          className="button-small quiet-danger"
          disabled={locked || usedBy.length > 0}
          title={usedBy.length > 0 ? "先に役職から外してください" : undefined}
          onClick={onRemove}
        >
          消す
        </button>
      </span>
    </Row>
  );
}

/** 入れたものの中身（承認する前に見るもの） */
function InstalledDetail({
  what,
  installed,
}: {
  readonly what: ExtensionKind;
  readonly installed: InstalledExtensionView;
}) {
  return (
    <span className="ext-detail">
      <span className="row-sub">
        入れたもの：ハッシュ <span className="mono">{installed.sha256.slice(0, 16)}…</span>・
        {installed.files} ファイル・{formatBytes(installed.bytes)}
        {what === "mcp" && installed.bins !== undefined && installed.bins.length > 0 && (
          <>・bin {installed.bins.join("・")}</>
        )}
      </span>
      {installed.components !== undefined && <Components c={installed.components} />}
    </span>
  );
}

function Components({ c }: { readonly c: PluginComponentsView }) {
  const parts = [
    c.commands > 0 ? `コマンド ${c.commands}` : null,
    c.agents > 0 ? `エージェント ${c.agents}` : null,
    c.skills > 0 ? `スキル ${c.skills}` : null,
    c.output_styles > 0 ? `出力の形 ${c.output_styles}` : null,
    c.bin > 0 ? `箱の中のコマンド ${c.bin}` : null,
  ].filter((p): p is string => p !== null);
  return (
    <>
      {(c.name !== null || c.description !== null) && (
        <span className="row-sub">
          <SafeText
            text={`${c.name ?? ""}${c.version !== null ? ` ${c.version}` : ""}${c.description !== null ? `：${c.description}` : ""}`}
          />
        </span>
      )}
      <span className="row-sub">使う部品：{parts.length > 0 ? parts.join("・") : "なし"}</span>
      {c.disabled.length > 0 && (
        <span className="row-sub row-attention">
          動かさない部品：{c.disabled.map((d) => DISABLED_LABELS[d] ?? d).join("・")}
          （渡す前に外します。MCP サーバーは、同じものを手元の MCP
          サーバーとして登録すれば使えます）
        </span>
      )}
    </>
  );
}

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

interface EnvDraft {
  readonly name: string;
  readonly mode: "value" | "secret";
  readonly value: string;
  readonly service: string;
}

function McpServerForm({
  services,
  taken,
  busy,
  onSubmit,
  onCancel,
}: {
  readonly services: readonly { readonly id: string; readonly has_secret: boolean }[];
  readonly taken: readonly string[];
  readonly busy: boolean;
  readonly onSubmit: (req: ExtensionChangeRequest) => void;
  readonly onCancel: () => void;
}) {
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [id, setId] = useState("");
  const [npm, setNpm] = useState("");
  const [bin, setBin] = useState("");
  const [args, setArgs] = useState("");
  const [env, setEnv] = useState<EnvDraft[]>([]);
  const [allowed, setAllowed] = useState<string[]>([]);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const secretServices = services.filter((s) => s.has_secret);

  const submit = () => {
    const p: string[] = [];
    if (!ID.test(id)) p.push("ID は英小文字・数字・ハイフンで1〜40文字にしてください");
    else if (taken.includes(id)) p.push("その ID の MCP サーバーはもうあります");
    if (transport === "http") {
      if (!url.startsWith("https://") && !url.startsWith("http://127.0.0.1")) {
        p.push("URL は https:// で始めてください");
      }
      setProblems(p);
      if (p.length > 0) return;
      onSubmit({
        op: "register",
        kind: "mcp",
        id,
        entry: { url, ...(secret.trim() !== "" ? { secret: secret.trim() } : {}) },
      });
      return;
    }
    if (
      !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(npm)
    ) {
      p.push(
        "npm には <パッケージ>@<版> を、版は 1.2.3 の形で書いてください（latest・範囲は書けません）",
      );
    }
    const envEntries: Record<string, McpEnvInput> = {};
    const usedServices = new Set(allowed);
    for (const e of env) {
      if (e.name.trim() === "") continue;
      if (!ENV_NAME.test(e.name)) {
        p.push(`環境変数の名前「${e.name}」は英大文字・数字・_ で書いてください`);
        continue;
      }
      if (e.mode === "secret") {
        if (e.service === "") {
          p.push(`環境変数 ${e.name} の資格のサービスを選んでください`);
          continue;
        }
        envEntries[e.name] = { secret_of: e.service };
        usedServices.add(e.service);
      } else {
        envEntries[e.name] = e.value;
      }
    }
    setProblems(p);
    if (p.length > 0) return;
    const argList = args
      .split("\n")
      .map((a) => a.trim())
      .filter((a) => a !== "");
    onSubmit({
      op: "register",
      kind: "mcp",
      id,
      entry: {
        npm,
        ...(bin.trim() !== "" ? { bin: bin.trim() } : {}),
        ...(argList.length > 0 ? { args: argList } : {}),
        ...(Object.keys(envEntries).length > 0 ? { env: envEntries } : {}),
        ...(usedServices.size > 0 ? { services: [...usedServices] } : {}),
      },
    });
  };

  return (
    <FormShell
      title="MCP サーバーを登録する"
      busy={busy}
      submitLabel="登録する変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      <fieldset>
        <legend>動かし方</legend>
        <label className="check">
          <input
            type="radio"
            name="transport"
            checked={transport === "stdio"}
            onChange={() => setTransport("stdio")}
          />
          手元で動かす（npm のパッケージ。専用の箱で動かします）
        </label>
        <label className="check">
          <input
            type="radio"
            name="transport"
            checked={transport === "http"}
            onChange={() => setTransport("http")}
          />
          リモート（URL。資格は static_token）
        </label>
      </fieldset>
      <label>
        ID（英小文字・数字・ハイフン。道具は mcp__aicoop__&lt;ID&gt;__&lt;道具名&gt; で見えます）
        <input value={id} onChange={(e) => setId(e.target.value)} spellCheck={false} />
      </label>
      {transport === "http" ? (
        <>
          <label>
            URL
            <input value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
          </label>
          <label>
            資格の ID（任意。資格の画面で static_token として登録したもの）
            <input value={secret} onChange={(e) => setSecret(e.target.value)} spellCheck={false} />
          </label>
        </>
      ) : (
        <>
          <label>
            npm のパッケージと版（例：@modelcontextprotocol/server-github@2025.4.8）
            <input value={npm} onChange={(e) => setNpm(e.target.value)} spellCheck={false} />
          </label>
          <label>
            bin（任意。パッケージの bin が1つなら空のまま）
            <input value={bin} onChange={(e) => setBin(e.target.value)} spellCheck={false} />
          </label>
          <label>
            引数（任意。1行に1つ）
            <textarea rows={2} value={args} onChange={(e) => setArgs(e.target.value)} />
          </label>
          <fieldset>
            <legend>環境変数（資格は仮の札で渡し、本物は資格プロキシだけが使います）</legend>
            {env.map((e, i) => (
              <div className="ext-env" key={`env-${i.toString()}`}>
                <input
                  aria-label="名前"
                  placeholder="名前"
                  value={e.name}
                  spellCheck={false}
                  onChange={(ev) =>
                    setEnv(env.map((x, j) => (j === i ? { ...x, name: ev.target.value } : x)))
                  }
                />
                <select
                  aria-label="値の種類"
                  value={e.mode}
                  onChange={(ev) =>
                    setEnv(
                      env.map((x, j) =>
                        j === i ? { ...x, mode: ev.target.value as EnvDraft["mode"] } : x,
                      ),
                    )
                  }
                >
                  <option value="value">文字</option>
                  <option value="secret">サービスの資格</option>
                </select>
                {e.mode === "value" ? (
                  <input
                    aria-label="値"
                    placeholder="値"
                    value={e.value}
                    onChange={(ev) =>
                      setEnv(env.map((x, j) => (j === i ? { ...x, value: ev.target.value } : x)))
                    }
                  />
                ) : (
                  <select
                    aria-label="資格のサービス"
                    value={e.service}
                    onChange={(ev) =>
                      setEnv(env.map((x, j) => (j === i ? { ...x, service: ev.target.value } : x)))
                    }
                  >
                    <option value="">サービスを選ぶ</option>
                    {secretServices.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.id}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="button-small"
                  aria-label="この環境変数を消す"
                  onClick={() => setEnv(env.filter((_, j) => j !== i))}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="button-small"
              onClick={() => setEnv([...env, { name: "", mode: "value", value: "", service: "" }])}
            >
              <Icon name="plus" size={14} />
              環境変数を足す
            </button>
          </fieldset>
          <fieldset>
            <legend>
              通信してよいサービス（その宛先だけに届きます。操作は呼んだ社員の許可で判断します）
            </legend>
            {services.map((s) => (
              <label key={s.id} className="check">
                <input
                  type="checkbox"
                  checked={allowed.includes(s.id)}
                  onChange={(e) =>
                    setAllowed(
                      e.target.checked ? [...allowed, s.id] : allowed.filter((x) => x !== s.id),
                    )
                  }
                />
                <code>{s.id}</code>
              </label>
            ))}
          </fieldset>
        </>
      )}
    </FormShell>
  );
}

function PluginForm({
  taken,
  busy,
  onSubmit,
  onCancel,
}: {
  readonly taken: readonly string[];
  readonly busy: boolean;
  readonly onSubmit: (req: ExtensionChangeRequest) => void;
  readonly onCancel: () => void;
}) {
  const [id, setId] = useState("");
  const [git, setGit] = useState("");
  const [commit, setCommit] = useState("");
  const [plugin, setPlugin] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const submit = () => {
    const p: string[] = [];
    if (!ID.test(id)) p.push("ID は英小文字・数字・ハイフンで1〜40文字にしてください");
    else if (taken.includes(id)) p.push("その ID のプラグインはもうあります");
    if (!git.startsWith("https://")) p.push("git には https:// の URL を書いてください");
    if (!/^[0-9a-f]{40}$/.test(commit)) p.push("コミットは40桁の16進（小文字）で書いてください");
    setProblems(p);
    if (p.length > 0) return;
    onSubmit({
      op: "register",
      kind: "plugin",
      id,
      entry: { git, commit, ...(plugin.trim() !== "" ? { plugin: plugin.trim() } : {}) },
    });
  };
  return (
    <FormShell
      title="プラグインを登録する"
      busy={busy}
      submitLabel="登録する変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      <label>
        ID（英小文字・数字・ハイフン。役職のフォームで選ぶ名前）
        <input value={id} onChange={(e) => setId(e.target.value)} spellCheck={false} />
      </label>
      <label>
        マーケットプレイスの git（https://…）
        <input value={git} onChange={(e) => setGit(e.target.value)} spellCheck={false} />
      </label>
      <label>
        コミット（40桁）
        <input value={commit} onChange={(e) => setCommit(e.target.value)} spellCheck={false} />
      </label>
      <label>
        marketplace.json の中の名前（任意。空なら ID と同じ）
        <input value={plugin} onChange={(e) => setPlugin(e.target.value)} spellCheck={false} />
      </label>
      <p className="muted small">
        同じリポジトリの中のプラグインだけを扱います。フック・MCP
        サーバー・LSP・モニターは動かしません（渡す前に外します）。
      </p>
    </FormShell>
  );
}
