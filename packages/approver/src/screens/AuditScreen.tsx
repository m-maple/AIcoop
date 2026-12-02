/**
 * 5.8 の4 (5) 記録（監査ログの閲覧。`GET /audit?after=<seq>&limit=`、古い順）。
 *
 * API は `after` より新しいものを古い順に返すだけなので、いちばん新しい seq を問い合わせで探し
 * （after を倍々にしてから二分探索。数十回で済む）、そこから新しいもの順に読む。seq は保存期間で
 * 先頭が消えるほかは続いているので、古いほうへは after を下げて読む。種類での絞り込みは読み込んだ分の中で。
 *
 * 「つながりを確かめる」（5.16 の5、D-69・D-143・D-144）：`aicoop audit verify` と同じ確かめ
 * （`POST /audit/verify`）。押してから結果が出るまでは押せない（同時に1つ）。
 */
import type { AuditEntryView, AuditVerifyResponse } from "@aicoop/shared/api";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { Icon } from "../components/icons.tsx";
import { SafeText } from "../components/text.tsx";
import { ErrorBox, LoadFailed, Loading, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { AUDIT_KIND_LABELS, actorLabel } from "../lib/labels.ts";
import { usePolling } from "../lib/polling.ts";
import { toFailure } from "../lib/resource.ts";

const PAGE = 200;

/**
 * いちばん新しい seq（なければ 0）。`probe(after)` は after より大きい最初の seq（なければ null）
 */
export async function findLastSeq(
  probe: (after: number) => Promise<number | null>,
): Promise<number> {
  let lo = await probe(0);
  if (lo === null) return 0;
  let hi = Math.max(1024, lo * 2);
  for (let i = 0; i < 60; i++) {
    const s = await probe(hi);
    if (s === null) break;
    lo = s;
    hi = s * 2;
  }
  // lo はある seq、hi より大きい seq はない
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    const s = await probe(mid - 1);
    if (s === null) hi = mid - 1;
    else lo = s;
  }
  return lo;
}

/** 5.16 の5・D-144：監査ログのつながりを確かめる */
export function VerifyAudit() {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AuditVerifyResponse | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const running = useRef(false);

  const verify = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await app.api.verifyAudit());
    } catch (e) {
      setError(toFailure(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="verify-heading" className="section">
      <h2 id="verify-heading">つながりの確かめ</h2>
      <p className="muted small">
        記録の hash のつながりを最初から確かめ、書き換え・削除がないかを見ます（
        <code>aicoop audit verify</code> と同じ）。
      </p>
      <p className="actions">
        <button
          type="button"
          className="button-solid"
          onClick={() => void verify()}
          disabled={busy || !app.reachable}
        >
          つながりを確かめる
        </button>
        {busy && <span className="muted small"> 確かめています…</span>}
      </p>
      {error !== null && <ErrorBox error={error} title="確かめられませんでした" />}
      {result?.ok === true && (
        <div className="notice notice-ok" role="status" aria-label="確かめた結果">
          <p>
            <Icon name="check" className="notice-icon" />
            つながっています（{result.count.toLocaleString("ja-JP")}件
            {result.first_seq !== null && result.last_seq !== null
              ? `、seq ${result.first_seq}〜${result.last_seq}`
              : ""}
            ）。
          </p>
          <p className="small">
            最後の hash <span className="mono">{result.last_hash}</span>
          </p>
          <p className="muted small">
            この hash を控えておくと、次に確かめたとき、末尾の行が消されていないかも分かります。
          </p>
        </div>
      )}
      {result?.ok === false && (
        <div className="notice notice-error" role="alert" aria-label="確かめた結果">
          <p>
            <Icon name="alert" className="notice-icon" />
            <strong>監査ログのつながりが壊れています。</strong>最初に切れている行は seq {result.seq}
            です（これより後ろの記録は信用できません）。
          </p>
          <p className="small">
            理由：
            <SafeText text={result.message} />（{result.reason}）
          </p>
          <p className="small">
            state.db が書き換えられたか、壊れています。バックアップと見比べてください（設計書
            11.6）。
          </p>
        </div>
      )}
    </section>
  );
}

function newestFirst(entries: readonly AuditEntryView[]): AuditEntryView[] {
  return [...entries].sort((a, b) => b.seq - a.seq);
}

export function AuditScreen() {
  const app = useApp();
  const [entries, setEntries] = useState<AuditEntryView[] | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [noOlder, setNoOlder] = useState(false);
  const [kind, setKind] = useState("all");
  const newest = useRef(0);

  const loadInitial = useCallback(async () => {
    try {
      const last = await findLastSeq(async (after) => {
        const res = await app.api.audit({ after, limit: 1 });
        return res.entries[0]?.seq ?? null;
      });
      const res =
        last === 0
          ? { entries: [] }
          : await app.api.audit({ after: Math.max(0, last - PAGE), limit: PAGE });
      newest.current = last;
      setEntries(newestFirst(res.entries));
      setNoOlder(last <= PAGE);
      setError(null);
    } catch (e) {
      setError(toFailure(e));
    }
  }, [app]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // 新しい記録を足す
  usePolling(
    async () => {
      if (entries === null) return;
      try {
        const res = await app.api.audit({ after: newest.current, limit: PAGE });
        if (res.entries.length === 0) return;
        newest.current = Math.max(newest.current, ...res.entries.map((e) => e.seq));
        setEntries((prev) => newestFirst([...res.entries, ...(prev ?? [])]));
      } catch (e) {
        setError(toFailure(e));
      }
    },
    app.pollMs,
    entries === null ? "waiting" : "ready",
  );

  const loadOlder = async () => {
    if (entries === null || entries.length === 0) return;
    const oldest = Math.min(...entries.map((e) => e.seq));
    setBusy(true);
    try {
      const after = Math.max(0, oldest - 1 - PAGE);
      const res = await app.api.audit({ after, limit: PAGE });
      const older = res.entries.filter((e) => e.seq < oldest);
      setEntries((prev) => newestFirst([...(prev ?? []), ...older]));
      if (older.length === 0 || after === 0) setNoOlder(true);
      setError(null);
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  const kinds = new Set(Object.keys(AUDIT_KIND_LABELS));
  for (const e of entries ?? []) kinds.add(e.kind);
  const shown = (entries ?? []).filter((e) => kind === "all" || e.kind === kind);

  return (
    <>
      <h1>記録（監査ログ）</h1>
      <p className="lead">制御サーバーが追記だけで書いている記録です（5.10）。</p>
      <VerifyAudit />
      {error !== null && <LoadFailed error={error} what="記録" />}
      {entries === null && error === null && <Loading what="記録" />}
      {entries !== null && (
        <>
          <section aria-labelledby="audit-heading" className="section">
            <div className="section-head">
              <h2 id="audit-heading">記録</h2>
              <label className="inline-label">
                種類で絞る
                <select value={kind} onChange={(e) => setKind(e.target.value)}>
                  <option value="all">すべて</option>
                  {[...kinds].map((k) => (
                    <option key={k} value={k}>
                      {AUDIT_KIND_LABELS[k] ?? k}（{k}）
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="section-note">
              読み込んだ {entries.length} 件のうち {shown.length}{" "}
              件を、新しいものから表示しています。
            </p>
            <ul className="rows" aria-label="記録">
              {shown.map((e) => (
                <li key={e.seq}>
                  <div className="row">
                    <span className="row-kind">
                      <span className="mono">#{e.seq}</span>
                    </span>
                    <span className="row-main">
                      <span className="row-title">
                        <strong>{AUDIT_KIND_LABELS[e.kind] ?? e.kind}</strong>
                        <span className="row-op mono">{e.kind}</span>
                      </span>
                      <span className="row-sub">
                        {actorLabel(e.actor)}・対象 <span className="mono">{e.subject}</span>
                      </span>
                      <details className="more">
                        <summary>中身</summary>
                        <pre className="mono data">
                          <SafeText text={JSON.stringify(e.data, null, 2) ?? "null"} />
                        </pre>
                      </details>
                    </span>
                    <span className="row-end">
                      <TimeText iso={e.ts} relative={false} />
                    </span>
                    <span />
                  </div>
                </li>
              ))}
            </ul>
            {noOlder ? (
              <p className="empty">これより古い記録はありません。</p>
            ) : (
              <p className="actions">
                <button
                  type="button"
                  className="button-solid"
                  onClick={() => void loadOlder()}
                  disabled={busy}
                >
                  さらに古い記録を読む
                </button>
              </p>
            )}
          </section>
        </>
      )}
    </>
  );
}
