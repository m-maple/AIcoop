/**
 * `aicoop start`（9.1）：`aicoop daemon --background` を裏で起こし、API が応答するまで待つ。
 *
 * - すでに動いていれば、何もしない（終了コード 0。承認アプリも開かない。D-340 の2）
 * - 設定にエラーがあれば、エラーを出してから修理モードで起こす（5.16 の3、D-139。設定の画面で直せる）
 * - 起こした daemon の標準出力・標準エラー（ログが始まる前の失敗）は logs/daemon-console.log に書く
 * - 起こしたら、承認アプリを既定のブラウザで1回開く（5.14 の1、D-340〜D-342）。`approver.open_on_start: false`・
 *   `--no-open` なら開かない（D-341）
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { aicoopPaths, type DaemonInfo } from "@aicoop/daemon";
import { type ConfigIssue, loadConfig } from "@aicoop/shared";
import { parse as parseYaml } from "yaml";
import { DaemonClient, probeDaemon, readDaemonInfo } from "../api/client.ts";
import { appEntryUrl } from "../app-url.ts";
import { canOpenBrowser, openInBrowser } from "../browser.ts";
import type { CommandInput } from "../command.ts";
import type { CliContext } from "../context.ts";
import { CliError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { isInitialized, requireInitialized, shortPath } from "../home.ts";
import { renderIssues } from "../ui/issues.ts";
import { createPrinter, type Printer } from "../ui/printer.ts";
import type { Style } from "../ui/style.ts";
import { cleanLine } from "../ui/text.ts";
import { DAEMON_MISSING, DAEMON_MISSING_HINTS } from "./daemon-entry.ts";

const POLL_MS = 200;
/** 起動を待つ長さ（POLL_MS の回数で数える） */
export const START_WAIT_TICKS = 150;
export const CONSOLE_LOG = "daemon-console.log";

function tailOf(path: string, lines: number): string[] {
  try {
    return readFileSync(path, "utf8")
      .replace(/\n+$/, "")
      .split("\n")
      .slice(-lines)
      .map((l) => cleanLine(l));
  } catch {
    return [];
  }
}

/** 修理モードの知らせ（5.16 の3、D-139）。aicoop check と同じ形のエラーのあとに、直し方を出す */
export const REPAIR_MODE_NOTICE =
  "設定にエラーがあるので、修理モードで起動します（AI社員は動きません）。承認アプリの設定の画面で直してください";

export function repairModeLines(issues: readonly ConfigIssue[], style: Style): string[] {
  return [
    style.yellow(REPAIR_MODE_NOTICE),
    "",
    ...renderIssues(issues, style),
    "",
    "直したら、承認アプリで保存すれば（か、ファイルを直して aicoop reload すれば）、起動し直さずに動き始めます。",
  ];
}

export interface LaunchInput {
  readonly home: string;
  readonly ctx: CliContext;
  /** 進み具合（「起動しています…」）を出す先 */
  readonly err: Printer;
}

export interface LaunchResult {
  readonly info: DaemonInfo;
  /** 設定のエラー（あれば修理モードで起動した。5.16 の3、D-139） */
  readonly issues: readonly ConfigIssue[];
  /** `approver.open_on_start`（起動したら承認アプリを開くか。D-341） */
  readonly openOnStart: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * D-341 の2：設定にエラーがあるときの `approver.open_on_start`。`aicoop.yaml` を単独で読み、
 * `false` と書いてあるときだけ false（読めない・型が違えば既定の true。直す画面を見せるため）
 */
export function openOnStartInRepair(home: string): boolean {
  try {
    const file: unknown = parseYaml(readFileSync(join(home, "aicoop.yaml"), "utf8"));
    const approver = isRecord(file) ? file.approver : undefined;
    return !(isRecord(approver) && approver.open_on_start === false);
  } catch {
    return true;
  }
}

/**
 * 動いていない制御サーバーを裏で起こし、API が応答するまで待つ（`aicoop start`・`aicoop open`）。
 * 設定にエラーがあれば、`onRepair` で知らせてから修理モードで起こす（D-139）。起動できなければ CliError
 */
export async function launchDaemon({
  home,
  ctx,
  err,
  onRepair,
}: LaunchInput & {
  readonly onRepair?: (issues: readonly ConfigIssue[]) => void;
}): Promise<LaunchResult> {
  const paths = aicoopPaths(home);
  const config = loadConfig(home, { now: ctx.deps.now() });
  const issues = config.ok ? [] : config.issues;
  if (!config.ok) {
    if (onRepair !== undefined) onRepair(issues);
    else err.lines([...repairModeLines(issues, err.style), ""]);
  }
  if ((await ctx.deps.loadDaemonEntry()) === null) {
    throw new CliError(EXIT.failure, DAEMON_MISSING, DAEMON_MISSING_HINTS);
  }

  const logFile = join(paths.logsDir, CONSOLE_LOG);
  const child = ctx.deps.spawnDaemon(home, logFile);
  let exitCode: number | null | undefined;
  void child.exited.then((code) => {
    exitCode = code;
  });
  err.line("制御サーバーを起動しています…");

  for (let tick = 0; tick < START_WAIT_TICKS; tick++) {
    await ctx.deps.sleep(POLL_MS);
    if (exitCode !== undefined) {
      throw new CliError(
        EXIT.failure,
        `制御サーバーが、起動してすぐに終わりました${exitCode === null ? "" : `（終了コード ${exitCode}）`}`,
        [...tailOf(logFile, 12).map((l) => `| ${l}`), `ログ：${shortPath(logFile, ctx.userHome)}`],
      );
    }
    const info = readDaemonInfo(home);
    if (info === null || info.pid !== child.pid) continue;
    const ready = await probeDaemon(ctx, home, 1000);
    if (!ready.running) continue;
    const openOnStart = config.ok
      ? config.config.aicoop.approver.open_on_start
      : openOnStartInRepair(home);
    return { info, issues, openOnStart };
  }
  throw new CliError(
    EXIT.failure,
    `${Math.round((START_WAIT_TICKS * POLL_MS) / 1000)}秒待っても、制御サーバーが応答しません（pid ${child.pid}）`,
    [`ログを確かめてください：${shortPath(logFile, ctx.userHome)}`, "止めるなら：aicoop stop"],
  );
}

export const AUTOSTART_LOG = "autostart.log";

/**
 * `--autostart`（Windows のログオン時の自動起動。5.14 の1）：設定（aicoop.yaml）がなければ何もせず、
 * 動いていれば何もしない。そうでなければ起動し、時刻と結果を logs/autostart.log に足す（標準出力にも出す）
 */
async function autostart(input: CommandInput): Promise<number> {
  const { home, ctx } = input;
  if (!isInitialized(home)) return EXIT.ok;
  if ((await probeDaemon(ctx, home)).running) return EXIT.ok;

  const logsDir = aicoopPaths(home).logsDir;
  mkdirSync(logsDir, { recursive: true });
  const logFile = join(logsDir, AUTOSTART_LOG);
  const log = createPrinter(
    {
      isTTY: false,
      write: (text) => {
        appendFileSync(logFile, text, { mode: 0o600 });
        ctx.stdout.write(text);
      },
    },
    false,
  );
  log.line(`== ${ctx.deps.now().toISOString()} 自動起動`);
  try {
    return await startOnce({ ...input, out: log, err: log });
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    log.line(`エラー：${e.headline}`);
    for (const hint of e.hints) log.line(`  ${hint}`);
    return e.exitCode;
  }
}

export async function run(input: CommandInput): Promise<number> {
  if (input.values.autostart === true) return autostart(input);
  return startOnce(input);
}

async function startOnce(input: CommandInput): Promise<number> {
  const { home, out, err, ctx } = input;
  requireInitialized(home);
  const paths = aicoopPaths(home);
  const style = out.style;

  const probe = await probeDaemon(ctx, home);
  if (probe.running) {
    const { info } = probe.client;
    out.line(`制御サーバーはすでに動いています（http://127.0.0.1:${info.port}、pid ${info.pid}）`);
    return EXIT.ok;
  }

  const { info, issues, openOnStart } = await launchDaemon({ home, ctx, err });
  const repair = issues.length > 0;
  out.line(
    `${style.green("✓")} 制御サーバーを${repair ? "修理モードで" : ""}起動しました（http://127.0.0.1:${info.port}、pid ${info.pid}）`,
  );
  if (repair) {
    out.line(`    直す       ${style.cyan("aicoop open")}（承認アプリの設定の画面）`);
  }
  if (ctx.platform === "win32") {
    out.line(
      `    ${style.yellow("注意：")}Windows では vm の箱が動かないので、vm の部署のタスクは失敗します。WSL2 の中で動かしてください`,
    );
  }
  out.line(`    ログ      ${shortPath(paths.logsDir, ctx.userHome)}`);
  out.line(`    様子を見る  ${style.cyan("aicoop status")}　止める  ${style.cyan("aicoop stop")}`);
  if (openOnStart && input.values["no-open"] !== true) {
    await openAfterStart(input, info.port);
  }
  return EXIT.ok;
}

/** D-340 の3：パスキーが要る設定で、有効な端末がないとき */
export const NEED_DEVICE_NOTICE =
  "パスキーが要る設定で、この PC の端末がまだないので、承認アプリは開きませんでした。スタートメニューの「AIcoop」か aicoop open で、この PC の端末を登録してください";

/**
 * D-340：起こしたあとで、承認アプリを既定のブラウザで1回開く。端末の登録はしない。
 * トークンの入った URL は出さない（D-340 の5）。開けなくても失敗にしない（D-340 の6）
 */
async function openAfterStart(input: CommandInput, port: number): Promise<void> {
  const { home, ctx, out } = input;
  const appUrl = `http://localhost:${port}/app/`;
  const shown = out.style.cyan(appUrl);
  // D-340 の4：開くコマンドがなければ、トークンを受け取らない
  if (!canOpenBrowser(ctx, port)) {
    out.line(`    承認アプリ  ${shown}（ブラウザで開いてください）`);
    return;
  }
  let url: string | null;
  try {
    url = await appEntryUrl(await DaemonClient.connect(ctx, home), appUrl, home);
  } catch (e) {
    // D-340 の6：起動は済んでいるので、失敗にしない（思いがけないエラーも理由だけ出す）
    const reason = e instanceof CliError ? e.headline : "思いがけないエラーが起きました";
    out.line(
      `    承認アプリ  開けませんでした（${reason}）。${shown} か aicoop open で開いてください`,
    );
    return;
  }
  if (url === null) {
    out.line(`    承認アプリ  ${shown}`);
    out.line(`    ${out.style.yellow("注意：")}${NEED_DEVICE_NOTICE}`);
    return;
  }
  if (await openInBrowser(ctx, url)) {
    out.line(`    承認アプリ  ブラウザで開きました（${shown}）`);
  } else {
    out.line(
      `    承認アプリ  ブラウザを開けませんでした。${shown} か aicoop open で開いてください`,
    );
  }
}
