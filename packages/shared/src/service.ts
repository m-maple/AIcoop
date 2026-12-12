/**
 * サービスと操作の定義（5.2.3、6.7）。
 *
 * ルールを「GitHubにpushしてよい」のような言葉で書けるように、HTTPの細かい形はここに閉じ込める。
 */
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { configErrorMap, showValue, zodIssuesToConfigIssues } from "./config/messages.ts";
import type { ConfigIssue, ParseResult } from "./config-issue.ts";
import { compilePathPattern, type PathPattern, PathPatternError } from "./path-pattern.ts";
import { hasPublicSuffixBelow, isPublicSuffix, isWildcardDnsName } from "./public-suffix.ts";

const ID = /^[a-z0-9-]+$/;
const OPERATION_NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const PARAM_NAME = /^[a-z][a-z0-9_]*$/;
/** 5.2.3 の10（D-405 の1）：本文の項目の名前 */
const BODY_FIELD = /^[a-z][a-z0-9_]*$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]+$/;
/** 5.2.1 の6（D-366）：仮の札を入れるクエリの項目の名前（サーバーが読み方を変えない形だけ） */
const QUERY_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** 資格の ID（`aicoop secret set <id>` と同じ形） */
const SECRET_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOST =
  /^(?:\*|(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/i;

export const httpMethodSchema = z.enum([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);
export type HttpMethod = z.infer<typeof httpMethodSchema>;

/** 操作のタグ（5.2.3 の5）。設定の検証（W-002）で使う */
export const operationTagSchema = z.enum(["reads_external", "reads_internal", "sends_external"]);
export type OperationTag = z.infer<typeof operationTagSchema>;

/**
 * 操作が読むだけか、書くか（5.2.3 の8、D-252）。どの操作にも必ず書く（書いていなければ読めない。P-3）。
 * `read`：相手のサービスのものを読むだけ。`write`：作る・変える・消す、または送る
 */
export const operationAccessSchema = z.enum(["read", "write"]);
export type OperationAccess = z.infer<typeof operationAccessSchema>;

const ACCESS_HOW =
  "この操作が読むだけなら access: read、作る・変える・消す・送るなら access: write を書いてください（D-252）";

/** HTTP でものを変えるメソッド。access: read の操作には書けない（D-253 の2） */
const WRITE_METHODS: ReadonlySet<HttpMethod> = new Set(["PUT", "PATCH", "DELETE"]);

/** 保留したときの要約の作り方（5.7.1 の2） */
export const summaryKindSchema = z.enum([
  "gmail_message",
  "github_pr_merge",
  "github_pr_update",
  "social_post",
]);
export type SummaryKind = z.infer<typeof summaryKindSchema>;

/** 本物の資格の種類（5.2.8 の4） */
export const secretKindSchema = z.enum([
  "static_token",
  "github_app",
  "google_oauth",
  "anthropic_oauth",
]);
export type SecretKind = z.infer<typeof secretKindSchema>;

/**
 * サービス定義の `secret.kind`（5.2.3）。保存する種類に、`gh_cli`（GitHub CLI のログインを使う。
 * `secrets.json` には置かない。5.2.8 の4、D-81）を足したもの
 */
export const serviceSecretKindSchema = z.enum([...secretKindSchema.options, "gh_cli"]);
export type ServiceSecretKind = z.infer<typeof serviceSecretKindSchema>;

const hostSchema = z
  .string()
  .regex(HOST, "ホスト名として読めません")
  .transform((h) => h.toLowerCase());

/** 本文を運ばないメソッド（5.2.4 の8）。body のある照合には書けない（D-405 の1） */
const BODYLESS_METHODS: ReadonlySet<HttpMethod> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * 5.2.3 の10（D-405 の1）：本文の項目で照らす照合の形。項目の名前 → 値の glob（5.2.4 の3 と同じ。1つ以上）。
 * 項目の組はちょうどこれだけ（足りない・ほかの項目がある本文には当たらない）
 */
const bodySchema = z
  .record(
    z
      .string()
      .regex(BODY_FIELD, "body の項目の名前は英小文字で始め、英小文字・数字・_ で書いてください"),
    z
      .array(z.string().min(1, "body の値の glob を空の文字列にはできません"))
      .min(1, 'body の項目ごとに、値の glob を1つ以上書いてください（何でもよいなら ["*"]）'),
  )
  .refine((body) => Object.keys(body).length > 0, {
    message: "body には項目を1つ以上書いてください（本文を見ないなら body の行を消してください）",
  });

const matchSchema = z
  .strictObject({
    method: z
      .union([httpMethodSchema, z.array(httpMethodSchema).min(1)])
      .transform((m) => (Array.isArray(m) ? m : [m])),
    host: hostSchema.optional(),
    path: z.string(),
    /** 5.2.3 の10（D-405）：本文の項目で照らす */
    body: bodySchema.optional(),
  })
  .superRefine((m, ctx) => {
    const bodyless = m.body === undefined ? [] : m.method.filter((x) => BODYLESS_METHODS.has(x));
    if (bodyless.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `body のある照合に ${bodyless.join("・")} は書けません（本文を運ばないメソッドです。本文があれば POST として判定します）。POST・PUT・PATCH・DELETE だけにしてください（D-405）`,
        path: ["method"],
      });
    }
  });

const operationSchema = z.strictObject({
  /** 5.2.3 の8（D-252）：読むか書くか。必須 */
  access: z.enum(operationAccessSchema.options, {
    error: (issue) =>
      issue.input === undefined
        ? `access がありません。${ACCESS_HOW}`
        : `access は read か write にしてください（いまの値：${showValue(issue.input)}）。${ACCESS_HOW}`,
  }),
  match: z.array(matchSchema).min(1, "match を1つ以上書いてください"),
  tags: z.array(operationTagSchema).default([]),
  summary: summaryKindSchema.optional(),
  github_permissions: z.record(z.string().regex(/^[a-z_]+$/), z.enum(["read", "write"])).optional(),
  /** 5.2.3 の7（D-227）：この操作の許可は、宛先のホストを名前で絞ったものだけが効く */
  host_limited: z.boolean().default(false),
});

/**
 * 予約のパラメーター `host`（5.2.3 の3、D-227）：値はリクエストの宛先のホスト。
 * どの操作の許可にも `params.host` として書け、パスのパラメーターには使えない
 */
export const HOST_PARAM = "host";

/**
 * 5.2.3 の7（D-227 の3・D-316）：ホストを「名前で絞った」glob か。`example.com` か `*.example.com` の形
 * （ラベルは英小文字・数字・ハイフン、点を1つ以上含む。`*` は先頭の `*.` だけ）。次は名前で絞ったことにならない：
 * - IP アドレスの形（最後のラベルが数字だけ・0x…。URL では IPv4 として読まれる）
 * - 公開の接尾辞（Public Suffix List の co.uk・github.io など。だれでも下に名前を取れる）とその `*.`
 * - 下に公開の接尾辞の規則がある名前の `*.`（`*.amazonaws.com` など。`*` は点をまたぐので
 *   `attacker.s3.amazonaws.com` にも届く。D-316 の1）
 * - ワイルドカード DNS のサービス（nip.io など）と、この PC に引ける名前（lvh.me・localhost など）の名前とその下
 *   （名前に相手の IP アドレスを入れられる・内向きに届く。D-316 の3）
 * 公開の接尾辞の規則の木を読めないときは、`*.` の形をすべて名前で絞ったことにしない（D-316 の2）
 */
const NAMED_HOST =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const IPV4_LIKE_LABEL = /^(?:\d+|0x[0-9a-f]*)$/;

export function isNamedHostGlob(glob: string): boolean {
  if (glob.length > 253 || !NAMED_HOST.test(glob)) return false;
  const wildcard = glob.startsWith("*.");
  const base = wildcard ? glob.slice(2) : glob;
  if (IPV4_LIKE_LABEL.test(base.slice(base.lastIndexOf(".") + 1))) return false;
  if (isWildcardDnsName(base)) return false;
  if (isPublicSuffix(base)) return false;
  return !(wildcard && hasPublicSuffixBelow(base));
}

/**
 * D-227 の3・D-311・D-316：名前の形でない宛先のホストを直してもらう文（設定の検証・CEO の案・組織の画面からの変更・
 * 一時権限の申請で同じ文）。`hostLimited`（web.send）は役職の allow で宛先が要るので「消す」とは書かない
 */
export function namedHostProblem(op: string, bad: readonly string[], hostLimited: boolean): string {
  const how = hostLimited
    ? "送ってよいサイトを1つずつ名前で書いてください"
    : "サイトを1つずつ名前で書くか、宛先を絞らないなら params.host を消してください";
  return `${op} の宛先のホストは、example.com か *.example.com の形で書いてください（${bad.map((b) => JSON.stringify(b)).join("・")} は書けません。* だけ・*.com・途中の *・ポート・大文字・IP アドレス・だれでも下に名前を取れる公開の接尾辞（co.uk・go.jp・github.io など）とその *.・下に公開の接尾辞のある名前の *.（*.amazonaws.com など）・ワイルドカード DNS とこの PC の名前（nip.io・localhost など）は使えません。*.example.com は example.com 自身を含みません。${how}）`;
}

/**
 * 5.2.3 の3・7（D-227・D-311）：この操作の許可の `params.host` を、名前の形（isNamedHostGlob）だけで書くか。
 * `host_limited` の操作と、`hosts` に `*` のあるサービス（web）の操作。web では宛先のホストだけが読む先・送り先を
 * 絞るので、`*`・`*.com` などを書けると、制限のない許可に見えないまま、どこへでも届く許可になる
 */
export function requiresNamedHost(
  service: { readonly hosts: readonly string[] },
  operation: { readonly host_limited: boolean },
): boolean {
  return operation.host_limited || service.hosts.includes("*");
}

/** 5.2.3 の9（D-269）：宛先の scheme */
export const serviceSchemeSchema = z.enum(["http", "https"]);
export type ServiceScheme = z.infer<typeof serviceSchemeSchema>;

/** 5.2.3 の9（D-269・D-270）：宛先がインターネットか、この PC・LAN か */
export const serviceNetworkSchema = z.enum(["internet", "local"]);
export type ServiceNetwork = z.infer<typeof serviceNetworkSchema>;

/** scheme の既定のポート */
export function defaultPortOf(scheme: ServiceScheme): number {
  return scheme === "https" ? 443 : 80;
}

const secretSchema = z
  .strictObject({
    /**
     * 5.2.8 の3（D-367）：資格の ID（`secrets.json`）。書かなければサービスの ID。
     * 組み込みの `fred` は、オーナーがサービスより先に登録した `fred-api-key` を使う
     */
    id: z
      .string()
      .regex(SECRET_ID, "資格の ID は英小文字・数字・ハイフンで、40文字までで書いてください")
      .optional(),
    env: z.string().regex(ENV_NAME, "環境変数の名前は英大文字・数字・_ で書いてください"),
    kind: serviceSecretKindSchema,
    /** 仮の札が入るヘッダー（`query` を書くときは書かない） */
    header: z
      .string()
      .regex(HEADER_NAME)
      .transform((h) => h.toLowerCase())
      .optional(),
    /**
     * 5.2.1 の6（D-366）：仮の札を、この名前のクエリの項目でだけ置き換える（ヘッダーでは置き換えない）。
     * 鍵をクエリでしか受けない API（FRED の v1 の `api_key`）のため。`static_token` だけ
     */
    query: z
      .string()
      .regex(QUERY_NAME, "secret.query は英小文字・数字・_ で書いてください（例：api_key）")
      .optional(),
  })
  .superRefine((secret, ctx) => {
    if ((secret.header === undefined) === (secret.query === undefined)) {
      ctx.addIssue({
        code: "custom",
        message:
          "secret には header（仮の札を入れるヘッダー）か query（仮の札を入れるクエリの項目）のどちらか1つを書いてください（D-366）",
        path: [secret.header === undefined ? "header" : "query"],
      });
    }
    if (secret.query !== undefined && secret.kind !== "static_token") {
      ctx.addIssue({
        code: "custom",
        message: "secret.query を書けるのは kind: static_token だけです（D-366）",
        path: ["kind"],
      });
    }
  });

export const serviceDefinitionSchema = z
  .strictObject({
    id: z.string().regex(ID, "サービスの名前は英小文字・数字・ハイフンで書いてください"),
    /** 5.2.3 の9（D-268）：表示名（承認アプリの設定の画面に出す） */
    name: z
      .string()
      .trim()
      .min(1, "name を空にはできません（書かないなら name の行を消してください）")
      .max(60, "name は60文字までにしてください")
      .optional(),
    hosts: z.array(hostSchema).min(1, "hosts を1つ以上書いてください"),
    /** 5.2.3 の9（D-269）：宛先のポート。書かなければ https は 443・http は 80 だけ */
    port: z.number().int().min(1).max(65535).optional(),
    /** 5.2.3 の9（D-269）：宛先の scheme。書かなければどちらも（資格のあるサービスは https だけ） */
    scheme: serviceSchemeSchema.optional(),
    /** 5.2.3 の9（D-269・D-270）：`local` はこの PC・LAN の宛先 */
    network: serviceNetworkSchema.default("internet"),
    params: z.record(z.string().regex(PARAM_NAME), z.number().int().min(1)).default({}),
    secret: secretSchema.nullable().default(null),
    operations: z.record(
      z
        .string()
        .regex(OPERATION_NAME, "操作の名前は英小文字・数字・ハイフンを . でつないで書いてください"),
      operationSchema,
    ),
  })
  .superRefine((service, ctx) => {
    checkDestination(service, ctx);
    if (Object.hasOwn(service.params, HOST_PARAM)) {
      ctx.addIssue({
        code: "custom",
        message: `パラメーター ${HOST_PARAM} は宛先のホストのための予約の名前なので、params に書けません（D-227）`,
        path: ["params", HOST_PARAM],
      });
    }
    for (const [name, op] of Object.entries(service.operations)) {
      op.match.forEach((m, i) => {
        const at = ["operations", name, "match", i];
        try {
          compilePathPattern(m.path, service.params);
        } catch (e) {
          if (!(e instanceof PathPatternError)) throw e;
          ctx.addIssue({ code: "custom", message: e.message, path: [...at, "path"] });
        }
        if (m.host !== undefined && !service.hosts.includes(m.host)) {
          ctx.addIssue({
            code: "custom",
            message: `host ${m.host} がサービスの hosts にありません`,
            path: [...at, "host"],
          });
        }
        // D-253 の2：読む操作に、ものを変えるメソッドは書けない（POST は読む API もあるので書ける）
        const changing = op.access === "read" ? m.method.filter((x) => WRITE_METHODS.has(x)) : [];
        if (changing.length > 0) {
          ctx.addIssue({
            code: "custom",
            message: `access: read の操作に ${changing.join("・")} は書けません（ものを変えるメソッドです）。この操作が書くなら access: write にしてください（D-253）`,
            path: [...at, "method"],
          });
        }
      });
      // D-253 の1：書く権限のトークンを使うのに「読む」とは書けない
      const writes = Object.entries(op.github_permissions ?? {})
        .filter(([, level]) => level === "write")
        .map(([permission]) => permission);
      if (op.access === "read" && writes.length > 0) {
        ctx.addIssue({
          code: "custom",
          message: `access: read ですが、github_permissions の ${writes.join("・")} が write です（書く権限のトークンを使います）。この操作が書くなら access: write に、読むだけなら github_permissions を read にしてください（D-253）`,
          path: ["operations", name, "access"],
        });
      }
    }
  });

/** 5.2.3 の9（D-269・D-272）：宛先の形の組み合わせを確かめる（E-013） */
function checkDestination(
  service: {
    readonly hosts: readonly string[];
    readonly port?: number | undefined;
    readonly scheme?: ServiceScheme | undefined;
    readonly network: ServiceNetwork;
    readonly secret: { readonly kind: string; readonly query?: string | undefined } | null;
  },
  ctx: z.RefinementCtx,
): void {
  // D-366 の1：クエリに入れる資格は https でだけ置き換える（http では鍵が届かず、暗号なしで URL に載る）
  if (service.secret?.query !== undefined && service.scheme === "http") {
    ctx.addIssue({
      code: "custom",
      message:
        "鍵をクエリに入れるサービス（secret.query）には scheme: http を書けません。https でだけ鍵を入れます（D-366）",
      path: ["scheme"],
    });
  }
  const wildcard = service.hosts.includes("*");
  if (wildcard && service.port !== undefined) {
    ctx.addIssue({
      code: "custom",
      message: "hosts に * があるサービスには port を書けません（* は既定のポートだけです。D-269）",
      path: ["port"],
    });
  }
  if (service.network === "local") {
    if (wildcard) {
      ctx.addIssue({
        code: "custom",
        message:
          "network: local のサービスの hosts に * は書けません。この PC・LAN の宛先のホストを名前か IP アドレスで書いてください（D-269）",
        path: ["network"],
      });
    }
    if (service.port === undefined) {
      ctx.addIssue({
        code: "custom",
        message:
          "network: local のサービスには port を書いてください（例：ComfyUI なら 8188。登録した host:port ちょうどにだけ届きます。D-269・D-267）",
        path: ["port"],
      });
    }
  }
  if (service.secret !== null && service.scheme === "http" && service.network !== "local") {
    ctx.addIssue({
      code: "custom",
      message:
        "資格を使うサービスに scheme: http を書けるのは network: local のときだけです（鍵が暗号なしでインターネットへ出ないように。D-272）",
      path: ["scheme"],
    });
  }
}

export type ServiceDefinition = z.output<typeof serviceDefinitionSchema>;

/**
 * 5.2.1 の5（D-272）：資格のあるサービスでも http で送り、仮の札を http のヘッダーで置き換えてよいか。
 * `network: local` で `scheme: http` を書いたサービスだけ（宛先はローカルの網のアドレスに限られる。D-271）
 */
export function allowsPlainHttpSecret(service: {
  readonly network: ServiceNetwork;
  readonly scheme?: ServiceScheme | undefined;
}): boolean {
  return service.network === "local" && service.scheme === "http";
}
export type OperationDefinition = ServiceDefinition["operations"][string];

export function parseServiceDefinition(
  input: unknown,
  source?: string,
): ParseResult<ServiceDefinition> {
  // メッセージは日本語にする（11.7）
  const result = serviceDefinitionSchema.safeParse(input, { error: configErrorMap });
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    issues: zodIssuesToConfigIssues(result.error, source, serviceDefinitionSchema, input),
  };
}

export function parseServiceYaml(text: string, source: string): ParseResult<ServiceDefinition> {
  let input: unknown;
  try {
    input = parseYaml(text);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      issues: [{ code: "E-013", message: `YAMLとして読めません: ${message}`, source }],
    };
  }
  return parseServiceDefinition(input, source);
}

/**
 * 組み込みの定義にオーナーの定義を重ねる（5.2.3 の1）。
 * 同じ id があれば、オーナーの定義が組み込みを丸ごと上書きする。
 */
export function overrideServices(
  builtins: readonly ServiceDefinition[],
  owners: readonly ServiceDefinition[],
): ServiceDefinition[] {
  const byId = new Map(owners.map((s) => [s.id, s]));
  const merged = builtins.map((b) => byId.get(b.id) ?? b);
  const builtinIds = new Set(builtins.map((b) => b.id));
  return [...merged, ...owners.filter((o) => !builtinIds.has(o.id))];
}

/**
 * 5.2.8 の3（D-367）：サービスが使う資格の ID（`secrets.json`）。定義の `secret.id`、なければサービスの ID。
 * 資格を使わないサービスは null
 */
export function secretIdOf(service: {
  readonly id: string;
  readonly secret: { readonly id?: string | undefined } | null;
}): string | null {
  if (service.secret === null) return null;
  return service.secret.id ?? service.id;
}

/** サービス定義どうしに関わる設定の検証（6.10 の E-010・E-011） */
export function validateServiceCatalog(services: readonly ServiceDefinition[]): ConfigIssue[] {
  const issues: ConfigIssue[] = [];

  // E-011（D-367 の3）：1つの資格を2つのサービスで使うと、鍵が両方のサービスの宛先へ届く
  const bySecret = new Map<string, string>();
  for (const s of services) {
    const secretId = secretIdOf(s);
    if (secretId === null) continue;
    const first = bySecret.get(secretId);
    if (first === undefined) {
      bySecret.set(secretId, s.id);
      continue;
    }
    issues.push({
      code: "E-011",
      message: `サービス ${first} と ${s.id} が、同じ資格 ${secretId} を使っています。1つの鍵が両方のサービスの宛先へ届くので、secret.id を分けてください（D-367）`,
      path: `${s.id}.secret.id`,
    });
  }

  for (const s of services) {
    if (s.id !== "web" && s.hosts.includes("*")) {
      issues.push({
        code: "E-010",
        message: `サービス ${s.id} の hosts に * があります。* を使えるのは web だけです`,
        path: `${s.id}.hosts`,
      });
    }
  }

  // E-011（D-269 の4）：仮の札はホスト名で置き換わる（ポートを見ない）。資格を使うサービスのホスト名は、
  // ほかのどのサービス（資格のないもの・ポートの違うものも）の hosts にも書けない。web の * は除く
  for (let i = 0; i < services.length; i++) {
    for (let j = i + 1; j < services.length; j++) {
      const a = services[i] as ServiceDefinition;
      const b = services[j] as ServiceDefinition;
      if (a.secret === null && b.secret === null) continue;
      const shared = a.hosts.filter((h) => h !== "*" && b.hosts.includes(h));
      if (shared.length === 0) continue;
      const keyed = [a, b].filter((s) => s.secret !== null).map((s) => s.id);
      issues.push({
        code: "E-011",
        message:
          keyed.length === 2
            ? `資格を使うサービス ${a.id} と ${b.id} の hosts が重なっています: ${shared.join(", ")}`
            : `資格を使うサービス ${keyed[0]} のホスト ${shared.join(", ")} が、サービス ${a.secret === null ? a.id : b.id} の hosts にもあります。仮の札はホスト名で置き換わるので、資格がそちらへ届きます。片方を別の名前（例：127.0.0.1 と localhost）で書いてください（D-269）`,
        path: `${b.id}.hosts`,
      });
    }
  }

  return issues;
}

// ---- 判定に使う形（読み込み済み・検証済みの定義から作る） ----

export interface CompiledMatcher {
  readonly methods: ReadonlySet<string>;
  /** なければ、サービスの hosts のどれでもよい */
  readonly host: string | undefined;
  readonly pattern: PathPattern;
  /** 5.2.3 の10（D-405）：本文の項目の名前 → 値の glob。なければ本文を見ない */
  readonly body: Readonly<Record<string, readonly string[]>> | undefined;
}

export interface CompiledOperation {
  /** `<service>.<operation>`（例：`github.git.push`） */
  readonly id: string;
  readonly service: string;
  readonly name: string;
  /** 5.2.3 の8（D-252）：読むだけか、書くか */
  readonly access: OperationAccess;
  readonly tags: readonly OperationTag[];
  readonly summary: SummaryKind | undefined;
  /** 5.2.3 の7（D-227）：ホストを名前で絞った許可だけが効く */
  readonly hostLimited: boolean;
  /**
   * 5.2.3 の3（D-311）：許可の `params.host` は名前の形（`example.com`・`*.example.com`）だけ。
   * `host_limited` の操作と、`hosts` に `*` のあるサービス（web）の操作
   */
  readonly hostNamed: boolean;
  readonly matchers: readonly CompiledMatcher[];
}

export interface CompiledService {
  readonly id: string;
  readonly hosts: ReadonlySet<string>;
  /** hosts に * がある（web） */
  readonly wildcard: boolean;
  /** 5.2.3 の9（D-269）：宛先のポート。なければ scheme の既定のポートだけ */
  readonly port: number | undefined;
  /** 5.2.3 の9（D-269）：宛先の scheme。なければどちらも（資格のあるサービスは https だけ） */
  readonly scheme: ServiceScheme | undefined;
  /** 5.2.3 の9（D-270）：`local` はこの PC・LAN の宛先 */
  readonly network: ServiceNetwork;
  readonly secret: ServiceDefinition["secret"];
  readonly operations: readonly CompiledOperation[];
}

export interface ServiceCatalog {
  readonly services: readonly CompiledService[];
  /** どのサービスかの hosts に名前で書かれているホスト（web の * から除く） */
  readonly explicitHosts: ReadonlySet<string>;
  getOperation(id: string): CompiledOperation | undefined;
}

export function createServiceCatalog(definitions: readonly ServiceDefinition[]): ServiceCatalog {
  const services: CompiledService[] = definitions.map((def) => ({
    id: def.id,
    hosts: new Set(def.hosts.filter((h) => h !== "*")),
    wildcard: def.hosts.includes("*"),
    port: def.port,
    scheme: def.scheme,
    network: def.network,
    secret: def.secret,
    operations: Object.entries(def.operations).map(([name, op]) => ({
      id: `${def.id}.${name}`,
      service: def.id,
      name,
      access: op.access,
      tags: op.tags,
      summary: op.summary,
      hostLimited: op.host_limited,
      hostNamed: requiresNamedHost(def, op),
      matchers: op.match.map((m) => ({
        methods: new Set(m.method),
        host: m.host,
        pattern: compilePathPattern(m.path, def.params),
        body: m.body,
      })),
    })),
  }));

  const explicitHosts = new Set(services.flatMap((s) => [...s.hosts]));
  const byId = new Map(services.flatMap((s) => s.operations.map((o) => [o.id, o] as const)));

  return {
    services,
    explicitHosts,
    getOperation: (id) => byId.get(id),
  };
}
