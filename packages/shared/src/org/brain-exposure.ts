/**
 * 組織の変更が、ローカルのモデル（頭が接続先の社員）だけが読んでいたデータを Claude の頭の社員に渡しうるか
 * （D-264 の1・3・5）。CEO の提案の承認（approval.ts）と、要約の ⚠（summary.ts）が同じ判定を使う。
 *
 * 変更の前と後の設定に加えて、頭が接続先の社員が実際に仕事をした部署と社員 ID の記録（state.db の
 * `local_brain_marks`。D-264 の5）を見る。設定だけを比べると、「解雇してから空の部署に雇う」「同じ ID で
 * 雇い直す」「異動で空けた部署に入れる」のように、案を分ければ見えなくなるため。
 */
import { memberBrain } from "../brain.ts";
import type { CompanyConfig } from "../config/company.ts";
import type { MemberConfig } from "../config/schema.ts";

/** 頭が接続先の社員が仕事をした部署と、その社員の ID（D-264 の5。state.db の `local_brain_marks`） */
export interface LocalBrainUsage {
  readonly groups: ReadonlySet<string>;
  readonly members: ReadonlySet<string>;
}

export const NO_LOCAL_BRAIN_USAGE: LocalBrainUsage = Object.freeze({
  groups: new Set<string>(),
  members: new Set<string>(),
});

/** ローカルのモデルだけが読んでいたデータが、Claude の頭の社員に渡りうる変更 */
export type BrainExposure =
  /** (a) 役職の頭を接続先から Claude にする（`endpoint` を外す） */
  | { readonly kind: "role"; readonly role: string; readonly endpoint: string }
  /** (b) 頭が接続先だった AI の社員が、Claude の頭になる */
  | { readonly kind: "member"; readonly member: string }
  /** (d) 頭が接続先の社員が使った ID で、Claude の頭の AI の社員を置く（解雇して雇い直す・新しく雇う） */
  | { readonly kind: "member_id"; readonly member: string }
  /**
   * (c)・(e) 部署に Claude の頭の社員が入る。`local_only`：案の前は AI の社員が全員接続先の頭だった。
   * `used`：頭が接続先の社員が仕事をした部署（記録）
   */
  | {
      readonly kind: "group";
      readonly group: string;
      readonly reason: "local_only" | "used";
      /** 入る Claude の頭の社員（ID の順） */
      readonly members: readonly string[];
    };

const isAi = (m: MemberConfig | undefined): m is Extract<MemberConfig, { kind: "ai" }> =>
  m !== undefined && m.kind === "ai";

const entry = <T>(record: Readonly<Record<string, T>>, id: string): T | undefined =>
  Object.hasOwn(record, id) ? record[id] : undefined;

/** 頭が接続先でない（Claude か、頭の分からない）AI の社員か。分からないものは Claude とみなす（P-3） */
function onClaude(config: CompanyConfig, id: string): boolean {
  return isAi(entry(config.members, id)) && memberBrain(config, id)?.kind !== "endpoint";
}

const sorted = (ids: Iterable<string>) => [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

/** 変更の前と後で、ローカルのモデルだけが読んでいたデータが Claude の頭へ渡りうるもの（並びは決まっている） */
export function brainExposures(
  before: CompanyConfig,
  after: CompanyConfig,
  usage: LocalBrainUsage = NO_LOCAL_BRAIN_USAGE,
): BrainExposure[] {
  const out: BrainExposure[] = [];
  for (const role of sorted(Object.keys(after.roles))) {
    const was = entry(before.roles, role)?.endpoint;
    if (was !== undefined && entry(after.roles, role)?.endpoint === undefined) {
      out.push({ kind: "role", role, endpoint: was });
    }
  }
  for (const member of sorted(Object.keys(after.members))) {
    if (!onClaude(after, member)) continue;
    if (memberBrain(before, member)?.kind === "endpoint") {
      out.push({ kind: "member", member });
    } else if (usage.members.has(member) && !isAi(entry(before.members, member))) {
      out.push({ kind: "member_id", member });
    }
  }
  for (const group of sorted(Object.keys(after.groups))) {
    const inGroup = (config: CompanyConfig) =>
      sorted(
        Object.entries(config.members)
          .filter(([, m]) => isAi(m) && m.group === group)
          .map(([id]) => id),
      );
    // 案の後に Claude の頭でこの部署にいて、案の前にはそうでなかった社員（雇う・異動・頭が変わる）
    const stayed = (id: string) => {
      const was = entry(before.members, id);
      return isAi(was) && was.group === group && onClaude(before, id);
    };
    const comers = inGroup(after).filter((id) => onClaude(after, id) && !stayed(id));
    if (comers.length === 0) continue;
    const was = inGroup(before);
    const localOnly =
      was.length > 0 && was.every((id) => memberBrain(before, id)?.kind === "endpoint");
    if (localOnly) {
      out.push({ kind: "group", group, reason: "local_only", members: comers });
    } else if (usage.groups.has(group)) {
      out.push({ kind: "group", group, reason: "used", members: comers });
    }
  }
  return out;
}
