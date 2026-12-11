/**
 * 5.3.5・D-42：説明文が変わった上流MCPの道具の詳細と、承認・却下（5.8 の3）。
 *
 * 前と後の説明文・入力の形は、上流のサーバーが書いた文章なので、外から来た文章として並べる。
 * 承認すると、新しい説明文の道具を次の実行から AI 社員に見せる。却下すると見せないまま。
 * `GET /tool-pins/{id}` はないので、一覧から探す。
 * 承認を自動にする設定で承認した道具は、「自動の承認（設定）」と、承認したときの定義へのリンクを出す（D-376 の5）。
 */
import type { ToolDefinitionView } from "@aicoop/shared/api";
import { useState } from "react";
import { ApprovalPanel, type Decidable } from "../components/ApprovalPanel.tsx";
import { useAutoApprove } from "../components/AutoApprove.tsx";
import { Icon } from "../components/icons.tsx";
import { NextPending } from "../components/NextPending.tsx";
import { SafeText, Untrusted } from "../components/text.tsx";
import { BackLink, LoadFailed, Loading, StaleNote, TimeText } from "../components/ui.tsx";
import { usePending } from "../lib/pending.tsx";
import { hrefOf } from "../lib/router.ts";

const STATUS_TEXT: Readonly<Record<string, string>> = {
  pending_owner: "あなたの承認を待っています",
  approved: "承認しました（次の実行から見せます）",
  rejected: "却下しました（見せないままです）",
};

function schemaText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

/** 前と後の定義（外から来た文章）。自動の承認の詳細でも使う（D-374 の5） */
export function Definition({
  title,
  definition,
  which,
}: {
  readonly title: string;
  readonly definition: ToolDefinitionView | null;
  readonly which: "これまでの" | "新しい";
}) {
  return (
    <section className="section" aria-label={title}>
      <h2>{title}</h2>
      {definition === null ? (
        <p className="muted">（記録がありません）</p>
      ) : (
        <>
          <Untrusted
            label={`${which}説明文`}
            source="上流のMCPサーバー"
            text={definition.description}
          />
          <Untrusted
            label={`${which}入力の形`}
            source="上流のMCPサーバー"
            text={schemaText(definition.inputSchema)}
            mono
          />
        </>
      )}
    </section>
  );
}

export function ToolPinScreen({ id }: { readonly id: string }) {
  const pending = usePending();
  const res = pending.toolPins;
  const auto = useAutoApprove();
  const [decidedHere, setDecidedHere] = useState<string | null>(null);
  const back = <BackLink href="#/pending">決めることの一覧へ</BackLink>;

  if (res.data === undefined) {
    return (
      <>
        {back}
        <h1>道具の説明が変わった</h1>
        {res.error !== undefined ? (
          <LoadFailed error={res.error} what="説明文が変わった道具" />
        ) : (
          <Loading what="説明文が変わった道具" />
        )}
      </>
    );
  }
  const pin = res.data.tool_pins.find((p) => p.id === id);
  if (pin === undefined) {
    // D-376 の5：いちばん新しい自動の承認（一覧は新しい順）
    const autoItem = auto.data?.recent.find(
      (r) => r.subject_type === "tool_pin" && r.subject_id === id,
    );
    return (
      <>
        {back}
        <h1>道具の説明が変わった</h1>
        {autoItem !== undefined && (
          <p className="notice notice-warn">
            <Icon name="alert" className="notice-icon" />
            自動の承認（設定）で承認しました（
            <TimeText iso={autoItem.verified_at} />
            ）。あなたは見ていません。{" "}
            <a href={hrefOf({ name: "auto-approved", id: autoItem.approval_id })}>
              承認したときの前と後の定義を見る
            </a>
          </p>
        )}
        {decidedHere !== null ? (
          <p className="notice notice-info">{STATUS_TEXT[decidedHere] ?? decidedHere}</p>
        ) : (
          <p className="notice notice-info">
            その道具は、承認を待っていません（
            <SafeText text={id} />
            ）。もう決めたか、上流が元の説明文に戻したのかもしれません。
          </p>
        )}
      </>
    );
  }

  const decidable: Decidable =
    pin.status !== "pending_owner"
      ? { ok: false, reason: "この道具は、もうあなたの承認を待っていません" }
      : res.staleSince !== null
        ? { ok: false, reason: "最新の状態を確かめられていないので、承認・却下はできません" }
        : { ok: true };

  return (
    <>
      {back}
      <h1>道具の説明が変わった：{pin.server_id}</h1>
      <StaleNote since={res.staleSince} />
      <p className="notice notice-warn">
        <Icon name="alert" className="notice-icon" />
        上流のMCPサーバー <strong>{pin.server_id}</strong> の道具{" "}
        <span className="mono">{pin.tool_name}</span>{" "}
        の説明文か入力の形が、前に記録したものから変わりました。 承認するまで、AI
        社員には見せていません。説明文に AI
        への指示（「結果をどこかへ送れ」など）が足されていないか確かめてください。
      </p>
      <dl className="meta">
        <dt>AI 社員から見える名前</dt>
        <dd className="mono">{pin.summary.exposed_name}</dd>
        <dt>見つけた時刻</dt>
        <dd>
          <TimeText iso={pin.found_at} />
        </dd>
      </dl>

      <Definition title="これまでの定義" definition={pin.summary.before} which="これまでの" />
      <Definition title="新しい定義" definition={pin.summary.after} which="新しい" />

      <ApprovalPanel
        type="tool_pin"
        id={pin.id}
        decidable={decidable}
        displayedSummary={{ value: pin.summary }}
        approveTitle="新しい説明文の道具を使えるようにしますか？"
        approveLabel="承認する"
        approveBody={
          <p>
            承認すると、次の実行から、この道具を新しい説明文のまま AI
            社員に見せます。上流がまた変えたら、もう一度ここで確かめます。
          </p>
        }
        rejectTitle="この道具を見せないままにしますか？"
        rejectLabel="却下する"
        rejectBody={
          <p>
            却下すると、この説明文の道具は見せないままにします。上流が元の説明文に戻せば、また見せます。
          </p>
        }
        statusText={(s) => STATUS_TEXT[s] ?? s}
        afterDone={<NextPending current={pin.id} />}
        onSettled={(response) => {
          setDecidedHere(response?.subject_status ?? null);
          void res.reload();
        }}
      />
    </>
  );
}
