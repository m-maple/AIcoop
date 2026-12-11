/**
 * 5.14 の4の8・5.2.3・D-268〜D-274：設定の画面の「サービス（HTTP の API）」。
 *
 * - サービスの行：名前・宛先・鍵の状態・操作（読む・書く）・使っている役職と部署。組み込み（fred・github・gmail・kaggle・web）も並べる
 * - 「足す」「変える」のフォーム（ひな形・ID・名前・宛先・鍵・操作の一覧）、「消す」（使っている役職・部署があれば押せない）
 * - 足す・変える・消すは `services/<ID>.yaml` の設定の変更（署名）。設定の画面と同じ確かめの欄（ConfigChangeReview）で決める
 * - 役職への付け外しは、組織の画面の部署の上限・役職の許可の欄で、登録した操作を選ぶ（D-268 の6）
 *
 * サービスの道のない制御サーバー（404）・スマホ（中継は 404）では出さない。鍵の中身は受け取らない。
 */
import {
  type ApprovalAssertResponse,
  type CreateConfigChangeResponse,
  SERVICE_FORM_METHODS,
  type ServiceChangeRequest,
  type ServiceEntryInput,
  type ServiceFormMethod,
  type ServiceKeyState,
  type ServiceOperationTagName,
  type ServiceTemplate,
  type ServiceView,
} from "@aicoop/shared/api";
import { useId, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import type { StatusLabel } from "../lib/labels.ts";
import { ACCESS_LABELS, TAG_LABELS } from "../lib/org.ts";
import { toFailure, useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { FormShell } from "../screens/OrgForms.tsx";
import { ConfigChangeReview } from "./ChangeReview.tsx";
import { Icon } from "./icons.tsx";
import { Row } from "./Row.tsx";
import { SafeText } from "./text.tsx";
import { ErrorBox, StatusText } from "./ui.tsx";
import "./ExtensionsSettings.css";

/** 鍵の状態（行の点と言葉）。id は資格の ID（定義の secret.id、なければサービスの ID。D-367） */
export function serviceKeyLabel(id: string, state: ServiceKeyState | null): StatusLabel {
  switch (state) {
    case null:
      return { label: "鍵なし", tone: "muted" };
    case "ok":
      return { label: `鍵あり（資格 ${id}）`, tone: "ok" };
    case "missing":
      return { label: `鍵の資格「${id}」が登録されていません`, tone: "bad" };
    case "wrong_kind":
      return { label: `鍵の資格「${id}」の種類が、このサービスに合いません`, tone: "bad" };
    case "gh_login":
      return { label: "GitHub CLI（gh）のログインを使います", tone: "muted" };
  }
}

/** 宛先の言葉（例：`http://127.0.0.1:8188・この PC・LAN`） */
export function destinationText(s: ServiceView): string {
  const port = s.port === null ? "" : `:${s.port}`;
  const hosts = s.hosts.map((h) =>
    h === "*" ? "ほかのサービスにないすべてのホスト" : `${s.scheme ?? "https"}://${h}${port}`,
  );
  const where = s.network === "local" ? "この PC・LAN" : "インターネット";
  const scheme = s.scheme === null && !s.hosts.includes("*") ? "（http も可）" : "";
  return `${hosts.join("・")}${scheme}・${where}`;
}

type Panel =
  | { readonly kind: "none" }
  | { readonly kind: "form"; readonly service: ServiceView | null }
  | { readonly kind: "change"; readonly change: CreateConfigChangeResponse };

export function ServicesSettings() {
  const app = useApp();
  const headingId = useId();
  const res = useResource(() => app.api.services(), { key: "services", poll: false });
  const [panel, setPanel] = useState<Panel>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; error: ApiFailure } | null>(null);

  // サービスの道のない制御サーバー・スマホ（中継は 404）では出さない
  if (app.relay !== null) return null;
  if (res.data === undefined) {
    if (res.error?.status === 404) return null;
    if (res.error !== undefined) {
      return (
        <section aria-labelledby={headingId}>
          <h2 id={headingId}>サービス（HTTP の API）</h2>
          <ErrorBox error={res.error} title="サービスを読めませんでした" />
        </section>
      );
    }
    return null;
  }
  const data = res.data;

  const change = async (req: ServiceChangeRequest, label: string) => {
    setBusy(true);
    setError(null);
    try {
      setPanel({ kind: "change", change: await app.api.createServiceChange(req) });
    } catch (e) {
      setError({ title: `${label}変更を作れませんでした`, error: toFailure(e) });
    } finally {
      setBusy(false);
    }
  };

  const onSettled = (_response: ApprovalAssertResponse | null) => {
    setPanel({ kind: "none" });
    void res.reload();
  };

  const locked = busy || panel.kind !== "none";

  return (
    <section aria-labelledby={headingId} className="ext-settings">
      <h2 id={headingId}>サービス（HTTP の API）</h2>
      <p>
        社員が箱の中から呼ぶ HTTP の API です。ComfyUI や、この PC・LAN で動かしているモデルの API
        も登録できます。登録した操作は、組織の画面の部署の「上限」と役職の「許可」で選ぶと、その役職の社員だけが使えます（読む・書くの言葉つき）。社員の頭にするモデルは「モデルの接続先」に登録します。
      </p>
      <p className="muted small">
        この PC・LAN
        の宛先へは、その操作を許可された社員の箱だけが届きます（名前は引いたあとのアドレスで確かめ、インターネットのアドレスに引けたら送りません）。この
        PC の 127.0.0.1・localhost へは srt の部署の社員だけが届きます（vm の箱の中の 127.0.0.1
        は箱そのものです）。http の宛先への通信は暗号化されません。LAN
        の中でも、ほかの機器から読めることがあります。LAN の機器の自己署名の証明書の https
        は使えません。
      </p>
      <p className="muted small">
        ComfyUI
        をこのサービスで使わせると、社員は任意のワークフローを送れ、入れたカスタムノード（この PC
        で動く Python）をそのまま使えます。決めたプリセットだけで絵を作らせたいなら、ホストの道具の
        generate_image を使ってください（送る前に ComfyUI
        の起動の引数とカスタムノードを確かめます）。確かめるのは最初に届く先だけで、カスタムノードや
        API が受けたものをさらに外へ送る作りなら、会社のデータは外へ出ます。
      </p>

      {error !== null && <ErrorBox error={error.error} title={error.title} />}

      <div className="ext-head">
        <h3>サービス</h3>
        <button
          type="button"
          className="button-small"
          disabled={locked}
          onClick={() => setPanel({ kind: "form", service: null })}
        >
          <Icon name="plus" size={14} />
          足す
        </button>
      </div>
      <ul className="rows">
        {data.services.map((s) => (
          <li key={s.id}>
            <ServiceRow
              service={s}
              locked={locked}
              onEdit={() => setPanel({ kind: "form", service: s })}
              onRemove={() => void change({ op: "remove", id: s.id }, "消す")}
            />
          </li>
        ))}
      </ul>

      {panel.kind === "form" && (
        <ServiceForm
          service={panel.service}
          templates={data.templates}
          taken={data.services.map((s) => s.id)}
          busy={busy}
          onSubmit={(req) => void change(req, panel.service === null ? "足す" : "変える")}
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

function ServiceRow({
  service: s,
  locked,
  onEdit,
  onRemove,
}: {
  readonly service: ServiceView;
  readonly locked: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const users = [
    ...s.used_by.roles.map((r) => `役職 ${r.name}`),
    ...s.used_by.groups.map((g) => `部署 ${g.name}`),
  ];
  const used = users.length > 0;
  const ops = (access: "read" | "write") =>
    s.operations.filter((o) => o.access === access).map((o) => o.name);
  const reads = ops("read");
  const writes = ops("write");
  return (
    <Row
      kind={<StatusText status={serviceKeyLabel(s.secret?.id ?? s.id, s.secret?.state ?? null)} />}
      title={
        s.name === null ? (
          <span className="mono">{s.id}</span>
        ) : (
          <>
            <SafeText text={s.name} /> <span className="mono muted small">{s.id}</span>
          </>
        )
      }
      sub={<SafeText text={destinationText(s)} />}
    >
      {reads.length > 0 && (
        <span className="row-sub">
          {ACCESS_LABELS.read}：<SafeText text={reads.join("・")} />
        </span>
      )}
      {writes.length > 0 && (
        <span className="row-sub">
          {ACCESS_LABELS.write}：<SafeText text={writes.join("・")} />
        </span>
      )}
      <span className="row-sub">
        {used ? `使っている：${users.join("・")}` : "使っている役職・部署はありません"}
      </span>
      {s.not_editable_reason !== null && (
        <span className="row-sub muted small">
          <SafeText text={s.not_editable_reason} />
        </span>
      )}
      {!s.editable && s.file !== null && (
        <span className="row-actions">
          {/* D-268 の3：フォームで変えない定義は、設定のファイルとして開く */}
          <a
            className="button-small"
            href={hrefOf({ name: "settings", file: s.file })}
            aria-label={`${s.file} をファイルとして開く`}
          >
            <Icon name="file" size={14} />
            ファイルとして開く
          </a>
        </span>
      )}
      {s.editable && (
        <span className="row-actions">
          <button type="button" className="button-small" disabled={locked} onClick={onEdit}>
            変える
          </button>
          <button
            type="button"
            className="button-small quiet-danger"
            disabled={locked || used}
            title={used ? "先に組織の画面で、許可・上限から外してください" : undefined}
            onClick={onRemove}
          >
            消す
          </button>
        </span>
      )}
    </Row>
  );
}

// ---- フォーム（D-268 の2。最後の確かめは制御サーバー） ----

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const OPERATION_NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const READ_FORBIDDEN: readonly ServiceFormMethod[] = ["PUT", "PATCH", "DELETE"];
const TAGS: readonly ServiceOperationTagName[] = [
  "reads_external",
  "reads_internal",
  "sends_external",
];

interface OperationDraft {
  readonly key: number;
  readonly name: string;
  readonly access: "read" | "write";
  /** 1行に1つ：`GET,HEAD /history/**` */
  readonly match: string;
  readonly tags: readonly ServiceOperationTagName[];
}

interface Draft {
  readonly name: string;
  readonly network: "internet" | "local";
  readonly scheme: "" | "http" | "https";
  readonly hosts: string;
  readonly port: string;
  readonly useKey: boolean;
  readonly env: string;
  readonly header: string;
  readonly operations: readonly OperationDraft[];
}

let nextKey = 1;

function draftOf(entry: ServiceEntryInput | null): Draft {
  return {
    name: entry?.name ?? "",
    network: entry?.network ?? "local",
    scheme: entry?.scheme ?? (entry === null ? "http" : ""),
    hosts: entry?.hosts.join(", ") ?? "",
    port: entry?.port?.toString() ?? "",
    useKey: entry?.secret !== undefined,
    env: entry?.secret?.env ?? "",
    header: entry?.secret?.header ?? "authorization",
    operations: Object.entries(entry?.operations ?? {}).map(([name, op]) => ({
      key: nextKey++,
      name,
      access: op.access,
      match: op.match.map((m) => `${m.method.join(",")} ${m.path}`).join("\n"),
      tags: op.tags ?? [],
    })),
  };
}

/** 下書きから entry を作る。誤りがあれば、その言葉を problems に足す */
function entryFromDraft(draft: Draft, problems: string[]): ServiceEntryInput {
  const hosts = draft.hosts
    .split(/[\s,、]+/)
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  if (hosts.length === 0) problems.push("宛先のホストを1つ以上書いてください");
  if (hosts.includes("*")) problems.push("宛先のホストに * は書けません");
  let port: number | undefined;
  if (draft.port.trim() !== "") {
    const n = Number(draft.port.trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      problems.push("ポートは 1〜65535 の整数にしてください（空なら既定のポート）");
    } else port = n;
  }
  if (draft.network === "local" && port === undefined) {
    problems.push("この PC・LAN の宛先には、ポートを書いてください");
  }
  if (draft.useKey) {
    if (!ENV_NAME.test(draft.env)) {
      problems.push("鍵の環境変数の名前は、英大文字・数字・_ で書いてください（例：COMFY_KEY）");
    }
    if (!HEADER_NAME.test(draft.header)) {
      problems.push("鍵を入れるヘッダーの名前は、英字・数字・ハイフンで書いてください");
    }
    if (draft.scheme === "http" && draft.network !== "local") {
      problems.push("鍵のあるサービスに http を使えるのは、この PC・LAN の宛先だけです");
    }
  }
  const operations: Record<string, ServiceEntryInput["operations"][string]> = {};
  if (draft.operations.length === 0) problems.push("操作を1つ以上足してください");
  for (const op of draft.operations) {
    const name = op.name.trim();
    if (!OPERATION_NAME.test(name)) {
      problems.push(
        `操作の名前「${name}」は、英小文字・数字・ハイフンを . でつないで書いてください（例：prompt.queue）`,
      );
      continue;
    }
    if (Object.hasOwn(operations, name)) {
      problems.push(`操作「${name}」が2つあります`);
      continue;
    }
    const match: { method: ServiceFormMethod[]; path: string }[] = [];
    for (const line of op.match.split("\n")) {
      if (line.trim() === "") continue;
      const m = /^\s*([A-Za-z,・]+)\s+(\S+)\s*$/.exec(line);
      const methods = (m?.[1] ?? "")
        .split(/[,・]/)
        .map((x) => x.trim().toUpperCase())
        .filter((x) => x !== "");
      if (
        m === null ||
        methods.length === 0 ||
        !methods.every((x) => (SERVICE_FORM_METHODS as readonly string[]).includes(x))
      ) {
        problems.push(
          `操作「${name}」の道「${line.trim()}」は「メソッド パス」の形で書いてください（メソッドは ${SERVICE_FORM_METHODS.join("・")}）`,
        );
        continue;
      }
      const path = m[2] ?? "";
      if (!path.startsWith("/")) {
        problems.push(`操作「${name}」のパス「${path}」は / で始めてください`);
        continue;
      }
      const methodList = methods as ServiceFormMethod[];
      if (op.access === "read" && methodList.some((x) => READ_FORBIDDEN.includes(x))) {
        problems.push(
          `操作「${name}」は「読む」なので、PUT・PATCH・DELETE は書けません（書くなら「書く」にしてください）`,
        );
        continue;
      }
      match.push({ method: methodList, path });
    }
    if (match.length === 0) {
      problems.push(`操作「${name}」の道を1行以上書いてください`);
      continue;
    }
    operations[name] = {
      access: op.access,
      match,
      ...(op.tags.length > 0 && { tags: [...op.tags] }),
    };
  }
  return {
    ...(draft.name.trim() !== "" && { name: draft.name.trim() }),
    hosts,
    ...(port !== undefined && { port }),
    ...(draft.scheme !== "" && { scheme: draft.scheme }),
    ...(draft.network === "local" && { network: "local" as const }),
    ...(draft.useKey && { secret: { env: draft.env, header: draft.header } }),
    operations,
  };
}

function ServiceForm({
  service: s,
  templates,
  taken,
  busy,
  onSubmit,
  onCancel,
}: {
  readonly service: ServiceView | null;
  readonly templates: readonly ServiceTemplate[];
  readonly taken: readonly string[];
  readonly busy: boolean;
  readonly onSubmit: (req: ServiceChangeRequest) => void;
  readonly onCancel: () => void;
}) {
  const [id, setId] = useState(s?.id ?? "");
  const [template, setTemplate] = useState<ServiceTemplate | null>(null);
  const [draft, setDraft] = useState<Draft>(() => draftOf(s?.entry ?? null));
  const [problems, setProblems] = useState<string[]>([]);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const setOp = (key: number, patch: Partial<OperationDraft>) =>
    setDraft((d) => ({
      ...d,
      operations: d.operations.map((o) => (o.key === key ? { ...o, ...patch } : o)),
    }));

  const pickTemplate = (templateId: string) => {
    const t = templates.find((x) => x.id === templateId) ?? null;
    setTemplate(t);
    if (t === null) return;
    setDraft(draftOf(t.entry));
    if (id === "" || templates.some((x) => x.id === id)) setId(t.id);
  };

  const submit = () => {
    const p: string[] = [];
    if (s === null) {
      if (!ID.test(id)) p.push("ID は英小文字・数字・ハイフンで1〜40文字にしてください");
      else if (taken.includes(id)) p.push("その ID のサービスはもうあります");
    }
    if (Array.from(draft.name.trim()).length > 60) p.push("名前は60文字までにしてください");
    const entry = entryFromDraft(draft, p);
    setProblems(p);
    if (p.length > 0) return;
    onSubmit({ op: "upsert", id: s?.id ?? id, entry });
  };

  return (
    <FormShell
      title={s === null ? "サービスを足す" : `サービス「${s.name ?? s.id}」を変える`}
      busy={busy}
      submitLabel={s === null ? "足す変更を作る" : "変える変更を作る"}
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      {s === null && (
        <>
          <label>
            ひな形（選ぶと、宛先と操作の一覧が入ります。中身を見て直してください）
            <select value={template?.id ?? ""} onChange={(ev) => pickTemplate(ev.target.value)}>
              <option value="">ひな形を使わない</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          {template !== null && (
            <div className="muted small">
              <p>
                <SafeText text={template.description} />
              </p>
              <ul>
                {template.notes.map((n) => (
                  <li key={n}>
                    <SafeText text={n} />
                  </li>
                ))}
              </ul>
            </div>
          )}
          <label>
            ID（英小文字・数字・ハイフン。操作は「ID.操作の名前」で許可に書きます）
            <input value={id} onChange={(ev) => setId(ev.target.value)} spellCheck={false} />
          </label>
        </>
      )}
      <label>
        名前（任意。60文字まで。画面に出す名前）
        <input value={draft.name} onChange={(ev) => set({ name: ev.target.value })} />
      </label>
      <label>
        宛先の網
        <select
          value={draft.network}
          onChange={(ev) => set({ network: ev.target.value as Draft["network"] })}
        >
          <option value="local">この PC・LAN</option>
          <option value="internet">インターネット</option>
        </select>
      </label>
      <label>
        宛先のホスト（名前か IP アドレス。複数なら , で区切る。例：127.0.0.1）
        <input
          value={draft.hosts}
          onChange={(ev) => set({ hosts: ev.target.value })}
          spellCheck={false}
        />
      </label>
      <label>
        ポート（この PC・LAN なら必須。インターネットで空なら https は 443・http は 80）
        <input
          value={draft.port}
          onChange={(ev) => set({ port: ev.target.value })}
          inputMode="numeric"
          spellCheck={false}
        />
      </label>
      <label>
        scheme
        <select
          value={draft.scheme}
          onChange={(ev) => set({ scheme: ev.target.value as Draft["scheme"] })}
        >
          <option value="">書かない（https と http。鍵があれば https だけ）</option>
          <option value="https">https だけ</option>
          <option value="http">http だけ（暗号化されません）</option>
        </select>
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={draft.useKey}
          onChange={(ev) => set({ useKey: ev.target.checked })}
        />
        鍵を付ける（資格の画面で、ID「{s?.id ?? (id === "" ? "<ID>" : id)}」の static_token
        を登録します。箱には仮の札だけが入り、資格プロキシが本物に置き換えます）
      </label>
      {draft.useKey && (
        <>
          <label>
            鍵の環境変数の名前（箱の中で仮の札を入れる。例：COMFY_KEY）
            <input
              value={draft.env}
              onChange={(ev) => set({ env: ev.target.value })}
              spellCheck={false}
            />
          </label>
          <label>
            鍵を入れるヘッダー（例：authorization・x-api-key）
            <input
              value={draft.header}
              onChange={(ev) => set({ header: ev.target.value })}
              spellCheck={false}
            />
          </label>
        </>
      )}

      <h3>操作</h3>
      {draft.operations.map((op, i) => (
        <fieldset key={op.key} aria-label={`操作 ${i + 1}`}>
          <legend>操作 {i + 1}</legend>
          <label>
            操作の名前（例：prompt.queue）
            <input
              value={op.name}
              onChange={(ev) => setOp(op.key, { name: ev.target.value })}
              spellCheck={false}
            />
          </label>
          <label>
            読む・書く
            <select
              value={op.access}
              onChange={(ev) => setOp(op.key, { access: ev.target.value as "read" | "write" })}
            >
              <option value="read">{ACCESS_LABELS.read}（相手のものを変えない）</option>
              <option value="write">{ACCESS_LABELS.write}（変える・送る）</option>
            </select>
          </label>
          <label>
            道（1行に1つ。「メソッド パス」。例：GET,HEAD /history/**）
            <textarea
              rows={Math.max(2, op.match.split("\n").length)}
              value={op.match}
              onChange={(ev) => setOp(op.key, { match: ev.target.value })}
              spellCheck={false}
            />
          </label>
          <fieldset>
            <legend>札（任意。設定の検証の W-002 と、許可の欄の印に使います）</legend>
            {TAGS.map((tag) => (
              <label key={tag} className="check">
                <input
                  type="checkbox"
                  checked={op.tags.includes(tag)}
                  onChange={(ev) =>
                    setOp(op.key, {
                      tags: ev.target.checked
                        ? [...op.tags, tag]
                        : op.tags.filter((t) => t !== tag),
                    })
                  }
                />
                {TAG_LABELS[tag] ?? tag}
              </label>
            ))}
          </fieldset>
          <button
            type="button"
            className="button-small quiet-danger"
            onClick={() =>
              setDraft((d) => ({
                ...d,
                operations: d.operations.filter((o) => o.key !== op.key),
              }))
            }
          >
            この操作を外す
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        className="button-small"
        onClick={() =>
          setDraft((d) => ({
            ...d,
            operations: [
              ...d.operations,
              { key: nextKey++, name: "", access: "read", match: "", tags: [] },
            ],
          }))
        }
      >
        <Icon name="plus" size={14} />
        操作を足す
      </button>
      <p className="muted small">
        パスの * は1つの区切り、** は残りのすべて（末尾だけ）に当たります。WebSocket（/ws
        など）は通りません。書いていない道は、どの社員も呼べません。
      </p>
    </FormShell>
  );
}
