/**
 * 準備の画面（5.14 の3）の中身。道は `api/routes/setup.ts`。
 *
 * - `status`：準備の確認（`aicoop check` と同じ判定。`readiness.ts`）を、4つの段階
 *   （会社の名前 → Claude → GitHub → イメージ）に分けて返す
 * - 会社の名前・触ってよいリポジトリ：yaml の決まった値だけを書き換えた、設定の変更（署名を待つ。
 *   `Settings.proposeConfigChange`）を作る
 * - GitHub の資格：資格の画面と同じ `POST /secrets/changes` で登録する（ここには道を足さない）
 * - Claude へのログイン：オーナーが `aicoop login` で、公式の Claude Code に AI 社員専用の場所でログインする（D-89）。ここでは
 *   ログインしたかを準備の確認（`claude:login`）で確かめるだけで、ログインの URL・コード・トークンを扱わない（D-77）
 * - 箱のイメージ（`image-build.ts`）
 * - ログインの窓（`login-terminal.ts`。D-105・D-106）：WSL2 なら Windows の側に窓を開いて `aicoop login` を動かす。
 *   窓の中のログインが終わったかは、画面が `status` を読み直して確かめる（D-107）
 */
import type { CompanyConfig } from "@aicoop/shared";
import {
  type CreateConfigChangeResponse,
  type GhLoginView,
  type ImageAutoView,
  isRepositoryPattern,
  type LoginTerminalResponse,
  MAX_COMPANY_NAME_CHARS,
  MAX_SETUP_REPOSITORIES,
  PLACEHOLDER_GITHUB_OWNER,
  type SetupClaudeView,
  type SetupItem,
  type SetupResponse,
  type SetupStep,
  type SetupStepId,
} from "@aicoop/shared/api";
import { isRecord } from "../approvals/context.ts";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import { GH_HOSTNAME } from "../secrets/issue.ts";
import { listSecrets } from "../secrets/store.ts";
import type { Settings } from "../settings/service.ts";
import type { AutoImages } from "./image-auto.ts";
import type { ImageBuilds } from "./image-build.ts";
import type { LoginTarget, LoginTerminal } from "./login-terminal.ts";
import {
  checkHostReadiness,
  companyNameItem,
  LEGACY_ANTHROPIC_SECRET_ID,
  placeholderLocations,
  type ReadinessHost,
  type ReadinessOptions,
} from "./readiness.ts";
import { replacePlaceholderRepositories, setCompanyName, YamlEditError } from "./yaml-edit.ts";

/** GitHub の資格の ID（サービス github と同じ） */
export const GITHUB_SECRET_ID = "github";

export interface SetupDeps {
  readonly home: string;
  readonly secretsPath: string;
  readonly host: ReadinessHost;
  readonly settings: Settings;
  config(): CompanyConfig;
  readonly images: ImageBuilds;
  /** 箱のイメージを自動で作るもの（D-346。なければ、準備の確認の項目をそのまま出す） */
  readonly autoImages?: AutoImages;
  /** ログインの窓（D-105・D-106）。既定は開かない（NO_LOGIN_TERMINAL） */
  readonly loginTerminal: LoginTerminal;
  /**
   * 役職が頭にしているモデルの接続先が答えるかも「そのほか」の項目に出す（5.14 の4の7、D-266 の3）。
   * なければ確かめない。lookup・ca はテスト用
   */
  readonly modelEndpoints?: ReadinessOptions["modelEndpoints"];
}

export interface Setup {
  status(): Promise<SetupResponse>;
  /** `POST /setup/company`：aicoop.yaml の company.name を書き換える変更 */
  proposeCompanyName(body: unknown): CreateConfigChangeResponse;
  /** `POST /setup/github/repositories`：groups.yaml の your-org を書き換える変更 */
  proposeRepositories(body: unknown): CreateConfigChangeResponse;
  /**
   * `POST /setup/{claude,github}/login-terminal`：ログインの窓を開く（D-105・D-106）。
   * 同じ種類の窓をさっき開いたなら 409
   */
  openLoginTerminal(target: LoginTarget): LoginTerminalResponse;
  readonly images: ImageBuilds;
  /** 箱のイメージを自動で作るもの（D-346〜D-349） */
  readonly autoImages?: AutoImages;
  /** `POST /images/auto/retry`（D-349 の3）。自動で作るものがなければ 409 */
  retryAutoImages(): ImageAutoView;
}

const BAD_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function stepOf(id: string): SetupStepId | null {
  if (id === "company:name") return "company";
  if (id === "claude:login") return "claude";
  if (
    id === `secret:${GITHUB_SECRET_ID}` ||
    id === "placeholder:your-org" ||
    id === "github:scopes" ||
    id === "github:repos"
  ) {
    return "github";
  }
  // D-229 の3：ブラウザの用意（browser:chromium・browser:image）も、箱のイメージと OS の段に出す
  if (id.startsWith("image:") || id.startsWith("os:") || id.startsWith("browser:")) return "image";
  return null;
}

/**
 * D-350 の2：自動で作っている・作るのを待っている（失敗していない）イメージの項目は `working`（オーナーのすることはない）。
 * 作れなかったものは、その理由と「もう一度作る」を書く（D-349 の2）。
 * `browser:image`（D-229 の3）は、要るイメージがどれも作っている・待っているなら `working`（ブラウザの入っていない
 * イメージは、作り方の版が古いか、ないので、どれも要るイメージに入っている）
 */
export function withImageAuto(item: SetupItem, auto: ImageAutoView | undefined): SetupItem {
  if (auto === undefined || item.ok) return item;
  if (item.id === "browser:image") {
    const pending = auto.targets.filter((t) => t.state !== "ready");
    if (
      pending.length === 0 ||
      !pending.every((t) => t.state === "building" || t.state === "queued")
    ) {
      return item;
    }
    const { hint: _hint, ...rest } = item;
    return {
      ...rest,
      working: true,
      message: `${item.message}。ブラウザの入ったイメージを、制御サーバーが自動で作っています（数分かかります）`,
    };
  }
  if (!item.id.startsWith("image:")) return item;
  const group = item.id === "image:base" ? null : item.id.slice("image:".length);
  const target = auto.targets.find((t) => t.group === group);
  if (target === undefined) return item;
  const what = group === null ? "vm の箱のイメージ" : `部署 ${group} の箱のイメージ`;
  if (target.state === "building" || target.state === "queued") {
    const { hint: _hint, ...rest } = item;
    return {
      ...rest,
      working: true,
      message:
        target.state === "building"
          ? `${what}を、制御サーバーが自動で作っています（数分かかります）`
          : `${what}を、制御サーバーが自動で作ります（ほかのイメージのあとに作ります）`,
    };
  }
  if (target.state === "failed") {
    return {
      ...item,
      message: `${what}を自動で作れませんでした${target.failure !== null ? `：${target.failure}` : ""}`,
      hint:
        target.retry_at !== null
          ? "少し待つと、もう一度自動で作ります。すぐ作るなら「もう一度作る」を押してください"
          : "「もう一度作る」を押してください（自動ではもうやり直しません）",
    };
  }
  return item;
}

const settled = (i: SetupItem) => i.ok || i.working === true;

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw invalidInput(
      `知らないキーが ${extra.length}個 あります（名前は表示しません）。書けるのは ${allowed.join("・")} です`,
    );
  }
}

/** groups.yaml の部署の上限に書いた、GitHub の操作のリポジトリ（your-org を除く） */
function repositoriesIn(config: CompanyConfig): string[] {
  const found = new Set<string>();
  for (const group of Object.values(config.groups)) {
    for (const item of group.ceiling) {
      if (!item.op.startsWith("github.")) continue;
      for (const repo of item.params?.repo ?? []) {
        if (!repo.includes(PLACEHOLDER_GITHUB_OWNER)) found.add(repo);
      }
    }
  }
  return [...found].sort();
}

const editFailure = (e: unknown) =>
  e instanceof YamlEditError ? new ApprovalFailure(409, "invalid_state", e.message) : e;

export function createSetup(deps: SetupDeps): Setup {
  const { settings } = deps;

  /** 準備の画面の Claude の段階に出すもの（D-77）。前の版の資格 anthropic が残っているかも見る（中身は読まない） */
  const claudeView = (): SetupClaudeView => {
    let legacy = false;
    try {
      legacy = listSecrets(deps.secretsPath).some(
        (s) => s.id === LEGACY_ANTHROPIC_SECRET_ID || s.kind === "anthropic_oauth",
      );
    } catch {
      // 読めないことは、準備の確認の項目が知らせる
    }
    return {
      supported: deps.host.platform !== "darwin" && deps.host.platform !== "win32",
      where: deps.host.windowsHost?.isWsl() === true ? "wsl" : "host",
      // D-89：AI 社員専用の場所にログインする（claude auth login を直接動かすと、オーナー個人の場所に入る）
      login_command: "aicoop login",
      legacy_secret: legacy,
    };
  };

  return {
    images: deps.images,
    ...(deps.autoImages !== undefined && { autoImages: deps.autoImages }),

    retryAutoImages() {
      if (deps.autoImages === undefined) {
        throw new ApprovalFailure(
          409,
          "unavailable",
          "この制御サーバーは、箱のイメージを自動で作れません",
        );
      }
      return deps.autoImages.retry();
    },

    openLoginTerminal(target) {
      const result = deps.loginTerminal.open(target);
      if (result.kind === "busy") {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          "さっきログインの窓を開きました。ほかの窓の後ろに隠れていないか見てください（10秒たてば、もう一度開けます）",
        );
      }
      return result.response;
    },

    async status() {
      const config = deps.config();
      // 記録を読み直してから、準備の確認と同じ時点の状態を出す（D-350 の1）
      const auto = deps.autoImages?.view();
      const items: SetupItem[] = [
        companyNameItem(config.aicoop.company.name),
        ...(await checkHostReadiness(deps.host, deps.home, config, {
          acceptStaticToken: true,
          ...(deps.modelEndpoints !== undefined && { modelEndpoints: deps.modelEndpoints }),
        })),
      ].map((i) => withImageAuto(i, auto));
      // D-350 の2：自動で作っている・待っているだけの項目は、済んだものとして数える
      const steps: SetupStep[] = (["company", "claude", "github", "image"] as const).map((id) => {
        const mine = items.filter((i) => stepOf(i.id) === id);
        return { id, ok: mine.every(settled), items: mine };
      });
      let secretKind: SetupResponse["github"]["secret_kind"] = null;
      try {
        secretKind =
          listSecrets(deps.secretsPath).find((s) => s.id === GITHUB_SECRET_ID)?.kind ?? null;
      } catch {
        // 読めないことは、準備の確認の項目（secret:github）が知らせる
      }
      // D-81：資格が登録されておらず、github の資格の種類が gh_cli なら、gh のログインを使う
      const usesGh =
        secretKind === null &&
        config.services.find((s) => s.id === GITHUB_SECRET_ID)?.secret?.kind === "gh_cli";
      let gh: GhLoginView | null = null;
      if (deps.host.gh !== undefined) {
        try {
          const st = await deps.host.gh.status(GH_HOSTNAME);
          gh = {
            installed: st.installed,
            logged_in: st.loggedIn,
            login: st.login,
            scopes: st.scopes === null ? null : [...st.scopes],
          };
        } catch {
          gh = null;
        }
      }
      return {
        ready: steps.every((s) => s.ok),
        steps,
        others: items.filter((i) => stepOf(i.id) === null),
        company: { name: config.aicoop.company.name },
        github: {
          secret_id: GITHUB_SECRET_ID,
          secret_kind: secretKind,
          repositories: repositoriesIn(config),
          placeholder: placeholderLocations(config).some((w) => w.startsWith("groups.")),
          uses_gh: usesGh,
          gh,
        },
        claude: claudeView(),
        image_build: deps.images.current(),
        // D-150：イメージを作る部署として選べるもの（packages のある vm の部署）
        image_groups: Object.entries(config.groups)
          .filter(([, g]) => g.box === "vm" && g.packages.length > 0)
          .map(([id, g]) => ({ id, name: g.name, packages: [...g.packages] })),
        ...(auto !== undefined && { image_auto: auto }),
      };
    },

    proposeCompanyName(body) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      onlyKeys(body, ["name"]);
      if (typeof body.name !== "string") throw invalidInput("name（会社の名前）を書いてください");
      const name = body.name.trim();
      if (name === "") throw invalidInput("会社の名前が空です");
      if (BAD_NAME_CHARS.test(name)) {
        throw invalidInput("会社の名前に、改行や制御文字は使えません");
      }
      if ([...name].length > MAX_COMPANY_NAME_CHARS) {
        throw invalidInput(`会社の名前は${MAX_COMPANY_NAME_CHARS}文字までにしてください`);
      }
      const file = settings.readFile("aicoop.yaml");
      let content: string;
      try {
        content = setCompanyName(file.content, name);
      } catch (e) {
        throw editFailure(e);
      }
      return settings.proposeConfigChange([
        { path: "aicoop.yaml", content, base_sha256: file.sha256 },
      ]);
    },

    proposeRepositories(body) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      onlyKeys(body, ["repositories"]);
      const list = body.repositories;
      if (!Array.isArray(list) || list.length === 0) {
        throw invalidInput(
          "repositories（AI が触ってよいリポジトリの配列）を1つ以上書いてください",
        );
      }
      if (list.length > MAX_SETUP_REPOSITORIES) {
        throw invalidInput(`リポジトリは ${MAX_SETUP_REPOSITORIES} 個までです`);
      }
      const repositories: string[] = [];
      list.forEach((value, i) => {
        if (typeof value !== "string" || !isRepositoryPattern(value)) {
          throw invalidInput(
            `repositories[${i}] の形が違います。owner/repo か owner/*（owner は GitHub のユーザー名か組織名。* は「そのすべて」）で書いてください。*/*・../・空白・${PLACEHOLDER_GITHUB_OWNER} は使えません`,
          );
        }
        if (!repositories.includes(value)) repositories.push(value);
      });
      const file = settings.readFile("groups.yaml");
      let content: string;
      try {
        content = replacePlaceholderRepositories(file.content, repositories).content;
      } catch (e) {
        throw editFailure(e);
      }
      return settings.proposeConfigChange([
        { path: "groups.yaml", content, base_sha256: file.sha256 },
      ]);
    },
  };
}
