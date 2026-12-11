/**
 * 「準備の確認」（`aicoop check` の後半と、準備の画面の `GET /setup`。5.14 の3）。エラーにはせず、
 * 足りないものと、その用意のしかたを返す。CLI（`packages/cli/src/readiness.ts`）もこれを使い、
 * 制御サーバーが動いているかの項目だけを足す。
 *
 * - Claude へのログイン（5.4.1、D-77。公式の Claude Code にログインしたか）と、設定で使うサービスの資格（5.2.8）。
 *   資格の ID は、サービスの ID と同じとみなす（例：github のサービスは secrets.json の github）
 * - 雛形の `your-org` を書き換えたか
 * - vm のイメージ（5.1.8）：ベースと、packages を書いた vm の部署のもの
 * - この OS で箱が動くか（4.3 の4、11.1）：Windows は WSL2。vm の部署があれば Linux の KVM・QEMU・
 *   イメージを作る道具、srt の部署があれば srt の使うコマンド（SR-6）と、Ubuntu の AppArmor の制限（D-109）。
 *   使わない箱の前提は確かめない（D-55）
 * - `host_tools.yaml` の ComfyUI が `runs_on: windows` なら、WSL2 の中で、WSL の網が mirrored か（D-57）
 * - 資格の種類が `gh_cli` のサービス（組み込みの github）で資格が登録されていなければ、GitHub CLI（gh）の
 *   ログイン（D-81）。gh があるか・ログインしているか・スコープ（D-83）・owner つきの repo の許可か（D-82）・
 *   AI 自身の操作で起きうる github トリガー（D-84）。gh のトークンは読まない（`gh auth status` だけ）
 *
 * 資格の中身は読まない（種類だけを見る）。項目の文にも入れない（5.2.8、11.5）。
 */
import { existsSync } from "node:fs";
import { imageDir } from "@aicoop/box-gondolin";
import { DARWIN_REQUIRED_COMMANDS, LINUX_REQUIRED_COMMANDS } from "@aicoop/box-srt";
import {
  BROWSER_TOOL,
  type CompanyConfig,
  DEFAULT_COMPANY_NAME,
  effectivePermissionsFor,
  isQuerySecretValue,
  isRepoOwnerBound,
  type SecretKind,
  type ServiceDefinition,
  type ServiceSecretKind,
  secretIdOf,
} from "@aicoop/shared";
import {
  PLACEHOLDER_GITHUB_OWNER,
  type SecretGuide,
  type SetupItem,
  secretGuideForKind,
  secretGuideForService,
  secretGuideHint,
  secretTokenLabel,
  secretTokenProblem,
} from "@aicoop/shared/api";
import { type HostBrowserResult, locateHostBrowser, playwrightVersion } from "../browser/host.ts";
import { imageHasBrowser } from "../browser/image.ts";
import { type WindowsHost, windowsHostProblems } from "../host-tools/windows.ts";
import { modelEndpointReadinessItems } from "../model/service.ts";
import { aicoopPaths } from "../paths.ts";
import type { HostLookup } from "../proxy/address.ts";
import { broadGhScopes, type GhCli, type GhStatus } from "../secrets/gh-cli.ts";
import { GH_HOSTNAME } from "../secrets/issue.ts";
import { listSecrets, readSecret, SecretStoreError } from "../secrets/store.ts";
import { type AutoImageGroup, imageTargets, readImageRecord } from "./image-auto.ts";

export type ReadinessItem = SetupItem;

/** 準備の確認が見る、この PC のこと（CLI は CliContext から、daemon は自分のプロセスから渡す） */
export interface ReadinessHost {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** PATH から実行ファイルを探す（見つからなければ null） */
  which(command: string): string | null;
  /** ファイルが読み書きできるか（/dev/kvm） */
  canAccess(path: string): boolean;
  now(): Date;
  /**
   * `runs_on: windows` の ComfyUI の前提（D-57）を確かめるときに使う。WSL の中か・WSL の網の設定。
   * なければ確かめられないので、済んでいないとする
   */
  readonly windowsHost?: Pick<WindowsHost, "isWsl" | "networkingMode">;
  /**
   * システムの小さなファイルを読む（D-109 の AppArmor の制限。`/proc/sys/...`・`/sys/module/...`・`/etc/apparmor.d/...`）。
   * なければ・読めなければ null。なければ AppArmor の項目を出さない
   */
  readText?(path: string): string | null;
  /** GitHub CLI（D-81・D-83）。なければ gh のログインを確かめられないので、済んでいないとする */
  readonly gh?: Pick<GhCli, "status">;
  /** srt の箱のブラウザのホストの Chromium（D-229）。なければ `locateHostBrowser` で探す */
  browser?(): HostBrowserResult;
  /**
   * Claude へのログイン（5.4.1、D-77）：オーナーが公式の Claude Code に自分でログインしたか。
   * 項目の id は `claude:login`。トークン・メールアドレスは項目に入れない
   */
  claudeLogin(): Promise<ReadinessItem>;
}

export interface ReadinessOptions {
  /**
   * `static_token` の資格を、サービスの種類（`github_app` など）に関わらず済みとする。資格の発行（`secrets/issue.ts`）は
   * どのサービスでも static_token をそのまま使うので、準備の画面ではこれを済みとする（SU-）。
   * `aicoop check` は今までどおり、サービスの種類と違えば知らせる
   */
  readonly acceptStaticToken?: boolean;
  /**
   * D-266 の3：役職が頭にしている、モデルの接続先が答えるかを確かめる（`GET <url>/v1/models` を1回ずつ）。
   * `aicoop check` と準備の画面（`GET /setup`。5.14 の4の7）が渡す。lookup・ca はテスト用
   */
  readonly modelEndpoints?: { readonly lookup?: HostLookup; readonly ca?: readonly string[] };
}

const SERVICE_LABEL: Readonly<Record<string, string>> = {
  fred: "FRED",
  github: "GitHub",
  gmail: "Gmail",
  kaggle: "Kaggle",
};

/** D-81：gh を入れてログインする案内（制御サーバーが動く場所で） */
export const GH_LOGIN_HINT =
  "Ubuntu（制御サーバーが動く場所）で gh auth login を実行してください（GitHub.com → HTTPS → ブラウザでログイン）";
export const GH_INSTALL_HINT =
  "Ubuntu（制御サーバーが動く場所）で sudo apt install gh のあと gh auth login を実行してください（GitHub.com → HTTPS → ブラウザでログイン）";

function setHint(
  id: string,
  kind: ServiceSecretKind,
  guide: SecretGuide | null = secretGuideForKind(id, kind),
): string {
  // D-358 の3：作り方のあるサービスは、ターミナルのコマンドでなく、作る場所と承認アプリの資格の画面を案内する
  if (guide !== null) return secretGuideHint(guide);
  switch (kind) {
    case "gh_cli":
      return GH_LOGIN_HINT;
    case "github_app":
      return `aicoop secret set ${id} --kind github_app < github-app.json（app_id・installation_id・private_key の JSON）`;
    case "google_oauth":
      return `aicoop secret set ${id} --kind google_oauth < google.json（client_id・client_secret・refresh_token の JSON）`;
    case "anthropic_oauth":
      // D-77：新しくは登録できない。Claude へのログインは公式の Claude Code で行う
      return "Claude へのログインは aicoop login（AI 社員専用の場所で公式の claude auth login を動かす）で行います";
    case "static_token":
      return `aicoop secret set ${id} --kind static_token でトークンを貼り付ける`;
  }
}

type SecretsView =
  | {
      readonly ok: true;
      readonly kinds: ReadonlyMap<string, SecretKind>;
      /** `secrets.json`（クエリに入れる資格の中身の形を確かめるときだけ読む。D-369 の3） */
      readonly path: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

function readSecrets(path: string): SecretsView {
  if (!existsSync(path)) return { ok: true, kinds: new Map(), path };
  try {
    return { ok: true, kinds: new Map(listSecrets(path).map((s) => [s.id, s.kind])), path };
  } catch (e) {
    // SecretStoreError の文は中身を含まない（5.2.8）。それ以外の失敗は、文を出さない
    return {
      ok: false,
      message: e instanceof SecretStoreError ? e.message : "secrets.json を読めません",
    };
  }
}

function secretItem(
  secrets: SecretsView,
  id: string,
  kind: ServiceSecretKind,
  label: string,
  options: ReadinessOptions,
  usedBy?: readonly string[],
  /** その資格を使うサービスの定義（作り方の確かめと、クエリに入れる資格の中身の確かめに使う） */
  service?: ServiceDefinition,
): ReadinessItem {
  const itemId = `secret:${id}`;
  const users = usedBy && usedBy.length > 0 ? `（${usedBy.join("・")} が使います）` : "";
  // 「GitHub の資格」「Claude（Anthropic）の資格」
  const subject = /[A-Za-z0-9]$/.test(label) ? `${label} の資格` : `${label}の資格`;
  // C1・D-369 の2：作り方を出してよい（定義のサービス・資格の ID・種類が作り方と合う）ときだけ、承認アプリに伝える
  const found =
    service === undefined ? secretGuideForKind(id, kind) : secretGuideForService(service);
  const guide = found !== null ? { secret_guide: found.id } : {};
  const hint = setHint(id, kind, found);
  if (!secrets.ok) return { id: itemId, ok: false, message: secrets.message, hint, ...guide };
  const actual = secrets.kinds.get(id);
  if (actual === undefined) {
    return {
      id: itemId,
      ok: false,
      message: `${subject}（${id}、${kind}）が登録されていません${users}`,
      hint,
      ...guide,
    };
  }
  if (actual === "static_token" && actual !== kind && options.acceptStaticToken === true) {
    return { id: itemId, ok: true, message: `${subject}（${id}、static_token）が登録されています` };
  }
  if (actual !== kind) {
    return {
      id: itemId,
      ok: false,
      message: `${subject}（${id}）の種類が ${kind} ではありません（いま：${actual}）`,
      hint: `登録し直してください：${hint}`,
      ...guide,
    };
  }
  // D-369 の3：クエリに入れる資格は、中身が URL にそのまま入る形か・作り方の形かを確かめる（中身は出さない）
  if (service?.secret?.query !== undefined && queryValueIsBad(secrets.path, id, found)) {
    return {
      id: itemId,
      ok: false,
      message:
        found !== null
          ? `${subject}（${id}）の中身が ${secretTokenLabel(found)}の形ではありません`
          : `${subject}（${id}）の中身が、URL のクエリにそのまま入る形（英数字と . _ ~ - の8〜512文字）ではありません`,
      hint: `登録し直してください：${hint}`,
      ...guide,
    };
  }
  return { id: itemId, ok: true, message: `${subject}（${id}、${kind}）が登録されています` };
}

/** D-366 の5・D-369 の3：クエリに入れる資格の中身が、使えない形か（読めなければ使えないとする） */
function queryValueIsBad(path: string, id: string, guide: SecretGuide | null): boolean {
  let token: unknown;
  try {
    const stored = readSecret(path, id);
    token = stored?.kind === "static_token" ? (stored.value as { token?: unknown }).token : null;
  } catch {
    return true;
  }
  if (typeof token !== "string" || !isQuerySecretValue(token)) return true;
  return guide !== null && secretTokenProblem(guide.id, token) !== null;
}

/** D-84：AI 自身の操作（pr.create・git.push・issue.comment）でも起きうるイベント */
const SELF_TRIGGERED_EVENTS: ReadonlySet<string> = new Set([
  "pull_request.opened",
  "pull_request.synchronize",
  "issue_comment.created",
  "push",
]);

/**
 * `gh_cli` のサービスの準備（D-81〜D-84）。資格が `secrets.json` にあれば、それを使うので
 * 今までどおりの確かめ（`secretItem`）にする
 */
async function ghCliItems(
  host: ReadinessHost,
  secrets: SecretsView,
  config: CompanyConfig,
  serviceId: string,
  /** D-367 の1：資格の ID（定義の secret.id、なければサービスの ID） */
  secretId: string,
  label: string,
  options: ReadinessOptions,
  members: readonly string[],
): Promise<ReadinessItem[]> {
  const itemId = `secret:${secretId}`;
  const stored = secrets.ok ? secrets.kinds.get(secretId) : undefined;
  if (!secrets.ok || stored !== undefined) {
    if (stored === "static_token" || stored === "github_app") {
      return [
        {
          id: itemId,
          ok: true,
          message: `${label} の資格（${secretId}、${stored}）が登録されています（GitHub CLI のログインではなく、これを使います）`,
        },
        ...selfTriggerItems(config, stored),
      ];
    }
    return [secretItem(secrets, secretId, "gh_cli", label, options, members)];
  }
  const users = members.length > 0 ? `（${members.join("・")} が使います）` : "";
  let status: GhStatus | null = null;
  if (host.gh !== undefined) {
    try {
      status = await host.gh.status(GH_HOSTNAME);
    } catch {
      status = null;
    }
  }
  if (status === null) {
    return [
      {
        id: itemId,
        ok: false,
        message: `${label} につながっているかを確かめられません（GitHub CLI のログインを確かめられません）${users}`,
        hint: GH_LOGIN_HINT,
      },
    ];
  }
  if (!status.installed) {
    return [
      {
        id: itemId,
        ok: false,
        message: `${label} につながっていません（GitHub CLI（gh）が入っていません）${users}`,
        hint: GH_INSTALL_HINT,
      },
    ];
  }
  if (!status.loggedIn) {
    return [
      {
        id: itemId,
        ok: false,
        message: `${label} につながっていません（GitHub CLI（gh）で ${GH_HOSTNAME} にログインしていません）${users}`,
        hint: GH_LOGIN_HINT,
      },
    ];
  }
  const account = status.login === null ? "" : `（アカウント ${status.login}）`;
  return [
    {
      id: itemId,
      ok: true,
      message: `${label} に GitHub CLI（gh）のログイン${account}でつながっています`,
    },
    ghScopesItem(status.scopes),
    ...ghReposItems(config, serviceId, host.now()),
    ...selfTriggerItems(config, "gh_cli"),
  ];
}

/** D-83：トークンのスコープ */
function ghScopesItem(scopes: readonly string[] | null): ReadinessItem {
  const id = "github:scopes";
  if (scopes === null) {
    return {
      id,
      ok: true,
      message:
        "gh のトークンのスコープを確かめられません（fine-grained のトークンなど）。AI に要らない強い権限がないか、GitHub の設定で確かめてください",
    };
  }
  const { dangerous, workflow } = broadGhScopes(scopes);
  if (dangerous.length > 0) {
    return {
      id,
      ok: false,
      message: `gh のトークンに、AI に要らない強いスコープ（${dangerous.join("・")}）があります。資格プロキシが断る操作でも、トークンとしては使えてしまいます`,
      hint: `gh auth refresh -h ${GH_HOSTNAME} --remove-scopes ${[...dangerous, ...(workflow ? ["workflow"] : [])].join(",")}`,
    };
  }
  if (workflow) {
    return {
      id,
      ok: true,
      message:
        "gh のトークンに workflow スコープがあります。許可したリポジトリへの push で、.github/workflows/ も書き換えられます",
      hint: `外すなら gh auth refresh -h ${GH_HOSTNAME} --remove-scopes workflow`,
    };
  }
  return {
    id,
    ok: true,
    message: `gh のトークンのスコープ：${scopes.length > 0 ? scopes.join("・") : "なし"}`,
  };
}

/** D-82：owner つきの repo で制限していない GitHub の許可（gh のトークンでは使わない） */
function ghReposItems(config: CompanyConfig, serviceId: string, now: Date): ReadinessItem[] {
  const found: string[] = [];
  for (const [memberId, member] of Object.entries(config.members)) {
    if (member.kind !== "ai") continue;
    let effective: ReturnType<typeof effectivePermissionsFor>;
    try {
      effective = effectivePermissionsFor(config, memberId, { now });
    } catch {
      continue;
    }
    for (const p of effective) {
      if (!p.op.startsWith(`${serviceId}.`) || isRepoOwnerBound(p)) continue;
      found.push(`${memberId} の ${p.op}`);
    }
  }
  if (found.length === 0) return [];
  return [
    {
      id: "github:repos",
      ok: false,
      message: `GitHub CLI のログインで動くとき、リポジトリを owner つきで絞っていない許可は使いません（${found.join("、")}）`,
      hint: 'groups.yaml の ceiling か roles.yaml の allow に、params: { repo: ["owner/name"] }（または owner/*）を書いてください',
    },
  ];
}

/** D-84：AI の操作がオーナーの名前で行われるので、AI 自身の操作でも動きうる github トリガー */
function selfTriggerItems(config: CompanyConfig, kind: string): ReadinessItem[] {
  if (kind === "github_app") return [];
  const found = config.triggers
    .filter((t) => t.type === "github" && t.enabled !== false)
    .filter((t) =>
      (t as { events?: readonly string[] }).events?.some((e) => SELF_TRIGGERED_EVENTS.has(e)),
    )
    .map((t) => t.id);
  if (found.length === 0) return [];
  return [
    {
      id: "github:self-trigger",
      ok: false,
      message: `GitHub の操作は、AI のものもあなたの名前で行われるので、トリガー ${found.join("・")} は AI 自身の PR・push・コメントでも動き、繰り返しになりえます`,
      hint: "issues.labeled（ラベルは AI が付けられません）と filter の label を使うか、filter で絞ってください",
    },
  ];
}

/** 前の版の資格 `anthropic`（setup-token のトークン）の ID。いまは使わない（D-77） */
export const LEGACY_ANTHROPIC_SECRET_ID = "anthropic";

/**
 * D-77：前の版で登録した Claude のトークン（資格 `anthropic`、種類 `anthropic_oauth`）が残っていれば、
 * 消して取り消すように知らせる（使わないので、準備は止めない）
 */
function legacyAnthropicItem(secrets: SecretsView): ReadinessItem | null {
  if (!secrets.ok) return null;
  const ids = [...secrets.kinds]
    .filter(([id, kind]) => id === LEGACY_ANTHROPIC_SECRET_ID || kind === "anthropic_oauth")
    .map(([id]) => id);
  if (ids.length === 0) return null;
  return {
    id: "secret:anthropic-legacy",
    ok: false,
    message: `前の版で登録した Claude のトークン（資格 ${ids.join("・")}）が残っています。いまは使いません（Claude へのログインは公式の Claude Code が持ちます）`,
    hint: `${ids.map((id) => `aicoop secret rm ${id}`).join("、")} で消し、Claude のアカウントの設定で、そのトークンを取り消してください`,
  };
}

/** 設定で使うサービスのうち、資格の要るもの → 使う社員 */
export function servicesInUse(config: CompanyConfig, now: Date): Map<string, string[]> {
  const used = new Map<string, string[]>();
  for (const [memberId, member] of Object.entries(config.members)) {
    if (member.kind !== "ai") continue;
    let ops: readonly { readonly op: string }[];
    try {
      ops = effectivePermissionsFor(config, memberId, { now });
    } catch {
      continue;
    }
    for (const { op } of ops) {
      const service = op.split(".")[0] ?? "";
      const list = used.get(service) ?? [];
      if (!list.includes(memberId)) list.push(memberId);
      used.set(service, list);
    }
  }
  return used;
}

/** 雛形のまま残っている `your-org`（ceiling・allow の params） */
export function placeholderLocations(config: CompanyConfig): string[] {
  const found: string[] = [];
  const scan = (items: readonly unknown[], where: string) => {
    items.forEach((item, i) => {
      const params = (item as { params?: Record<string, readonly string[]> }).params ?? {};
      if (
        Object.values(params).some((globs) =>
          globs.some((g) => g.includes(PLACEHOLDER_GITHUB_OWNER)),
        )
      ) {
        found.push(`${where}.${i}`);
      }
    });
  };
  for (const [id, g] of Object.entries(config.groups)) scan(g.ceiling, `groups.${id}.ceiling`);
  for (const [id, r] of Object.entries(config.roles)) scan(r.allow, `roles.${id}.allow`);
  return found;
}

/**
 * D-350 の4：制御サーバーが、要る箱のイメージを自動で作るか（`images.auto_build` が true で、イメージを作れる OS）。
 * 設定が読めないときは既定（true）とみなす
 */
export function autoBuildsImages(
  config: CompanyConfig | undefined,
  platform: NodeJS.Platform,
): boolean {
  return (
    (config?.aicoop.images.auto_build ?? true) && (platform === "linux" || platform === "darwin")
  );
}

/** D-350 の4：自動で作るときの直し方（手で aicoop image build を打つことは勧めない。D-346 の3 のロックで止まるので） */
export const AUTO_IMAGE_HINT = "制御サーバーが自動で作ります（数分かかります）";

/** D-350 の4：直し方。自動で作るなら、制御サーバーが作ることを書く */
function imageHint(auto: boolean, group: string | null): string {
  if (auto) return AUTO_IMAGE_HINT;
  const command = group === null ? "aicoop image build" : `aicoop image build --group ${group}`;
  return group === null ? `${command}（数分かかります）` : command;
}

/**
 * 箱のイメージ（`image:base`・`image:<部署ID>`）。要るイメージと記録との比べ方は、自動で作るもの（D-346 の2）と同じ。
 * 作り方の版だけが古いものは使える（D-347 の2）ので済みとし、作り直すことを書く
 */
function imageItems(
  home: string,
  config: CompanyConfig | undefined,
  platform: NodeJS.Platform,
): ReadinessItem[] {
  const auto = autoBuildsImages(config, platform);
  const groups: AutoImageGroup[] =
    config === undefined
      ? // 設定が読めないときは、ベースだけを確かめる
        [{ id: "", name: "", box: "vm", packages: [] }]
      : Object.entries(config.groups).map(([id, g]) => ({
          id,
          name: g.name,
          box: g.box,
          packages: g.packages,
        }));
  const targets = imageTargets(groups, (group) =>
    readImageRecord(imageDir(home, group ?? undefined)),
  );
  return targets.map((t): ReadinessItem => {
    const id = t.group === null ? "image:base" : `image:${t.group}`;
    const hint = imageHint(auto, t.group);
    const version = t.claudeCodeVersion ? `Claude Code ${t.claudeCodeVersion}` : "版は不明";
    const built = t.builtAt ? `、${t.builtAt.slice(0, 10)} に作成` : "";
    const what = t.group === null ? "vm の箱のイメージ" : `部署 ${t.group} のイメージ`;
    if (t.status === "missing") {
      return {
        id,
        ok: false,
        message:
          t.group === null
            ? "vm の箱のイメージがありません"
            : `部署 ${t.group} のイメージ（packages を足したもの）がありません`,
        hint,
      };
    }
    if (t.reason === "packages") {
      return {
        id,
        ok: false,
        message: `${what}の packages が、設定（${t.packages.join("・")}）と違います（packages を変えたあと作り直していません）`,
        hint,
      };
    }
    if (t.reason === "recipe") {
      return {
        id,
        ok: true,
        message: `${what}があります（${version}${built}。作り方が古いので、${auto ? "制御サーバーが作り直します" : "aicoop image build で作り直せます"}）`,
      };
    }
    // D-348 の4：部署のイメージにも、入っている版を出す
    return { id, ok: true, message: `${what}があります（${version}${built}）` };
  });
}

/** 設定が使う箱の種類（設定が読めないときは、どちらも使うとみなす） */
interface BoxUse {
  readonly vm: boolean;
  readonly srt: boolean;
}

function boxUse(config: CompanyConfig | undefined): BoxUse {
  if (config === undefined) return { vm: true, srt: true };
  const kinds = new Set(Object.values(config.groups).map((g) => g.box));
  return { vm: kinds.has("vm"), srt: kinds.has("srt") };
}

/** srt の箱が使うコマンド（SR-6。Linux は bubblewrap・socat・ripgrep、macOS は ripgrep） */
const SRT_APT_PACKAGES: Readonly<Record<string, string>> = {
  bwrap: "bubblewrap",
  socat: "socat",
  rg: "ripgrep",
};

function srtItem(host: ReadinessHost): ReadinessItem {
  const darwin = host.platform === "darwin";
  const required = darwin ? DARWIN_REQUIRED_COMMANDS : LINUX_REQUIRED_COMMANDS;
  const missing = required.filter((c) => !host.which(c));
  if (missing.length === 0) {
    return {
      id: "os:srt",
      ok: true,
      message: `srt の箱に要るコマンド（${required.join("・")}）があります`,
    };
  }
  return {
    id: "os:srt",
    ok: false,
    message: `srt の箱に要るコマンド（${missing.join("・")}）が見つかりません。srt の箱が動きません`,
    hint: darwin
      ? "brew install ripgrep"
      : `sudo apt install ${missing.map((c) => SRT_APT_PACKAGES[c] ?? c).join(" ")}（Debian・Ubuntu の場合）`,
  };
}

/** D-109：Ubuntu の AppArmor が、bubblewrap の使うユーザー名前空間を絞っているか */
export const USERNS_SYSCTL = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
export const APPARMOR_ENABLED = "/sys/module/apparmor/parameters/enabled";
export const BWRAP_USERNS_PROFILE = "/etc/apparmor.d/bwrap-userns-restrict";
export const BWRAP_USERNS_DISABLED = "/etc/apparmor.d/disable/bwrap-userns-restrict";

function usernsItem(readText: (path: string) => string | null): ReadinessItem {
  const id = "os:userns";
  const restricted = readText(USERNS_SYSCTL)?.trim() === "1";
  const profile =
    readText(APPARMOR_ENABLED)?.trim() === "Y" &&
    readText(BWRAP_USERNS_PROFILE) !== null &&
    readText(BWRAP_USERNS_DISABLED) === null;
  if (!restricted && !profile) {
    return {
      id,
      ok: true,
      message: "AppArmor は、srt の箱（bubblewrap）のユーザー名前空間を絞っていません",
    };
  }
  const reasons: string[] = [];
  const hints: string[] = [];
  if (restricted) {
    reasons.push(
      "AppArmor が、権限のないユーザー名前空間を絞っています（kernel.apparmor_restrict_unprivileged_userns が 1）",
    );
    hints.push(
      "echo kernel.apparmor_restrict_unprivileged_userns=0 | sudo tee /etc/sysctl.d/60-aicoop-userns.conf のあと sudo sysctl --system",
    );
  }
  if (profile) {
    reasons.push(
      "AppArmor のプロファイル bwrap-userns-restrict が、bubblewrap の中の名前空間から権限を外しています",
    );
    hints.push(
      `sudo ln -s ${BWRAP_USERNS_PROFILE} /etc/apparmor.d/disable/ のあと sudo apparmor_parser -R ${BWRAP_USERNS_PROFILE}`,
    );
  }
  return {
    id,
    ok: false,
    message: `${reasons.join("。")}。このままでは srt の箱が動きません`,
    hint: `Ubuntu のターミナルで：${hints.join("。続けて ")}`,
  };
}

function osItems(host: ReadinessHost, use: BoxUse): ReadinessItem[] {
  const { platform } = host;
  if (platform === "win32") {
    return [
      {
        id: "os:platform",
        ok: false,
        message: "この OS（Windows）では箱（srt・vm）は動きません",
        hint: "WSL2 の中で aicoop を動かしてください（設計書 4.3）",
      },
    ];
  }
  if (platform !== "linux" && platform !== "darwin") {
    return [
      { id: "os:platform", ok: false, message: `この OS（${platform}）には対応していません` },
    ];
  }
  const items: ReadinessItem[] = [];
  if (use.srt) items.push(srtItem(host));
  if (use.srt && platform === "linux" && host.readText !== undefined) {
    const read = host.readText.bind(host);
    items.push(usernsItem(read));
  }
  if (!use.vm) return items;
  if (platform === "linux") {
    items.push(
      host.canAccess("/dev/kvm")
        ? { id: "os:kvm", ok: true, message: "KVM（/dev/kvm）が使えます" }
        : {
            id: "os:kvm",
            ok: false,
            message: "KVM（/dev/kvm）が使えません。vm の箱が動きません",
            hint: "BIOS・UEFI で仮想化を有効にし、自分を kvm グループに入れてください（sudo usermod -aG kvm $USER のあと、ログインし直す）",
          },
    );
  }
  const qemu = host.arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
  const found = host.which(qemu);
  items.push(
    found
      ? { id: "os:qemu", ok: true, message: `QEMU（${qemu}）があります` }
      : {
          id: "os:qemu",
          ok: false,
          message: `QEMU（${qemu}）が見つかりません。vm の箱が動きません`,
          hint:
            platform === "darwin"
              ? "brew install qemu"
              : `sudo apt install ${host.arch === "arm64" ? "qemu-system-arm" : "qemu-system-x86"}（Debian・Ubuntu の場合）`,
        },
  );
  if (platform === "linux") items.push(imageToolsItem(host));
  return items;
}

/**
 * D-229 の3：ブラウザ（5.19）の用意。役職の tools に browser がある AI の社員がいるときだけ出す。
 * srt の部署の社員にはホストの Chromium（`browser:chromium`）、vm の部署の社員には使うイメージの
 * ブラウザ（`browser:image`）
 */
function browserItems(host: ReadinessHost, home: string, config: CompanyConfig): ReadinessItem[] {
  const users = { srt: [] as string[], vm: new Map<string, string[]>() };
  for (const [memberId, member] of Object.entries(config.members)) {
    if (member.kind !== "ai") continue;
    const role = config.roles[member.role];
    const group = config.groups[member.group];
    if (role === undefined || group === undefined || !role.tools.includes(BROWSER_TOOL)) continue;
    if (group.box === "srt") users.srt.push(memberId);
    if (group.box === "vm")
      users.vm.set(member.group, [...(users.vm.get(member.group) ?? []), memberId]);
  }
  const items: ReadinessItem[] = [];
  if (users.srt.length > 0) {
    const found = (host.browser ?? locateHostBrowser)();
    items.push(
      found.ok
        ? {
            id: "browser:chromium",
            ok: true,
            message: `ブラウザ（Chromium）があります（${found.browser.executablePath}）`,
          }
        : {
            id: "browser:chromium",
            ok: false,
            message: `${found.reason}ので、${users.srt.join("・")} はブラウザを使えません`,
            hint: `Ubuntu（制御サーバーが動く場所）で npx -y playwright@${playwrightVersion()} install --with-deps chromium-headless-shell を実行してください（snap の Chromium は使えません）`,
          },
    );
  }
  if (users.vm.size > 0) {
    const missing = [...users.vm].filter(([groupId]) => {
      const group = config.groups[groupId];
      const dir =
        group !== undefined && group.packages.length > 0 ? imageDir(home, groupId) : imageDir(home);
      return !imageHasBrowser(dir);
    });
    items.push(
      missing.length === 0
        ? { id: "browser:image", ok: true, message: "vm の箱のイメージにブラウザが入っています" }
        : {
            id: "browser:image",
            ok: false,
            message: `vm の箱のイメージにブラウザが入っていないので、${missing.flatMap(([, m]) => m).join("・")} はブラウザを使えません`,
            // D-350 の4：自動で作るなら、ブラウザの入っていないイメージは制御サーバーが作り直す（作り方の版が古いので）
            hint: autoBuildsImages(config, host.platform)
              ? "制御サーバーが自動で作り直します（数分かかります）"
              : `aicoop image build${missing.some(([g]) => (config.groups[g]?.packages.length ?? 0) > 0) ? "（packages のある部署は --group <id> も）" : ""} で作り直してください`,
          },
    );
  }
  return items;
}

/** aicoop image build（5.1.8）がホストで使う道具。GitHub のランナーには最初から入っているが、入れたての Ubuntu には無い */
const IMAGE_TOOLS = [
  { command: "mke2fs", aptPackage: "e2fsprogs" },
  { command: "cpio", aptPackage: "cpio" },
  { command: "lz4", aptPackage: "lz4" },
] as const;

function imageToolsItem(host: ReadinessHost): ReadinessItem {
  const missing = IMAGE_TOOLS.filter((t) => !host.which(t.command));
  if (missing.length === 0) {
    return {
      id: "os:image-tools",
      ok: true,
      message: `イメージを作る道具（${IMAGE_TOOLS.map((t) => t.command).join("・")}）があります`,
    };
  }
  return {
    id: "os:image-tools",
    ok: false,
    message: `イメージを作る道具（${missing.map((t) => t.command).join("・")}）が見つかりません。aicoop image build ができません`,
    hint: `sudo apt install ${missing.map((t) => t.aptPackage).join(" ")}（Debian・Ubuntu の場合）`,
  };
}

/**
 * 準備の確認（制御サーバーが動いているかの項目は入れない。CLI が足す）。
 * `config` が undefined なら、設定にエラーがある（サービスの資格と your-org は確かめない）
 */
export async function checkHostReadiness(
  host: ReadinessHost,
  home: string,
  config: CompanyConfig | undefined,
  options: ReadinessOptions = {},
): Promise<ReadinessItem[]> {
  const paths = aicoopPaths(home);
  const secrets = readSecrets(paths.secrets);
  const items: ReadinessItem[] = [await host.claudeLogin()];
  const legacy = legacyAnthropicItem(secrets);
  if (legacy !== null) items.push(legacy);

  if (config === undefined) {
    items.push({
      id: "secret:services",
      ok: false,
      message: "設定にエラーがあるので、サービスの資格と your-org は確かめていません",
    });
  } else {
    const used = servicesInUse(config, host.now());
    for (const [serviceId, members] of [...used].sort(([a], [b]) => a.localeCompare(b))) {
      const service = config.services.find((s) => s.id === serviceId);
      if (!service || service.secret === null) continue;
      if (service.secret.kind === "gh_cli") {
        items.push(
          ...(await ghCliItems(
            host,
            secrets,
            config,
            serviceId,
            secretIdOf(service) ?? serviceId,
            SERVICE_LABEL[serviceId] ?? serviceId,
            options,
            members,
          )),
        );
        continue;
      }
      items.push(
        secretItem(
          secrets,
          // D-367：資格の ID は定義の secret.id（なければサービスの ID）
          secretIdOf(service) ?? serviceId,
          service.secret.kind,
          SERVICE_LABEL[serviceId] ?? serviceId,
          options,
          members,
          service,
        ),
      );
    }
    const placeholders = placeholderLocations(config);
    if (placeholders.length > 0) {
      items.push({
        id: "placeholder:your-org",
        ok: false,
        message: `雛形の「your-org」が残っています（${placeholders.join("、")}）。このままでは、どのリポジトリにも届きません`,
        hint: "groups.yaml の your-org を、自分の GitHub のユーザー名か組織名に書き換えてください",
      });
    }
  }

  items.push(...imageItems(home, config, host.platform));
  items.push(...osItems(host, boxUse(config)));
  if (config !== undefined) items.push(...browserItems(host, home, config));
  if (config?.hostTools.comfyui?.runs_on === "windows") items.push(windowsComfyuiItem(host));
  if (config !== undefined && options.modelEndpoints !== undefined) {
    items.push(
      ...(await modelEndpointReadinessItems(config, paths.secrets, options.modelEndpoints)),
    );
  }
  return items;
}

/** D-57：Windows の側の ComfyUI に、WSL の中の aicoop から届くか（WSL2 の中・網が mirrored） */
function windowsComfyuiItem(host: ReadinessHost): ReadinessItem {
  const id = "host_tool:comfyui";
  if (host.windowsHost === undefined) {
    return {
      id,
      ok: false,
      message: "Windows の側の ComfyUI（runs_on: windows）に届くかを確かめられません",
    };
  }
  const [problem] = windowsHostProblems({
    isWsl: host.windowsHost.isWsl(),
    networkingMode: host.windowsHost.networkingMode(),
  });
  return problem === undefined
    ? {
        id,
        ok: true,
        message: "WSL の網が mirrored なので、Windows の側の ComfyUI（127.0.0.1）に届きます",
      }
    : { id, ok: false, message: problem.message, hint: problem.hint };
}

/** 会社の名前（5.14 の3の1）。雛形の「わたしの会社」のままなら、済んでいない（D-30） */
export function companyNameItem(name: string): ReadinessItem {
  return name.trim() === DEFAULT_COMPANY_NAME
    ? {
        id: "company:name",
        ok: false,
        message: `会社の名前が、雛形の「${DEFAULT_COMPANY_NAME}」のままです`,
        hint: "準備の画面で会社の名前を入れてください（aicoop.yaml の company.name）",
      }
    : { id: "company:name", ok: true, message: `会社の名前は「${name}」です` };
}
