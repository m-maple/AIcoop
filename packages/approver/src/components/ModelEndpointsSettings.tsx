/**
 * 5.14 の4・5.4.9・D-260・D-266：設定の画面の「モデルの接続先」。
 *
 * - 登録した接続先の行：名前・URL・鍵の状態・頭にしている役職。「確かめる」で答えるかを1回だけ問い合わせる
 * - 「登録する」「変える」のフォーム（ID・名前・URL・鍵・文脈の長さ）、「消す」（頭にしている役職があれば押せない）
 * - 足す・変える・消すは `aicoop.yaml` の設定の変更（署名）。設定の画面と同じ確かめの欄（ConfigChangeReview）で決める
 * - 役職の頭は、組織の画面の役職のフォームの「頭（考えるモデル）」で選ぶ
 *
 * 接続先の道のない制御サーバー（404）・スマホ（中継は 404）では出さない。鍵の中身は受け取らない。
 */
import type {
  ApprovalAssertResponse,
  CheckModelEndpointResponse,
  CreateConfigChangeResponse,
  ModelEndpointChangeRequest,
  ModelEndpointCheckView,
  ModelEndpointKeyState,
  ModelEndpointView,
} from "@aicoop/shared/api";
import { useId, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import type { StatusLabel } from "../lib/labels.ts";
import { toFailure, useResource } from "../lib/resource.ts";
import { FormShell } from "../screens/OrgForms.tsx";
import { ConfigChangeReview } from "./ChangeReview.tsx";
import { Icon } from "./icons.tsx";
import { Row } from "./Row.tsx";
import { SafeText } from "./text.tsx";
import { ErrorBox, StatusText } from "./ui.tsx";
import "./ExtensionsSettings.css";

/** 鍵の状態（行の点と言葉）。`secret` は資格の ID */
export function keyStateLabel(key: ModelEndpointKeyState, secret: string | null): StatusLabel {
  const s = secret ?? "";
  switch (key) {
    case "none":
      return { label: "鍵なし", tone: "muted" };
    case "ok":
      return { label: `鍵あり（資格 ${s}）`, tone: "ok" };
    case "missing":
      return { label: `鍵の資格「${s}」が登録されていません`, tone: "bad" };
    case "wrong_kind":
      return { label: `鍵の資格「${s}」が static_token ではありません`, tone: "bad" };
    case "bad_format":
      return { label: `鍵の資格「${s}」に、見出しに入れられない文字があります`, tone: "bad" };
  }
}

/** 確かめた結果の言葉（D-266 の2） */
export function checkLabel(check: ModelEndpointCheckView): StatusLabel {
  switch (check.state) {
    case "ok":
      return check.missing.length > 0
        ? {
            label: `答えました（モデル ${check.models.length} 個）。役職のモデルのうち、一覧にないもの：${check.missing.join("・")}`,
            tone: "attention",
          }
        : { label: `答えました（モデル ${check.models.length} 個）`, tone: "ok" };
    case "unauthorized":
      return { label: `鍵が違うと断られました（${check.status}）`, tone: "bad" };
    case "no_key":
      return {
        label: "鍵の資格がないか、static_token ではないので、送りませんでした",
        tone: "bad",
      };
    case "not_local":
      return {
        label: "名前がこの PC・LAN でないアドレスに引けたので、送りませんでした",
        tone: "bad",
      };
    case "reserved_port":
      return {
        label: "この PC の aicoop 自身が使っているポートなので、送りませんでした",
        tone: "bad",
      };
    case "unreachable":
      return {
        label: `届かないか、答えません${check.status !== undefined ? `（${check.status}）` : ""}`,
        tone: "bad",
      };
  }
}

type Panel =
  | { readonly kind: "none" }
  | { readonly kind: "form"; readonly endpoint: ModelEndpointView | null }
  | { readonly kind: "change"; readonly change: CreateConfigChangeResponse };

export function ModelEndpointsSettings() {
  const app = useApp();
  const headingId = useId();
  const res = useResource(() => app.api.modelEndpoints(), { key: "model-endpoints", poll: false });
  const [panel, setPanel] = useState<Panel>({ kind: "none" });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ title: string; error: ApiFailure } | null>(null);
  const [checks, setChecks] = useState<Readonly<Record<string, CheckModelEndpointResponse>>>({});

  // 接続先の道のない制御サーバー・スマホ（中継は 404）では出さない
  if (app.relay !== null) return null;
  if (res.data === undefined) {
    if (res.error?.status === 404) return null;
    if (res.error !== undefined) {
      return (
        <section aria-labelledby={headingId}>
          <h2 id={headingId}>モデルの接続先</h2>
          <ErrorBox error={res.error} title="モデルの接続先を読めませんでした" />
        </section>
      );
    }
    return null;
  }
  const data = res.data;

  const change = async (req: ModelEndpointChangeRequest, label: string) => {
    setBusy(label);
    setError(null);
    try {
      setPanel({ kind: "change", change: await app.api.createModelEndpointChange(req) });
    } catch (e) {
      setError({ title: `${label}変更を作れませんでした`, error: toFailure(e) });
    } finally {
      setBusy(null);
    }
  };

  const check = async (id: string) => {
    setBusy(`check:${id}`);
    setError(null);
    try {
      const result = await app.api.checkModelEndpoint(id);
      setChecks((c) => ({ ...c, [id]: result }));
    } catch (e) {
      setError({ title: `「${id}」を確かめられませんでした`, error: toFailure(e) });
    } finally {
      setBusy(null);
    }
  };

  const onSettled = (_response: ApprovalAssertResponse | null) => {
    setPanel({ kind: "none" });
    void res.reload();
  };

  const locked = busy !== null || panel.kind !== "none";

  return (
    <section aria-labelledby={headingId} className="ext-settings">
      <h2 id={headingId}>モデルの接続先</h2>
      <p>
        この PC や LAN で動かしているモデル（Anthropic の Messages API
        の形で話すもの）を登録すると、組織の画面の役職のフォームの「頭（考えるモデル）」で選べます。その役職の社員は
        Claude のログインを使わず、箱から Anthropic
        へは届きません。箱から届くのは、登録した宛先だけです。
      </p>
      <p className="muted small">
        鍵は資格の画面で static_token として登録し、ここでは資格の ID
        を選びます（鍵は箱に入れず、道具ゲートが付けます）。 http
        の接続先への通信は暗号化されません。LAN の中でも、ほかの機器から読めることがあります。
      </p>
      <p className="muted small">
        確かめるのは、最初に届く先（この URL
        のアドレス）だけです。接続先が受けたものをさらにクラウドへ送る設定（LiteLLM の転送・Ollama
        のクラウドのモデルなど）なら、会社のデータは外へ出ます。100.64.0.0/10（Tailscale
        などの網）の相手は、クラウドの機械のこともあります。
      </p>

      {error !== null && <ErrorBox error={error.error} title={error.title} />}

      <div className="ext-head">
        <h3>登録した接続先</h3>
        <button
          type="button"
          className="button-small"
          disabled={locked}
          onClick={() => setPanel({ kind: "form", endpoint: null })}
        >
          <Icon name="plus" size={14} />
          登録する
        </button>
      </div>
      {data.endpoints.length === 0 ? (
        <p className="empty">モデルの接続先は登録されていません。</p>
      ) : (
        <ul className="rows">
          {data.endpoints.map((e) => (
            <li key={e.id}>
              <EndpointRow
                endpoint={e}
                check={checks[e.id]}
                checking={busy === `check:${e.id}`}
                locked={locked}
                onCheck={() => void check(e.id)}
                onEdit={() => setPanel({ kind: "form", endpoint: e })}
                onRemove={() => void change({ op: "remove", id: e.id }, "消す")}
              />
            </li>
          ))}
        </ul>
      )}

      {panel.kind === "form" && (
        <EndpointForm
          endpoint={panel.endpoint}
          keySecrets={data.key_secrets}
          taken={data.endpoints.map((e) => e.id)}
          busy={busy !== null}
          onSubmit={(req) => void change(req, panel.endpoint === null ? "登録する" : "変える")}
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

function EndpointRow({
  endpoint: e,
  check,
  checking,
  locked,
  onCheck,
  onEdit,
  onRemove,
}: {
  readonly endpoint: ModelEndpointView;
  readonly check: CheckModelEndpointResponse | undefined;
  readonly checking: boolean;
  readonly locked: boolean;
  readonly onCheck: () => void;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const used = e.roles.length > 0;
  const detail = [
    e.url,
    ...(e.context_tokens !== null
      ? [`文脈の長さ ${e.context_tokens.toLocaleString("ja-JP")}`]
      : []),
  ].join("・");
  return (
    <Row
      kind={<StatusText status={keyStateLabel(e.key, e.secret)} />}
      title={
        e.name === null ? (
          <span className="mono">{e.id}</span>
        ) : (
          <>
            <SafeText text={e.name} /> <span className="mono muted small">{e.id}</span>
          </>
        )
      }
      sub={<SafeText text={detail} />}
    >
      <span className="row-sub">
        {used
          ? `頭にしている役職：${e.roles.map((r) => `${r.name}（${r.model}）`).join("・")}`
          : "頭にしている役職はありません"}
      </span>
      {check !== undefined && (
        <span className="row-sub" role="status">
          <StatusText status={checkLabel(check.check)} />
        </span>
      )}
      <span className="row-actions">
        <button type="button" className="button-small" disabled={locked} onClick={onCheck}>
          {checking ? "確かめています…" : "確かめる"}
        </button>
        <button type="button" className="button-small" disabled={locked} onClick={onEdit}>
          変える
        </button>
        <button
          type="button"
          className="button-small quiet-danger"
          disabled={locked || used}
          title={used ? "先に役職の頭を変えてください" : undefined}
          onClick={onRemove}
        >
          消す
        </button>
      </span>
    </Row>
  );
}

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** URL の形（制御サーバーでも確かめる。利用者名・パスワード・? ・# は書けない） */
function urlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "URL は http:// か https:// で始めてください";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "URL は http:// か https:// で始めてください";
  }
  if (url.username !== "" || url.password !== "" || value.includes("?") || value.includes("#")) {
    return "URL に利用者名・パスワード・? ・# は書けません（鍵は「鍵」の欄で選びます）";
  }
  return null;
}

function EndpointForm({
  endpoint: e,
  keySecrets,
  taken,
  busy,
  onSubmit,
  onCancel,
}: {
  readonly endpoint: ModelEndpointView | null;
  readonly keySecrets: readonly string[];
  readonly taken: readonly string[];
  readonly busy: boolean;
  readonly onSubmit: (req: ModelEndpointChangeRequest) => void;
  readonly onCancel: () => void;
}) {
  const [id, setId] = useState(e?.id ?? "");
  const [name, setName] = useState(e?.name ?? "");
  const [url, setUrl] = useState(e?.url ?? "");
  const [secret, setSecret] = useState(e?.secret ?? "");
  const [context, setContext] = useState(e?.context_tokens?.toString() ?? "");
  const [problems, setProblems] = useState<string[]>([]);
  /** 鍵に選べる資格。今の鍵が選べるものにないなら、それも出す（外せるように） */
  const secrets = [
    ...keySecrets,
    ...(e !== null && e.secret !== null && !keySecrets.includes(e.secret) ? [e.secret] : []),
  ];

  const submit = () => {
    const p: string[] = [];
    if (e === null) {
      if (!ID.test(id)) p.push("ID は英小文字・数字・ハイフンで1〜40文字にしてください");
      else if (taken.includes(id)) p.push("その ID の接続先はもうあります");
    }
    if (Array.from(name.trim()).length > 60) p.push("名前は60文字までにしてください");
    const up = urlProblem(url.trim());
    if (up !== null) p.push(up);
    const tokens = context.trim() === "" ? null : Number(context.trim());
    if (tokens !== null && (!Number.isInteger(tokens) || tokens < 1000 || tokens > 10_000_000)) {
      p.push("文脈の長さは 1000〜10000000 の整数にしてください（空なら書きません）");
    }
    setProblems(p);
    if (p.length > 0) return;
    onSubmit({
      op: "upsert",
      id: e?.id ?? id,
      // 項目のすべてを送る（空の項目は書かない＝消す）
      entry: {
        ...(name.trim() !== "" ? { name: name.trim() } : {}),
        url: url.trim(),
        ...(secret !== "" ? { secret } : {}),
        ...(tokens !== null ? { context_tokens: tokens } : {}),
      },
    });
  };

  return (
    <FormShell
      title={e === null ? "モデルの接続先を登録する" : `接続先「${e.name ?? e.id}」を変える`}
      busy={busy}
      submitLabel={e === null ? "登録する変更を作る" : "変える変更を作る"}
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      {e === null && (
        <label>
          ID（英小文字・数字・ハイフン。役職の endpoint に書く名前）
          <input value={id} onChange={(ev) => setId(ev.target.value)} spellCheck={false} />
        </label>
      )}
      <label>
        名前（任意。60文字まで。画面に出す名前）
        <input value={name} onChange={(ev) => setName(ev.target.value)} />
      </label>
      <label>
        URL（ベースの URL。例：http://192.168.1.20:8080。&lt;URL&gt;/v1/messages に話します）
        <input value={url} onChange={(ev) => setUrl(ev.target.value)} spellCheck={false} />
      </label>
      <label>
        鍵（任意。資格の画面で static_token として登録した資格）
        <select value={secret} onChange={(ev) => setSecret(ev.target.value)}>
          <option value="">鍵を付けない</option>
          {secrets.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label>
        文脈の長さ（任意。トークン数。モデルの文脈の長さが Claude と違うときに書きます）
        <input
          value={context}
          onChange={(ev) => setContext(ev.target.value)}
          inputMode="numeric"
          spellCheck={false}
        />
      </label>
      <p className="muted small">
        箱から届くのは、この URL のホストとポートの、この PC か LAN
        などの内向きのアドレスだけです（名前は引いたあとのアドレスで確かめます）。インターネットのアドレスに引ける接続先と、この
        PC の aicoop 自身が使っているポートは使えません。
      </p>
    </FormShell>
  );
}
