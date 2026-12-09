/**
 * 組織の変更の、だれが何を対象にできるか（5.15 の2・7・8、5.11 の7、D-64・D-73・D-96・D-97）。
 *
 * 設定の全体の検証（6.10）の前に、変更そのものの範囲を確かめる。迷うものは断る（P-3）。
 * - CEO の提案：AI の社員の採用・解雇・異動と、部署・役職を作る・変える。消す・守られた部署と役職
 *   （ceo・executives・manager）・部長・人間の社員・トリガーは扱えない
 * - オーナーのフォーム：CEO の範囲に加えて、部署・役職を消す、守られた部署・役職の名前などを変える、
 *   部長の採用・解雇・担当の変更（D-128）、トリガーを作る・変える・消す（D-127）
 */
import type { OrgChange, OrgPermissionItem } from "../api-org.ts";
import type { CompanyConfig } from "../config/company.ts";
import { HOST_PARAM, isNamedHostGlob, namedHostProblem } from "../service.ts";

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
  executives: ["name", "memory_mib", "cpus", "max_runs", "worktrees"],
};
/** D-244：`claude_tools` も変えられる（役職 ceo に書けるのは web_search だけ。ほかは検証の E-013。D-243） */
const OWNER_PROTECTED_ROLE_KEYS = [
  "name",
  "model",
  "max_turns",
  // D-298 の1：部長の役職の同時のセッション数（役職 ceo は1だけ。検証の E-013）
  "max_sessions",
  "instructions",
  "claude_tools",
  // D-264 の4：部長の頭も変えられる（CEO の頭は D-265 で Claude だけ。検証の E-013）
  "endpoint",
];

export interface OrgScopeContext {
  readonly actor: OrgActor;
  /** 前にいた社員か（`data/members/<id>/` がある。雇えない。5.15 の2） */
  formerMember(id: string): boolean;
}

/** 同じ組のトリガーの変更を重ねたあとの、トリガーごとの社員（D-127 の5） */
function triggerMembersAfter(
  config: CompanyConfig,
  changes: readonly OrgChange[],
): Map<string, string> {
  const out = new Map(config.triggers.map((t) => [t.id, t.member] as const));
  for (const c of changes) {
    if (c.type === "trigger_create") out.set(c.trigger, c.member);
    else if (c.type === "trigger_update" && c.member !== undefined && out.has(c.trigger))
      out.set(c.trigger, c.member);
    else if (c.type === "trigger_delete") out.delete(c.trigger);
  }
  return out;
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
  const triggersAfter = triggerMembersAfter(config, changes);
  const triggerMembers = new Set(triggersAfter.values());
  const triggersOf = (memberId: string) =>
    [...triggersAfter].filter(([, m]) => m === memberId).map(([id]) => id);
  const hiredMembers = new Set(changes.filter((c) => c.type === "hire").map((c) => c.member));
  const firedMembers = new Set(changes.filter((c) => c.type === "fire").map((c) => c.member));
  const triggerIds = new Set(config.triggers.map((t) => t.id));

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
      if (ceo) {
        errors.push(`${at}：部長・役員室の社員は、CEO の提案では扱えません`);
        return false;
      }
      if (m.role !== MANAGER_ROLE || m.group !== EXECUTIVES_GROUP) {
        errors.push(
          `${at}：役員室の部長でない社員「${memberId}」は、組織の画面では扱えません（設定の画面で直してください）`,
        );
        return false;
      }
    }
    return true;
  };

  /** 部長の担当（manages）の先（D-128 の4） */
  const checkManages = (at: string, group: string) => {
    if (PROTECTED_GROUPS.has(group)) {
      errors.push(
        `${at}：manages に「${group}」は書けません（部員のいる部署を担当にしてください）`,
      );
    } else if (!groupExists(group)) {
      errors.push(`${at}：担当の部署「${group}」はありません`);
    }
  };

  /** 部長の採用（D-128 の1）。部長でなければ false（ふつうの採用として確かめる） */
  const checkManagerHire = (
    at: string,
    c: { group: string; role: string; manages?: string; intake?: true },
  ): boolean => {
    const managerish =
      c.group === EXECUTIVES_GROUP || c.role === MANAGER_ROLE || c.manages !== undefined;
    if (!managerish) return false;
    if (ceo) {
      // 役員室・部長の役職は checkPlacement が断る
      if (c.manages !== undefined) {
        errors.push(`${at}：manages（部長の担当）は、CEO の提案では書けません`);
      }
      return false;
    }
    if (c.group !== EXECUTIVES_GROUP || c.role !== MANAGER_ROLE || c.manages === undefined) {
      errors.push(
        `${at}：部長を雇うときは、group: executives・role: manager・manages（担当の部署）をそろえてください（部長でない社員に manages は書けず、役員室には部長だけを雇えます）`,
      );
      return true;
    }
    if (c.intake === true) errors.push(`${at}：部長は部署の受け手（intake）にできません`);
    checkManages(at, c.manages);
    return true;
  };

  changes.forEach((c, i) => {
    const at = `changes[${i}]（${c.type}）`;
    const key =
      c.type === "hire" || c.type === "fire" || c.type === "update"
        ? `member:${c.member}`
        : c.type.startsWith("group_")
          ? `group:${(c as { group: string }).group}`
          : c.type.startsWith("trigger_")
            ? `trigger:${(c as { trigger: string }).trigger}`
            : `role:${(c as { role: string }).role}`;
    if (seen.has(key)) {
      const kind = key.split(":")[0] as "member" | "group" | "trigger" | "role";
      const label = { member: "社員", group: "部署", trigger: "トリガー", role: "役職" }[kind];
      errors.push(`${at}：同じ${label}を1組の変更の中で2回扱えません`);
      return;
    }
    seen.add(key);
    if (ceo && c.type.startsWith("trigger_")) {
      errors.push(
        `${at}：トリガーは、CEO の提案では変えられません（オーナーが組織の画面で変えます）`,
      );
      return;
    }

    switch (c.type) {
      case "hire": {
        if (has(config.members, c.member)) {
          errors.push(`${at}：社員ID「${c.member}」はもういます`);
        } else if (ctx.formerMember(c.member)) {
          errors.push(
            `${at}：社員ID「${c.member}」は前にいた社員の ID なので使えません（前の社員の会話とホームを引き継がないため）。別の ID にしてください`,
          );
        }
        if (checkManagerHire(at, c)) return;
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
            `${at}：社員「${c.member}」はトリガー（${triggersOf(c.member).join("・")}）から参照されているので、解雇できません（同じ組でトリガーを消すか、ほかの社員に付け替えてください）`,
          );
        }
        return;
      }
      case "update": {
        if (!checkTarget(at, c.member)) return;
        const m = config.members[c.member];
        if (m?.kind === "ai" && m.role === MANAGER_ROLE) {
          // 部長：名前・指示書・担当だけ（D-128 の2）
          const extra = (["group", "role", "intake"] as const).filter((k) => c[k] !== undefined);
          if (extra.length > 0) {
            errors.push(
              `${at}：部長「${c.member}」で変えられるのは name・instructions・manages だけです（${extra.join("・")} は変えられません。部員にするなら、解雇して雇い直してください）`,
            );
          }
          if (c.manages !== undefined) checkManages(at, c.manages);
          if (c.instructions !== undefined && m.prompt !== undefined) {
            errors.push(
              `${at}：社員「${c.member}」は members.yaml の prompt で指示書を指しているので、組織の変更では指示書を変えられません（設定の画面で直してください）`,
            );
          }
          return;
        }
        if (c.manages !== undefined) {
          errors.push(
            ceo
              ? `${at}：manages（部長の担当）は、CEO の提案では書けません`
              : `${at}：manages を書けるのは部長だけです（部長にするなら、解雇して部長として雇い直してください）`,
          );
          return;
        }
        checkPlacement(at, c.group, c.role);
        if (
          c.group !== undefined &&
          m?.kind === "ai" &&
          c.group !== m.group &&
          triggerMembers.has(c.member)
        ) {
          errors.push(
            `${at}：社員「${c.member}」はトリガー（${triggersOf(c.member).join("・")}）から参照されているので、部署を変えられません（同じ組でトリガーを消すか、ほかの社員に付け替えてください）`,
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
          .map(([id]) => {
            const t = triggersOf(id);
            return t.length > 0 ? `社員 ${id}（トリガー ${t.join("・")} が使う）` : `社員 ${id}`;
          });
        if (users.length > 0) {
          errors.push(
            `${at}：役職「${c.role}」は使われているので消せません（${users.join("、")}）`,
          );
        }
        return;
      }
      case "trigger_create":
      case "trigger_update":
      case "trigger_delete": {
        const exists = triggerIds.has(c.trigger);
        if (c.type === "trigger_create" && exists) {
          errors.push(`${at}：トリガー「${c.trigger}」はもうあります（変えるなら trigger_update）`);
          return;
        }
        if (c.type !== "trigger_create" && !exists) {
          errors.push(`${at}：トリガー「${c.trigger}」はありません`);
          return;
        }
        if (c.type === "trigger_delete" || c.member === undefined) return;
        // 社員は AI の社員（同じ組で雇う社員を含み、解雇する社員を除く。D-127 の4）
        const m = has(config.members, c.member) ? config.members[c.member] : undefined;
        if (firedMembers.has(c.member)) {
          errors.push(`${at}：社員「${c.member}」は同じ組で解雇するので、トリガーに使えません`);
        } else if (m === undefined && !hiredMembers.has(c.member)) {
          errors.push(`${at}：社員「${c.member}」はいません`);
        } else if (m !== undefined && m.kind !== "ai") {
          errors.push(`${at}：人間の社員「${c.member}」はトリガーに使えません`);
        }
        return;
      }
    }
  });
  errors.push(...checkPermissionHosts(config, changes));
  return errors;
}

/**
 * 5.15 の2（D-311・D-316〜D-318）：変更に書いた許可の項目（部署の ceiling・役職の allow）の宛先のホスト。
 * Web の操作（host_named）は名前の形だけ、どの操作でも空の一覧は書けない。設定ファイルでは警告（W-006）の
 * ものも、新しく書く許可では断る（P-3）
 */
function checkPermissionHosts(config: CompanyConfig, changes: readonly OrgChange[]): string[] {
  const errors: string[] = [];
  changes.forEach((c, i) => {
    const lists: Array<[string, readonly OrgPermissionItem[] | undefined]> = [
      ["ceiling", "ceiling" in c ? c.ceiling : undefined],
      ["allow", "allow" in c ? c.allow : undefined],
    ];
    for (const [field, items] of lists) {
      items?.forEach((item, j) => {
        const at = `changes[${i}]（${c.type}）の ${field}[${j}]（${item.op}）`;
        const hosts = item.params?.[HOST_PARAM];
        if (hosts === undefined) return;
        if (hosts.length === 0) {
          errors.push(
            `${at}：params.host が空の一覧です。宛先のホストを1つ以上書くか、宛先を絞らないなら params.host を消してください（D-318）`,
          );
          return;
        }
        const op = config.catalog.getOperation(item.op);
        if (op?.hostNamed !== true) return;
        const bad = hosts.filter((h) => !isNamedHostGlob(h));
        if (bad.length > 0) errors.push(`${at}：${namedHostProblem(item.op, bad, op.hostLimited)}`);
      });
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
    // 同じ組で解雇・付け替えた部長は数えない（D-128 の5）
    const moved = changes.some(
      (c) =>
        (c.type === "fire" && c.member === id) ||
        (c.type === "update" && c.member === id && c.manages !== undefined),
    );
    if (m.manages === groupId && !moved) refs.push(`部長 ${id} の担当`);
  }
  for (const c of changes) {
    if ((c.type === "hire" || c.type === "update") && c.manages === groupId) {
      refs.push(`部長 ${c.member} の担当（同じ組の変更）`);
    }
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
