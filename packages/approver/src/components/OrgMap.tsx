/**
 * 5.8 の13・D-208：ホームの会社の構造の図。いまの設定を、この PC →（WSL2）→ 制御サーバー → 箱の種類の列 →
 * 部署 → AI の社員の入れ子で描く。データは相手の一覧（D-103）・稼働状況・止めるときの案内（`GET /shutdown` の
 * `wsl`）だけ。中継から開いたスマホには出さない（箱の種類は中継に渡さない。D-189）。
 */
import type { ShutdownInfoResponse } from "@aicoop/shared/api";
import type { ReactNode } from "react";
import { useBoard } from "../lib/board-data.tsx";
import { useChatData } from "../lib/chat-data.tsx";
import { useApp } from "../lib/context.tsx";
import {
  type OrgMapGroup,
  type OrgMapLane,
  type OrgMapLaneId,
  type OrgMapMember,
  orgMapOf,
} from "../lib/org-map.ts";
import { useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { RunDot } from "./icons.tsx";
import { SafeText } from "./text.tsx";
import { LoadFailed } from "./ui.tsx";

const LANES: Readonly<Record<OrgMapLaneId, { readonly title: string; readonly note: string }>> = {
  vm: {
    title: "仮想マシン（vm）",
    note: "部署ごとに、カーネルまで別の小さな仮想マシン（Gondolin）で動きます。",
  },
  srt: {
    title: "コンテナ（srt）",
    note: "PC と同じカーネルの上の囲い（sandbox-runtime）。要るものしか読めず、Windows のドライブ（/mnt）と ~/.aicoop は見えません。",
  },
  none: {
    title: "箱の外（none）",
    note: "箱に入らず、PC の上で動きます。使えるのは道具ゲートの道具だけで、ファイルもコマンドも使えません。",
  },
  unknown: {
    title: "種類の分からない箱",
    note: "この承認アプリの知らない箱の種類です。隔てられているとは限りません。",
  },
};

const NO_HOST: ShutdownInfoResponse = { wsl: false, wsl_distro: null };

export function OrgMap() {
  const app = useApp();
  const chat = useChatData();
  const board = useBoard();
  const phone = app.relay !== null;
  // 止めるときの案内（D-74）の `wsl` だけを使う。スマホ（中継）からは読まない（中継から 404）
  const host = useResource(() => (phone ? Promise.resolve(NO_HOST) : app.api.shutdownInfo()), {
    key: phone ? "home:host:phone" : "home:host",
    poll: false,
  });
  if (phone || chat === null) return null;
  const dir = chat.directory;

  let body: ReactNode = null;
  // WSL2 かどうかが分かってから描く（「この PC」から「この PC（Windows）」に変わるちらつきを出さない）
  if (dir.data !== undefined && !host.loading) {
    const working = new Set((board.status.data?.boxes.running ?? []).map((b) => b.member_id));
    const lanes = orgMapOf(dir.data, working);
    const daemon = (
      <Frame
        className="org-map-daemon"
        label="制御サーバー（aicoop）"
        note="道具ゲート・資格プロキシ・承認の受付・監査ログ。箱を起こして見張ります。"
      >
        <div className="org-map-lanes">
          {lanes.map((lane) => (
            <Lane key={lane.id} lane={lane} />
          ))}
        </div>
      </Frame>
    );
    const wsl = host.data?.wsl === true;
    const distro = host.data?.wsl_distro ?? null;
    body = (
      <Frame className="org-map-pc" label={wsl ? "この PC（Windows）" : "この PC"}>
        {wsl ? (
          <Frame
            className="org-map-wsl"
            label={distro === null ? "WSL2" : `WSL2（${distro}）`}
            note="Windows の中で動く Linux。"
          >
            {daemon}
          </Frame>
        ) : (
          daemon
        )}
      </Frame>
    );
  } else if (dir.error !== undefined) {
    body = <LoadFailed error={dir.error} what="会社の構造" />;
  }

  return (
    <section className="org-map" aria-labelledby="org-map-heading">
      <div className="lane-head">
        <h2 id="org-map-heading">会社の構造</h2>
        <p className="lane-note">
          いまの設定から自動で描いています。実線の枠は箱（AI
          社員が外に出られない境目）、点線の枠は境目ではないまとまり、青い名前は AI 社員です。
        </p>
      </div>
      {body}
    </section>
  );
}

function Frame({
  className,
  label,
  note,
  children,
}: {
  readonly className: string;
  readonly label: string;
  readonly note?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={`org-map-frame ${className}`}>
      <p className="org-map-frame-label">
        <span className="org-map-frame-name">{label}</span>
        {note !== undefined && <span className="org-map-frame-note">{note}</span>}
      </p>
      {children}
    </div>
  );
}

function Lane({ lane }: { readonly lane: OrgMapLane }) {
  const info = LANES[lane.id];
  const headingId = `org-map-lane-${lane.id}`;
  const empty = lane.groups.length === 0 && lane.orphans.length === 0;
  return (
    <section className={`org-map-lane org-map-lane-${lane.id}`} aria-labelledby={headingId}>
      <h3 id={headingId}>{info.title}</h3>
      <p className="org-map-lane-note">{info.note}</p>
      {empty ? (
        <p className="org-map-empty">この種類の箱の部署はありません</p>
      ) : (
        <ul className="org-map-groups">
          {lane.groups.map((g) => (
            <li key={g.id}>
              <Group group={g} boxed={lane.id === "vm" || lane.id === "srt"} />
            </li>
          ))}
          {lane.orphans.length > 0 && (
            <li>
              {/* biome-ignore lint/a11y/useSemanticElements: 図の中の社員のまとまり（フォームの fieldset ではない） */}
              <div className="org-map-group" role="group" aria-label="部署が見つからない社員">
                <p className="org-map-group-name">部署が見つからない社員</p>
                <Members members={lane.orphans} />
              </div>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function Group({ group, boxed }: { readonly group: OrgMapGroup; readonly boxed: boolean }) {
  const nameId = `org-map-group-${group.id}`;
  return (
    // biome-ignore lint/a11y/useSemanticElements: 図の中の部署の枠（フォームの fieldset ではない）
    <div
      className={`org-map-group${boxed ? " org-map-boxed" : ""}`}
      role="group"
      aria-labelledby={nameId}
    >
      <p className="org-map-group-head">
        <span id={nameId} className="org-map-group-name">
          {group.room ? (
            <a href={hrefOf({ name: "talk", target: { kind: "group", id: group.id } })}>
              <SafeText text={group.name} />
            </a>
          ) : (
            <SafeText text={group.name} />
          )}
        </span>
        {!["vm", "srt", "none"].includes(group.box) && (
          <span className="org-map-group-box">
            箱の種類 <SafeText text={group.box} />
          </span>
        )}
      </p>
      {group.members.length === 0 ? (
        <p className="org-map-empty">社員はいません</p>
      ) : (
        <Members members={group.members} />
      )}
    </div>
  );
}

function Members({ members }: { readonly members: readonly OrgMapMember[] }) {
  return (
    <ul className="org-map-members">
      {members.map((m) => (
        <li key={m.id} className="org-map-member">
          <RunDot runnable={m.runnable} />
          <a
            className="org-map-member-name"
            href={
              m.ceo
                ? hrefOf({ name: "office" })
                : hrefOf({ name: "talk", target: { kind: "member", id: m.id } })
            }
          >
            <SafeText text={m.name} />
          </a>
          <span className="org-map-member-role">
            <SafeText text={m.roleName} />
          </span>
          {m.managesName !== null && (
            <span className="org-map-member-role">
              <SafeText text={`${m.managesName}の担当`} />
            </span>
          )}
          {m.working && <span className="org-map-working">作業中</span>}
          {!m.runnable && <span className="org-map-off">動かせません</span>}
        </li>
      ))}
    </ul>
  );
}
