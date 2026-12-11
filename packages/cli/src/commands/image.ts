/**
 * `aicoop image build [--group <id>] [--claude-version <版>] [--fallback-latest]`（9.1、5.1.8）。
 *
 * - `--group` なし：ベースイメージ（images/base）と、packages を書いた vm の部署のイメージ（images/groups/<id>）
 * - `--group <id>`：その部署のイメージだけ。packages がない部署はベースを使うので、作らずに 1（D-346 の7）
 * - Windows では作れない（Gondolin は Linux・macOS だけ）
 * - 進み具合は、Gondolin が標準エラーに出す（verbose）。こちらは段階と結果を出す
 * - D-346 の3・D-384 の7：作るあいだは `images/.build.lock` を持つ。ほかのプロセス（制御サーバーの子を含む）が持っていれば
 *   作らずに 5（制御サーバーは失敗に数えない）
 * - D-352 の7：Ctrl+C・SIGTERM で止めると、作りかけを消して 130。ロックを取ったら、前に止められて残った作りかけを消す
 * - D-383 の2：作り始める前に、Alpine の索引を1回だけ取って、すべての対象の部署の packages を確かめる。ない名前があれば、
 *   `--group` なら何も作らずに 4。部署を選ばないときは、その部署を飛ばしてベースとほかの部署を作り、最後に 4。
 *   どちらも、ない名前と直し方を出し、制御サーバー向けに決まった1行（D-383 の5）を標準エラーに出す
 * - D-385：`--fallback-latest` なら、`--claude-version` の版の musl 版が配布元になければ最新を入れる（制御サーバーが付ける）
 */
import {
  type AlpinePackageIndex,
  AlpinePackagesMissing,
  acquireImageBuildLock,
  formatPackagesMissing,
  imageDir,
  missingFromIndex,
} from "@aicoop/box-gondolin";
import { loadConfig } from "@aicoop/shared";
import type { CommandInput } from "../command.ts";
import { CliError, UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { requireInitialized, shortPath } from "../home.ts";
import { suggest } from "../suggest.ts";
import { renderIssues } from "../ui/issues.ts";
import type { Printer } from "../ui/printer.ts";
import { formatDuration } from "../ui/time.ts";

const CLAUDE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

interface Target {
  readonly label: string;
  readonly outputDir: string;
  /** 部署のイメージなら、その部署 ID */
  readonly group?: string;
  readonly packages?: readonly string[];
}

export async function run(input: CommandInput): Promise<number> {
  const { home, values, out, err, ctx } = input;
  requireInitialized(home);
  const version =
    values["claude-version"] === undefined ? undefined : String(values["claude-version"]).trim();
  if (version !== undefined && version !== "latest" && !CLAUDE_VERSION.test(version)) {
    throw new UsageError(`--claude-version の版の形が違います：${version.slice(0, 30)}`, [
      "2.1.3 のように書いてください（書かなければ最新）",
    ]);
  }
  if (ctx.platform === "win32") {
    throw new CliError(
      EXIT.failure,
      "Windows では vm の箱のイメージを作れません（Gondolin は Linux・macOS で動きます）",
      ["WSL2 の中で aicoop image build を実行してください（設計書 4.3）"],
    );
  }

  const config = loadConfig(home, { now: ctx.deps.now() });
  if (!config.ok) {
    err.lines(
      renderIssues(config.issues, err.style, { errorNote: "直してからイメージを作ってください" }),
    );
    err.line("");
    err.line("aicoop check で確かめられます。");
    return EXIT.failure;
  }
  const groups = config.config.groups;

  const targets: Target[] = [];
  const groupFlag = values.group === undefined ? undefined : String(values.group).trim();
  if (groupFlag !== undefined) {
    const group = Object.hasOwn(groups, groupFlag) ? groups[groupFlag] : undefined;
    if (group === undefined) {
      const close = suggest(groupFlag, Object.keys(groups));
      throw new UsageError(`部署 ${groupFlag.slice(0, 40)} は groups.yaml にありません`, [
        ...(close.length > 0 ? [`もしかして ${close.join("、")}`] : []),
        `部署：${Object.keys(groups).join("・")}`,
      ]);
    }
    if (group.box !== "vm") {
      throw new UsageError(
        `部署 ${groupFlag} は box: ${group.box} なので、vm のイメージは使いません`,
      );
    }
    if (group.packages.length === 0) {
      // D-346 の7：作っていないのに作れたことにしない（制御サーバーの設定と、ディスクの設定が違うときなど）
      throw new CliError(
        EXIT.failure,
        `部署 ${groupFlag} には packages がないので、部署のイメージは作りません（ベースイメージ ${shortPath(imageDir(home), ctx.userHome)} を使います）`,
        [
          "作り直すなら：aicoop image build",
          "groups.yaml を書き換えたなら、aicoop reload で制御サーバーに読み直させてください",
        ],
      );
    }
    targets.push({
      label: `部署 ${groupFlag} の`,
      outputDir: imageDir(home, groupFlag),
      group: groupFlag,
      packages: group.packages,
    });
  } else {
    targets.push({ label: "ベースの", outputDir: imageDir(home) });
    for (const [id, group] of Object.entries(groups)) {
      if (group.box === "vm" && group.packages.length > 0) {
        targets.push({
          label: `部署 ${id} の`,
          outputDir: imageDir(home, id),
          group: id,
          packages: group.packages,
        });
      }
    }
  }

  // D-346 の3：ほかのプロセスと同時に作らない
  const lock = acquireImageBuildLock(home, {
    group: groupFlag ?? null,
    isAlive: ctx.deps.isProcessAlive,
  });
  if (!lock.ok) {
    const { holder } = lock;
    // D-384 の7：作れなかったのではないので、専用の終了コード（制御サーバーは失敗に数えない）
    throw new CliError(
      EXIT.busy,
      `ほかで箱のイメージを作っています（pid ${holder.pid ?? "不明"}${holder.group !== null ? `、部署 ${holder.group}` : ""}）`,
      [
        "制御サーバーが自動で作っているなら、承認アプリの準備の画面で進み具合を見られます",
        "終わってから、もう一度実行してください",
      ],
    );
  }
  // D-352 の7：Ctrl+C・SIGTERM を受けたら止め、作りかけを消す
  const abort = new AbortController();
  const offInterrupt = ctx.deps.onInterrupt(() => abort.abort());
  try {
    for (const done of await ctx.deps.cleanupImageLeftovers(home)) err.line(err.style.dim(done));
    const checked = await checkPackages(input, targets, abort.signal);
    if (checked.missing.size > 0 && groupFlag !== undefined) return EXIT.packagesMissing;
    const code = await buildTargets(
      input,
      checked.targets,
      { version, fallbackLatest: values["fallback-latest"] === true },
      abort.signal,
      checked.index,
    );
    // D-383 の2：飛ばした部署があれば、ほかを作れても 4（制御サーバーは、その部署をやり直さない）
    return code === EXIT.ok && checked.missing.size > 0 ? EXIT.packagesMissing : code;
  } finally {
    offInterrupt();
    lock.release();
  }
}

const ALPINE_PACKAGES_URL = "https://pkgs.alpinelinux.org/packages";

function packagesHints(branch: string): string[] {
  return [
    `名前は ${ALPINE_PACKAGES_URL}（branch ${branch}、repository main・community）で確かめられます`,
    "groups.yaml の packages を直してください（承認アプリの組織の画面か、CEO の組織の提案で）",
  ];
}

/**
 * D-383 の2：作り始める前に、Alpine の索引を1回だけ取って、すべての対象の部署の packages を確かめる。
 * ない名前のある部署は、対象から除いて返す（`--group` のときは、呼ぶ側が何も作らずに終える）
 */
async function checkPackages(
  input: CommandInput,
  targets: readonly Target[],
  signal: AbortSignal,
): Promise<{
  readonly targets: readonly Target[];
  readonly index: AlpinePackageIndex | undefined;
  readonly missing: ReadonlyMap<string, readonly string[]>;
}> {
  const { err, ctx } = input;
  if (!targets.some((t) => (t.packages?.length ?? 0) > 0)) {
    return { targets, index: undefined, missing: new Map() };
  }
  err.line(err.style.dim("部署の packages を Alpine のパッケージの索引で確かめています…"));
  let index: AlpinePackageIndex;
  try {
    index = await ctx.deps.loadAlpineIndex(signal);
  } catch (e) {
    if (signal.aborted) {
      throw new CliError(
        EXIT.interrupted,
        "イメージを作る前に止めました（まだ何も作っていません）",
      );
    }
    throw new CliError(
      EXIT.failure,
      `部署の packages を確かめられませんでした：${e instanceof Error ? e.message : String(e)}`,
      [
        "Alpine のミラー（dl-cdn.alpinelinux.org）に https でつながるか確かめてください",
        "まだ何も作っていません。つながるようになってから、もう一度実行してください",
      ],
    );
  }
  const missing = new Map<string, readonly string[]>();
  for (const target of targets) {
    if (target.group === undefined || target.packages === undefined) continue;
    const names = missingFromIndex(index, target.packages);
    if (names.length > 0) missing.set(target.group, names);
  }
  if (missing.size > 0) reportMissing(err, missing, index.branch, targets.length > 1);
  return {
    targets: targets.filter((t) => t.group === undefined || !missing.has(t.group)),
    index,
    missing,
  };
}

function reportMissing(
  err: Printer,
  missing: ReadonlyMap<string, readonly string[]>,
  branch: string,
  skipping: boolean,
): void {
  const style = err.style;
  for (const [group, names] of missing) {
    err.line(
      `${style.red("✗")} 部署 ${group} の packages に、Alpine（${branch}）にない名前があります：${names.join("、")}` +
        (skipping ? "（この部署のイメージは作りません）" : ""),
    );
  }
  for (const hint of packagesHints(branch)) err.line(`    ${style.dim(hint)}`);
  // D-383 の5：制御サーバー向けの1行（承認アプリには出さない）
  err.line(formatPackagesMissing({ branch, groups: missing }));
}

async function buildTargets(
  input: CommandInput,
  targets: readonly Target[],
  claude: { readonly version: string | undefined; readonly fallbackLatest: boolean },
  signal: AbortSignal,
  alpineIndex: AlpinePackageIndex | undefined,
): Promise<number> {
  const { out, err, ctx } = input;
  const style = out.style;
  const { version } = claude;
  const pinned = version !== undefined && version !== "latest";
  for (const [i, target] of targets.entries()) {
    const extra = target.packages ? `（足すパッケージ：${target.packages.join("・")}）` : "";
    err.line(
      style.bold(`[${i + 1}/${targets.length}] ${target.label}イメージを作っています${extra}…`) +
        style.dim(" Claude Code と Alpine のパッケージを取ってくるので、数分かかります"),
    );
    const started = ctx.deps.now().getTime();
    let result: Awaited<ReturnType<typeof ctx.deps.buildImage>>;
    try {
      result = await ctx.deps.buildImage({
        outputDir: target.outputDir,
        ...(target.packages !== undefined && { packages: target.packages }),
        ...(pinned && { claudeCodeVersion: version }),
        ...(pinned && claude.fallbackLatest && { claudeCodeFallbackLatest: true }),
        ...(alpineIndex !== undefined && { alpineIndex }),
        verbose: true,
        signal,
      });
    } catch (e) {
      if (signal.aborted) {
        throw new CliError(
          EXIT.interrupted,
          `${target.label}イメージを作るのを止めました。作りかけは消し、前のイメージは残しています`,
          i > 0 ? ["ここまでに作ったイメージは残っています"] : [],
        );
      }
      if (e instanceof AlpinePackagesMissing) {
        // D-383：名前の間違い（前もって確かめた索引と違う版で確かめ直したときなど）。Claude Code はまだ取ってきていない
        if (target.group !== undefined) {
          input.err.line(
            formatPackagesMissing({
              branch: e.branch,
              groups: new Map([[target.group, e.missing]]),
            }),
          );
        }
        throw new CliError(
          EXIT.packagesMissing,
          `${target.label}イメージを作れませんでした：${e.message}`,
          [
            ...packagesHints(e.branch),
            ...(i > 0 ? ["ここまでに作ったイメージは残っています"] : []),
          ],
        );
      }
      throw new CliError(
        EXIT.failure,
        `${target.label}イメージを作れませんでした：${e instanceof Error ? e.message : String(e)}`,
        [
          "downloads.claude.ai と Alpine のミラーにつながるか確かめてください",
          "QEMU と、Linux なら KVM が要ります（aicoop check で確かめられます）",
          ...(i > 0
            ? [
                `ここまでに作ったイメージは残っています。続きだけなら：aicoop image build --group <id>`,
              ]
            : []),
        ],
      );
    }
    const took = formatDuration(ctx.deps.now().getTime() - started);
    out.line(
      `${style.green("✓")} ${target.label}イメージを作りました（Claude Code ${result.claudeCodeVersion}・パッケージ ${result.packages.length}個・${took}）`,
    );
    if (result.claudeCodeFallbackFrom !== undefined) {
      // D-385：頼まれた版の musl 版がなく、最新に替えた
      out.line(
        `    ${style.dim(`Claude Code ${result.claudeCodeFallbackFrom} の musl 版が配布元になかったので、最新の ${result.claudeCodeVersion} を入れました`)}`,
      );
    }
    out.line(`    ${shortPath(result.outputDir, ctx.userHome)}`);
  }
  out.line("");
  out.line("次の実行から、新しいイメージを使います。制御サーバーを起動するなら：aicoop start");
  return EXIT.ok;
}
