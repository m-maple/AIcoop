/**
 * 5.14 の4の10・D-298：設定の画面の「同時に動かす数と順番待ち」。
 *
 * - この PC で同時に動かす箱の数（`daemon.max_concurrent_boxes`）と、CEO に構造の見直しを頼むしきい値
 *   （待ちの数・いちばん古い待ち時間・同じ部署で次に頼むまでの間。`queue`。D-295）のいまの値を行で並べる
 * - 「変える」のフォームで決め、変えた値だけで `aicoop.yaml` の設定の変更（署名）を作る。設定の画面と同じ
 *   確かめの欄（ConfigChangeReview）で差分を見て決める
 * - 部署の `max_runs` と役職の `max_sessions` は、組織の画面のフォームで変える
 *
 * この道のない制御サーバー（404）・スマホ（中継は 404）では出さない。
 */
import {
  type ApprovalAssertResponse,
  type CreateConfigChangeResponse,
  QUEUE_SETTING_KEYS,
  QUEUE_SETTING_LIMITS,
  type QueueSettingKey,
  type QueueSettingsView,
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
export const QUEUE_SETTING_TEXT: Readonly<
  Record<QueueSettingKey, { readonly title: string; readonly what: string; readonly sub: string }>
> = {
  max_concurrent_boxes: {
    title: "この PC で同時に動かす箱の数",
    what: "同時に動かす箱の数",
    sub: "箱1つが、その部署のメモリ（memory_mib）だけ使います。CEO の実行は数えません",
  },
  review_waiting: {
    title: "見直しを頼む待ちの数",
    what: "見直しを頼む待ちの数",
    sub: "部署（かその社員）の順番待ちがこの数以上になったら、CEO に構造の見直しを頼みます",
  },
  review_wait_minutes: {
    title: "見直しを頼む待ち時間",
    what: "見直しを頼む待ち時間（分）",
    sub: "いちばん古い待ちがこの時間以上になったら、待ちが少なくても頼みます",
  },
  review_cooldown_hours: {
    title: "同じ部署で次に頼むまでの間",
    what: "同じ部署で次に頼むまでの間（時間）",
    sub: "構造を行ったり来たりさせないための間です",
  },
};

export function queueSettingValueText(key: QueueSettingKey, value: number): string {
  switch (key) {
    case "max_concurrent_boxes":
      return `${value} 個`;
    case "review_waiting":
      return value === 0 ? "数では見ない" : `${value} 件`;
    case "review_wait_minutes":
      return value === 0 ? "時間では見ない" : `${value} 分`;
    case "review_cooldown_hours":
      return `${value} 時間`;
  }
}

type Panel =
  | { readonly kind: "none" }
  | { readonly kind: "form" }
  | { readonly kind: "change"; readonly change: CreateConfigChangeResponse };

export function QueueSettings() {
  const app = useApp();
  const headingId = useId();
  const res = useResource(() => app.api.queueSettings(), { key: "queue-settings", poll: false });
  const [panel, setPanel] = useState<Panel>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);

  // この道のない制御サーバー・スマホ（中継は 404）では出さない
  if (app.relay !== null) return null;
  if (res.data === undefined) {
    if (res.error?.status === 404) return null;
    if (res.error !== undefined) {
      return (
        <section aria-labelledby={headingId}>
          <h2 id={headingId}>同時に動かす数と順番待ち</h2>
          <ErrorBox error={res.error} title="同時に動かす数と順番待ちを読めませんでした" />
        </section>
      );
    }
    return null;
  }
  const values = res.data;

  const submit = async (req: Partial<Record<QueueSettingKey, number>>) => {
    setBusy(true);
    setError(null);
    try {
      setPanel({ kind: "change", change: await app.api.createQueueSettingsChange(req) });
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
      <h2 id={headingId}>同時に動かす数と順番待ち</h2>
      <p>
        箱やセッションに空きがなくても、指示は断らずに順番待ちで待ちます。部署の待ちが溜まったら、CEO
        に構造の見直し（同時のセッション数・社員・役職）を頼みます。
      </p>
      <p className="muted small">
        部署で同時に動かす数と、役職ごとの同時に動かせるセッションの数は、組織の画面の部署と役職のフォームで変えます。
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
        {QUEUE_SETTING_KEYS.map((key) => (
          <li key={key}>
            <Row
              title={QUEUE_SETTING_TEXT[key].title}
              sub={QUEUE_SETTING_TEXT[key].sub}
              end={<span>{queueSettingValueText(key, values[key])}</span>}
            />
          </li>
        ))}
      </ul>

      {panel.kind === "form" && (
        <QueueSettingsForm
          values={values}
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

function QueueSettingsForm({
  values: current,
  busy,
  onSubmit,
  onCancel,
}: {
  readonly values: QueueSettingsView;
  readonly busy: boolean;
  readonly onSubmit: (req: Partial<Record<QueueSettingKey, number>>) => void;
  readonly onCancel: () => void;
}) {
  const [values, setValues] = useState<Readonly<Record<QueueSettingKey, string>>>({
    max_concurrent_boxes: String(current.max_concurrent_boxes),
    review_waiting: String(current.review_waiting),
    review_wait_minutes: String(current.review_wait_minutes),
    review_cooldown_hours: String(current.review_cooldown_hours),
  });
  const [problems, setProblems] = useState<string[]>([]);

  const submit = () => {
    const p: string[] = [];
    const out: Partial<Record<QueueSettingKey, number>> = {};
    for (const key of QUEUE_SETTING_KEYS) {
      const text = values[key].trim();
      const n = /^\d+$/.test(text) ? Number(text) : Number.NaN;
      const { min, max } = QUEUE_SETTING_LIMITS[key];
      if (!Number.isInteger(n) || n < min || n > max) {
        p.push(`${QUEUE_SETTING_TEXT[key].what}は ${min}〜${max} の整数にしてください`);
      } else if (n !== current[key]) {
        out[key] = n;
      }
    }
    if (p.length === 0 && Object.keys(out).length === 0) p.push("変えた値がありません");
    setProblems(p);
    if (p.length > 0) return;
    onSubmit(out);
  };

  return (
    <FormShell
      title="同時に動かす数と順番待ちを変える"
      busy={busy}
      submitLabel="変える変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      {QUEUE_SETTING_KEYS.map((key) => (
        <label key={key}>
          {QUEUE_SETTING_TEXT[key].what}（{QUEUE_SETTING_LIMITS[key].min}〜
          {QUEUE_SETTING_LIMITS[key].max}
          {key === "review_waiting" || key === "review_wait_minutes" ? "。0 なら見ません" : ""}）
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
