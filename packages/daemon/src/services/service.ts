/**
 * 設定の画面の「サービス（HTTP の API）」（5.2.3、5.14 の4の8、D-268〜D-274）の中身。道は `api/routes/services.ts`。
 *
 * - `list`：サービス定義（組み込みとオーナーのもの）と、その操作を使っている役職・部署、鍵の状態（中身は出さない）、
 *   フォームで変えられるか（D-268 の3）、ひな形（D-273）
 * - `createChange`：足す・変える・消すを、`services/<ID>.yaml` の設定の変更（`config_change`。署名を待つ）にする。
 *   ファイルは丸ごと書き直す。オーナーだけの道（CEO の提案ではできない。D-268 の1）
 * - 消すのは、役職の許可・部署の上限が使っておらず、そのサービスの操作の保留（決まっていない・再送を待つ）と
 *   一時権限（申請中・期限の来ていない active）がないときだけ（D-268 の4）
 */
import {
  type CompanyConfig,
  ID_PATTERN,
  parseServiceEntry,
  type ServiceDefinition,
  secretIdOf,
  serviceEntryOf,
  serviceFormUnsupported,
  serviceYamlFrom,
} from "@aicoop/shared";
import {
  type CreateConfigChangeResponse,
  type ListServicesResponse,
  SERVICE_TEMPLATES,
  type ServiceKeyState,
  type ServiceView,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import { GRANT_PENDING_STATUSES, listGrants } from "../db/grants.ts";
import { HOLD_PENDING_STATUSES, listHolds } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import { listSecrets, type SecretListEntry } from "../secrets/store.ts";
import type { Settings } from "../settings/service.ts";

export interface ServicesDeps {
  readonly config: () => CompanyConfig;
  /** 消すときに、そのサービスの操作の保留・一時権限を見る（D-268 の4） */
  readonly db: StateDb;
  readonly secretsPath: string;
  readonly settings: Pick<Settings, "proposeConfigChange">;
  readonly logger: Logger;
}

export interface ServicesService {
  list(): ListServicesResponse;
  /** 本文（`POST /services/changes`）を確かめてから、設定の変更を作る */
  createChange(body: unknown): CreateConfigChangeResponse;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const byId = <T extends { readonly id: string }>(a: T, b: T): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** D-268 の1：フォームが書くファイル */
export const serviceFileOf = (id: string): string => `services/${id}.yaml`;

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw invalidInput(`書けるのは ${allowed.join("・")} だけです`);
}

function parseId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalidInput(
      "id は英小文字・数字・ハイフンで1〜40文字にしてください（先頭は英小文字か数字）",
    );
  }
  return value;
}

/** そのサービスの操作を、役職の許可（allow）・部署の上限（ceiling）に書いているもの（ID の順） */
export function usersOfService(config: CompanyConfig, id: string): ServiceView["used_by"] {
  const uses = (items: readonly { readonly op: string }[]) =>
    items.some((i) => i.op.startsWith(`${id}.`));
  return {
    roles: Object.entries(config.roles)
      .filter(([, r]) => uses(r.allow))
      .map(([roleId, r]) => ({ id: roleId, name: r.name }))
      .sort(byId),
    groups: Object.entries(config.groups)
      .filter(([, g]) => uses(g.ceiling))
      .map(([groupId, g]) => ({ id: groupId, name: g.name }))
      .sort(byId),
  };
}

/** そのサービスを消すと宙に浮く数の上限（それより多くは出さない） */
const MAX_LISTED_IN_FLIGHT = 5;

/**
 * D-268 の4：そのサービスの操作の、決まっていない・再送を待つ保留（pending_manager・pending_owner・approved）と、
 * 申請中の一時権限・期限の来ていない active の一時権限。消す前に片付けてもらう（ID の順の文）
 */
export function inFlightOfService(db: StateDb, id: string, now: Date): string[] {
  const holds = listHolds(db, {
    service: id,
    statuses: [...HOLD_PENDING_STATUSES, "approved"],
    limit: 1000,
  }).map((h) => `保留 ${h.id}（社員 ${h.memberId}・${h.operation}）`);
  const grants = listGrants(db, {
    service: id,
    statuses: [...GRANT_PENDING_STATUSES, "active"],
    limit: 1000,
  })
    .filter((g) => {
      if (g.status !== "active") return true;
      const expires = g.expiresAt === null ? Number.NaN : Date.parse(g.expiresAt);
      // 読めない期限は、まだ効いているものとみなす（拒否側）
      return Number.isNaN(expires) || now.getTime() < expires;
    })
    .map(
      (g) =>
        `一時権限 ${g.id}（社員 ${g.memberId}・${g.operation}・${g.status === "active" ? `${g.expiresAt ?? "?"} まで有効` : "申請中"}）`,
    );
  return [...holds, ...grants].sort();
}

/** 鍵の状態（5.2.8。資格の ID は定義の secret.id、なければサービスの ID。D-367）。中身は読まない（種類だけ） */
function keyStateOf(def: ServiceDefinition, secrets: readonly SecretListEntry[]): ServiceKeyState {
  const expected = def.secret?.kind;
  const secretId = secretIdOf(def);
  const stored = secrets.find((s) => s.id === secretId);
  if (stored === undefined) return expected === "gh_cli" ? "gh_login" : "missing";
  switch (stored.kind) {
    case "static_token":
      return "ok";
    case "github_app":
      return expected === "github_app" || expected === "gh_cli" ? "ok" : "wrong_kind";
    case "google_oauth":
      return expected === "google_oauth" ? "ok" : "wrong_kind";
    default:
      return "wrong_kind";
  }
}

/** D-268 の3：フォームで変えられない理由（変えられるなら null） */
function notEditableReason(config: CompanyConfig, def: ServiceDefinition): string | null {
  const origin = Object.hasOwn(config.serviceOrigins, def.id)
    ? config.serviceOrigins[def.id]
    : undefined;
  if (origin === undefined) return "設定に読み込まれていないサービスです";
  if (origin.builtin) {
    return origin.file === null
      ? "組み込みのサービス（fred・github・gmail・kaggle・web）は、画面では変えません"
      : `組み込みのサービスを上書きしている定義（${origin.file}）なので、画面では変えません。設定のファイルとして開いて直してください`;
  }
  const file = serviceFileOf(def.id);
  if (origin.file !== file) {
    return `定義のファイル（${origin.file ?? "?"}）の名前が ID と違う（${file} でない）ので、画面では変えません。設定のファイルとして開いて直してください`;
  }
  return serviceFormUnsupported(def);
}

function viewOf(
  config: CompanyConfig,
  def: ServiceDefinition,
  secrets: readonly SecretListEntry[],
): ServiceView {
  const origin = config.serviceOrigins[def.id];
  const reason = notEditableReason(config, def);
  return {
    id: def.id,
    name: def.name ?? null,
    builtin: origin?.builtin ?? false,
    file: origin?.file ?? null,
    editable: reason === null,
    not_editable_reason: reason,
    hosts: [...def.hosts],
    port: def.port ?? null,
    scheme: def.scheme ?? null,
    network: def.network,
    secret:
      def.secret === null
        ? null
        : {
            id: secretIdOf(def) ?? def.id,
            env: def.secret.env,
            kind: def.secret.kind,
            header: def.secret.header ?? null,
            query: def.secret.query ?? null,
            state: keyStateOf(def, secrets),
          },
    operations: Object.entries(def.operations)
      .map(([name, op]) => ({
        name,
        access: op.access,
        match: op.match.map((m) => ({
          method: [...m.method],
          host: m.host ?? null,
          path: m.path,
        })),
        tags: [...op.tags],
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    used_by: usersOfService(config, def.id),
    entry: reason === null ? serviceEntryOf(def) : null,
  };
}

export function createServicesService(deps: ServicesDeps): ServicesService {
  const secrets = (): SecretListEntry[] => {
    try {
      return listSecrets(deps.secretsPath);
    } catch {
      // 資格保管庫が読めなくても、一覧は返す（鍵の状態は missing になる）
      return [];
    }
  };

  /** 変える・消すサービスを引き、フォームで変えられることを確かめる */
  const editable = (config: CompanyConfig, id: string): ServiceDefinition => {
    const def = config.services.find((d) => d.id === id);
    if (def === undefined) {
      throw new ApprovalFailure(404, "not_found", `サービス「${id}」はありません`);
    }
    const reason = notEditableReason(config, def);
    if (reason !== null) throw new ApprovalFailure(422, "config_invalid", reason);
    return def;
  };

  /** 読み込んだときのファイルの SHA-256（その後で書き換えられていれば、変更を作るときに 409） */
  const baseOf = (config: CompanyConfig, file: string): string | null =>
    Object.hasOwn(config.fileHashes, file) ? (config.fileHashes[file] ?? null) : null;

  return {
    list() {
      const config = deps.config();
      const stored = secrets();
      return {
        services: [...config.services].sort(byId).map((def) => viewOf(config, def, stored)),
        templates: SERVICE_TEMPLATES,
      };
    },

    createChange(body) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      const id = parseId(body.id);
      const config = deps.config();
      const file = serviceFileOf(id);
      const origin = Object.hasOwn(config.serviceOrigins, id)
        ? config.serviceOrigins[id]
        : undefined;

      if (body.op === "upsert") {
        onlyKeys(body, ["op", "id", "entry"]);
        const parsed = parseServiceEntry(id, body.entry);
        if (!parsed.ok) throw invalidInput(parsed.message);
        if (origin === undefined) {
          // 足す：組み込みと同じ ID は使えない（上書きすると組み込みの操作・守りが消える。D-268 の2）。
          // ほかのサービスの定義が入っているファイルも書き換えない
          const other = Object.entries(config.serviceOrigins).find(([, o]) => o.file === file);
          if (other !== undefined) {
            throw new ApprovalFailure(
              422,
              "config_invalid",
              `${file} には、サービス「${other[0]}」の定義があります。別の ID にするか、設定のファイルとして開いて直してください`,
            );
          }
        } else {
          editable(config, id);
        }
        const text = serviceYamlFrom(id, parsed.entry);
        deps.logger.info({ service: id, op: "upsert" }, "サービスの変更を作ります");
        return deps.settings.proposeConfigChange([
          // 足すときは null（もうファイルがあれば 409）
          {
            path: file,
            content: text,
            base_sha256: origin === undefined ? null : baseOf(config, file),
          },
        ]);
      }

      if (body.op === "remove") {
        onlyKeys(body, ["op", "id"]);
        editable(config, id);
        // D-268 の4：役職の許可・部署の上限が使っているあいだは消さない
        const users = usersOfService(config, id);
        if (users.roles.length > 0 || users.groups.length > 0) {
          const names = [
            ...users.roles.map((r) => `役職 ${r.name}（${r.id}）`),
            ...users.groups.map((g) => `部署 ${g.name}（${g.id}）`),
          ];
          throw new ApprovalFailure(
            422,
            "config_invalid",
            `${names.join("・")}が、このサービスの操作を使っているので消せません。先に組織の画面で、許可・上限から外してください`,
          );
        }
        // D-268 の4：そのサービスの操作の保留・一時権限が残っているあいだも消さない
        const inFlight = inFlightOfService(deps.db, id, deps.db.now());
        if (inFlight.length > 0) {
          const shown = inFlight.slice(0, MAX_LISTED_IN_FLIGHT).join("・");
          const more =
            inFlight.length > MAX_LISTED_IN_FLIGHT
              ? ` ほか ${inFlight.length - MAX_LISTED_IN_FLIGHT} 件`
              : "";
          throw new ApprovalFailure(
            422,
            "config_invalid",
            `${shown}${more}が、このサービスの操作を使っているので消せません。保留と一時権限の申請は承認アプリで却下し、有効な一時権限は期限が来てから消してください`,
          );
        }
        deps.logger.info({ service: id, op: "remove" }, "サービスの変更を作ります");
        return deps.settings.proposeConfigChange([
          { path: file, content: null, base_sha256: baseOf(config, file) },
        ]);
      }

      throw invalidInput("op は upsert か remove です");
    },
  };
}
