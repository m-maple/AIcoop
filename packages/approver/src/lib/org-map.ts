/**
 * 5.8 の13・D-208：ホームの会社の構造の図の並び。相手の一覧（D-103）を、箱の種類の列 → 部署 → 社員に分ける。
 * 知らない箱の種類の部署と、部署の見つからない社員は、vm・srt・none のどの列にも入れない（D-208 の4、P-3）。
 */
import type { ConversationDirectoryResponse, DirectoryMemberView } from "@aicoop/shared/api";

export type OrgMapLaneId = "vm" | "srt" | "none" | "unknown";

export interface OrgMapMember {
  readonly id: string;
  readonly name: string;
  readonly roleName: string;
  readonly ceo: boolean;
  readonly runnable: boolean;
  /** いま箱で動いている（稼働状況の `boxes.running`） */
  readonly working: boolean;
  /** 部長が担当する部署の名前（ほかは null） */
  readonly managesName: string | null;
}

export interface OrgMapGroup {
  readonly id: string;
  readonly name: string;
  /** 制御サーバーが返した箱の種類（知らない値もそのまま） */
  readonly box: string;
  /** 部署の部屋にできるか */
  readonly room: boolean;
  readonly members: readonly OrgMapMember[];
}

export interface OrgMapLane {
  readonly id: OrgMapLaneId;
  readonly groups: readonly OrgMapGroup[];
  /** 部署の見つからない社員（`unknown` の列だけ） */
  readonly orphans: readonly OrgMapMember[];
}

const KNOWN: readonly OrgMapLaneId[] = ["vm", "srt", "none"];

function laneOf(box: string): OrgMapLaneId {
  return (KNOWN as readonly string[]).includes(box) ? (box as OrgMapLaneId) : "unknown";
}

/** vm・srt・none の列はいつも出す。種類の分からない箱の列は、入るものがあるときだけ最後に出す */
export function orgMapOf(
  dir: ConversationDirectoryResponse,
  working: ReadonlySet<string>,
): OrgMapLane[] {
  const groupName = new Map(dir.groups.map((g) => [g.id, g.name]));
  const toMember = (m: DirectoryMemberView): OrgMapMember => ({
    id: m.member_id,
    name: m.name,
    roleName: m.role_name,
    ceo: m.ceo,
    runnable: m.runnable,
    working: working.has(m.member_id),
    managesName: m.manages === null ? null : (groupName.get(m.manages) ?? m.manages),
  });

  const groups = dir.groups.map(
    (g): OrgMapGroup => ({
      id: g.id,
      name: g.name,
      box: g.box,
      room: g.room,
      members: dir.members.filter((m) => m.group_id === g.id).map(toMember),
    }),
  );
  const orphans = dir.members.filter((m) => !groupName.has(m.group_id)).map(toMember);

  const lanes: OrgMapLane[] = KNOWN.map((id) => ({
    id,
    groups: groups.filter((g) => laneOf(g.box) === id),
    orphans: [],
  }));
  const unknown = groups.filter((g) => laneOf(g.box) === "unknown");
  if (unknown.length > 0 || orphans.length > 0) {
    lanes.push({ id: "unknown", groups: unknown, orphans });
  }
  return lanes;
}
