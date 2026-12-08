/**
 * 5.14 の4の9・D-280：設定の画面の「依頼の上限」。
 *
 * - `aicoop.yaml` の `tickets` の3つ（依頼の深さ・ほかの部署への依頼票の1日の数・部署の中の依頼の1日の数）の
 *   いまの値を行で並べる
 * - 「変える」のフォームで3つを決め、`aicoop.yaml` の設定の変更（署名）を作る。設定の画面と同じ確かめの欄
 *   （ConfigChangeReview）で差分を見て決める
 *
 * 依頼の上限の道のない制御サーバー（404）・スマホ（中継は 404）では出さない。
 */
import {
  type ApprovalAssertResponse,
  type CreateConfigChangeResponse,
  TICKET_LIMIT_KEYS,
  TICKET_LIMITS,
  type TicketLimitKey,
  type TicketLimitsView,
} from "@aicoop/shared/api";
import { useId, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { toFailure, useResource } from "../lib/resource.ts";
import { FormShell } from "../screens/OrgForms.tsx";
import { ConfigChangeReview } from "./ChangeReview.tsx";
import { Row } from "./Row.tsx";
import { ErrorBox } from "./ui.tsx";
import "./ExtensionsSettings.css";

/** 行とフォームの言葉 */
const TEXT: Readonly<
  Record<TicketLimitKey, { readonly title: string; readonly what: string; readonly sub: string }>
> = {
  max_depth: {
    title: "依頼の深さ",
    what: "依頼の深さ",
    sub: "依頼票の中でさらに依頼票を出してよい深さです。部署の中の依頼も同じに数えます",
  },
  daily_limit: {
    title: "ほかの部署への依頼票（1日・部署ごと）",
    what: "ほかの部署への依頼票の1日の数",
    sub: "部署ごとに、1日にほかの部署へ出せる依頼票の数です",
  },
  same_group_daily_limit: {
    title: "部署の中の依頼（1日・部署ごと）",
    what: "部署の中の依頼の1日の数",
    sub: "部署ごとに、1日に同じ部署の仲間や自分のほかのスレッドへ出せる依頼の数です。部長のレビューもオーナーの承認もなく動きます",
  },
};

function valueText(key: TicketLimitKey, value: number): string {
  if (key === "max_depth") return String(value);
  if (key === "same_group_daily_limit" && value === 0) return "0 件（部署の中の依頼は使いません）";
  return `${value} 件`;
}

type Panel =
  | { readonly kind: "none" }
  | { readonly kind: "form" }
  | { readonly kind: "change"; readonly change: CreateConfigChangeResponse };

export function TicketLimitsSettings() {
  const app = useApp();
  const headingId = useId();
  const res = useResource(() => app.api.ticketLimits(), { key: "ticket-limits", poll: false });
  const [panel, setPanel] = useState<Panel>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);

  // 依頼の上限の道のない制御サーバー・スマホ（中継は 404）では出さない
  if (app.relay !== null) return null;
  if (res.data === undefined) {
    if (res.error?.status === 404) return null;
    if (res.error !== undefined) {
      return (
        <section aria-labelledby={headingId}>
          <h2 id={headingId}>依頼の上限</h2>
          <ErrorBox error={res.error} title="依頼の上限を読めませんでした" />
        </section>
      );
    }
    return null;
  }
  const limits = res.data;

  const submit = async (req: TicketLimitsView) => {
    setBusy(true);
    setError(null);
    try {
      setPanel({ kind: "change", change: await app.api.createTicketLimitsChange(req) });
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  const onSettled = (_response: ApprovalAssertResponse | null) => {
    setPanel({ kind: "none" });
    void res.reload();
  };

  return (
    <section aria-labelledby={headingId} className="ext-settings">
      <h2 id={headingId}>依頼の上限</h2>
      <p>
        AI
        の社員は、依頼票でほかの部署の社員や、同じ部署の仲間に仕事を頼めます。頼み合いが続きすぎないように、深さと1日の数に上限を設けています。
      </p>

      {error !== null && <ErrorBox error={error} title="変更を作れませんでした" />}

      <div className="ext-head">
        <h3>いまの値</h3>
        <button
          type="button"
          className="button-small"
          disabled={busy || panel.kind !== "none"}
          onClick={() => setPanel({ kind: "form" })}
        >
          変える
        </button>
      </div>
      <ul className="rows">
        {TICKET_LIMIT_KEYS.map((key) => (
          <li key={key}>
            <Row
              title={TEXT[key].title}
              sub={TEXT[key].sub}
              end={<span>{valueText(key, limits[key])}</span>}
            />
          </li>
        ))}
      </ul>

      {panel.kind === "form" && (
        <LimitsForm
          limits={limits}
          busy={busy}
          onSubmit={(req) => void submit(req)}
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

function LimitsForm({
  limits,
  busy,
  onSubmit,
  onCancel,
}: {
  readonly limits: TicketLimitsView;
  readonly busy: boolean;
  readonly onSubmit: (req: TicketLimitsView) => void;
  readonly onCancel: () => void;
}) {
  const [values, setValues] = useState<Readonly<Record<TicketLimitKey, string>>>({
    max_depth: String(limits.max_depth),
    daily_limit: String(limits.daily_limit),
    same_group_daily_limit: String(limits.same_group_daily_limit),
  });
  const [problems, setProblems] = useState<string[]>([]);

  const submit = () => {
    const p: string[] = [];
    const out = {} as Record<TicketLimitKey, number>;
    for (const key of TICKET_LIMIT_KEYS) {
      const text = values[key].trim();
      const n = /^\d+$/.test(text) ? Number(text) : Number.NaN;
      const { min, max } = TICKET_LIMITS[key];
      if (!Number.isInteger(n) || n < min || n > max) {
        p.push(`${TEXT[key].what}は ${min}〜${max} の整数にしてください`);
      }
      out[key] = n;
    }
    setProblems(p);
    if (p.length > 0) return;
    onSubmit(out);
  };

  return (
    <FormShell
      title="依頼の上限を変える"
      busy={busy}
      submitLabel="変える変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      {TICKET_LIMIT_KEYS.map((key) => (
        <label key={key}>
          {TEXT[key].what}（{TICKET_LIMITS[key].min}〜{TICKET_LIMITS[key].max}
          {key === "same_group_daily_limit" ? "。0 なら部署の中の依頼を使いません" : ""}）
          <input
            value={values[key]}
            onChange={(ev) => setValues((v) => ({ ...v, [key]: ev.target.value }))}
            inputMode="numeric"
            spellCheck={false}
          />
        </label>
      ))}
    </FormShell>
  );
}
