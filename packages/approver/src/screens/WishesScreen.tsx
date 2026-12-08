/**
 * 5.20・D-288：社員の要望の画面（PC のブラウザだけ）。
 *
 * - CEO の見直し：未読の数・自動の見直しの条件・「いま CEO に見てもらう」（頼めないときは理由を出す）
 * - CEO のまとめ：見直しごとの状態と、CEO の報告（AI 社員が書いた文章として囲む）。タスクの画面へのリンク
 * - 要望：社員・部署・状態で絞り込める一覧（新しい順。さらに古いものを読める）。頭が接続先の社員の要望は
 *   「CEO には渡しません」と出す（D-285）
 * - 設定：`aicoop.yaml` の `wishes` を変える（設定の変更。設定の画面と同じ確かめの欄で決める）
 *
 * 要望の文は AI 社員が書いたものなので、文字のまま出す（見えない文字は印にする）。
 */
import type {
  ApprovalAssertResponse,
  CreateConfigChangeResponse,
  ListWishesResponse,
  WishReviewBlock,
  WishReviewReason,
  WishReviewStatus,
  WishReviewView,
  WishSettingsView,
  WishState,
  WishView,
} from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { ConfigChangeReview } from "../components/ChangeReview.tsx";
import { Row } from "../components/Row.tsx";
import { SafeText, Untrusted } from "../components/text.tsx";
import {
  ErrorBox,
  LoadFailed,
  Loading,
  StaleNote,
  StatusText,
  TimeText,
} from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import type { StatusLabel } from "../lib/labels.ts";
import { toFailure, useResource } from "../lib/resource.ts";
import { FormShell } from "./OrgForms.tsx";

/** 要望の状態の言葉（D-288 の1） */
export const WISH_STATE_LABELS: Readonly<Record<WishState, StatusLabel>> = {
  unread: { label: "未読", tone: "wait" },
  reviewing: { label: "見直し中", tone: "active" },
  seen: { label: "CEO が見た", tone: "ok" },
  local: { label: "CEO には渡しません（頭が接続先）", tone: "muted" },
};

const REVIEW_STATUS_LABELS: Readonly<Record<WishReviewStatus, StatusLabel>> = {
  pending: { label: "見直し中", tone: "active" },
  done: { label: "見直し済み", tone: "ok" },
  failed: { label: "終わりませんでした", tone: "bad" },
};

const REVIEW_REASON_LABELS: Readonly<Record<WishReviewReason, string>> = {
  count: "未読の数がたまった",
  days: "前の見直しから日がたった",
  owner: "オーナーが頼んだ",
};

/** いま頼めない理由（D-286 の4） */
export const REVIEW_BLOCK_TEXT: Readonly<Record<WishReviewBlock, string>> = {
  no_wishes: "CEO に渡せる未読の要望がありません。",
  review_pending: "CEO が前の見直しをしています。終わってから頼めます。",
  no_ceo: "CEO がいないか、この PC で動かせません。組織の画面で CEO を置いてください。",
};

const SOURCE_LABELS = { report_result: "仕事の報告", send_wish: "会話" } as const;

interface Filter {
  readonly member: string;
  readonly group: string;
  readonly state: WishState | "";
}

const NO_FILTER: Filter = { member: "", group: "", state: "" };

function PcOnly() {
  return (
    <>
      <h1>社員の要望</h1>
      <p>社員の要望の画面は、PC のブラウザの承認アプリだけで使えます（スマホからは使えません）。</p>
    </>
  );
}

export function WishesScreen() {
  const app = useApp();
  if (app.relay !== null) return <PcOnly />;
  return <WishesBody />;
}

type Panel =
  | { readonly kind: "none" }
  | { readonly kind: "form" }
  | { readonly kind: "change"; readonly change: CreateConfigChangeResponse };

function WishesBody() {
  const app = useApp();
  const [filter, setFilter] = useState<Filter>(NO_FILTER);
  const key = `wishes:${filter.member}:${filter.group}:${filter.state}`;
  const query = {
    ...(filter.member !== "" && { member: filter.member }),
    ...(filter.group !== "" && { group: filter.group }),
    ...(filter.state !== "" && { state: filter.state }),
  };
  const res = useResource(() => app.api.listWishes(query), { key });
  /** さらに古い要望（絞り込みを変えたら捨てる） */
  const [older, setOlder] = useState<{
    readonly key: string;
    readonly wishes: readonly WishView[];
    readonly next: string | null;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ title: string; error: ApiFailure } | null>(null);
  const [requested, setRequested] = useState<WishReviewView | null>(null);
  const [panel, setPanel] = useState<Panel>({ kind: "none" });

  const data = res.data;
  if (data === undefined) {
    return (
      <>
        <h1>社員の要望</h1>
        {res.error !== undefined ? (
          <LoadFailed error={res.error} what="社員の要望" />
        ) : (
          <Loading what="社員の要望" />
        )}
      </>
    );
  }

  const more = older !== null && older.key === key ? older : null;
  const seen = new Set(data.wishes.map((w) => w.id));
  const wishes = [...data.wishes, ...(more?.wishes ?? []).filter((w) => !seen.has(w.id))];
  const next = more !== null ? more.next : data.next_before;

  const loadOlder = async () => {
    if (next === null) return;
    setBusy("older");
    setError(null);
    try {
      const page = await app.api.listWishes({ ...query, before: next });
      setOlder({ key, wishes: [...(more?.wishes ?? []), ...page.wishes], next: page.next_before });
    } catch (e) {
      setError({ title: "さらに古い要望を読めませんでした", error: toFailure(e) });
    } finally {
      setBusy(null);
    }
  };

  const requestReview = async () => {
    setBusy("review");
    setError(null);
    setRequested(null);
    try {
      const { review } = await app.api.requestWishReview();
      setRequested(review);
      await res.reload();
    } catch (e) {
      setError({ title: "CEO に見直しを頼めませんでした", error: toFailure(e) });
      await res.reload();
    } finally {
      setBusy(null);
    }
  };

  const proposeSettings = async (settings: WishSettingsView) => {
    setBusy("settings");
    setError(null);
    try {
      setPanel({ kind: "change", change: await app.api.proposeWishSettings(settings) });
    } catch (e) {
      setError({ title: "設定の変更を作れませんでした", error: toFailure(e) });
    } finally {
      setBusy(null);
    }
  };

  const onSettled = (_response: ApprovalAssertResponse | null) => {
    setPanel({ kind: "none" });
    void res.reload();
  };

  return (
    <>
      <h1>社員の要望</h1>
      <p className="lead">
        AI
        社員が仕事を終えるたびに書く、AIcoop（道具・権限・指示・仕事の流れ・画面）への「こんなことができたらいいな」です（100文字まで。会話では1日1回まで）。CEO
        がときどき見直し、組織の変更で直せるものは提案し、コードを変えないとできないものはまとめて報告します。
      </p>
      <StaleNote since={res.staleSince} />
      {error !== null && <ErrorBox error={error.error} title={error.title} />}

      <ReviewSection
        data={data}
        busy={busy !== null}
        requested={requested}
        onRequest={() => void requestReview()}
      />
      <SummariesSection reviews={data.reviews} />

      <section aria-labelledby="wishes-heading" className="section">
        <div className="section-head">
          <h2 id="wishes-heading">要望</h2>
        </div>
        <div className="wish-filters">
          <label className="inline-label">
            社員
            <select
              value={filter.member}
              onChange={(e) => setFilter({ ...filter, member: e.target.value })}
            >
              <option value="">すべて</option>
              {data.members.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-label">
            部署
            <select
              value={filter.group}
              onChange={(e) => setFilter({ ...filter, group: e.target.value })}
            >
              <option value="">すべて</option>
              {data.groups.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-label">
            状態
            <select
              value={filter.state}
              onChange={(e) => setFilter({ ...filter, state: e.target.value as WishState | "" })}
            >
              <option value="">すべて</option>
              {(Object.keys(WISH_STATE_LABELS) as WishState[]).map((s) => (
                <option key={s} value={s}>
                  {WISH_STATE_LABELS[s].label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {wishes.length === 0 ? (
          <p className="empty">
            {filter.member === "" && filter.group === "" && filter.state === ""
              ? "要望はまだありません。"
              : "当てはまる要望はありません。"}
          </p>
        ) : (
          <ul className="rows" aria-label="要望の一覧">
            {wishes.map((w) => (
              <li key={w.id}>
                <WishRow wish={w} />
              </li>
            ))}
          </ul>
        )}
        {next !== null && (
          <p className="actions">
            <button
              type="button"
              className="button-solid"
              disabled={busy !== null}
              onClick={() => void loadOlder()}
            >
              さらに古い要望を読む
            </button>
          </p>
        )}
      </section>

      <SettingsSection
        settings={data.settings}
        panel={panel}
        busy={busy !== null}
        onEdit={() => setPanel({ kind: "form" })}
        onCancel={() => setPanel({ kind: "none" })}
        onSubmit={(s) => void proposeSettings(s)}
        onSettled={onSettled}
      />
    </>
  );
}

function ReviewSection({
  data,
  busy,
  requested,
  onRequest,
}: {
  readonly data: ListWishesResponse;
  readonly busy: boolean;
  readonly requested: WishReviewView | null;
  readonly onRequest: () => void;
}) {
  const s = data.settings;
  const pending = data.pending_review;
  return (
    <section aria-labelledby="wish-review-heading" className="section">
      <h2 id="wish-review-heading">CEO の見直し</h2>
      <p>
        CEO に渡していない要望は <strong>{data.unread} 件</strong>です。
        {!s.collect && " いまは要望を集めていません（設定の「要望を集める」が切れています）。"}
      </p>
      <p className="muted small">
        {s.auto_review
          ? `未読が ${s.review_count} 件たまるか、前の見直しから ${s.review_days} 日たつと、CEO に見直しを頼みます（前の見直しから24時間はあけます）。`
          : "自動の見直しは止めています。見直しは下のボタンで頼みます。"}
      </p>
      {pending !== null && (
        <p>
          CEO が {pending.wish_count} 件の要望を見直しています（
          <TimeText iso={pending.created_at} />
          から）。<a href={`#/tasks/${pending.task_id}`}>タスクを開く</a>
        </p>
      )}
      <p className="actions">
        <button
          type="button"
          className="button-primary"
          disabled={busy || data.review_block !== null}
          onClick={onRequest}
        >
          いま CEO に見てもらう
        </button>
      </p>
      {data.review_block !== null && requested === null && (
        <p className="muted small">{REVIEW_BLOCK_TEXT[data.review_block]}</p>
      )}
      {requested !== null && (
        <p role="status">
          CEO に {requested.wish_count} 件の要望の見直しを頼みました。
          <a href={`#/tasks/${requested.task_id}`}>タスクを開く</a>
        </p>
      )}
    </section>
  );
}

/**
 * D-288 の2：見直しの書き添え。終わらなかった見直しは、読まずに終わったのか、読んだあとで終わらなかったのかを分け、
 * 一部だけ読んで終えた見直しは、読んだ数と未読に戻した数を出す（D-287 の5）
 */
function reviewNote(r: WishReviewView): string | undefined {
  if (r.status === "failed") {
    return r.read_at === null
      ? "CEO が要望を読まずに終わったので、要望は未読に戻しました。"
      : "CEO は要望を読みましたが、見直しのタスクが最後まで終わらなかったので（失敗・時間切れ・取り消しなど）、要望は未読に戻しました。";
  }
  if (r.status === "done" && r.read_count < r.wish_count) {
    return `CEO が読んだのは ${r.wish_count} 件のうち ${r.read_count} 件です。読まなかった ${r.wish_count - r.read_count} 件は未読に戻しました。`;
  }
  return undefined;
}

function SummariesSection({ reviews }: { readonly reviews: readonly WishReviewView[] }) {
  return (
    <section aria-labelledby="wish-summaries-heading" className="section">
      <h2 id="wish-summaries-heading">CEO のまとめ</h2>
      {reviews.length === 0 ? (
        <p className="empty">CEO の見直しはまだありません。</p>
      ) : (
        <ul className="rows" aria-label="CEO の見直しの一覧">
          {reviews.map((r) => (
            <li key={r.id}>
              <Row
                kind={<StatusText status={REVIEW_STATUS_LABELS[r.status]} />}
                title={
                  <a href={`#/tasks/${r.task_id}`}>
                    {r.wish_count} 件の見直し（{REVIEW_REASON_LABELS[r.reason]}）
                  </a>
                }
                sub={reviewNote(r)}
                end={<TimeText iso={r.created_at} relative={false} />}
              >
                {r.summary !== null && (
                  <Untrusted label="CEO のまとめ" text={r.summary} source="AI 社員（CEO）" />
                )}
              </Row>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function WishRow({ wish: w }: { readonly wish: WishView }) {
  return (
    <Row
      kind={<StatusText status={WISH_STATE_LABELS[w.state]} />}
      title={<SafeText text={w.text} />}
      sub={
        <>
          <span className="mono">{w.member_id}</span>（役職{" "}
          <span className="mono">{w.role_id}</span>
          ）・部署 <span className="mono">{w.group_id}</span>・{SOURCE_LABELS[w.source]}・
          <a href={`#/tasks/${w.task_id}`}>タスク</a>
        </>
      }
      end={<TimeText iso={w.created_at} relative={false} />}
    />
  );
}

function SettingsSection({
  settings: s,
  panel,
  busy,
  onEdit,
  onCancel,
  onSubmit,
  onSettled,
}: {
  readonly settings: WishSettingsView;
  readonly panel: Panel;
  readonly busy: boolean;
  readonly onEdit: () => void;
  readonly onCancel: () => void;
  readonly onSubmit: (settings: WishSettingsView) => void;
  readonly onSettled: (response: ApprovalAssertResponse | null) => void;
}) {
  return (
    <section aria-labelledby="wish-settings-heading" className="section">
      <div className="section-head">
        <h2 id="wish-settings-heading">設定</h2>
        <button
          type="button"
          className="button-small"
          disabled={busy || panel.kind !== "none"}
          onClick={onEdit}
        >
          変える
        </button>
      </div>
      <p className="muted small">
        aicoop.yaml の wishes です。変えるときは設定の変更を作り、承認すると効きます。
      </p>
      <dl className="meta">
        <dt>要望を集める</dt>
        <dd>{s.collect ? "集める" : "集めない"}</dd>
        <dt>自動の見直し</dt>
        <dd>{s.auto_review ? "する" : "しない"}</dd>
        <dt>見直しを頼む未読の数</dt>
        <dd>{s.review_count} 件</dd>
        <dt>見直しを頼む日数</dt>
        <dd>{s.review_days} 日</dd>
      </dl>
      {panel.kind === "form" && (
        <SettingsForm settings={s} busy={busy} onSubmit={onSubmit} onCancel={onCancel} />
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

function SettingsForm({
  settings: s,
  busy,
  onSubmit,
  onCancel,
}: {
  readonly settings: WishSettingsView;
  readonly busy: boolean;
  readonly onSubmit: (settings: WishSettingsView) => void;
  readonly onCancel: () => void;
}) {
  const [collect, setCollect] = useState(s.collect);
  const [auto, setAuto] = useState(s.auto_review);
  const [count, setCount] = useState(String(s.review_count));
  const [days, setDays] = useState(String(s.review_days));
  const [problems, setProblems] = useState<string[]>([]);

  const submit = () => {
    const p: string[] = [];
    const c = Number(count.trim());
    const d = Number(days.trim());
    if (!/^\d+$/.test(count.trim()) || c < 1 || c > 100) {
      p.push("見直しを頼む未読の数は1〜100の整数にしてください");
    }
    if (!/^\d+$/.test(days.trim()) || d < 1 || d > 90) {
      p.push("見直しを頼む日数は1〜90の整数にしてください");
    }
    setProblems(p);
    if (p.length > 0) return;
    onSubmit({ collect, auto_review: auto, review_count: c, review_days: d });
  };

  return (
    <FormShell
      title="社員の要望の設定を変える"
      busy={busy}
      submitLabel="変える変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      <label className="check">
        <input type="checkbox" checked={collect} onChange={(e) => setCollect(e.target.checked)} />
        要望を集める（切ると、社員に要望を頼まず、送られても記録しません）
      </label>
      <label className="check">
        <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
        自動で CEO に見直しを頼む
      </label>
      <label>
        見直しを頼む未読の数（1〜100）
        <input value={count} onChange={(e) => setCount(e.target.value)} inputMode="numeric" />
      </label>
      <label>
        見直しを頼む日数（1〜90。前の見直しか、いちばん古い未読から数えます）
        <input value={days} onChange={(e) => setDays(e.target.value)} inputMode="numeric" />
      </label>
    </FormShell>
  );
}
