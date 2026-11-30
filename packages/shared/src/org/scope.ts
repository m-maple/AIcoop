/**
 * 組織の変更の、だれが何を対象にできるか（5.15 の2・7・8、5.11 の7、D-64・D-73・D-96・D-97）。
 *
 * 設定の全体の検証（6.10）の前に、変更そのものの範囲を確かめる。迷うものは断る（P-3）。
 * - CEO の提案：AI の社員の採用・解雇・異動と、部署・役職を作る・変える。消す・守られた部署と役職
 *   （ceo・executives・manager）・部長・人間の社員・トリガーは扱えない
 * - オーナーのフォーム：CEO の範囲に加えて、部署・役職を消す、守られた部署・役職の名前などを変える。
 *   部長の採用・解雇・担当の変更は、まだ作らない（D-97 の3）
 */
import type { OrgChange } from "../api-org.ts";
import type { CompanyConfig } from "../config/company.ts";

export type OrgActor = "ceo" | "owner";

export const CEO_GROUP = "ceo";
export const EXECUTIVES_GROUP = "executives";
export const CEO_ROLE = "ceo";
export const MANAGER_ROLE = "manager";

/** 消せない・CEO が触れない部署と役職（5.15 の7の5） */
export const PROTECTED_GROUPS: ReadonlySet<string> = new Set([CEO_GROUP, EXECUTIVES_GROUP]);
export const PROTECTED_ROLES: ReadonlySet<string> = new Set([CEO_ROLE, MANAGER_ROLE]);

/** 守られた部署・役職で、オーナーが変えてよい項目（5.15 の7の5） */
const OWNER_PROTECTED_GROUP_KEYS: Readonly<Record<string, readonly string[]>> = {
  ceo: ["name"],
  executives: ["name", "memory_mib", "cpus"],
};
const OWNER_PROTECTED_ROLE_KEYS = ["name", "model", "max_turns", "instructions"];

export interface OrgScopeContext {
  readonly actor: OrgActor;
  /** 前にいた社員か（`data/members/<id>/` がある。雇えない。5.15 の2） */
  formerMember(id: string): boolean;
}

const has = <T>(record: Readonly<Record<string, T>>, key: string) => Object.hasOwn(record, key);

/** 変更の範囲を確かめる。断る理由（日本語）の並びを返す（空なら通る） */
export function checkOrgScope(
  config: CompanyConfig,
  changes: readonly OrgChange[],
  ctx: OrgScopeContext,
): string[] {
  const errors: string[] = [];
  const ceo = ctx.actor === "ceo";
  const createdGroups = new Set(
    changes.filter((c) => c.type === "group_create").map((c) => c.group),
  );
  const createdRoles = new Set(changes.filter((c) => c.type === "role_create").map((c) => c.role));
  const deletedGroups = new Set(
    changes.filter((c) => c.type === "group_delete").map((c) => c.group),
  );
  const deletedRoles = new Set(changes.filter((c) => c.type === "role_delete").map((c) => c.role));
  const seen = new Set<string>();
  const intakeGroups = new Set<string>();
  const triggerMembers = new Set(config.triggers.map((t) => t.member));

  const groupExists = (id: string) =>
    (has(config.groups, id) && !deletedGroups.has(id)) || createdGroups.has(id);
  const roleExists = (id: string) =>
    (has(config.roles, id) && !deletedRoles.has(id)) || createdRoles.has(id);

  /** 雇う先・異動の先に使える部署・役職か */
  const checkPlacement = (at: string, group: string | undefined, role: string | undefined) => {
    if (group !== undefined) {
      if (PROTECTED_GROUPS.has(group)) {
        errors.push(
          `${at}：部署「${group}」には雇えません・異動できません（CEO・役員室は組織の変更で扱いません）`,
        );
      } else if (!groupExists(group)) {
        errors.push(
          `${at}：部署「${group}」はありません（同じ案で group_create を出せば作れます）`,
        );
      }
    }
    if (role !== undefined) {
      if (PROTECTED_ROLES.has(role)) {
        errors.push(
          `${at}：役職「${role}」には雇えません・変えられません（CEO・部長は組織の変更で扱いません）`,
        );
      } else if (!roleExists(role)) {
        errors.push(`${at}：役職「${role}」はありません（同じ案で role_create を出せば作れます）`);
      }
    }
  };

  /** 解雇・異動の対象にできる社員か */
  const checkTarget = (at: string, memberId: string): boolean => {
    const m = has(config.members, memberId) ? config.members[memberId] : undefined;
    if (m === undefined) {
      errors.push(`${at}：社員「${memberId}」はいません`);
      return false;
    }
    if (m.kind !== "ai") {
      errors.push(`${at}：人間の社員「${memberId}」は組織の変更で扱いません`);
      return false;
    }
    if (m.role === CEO_ROLE || m.group === CEO_GROUP) {
      errors.push(`${at}：CEO は組織の変更で扱いません`);
      return false;
    }
    if (m.role === MANAGER_ROLE || m.group === EXECUTIVES_GROUP) {
      errors.push(
        ceo
          ? `${at}：部長・役員室の社員は、CEO の提案では扱えません`
          : `${at}：部長の解雇・担当の変更は、まだ組織の画面ではできません（設定の画面の members.yaml で直してください）`,
      );
      return false;
    }
    return true;
  };

  changes.forEach((c, i) => {
    const at = `changes[${i}]（${c.type}）`;
    const key =
      c.type === "hire" || c.type === "fire" || c.type === "update"
        ? `member:${c.member}`
        : c.type.startsWith("group_")
          ? `group:${(c as { group: string }).group}`
          : `role:${(c as { role: string }).role}`;
    if (seen.has(key)) {
      errors.push(
        `${at}：同じ${key.split(":")[0] === "member" ? "社員" : key.startsWith("group") ? "部署" : "役職"}を1組の変更の中で2回扱えません`,
      );
      return;
    }
    seen.add(key);

    switch (c.type) {
      case "hire": {
        if (has(config.members, c.member)) {
          errors.push(`${at}：社員ID「${c.member}」はもういます`);
        } else if (ctx.formerMember(c.member)) {
          errors.push(
            `${at}：社員ID「${c.member}」は前にいた社員の ID なので使えません（前の社員の会話とホームを引き継がないため）。別の ID にしてください`,
          );
        }
        checkPlacement(at, c.group, c.role);
        if (c.intake === true) {
          if (intakeGroups.has(c.group))
            errors.push(`${at}：受け手（intake）は部署ごとに1人までです`);
          intakeGroups.add(c.group);
        }
        return;
      }
      case "fire": {
        if (!checkTarget(at, c.member)) return;
        if (triggerMembers.has(c.member)) {
          errors.push(
            `${at}：社員「${c.member}」はトリガーから参照されているので、解雇できません（先にトリガーを変えてください）`,
          );
        }
        return;
      }
      case "update": {
        if (!checkTarget(at, c.member)) return;
        const m = config.members[c.member];
        checkPlacement(at, c.group, c.role);
        if (
          c.group !== undefined &&
          m?.kind === "ai" &&
          c.group !== m.group &&
          triggerMembers.has(c.member)
        ) {
          errors.push(
            `${at}：社員「${c.member}」はトリガーから参照されているので、部署を変えられません（先にトリガーを変えてください）`,
          );
        }
        if (c.instructions !== undefined && m?.kind === "ai" && m.prompt !== undefined) {
          errors.push(
            `${at}：社員「${c.member}」は members.yaml の prompt で指示書を指しているので、組織の変更では指示書を変えられません（設定の画面で直してください）`,
          );
        }
        if (c.intake === true) {
          const group = c.group ?? (m?.kind === "ai" ? m.group : "");
          if (intakeGroups.has(group))
            errors.push(`${at}：受け手（intake）は部署ごとに1人までです`);
          intakeGroups.add(group);
        }
        return;
      }
      case "group_create": {
        if (PROTECTED_GROUPS.has(c.group)) {
          errors.push(
            `${at}：部署「${c.group}」は作れません（CEO・役員室の部署は特別な意味を持ちます）`,
          );
        } else if (has(config.groups, c.group)) {
          errors.push(`${at}：部署「${c.group}」はもうあります（変えるなら group_update）`);
        }
        checkCanRequest(at, c.group, c.can_request, errors, groupExists);
        return;
      }
      case "group_update": {
        if (!has(config.groups, c.group)) {
          errors.push(`${at}：部署「${c.group}」はありません`);
          return;
        }
        if (PROTECTED_GROUPS.has(c.group)) {
          if (ceo) {
            errors.push(`${at}：部署「${c.group}」は CEO の提案では変えられません`);
            return;
          }
          const allowed = OWNER_PROTECTED_GROUP_KEYS[c.group] ?? [];
          const extra = Object.keys(c).filter(
            (k) => k !== "type" && k !== "group" && !allowed.includes(k),
          );
          if (extra.length > 0) {
            errors.push(
              `${at}：部署「${c.group}」で変えられるのは ${allowed.join("・")} だけです（${extra.join("・")} は変えられません）`,
            );
          }
          return;
        }
        checkCanRequest(at, c.group, c.can_request, errors, groupExists);
        return;
      }
      case "group_delete": {
        if (ceo) {
          errors.push(
            `${at}：部署を消すことは、CEO の提案ではできません（オーナーが組織の画面で行います）`,
          );
          return;
        }
        if (PROTECTED_GROUPS.has(c.group)) {
          errors.push(`${at}：部署「${c.group}」は消せません`);
          return;
        }
        if (!has(config.groups, c.group)) {
          errors.push(`${at}：部署「${c.group}」はありません`);
          return;
        }
        const refs = groupReferences(config, c.group, changes);
        if (refs.length > 0) {
          errors.push(
            `${at}：部署「${c.group}」は参照されているので消せません（${refs.join("、")}）`,
          );
        }
        return;
      }
      case "role_create": {
        if (PROTECTED_ROLES.has(c.role)) {
          errors.push(
            `${at}：役職「${c.role}」は作れません（CEO・部長の役職は特別な意味を持ちます）`,
          );
        } else if (has(config.roles, c.role)) {
          errors.push(`${at}：役職「${c.role}」はもうあります（変えるなら role_update）`);
        }
        return;
      }
      case "role_update": {
        if (!has(config.roles, c.role)) {
          errors.push(`${at}：役職「${c.role}」はありません`);
          return;
        }
        if (PROTECTED_ROLES.has(c.role)) {
          if (ceo) {
            errors.push(`${at}：役職「${c.role}」は CEO の提案では変えられません`);
            return;
          }
          const extra = Object.keys(c).filter(
            (k) => k !== "type" && k !== "role" && !OWNER_PROTECTED_ROLE_KEYS.includes(k),
          );
          if (extra.length > 0) {
            errors.push(
              `${at}：役職「${c.role}」で変えられるのは ${OWNER_PROTECTED_ROLE_KEYS.join("・")} だけです（${extra.join("・")} は変えられません）`,
            );
          }
        }
        return;
      }
      case "role_delete": {
        if (ceo) {
          errors.push(
            `${at}：役職を消すことは、CEO の提案ではできません（オーナーが組織の画面で行います）`,
          );
          return;
        }
        if (PROTECTED_ROLES.has(c.role)) {
          errors.push(`${at}：役職「${c.role}」は消せません`);
          return;
        }
        if (!has(config.roles, c.role)) {
          errors.push(`${at}：役職「${c.role}」はありません`);
          return;
        }
        const users = Object.entries(config.members)
          .filter(([id, m]) => m.kind === "ai" && m.role === c.role && !firedIn(changes, id))
          .map(([id]) => `社員 ${id}`);
        if (users.length > 0) {
          errors.push(
            `${at}：役職「${c.role}」は使われているので消せません（${users.join("、")}）`,
          );
        }
        return;
      }
    }
  });
  return errors;
}

function firedIn(changes: readonly OrgChange[], memberId: string): boolean {
  return changes.some(
    (c) =>
      (c.type === "fire" && c.member === memberId) ||
      (c.type === "update" &&
        c.member === memberId &&
        (c.group !== undefined || c.role !== undefined)),
  );
}

/** 部署を参照しているもの（社員・部長の担当・ほかの部署の can_request） */
function groupReferences(
  config: CompanyConfig,
  groupId: string,
  changes: readonly OrgChange[],
): string[] {
  const refs: string[] = [];
  for (const [id, m] of Object.entries(config.members)) {
    if (m.kind !== "ai") continue;
    if (m.group === groupId && !firedIn(changes, id)) refs.push(`社員 ${id}`);
    if (m.manages === groupId) refs.push(`部長 ${id} の担当`);
  }
  for (const [id, g] of Object.entries(config.groups)) {
    if (id !== groupId && g.can_request.includes(groupId)) refs.push(`部署 ${id} の can_request`);
  }
  return refs;
}

/** can_request に自分・executives・ceo を書けない（D-46）。ない部署も書けない */
function checkCanRequest(
  at: string,
  self: string,
  canRequest: readonly string[] | undefined,
  errors: string[],
  groupExists: (id: string) => boolean,
): void {
  for (const target of canRequest ?? []) {
    if (target === self || PROTECTED_GROUPS.has(target)) {
      errors.push(
        `${at}：can_request に「${target}」は書けません（自分・役員室・CEO には依頼票を出せません）`,
      );
    } else if (!groupExists(target)) {
      errors.push(`${at}：can_request の部署「${target}」はありません`);
    }
  }
}
