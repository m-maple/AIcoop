/**
 * 準備の画面の「箱のイメージ」（5.14 の3の4、5.1.8）：`aicoop image build` と同じことを daemon から行う。
 *
 * - Gondolin を daemon から直接呼ばない（4.4 の境界）。作る部品（`ImageBuildRunner`）は CLI が差し込む
 *   （`aicoop daemon` が、`aicoop image build` を子のプロセスで動かすものを渡す）
 * - 同時に1つだけ。進み具合（段階と、ログの最後の行）をメモリにだけ持つ
 * - Windows（win32）では作れない（Gondolin は Linux・macOS だけ）
 * - 監査ログには書かない（`aicoop image build` も書かない。5.10 の表にない）。daemon のログに始めと終わりを書く
 * - 制御サーバーが自動で作るもの（D-346。`image-auto.ts`）も、同じ枠で作る（`start(…, { auto: true })`）。
 *   始めたら `onStarted`、終わったら `onFinished` に知らせる（自動で作るものが、次を作るか・失敗を数えるかを決める）
 * - ほかのプロセスが `images/.build.lock` を持っているあいだは作り始めない（409。D-346 の3）
 * - 1回に作るのは60分まで。過ぎたら止めて、作れなかったものとする（D-349 の1）
 * - 終わり方（`ImageBuildOutcome`）を `onFinished` に渡す。終了コード 4 と決まった1行なら Alpine にない名前（D-383 の5）、
 *   5 ならほかのプロセスが作っていた（D-384 の7）。決まった1行は、進み具合のログに出さない
 */
import { randomUUID } from "node:crypto";
import {
  IMAGE_BUILD_EXIT,
  type ImageBuildLockHolder,
  PACKAGES_MISSING_PREFIX,
  type PackagesMissingReport,
  parsePackagesMissing,
} from "@aicoop/box-gondolin";
import { ID_PATTERN, visibleText } from "@aicoop/shared";
import {
  CLAUDE_VERSION_PATTERN,
  type ImageBuildView,
  MAX_IMAGE_BUILD_LINE_CHARS,
  MAX_IMAGE_BUILD_LINES,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import { isRecord } from "../approvals/context.ts";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";

/**
 * `aicoop image build`（--group なし：ベースと、packages を書いた vm の部署のもの）を動かす。
 * `group`・`claudeVersion` があれば `--group`・`--claude-version` を付ける（確かめた値だけが来る。D-150）。
 * `fallbackLatest` なら `--fallback-latest` も付ける（自動で作るとき。D-385）。
 * 出力を1行ずつ `onLine` に渡し、終わったら終了コードで解決する。`signal` が来たら止める
 */
export type ImageBuildRunner = (input: {
  readonly home: string;
  readonly group?: string;
  readonly claudeVersion?: string;
  /** D-385：`claudeVersion` の musl 版が配布元になければ、最新を入れる */
  readonly fallbackLatest?: boolean;
  readonly onLine: (line: string) => void;
  readonly signal: AbortSignal;
}) => Promise<{ readonly exitCode: number | null }>;

export interface ImageBuildsDeps {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly runner?: ImageBuildRunner;
  /** いまの設定の部署（箱の種類と packages。D-150 の確かめに使う） */
  groups(): ReadonlyArray<{
    readonly id: string;
    readonly box: string;
    readonly packages: readonly string[];
  }>;
  now(): Date;
  readonly logger: Logger;
  /** 作り始めたときに、進み具合を渡す（D-349 の1：作り始めの対象と中身を覚えるため） */
  readonly onStarted?: (view: ImageBuildView) => void;
  /** 作り終えたとき（済み・失敗・止めた）に、終わった進み具合と終わり方を渡す（D-346 の3）。1回だけ */
  readonly onFinished?: (view: ImageBuildView, outcome: ImageBuildOutcome) => void;
  /** D-346 の3：ほかのプロセスが持っている `images/.build.lock`（なければ null） */
  readonly lockHolder?: () => ImageBuildLockHolder | null;
  /** 1回に作る時間の上限（ミリ秒。既定 60分。D-349 の1） */
  readonly timeoutMs?: number;
}

/** D-349 の1：1回に作る時間の上限 */
export const IMAGE_BUILD_TIMEOUT_MS = 60 * 60_000;

/**
 * 作り終えた訳。`packages_missing`：部署の packages に Alpine にない名前があった（終了コード 4 と決まった1行。D-383 の5）。
 * `busy`：ほかのプロセスが作っていたので作らなかった（終了コード 5。D-384 の7）。`failed`：そのほか（止めた・時間切れを含む）
 */
export type ImageBuildOutcome =
  | { readonly kind: "succeeded" }
  | ({ readonly kind: "packages_missing" } & PackagesMissingReport)
  | { readonly kind: "busy" }
  | { readonly kind: "failed" };

export interface ImageBuilds {
  /**
   * 作り始める（202）。本文は空・`{}`・`{ group?, claude_version? }`（D-150）。作っているあいだは 409。
   * `auto` は制御サーバーが自動で始めたもの（D-346。進み具合の `auto` に出す）。`fallbackLatest` なら、版の musl 版が
   * 配布元になければ最新を入れる（自動で作るとき。D-385）
   */
  start(
    body?: unknown,
    options?: { readonly auto?: boolean; readonly fallbackLatest?: boolean },
  ): ImageBuildView;
  current(): ImageBuildView | null;
  /** daemon を止めるとき：作っているものを止めて待つ */
  stop(): Promise<void>;
}

/** `aicoop image build` が出す段階の行：`[1/2] ベースのイメージを作っています…` */
const STAGE = /^\[(\d{1,3})\/(\d{1,3})\]\s*(.+?)(?:….*)?$/;
// 表示に使わない文字（制御文字・書式文字）
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

interface Build {
  readonly id: string;
  state: ImageBuildView["state"];
  stage: ImageBuildView["stage"];
  lines: string[];
  readonly startedAt: string;
  finishedAt: string | null;
  message: string | null;
  readonly abort: AbortController;
  done: Promise<void>;
  readonly group: string | null;
  readonly claudeVersion: string | null;
  readonly auto: boolean;
  readonly fallbackLatest: boolean;
  /** D-383 の5：子が出した、Alpine にない名前の1行（読めたものだけ。部署ごとにまとめる） */
  packagesMissing: { branch: string; groups: Map<string, readonly string[]> } | null;
}

export function createImageBuilds(deps: ImageBuildsDeps): ImageBuilds {
  const { logger, now } = deps;
  let build: Build | undefined;

  const view = (b: Build): ImageBuildView => ({
    id: b.id,
    state: b.state,
    stage: b.stage,
    lines: [...b.lines],
    started_at: b.startedAt,
    finished_at: b.finishedAt,
    message: b.message,
    group: b.group,
    claude_version: b.claudeVersion,
    auto: b.auto,
  });

  /** 本文を確かめる（D-150）。部署は、いまの設定の packages のある vm の部署だけ */
  const parse = (body: unknown): { group: string | null; claudeVersion: string | null } => {
    if (body === undefined) return { group: null, claudeVersion: null };
    if (!isRecord(body))
      throw invalidInput("本文は {} か { group?, claude_version? } にしてください");
    const extra = Object.keys(body).filter((k) => k !== "group" && k !== "claude_version");
    if (extra.length > 0) {
      throw invalidInput(`知らないキーがあります：${extra.slice(0, 3).join("・").slice(0, 80)}`);
    }
    let group: string | null = null;
    if (body.group !== undefined) {
      if (typeof body.group !== "string" || !ID_PATTERN.test(body.group)) {
        throw invalidInput("group は部署の ID（英小文字・数字・ハイフン）にしてください");
      }
      const found = deps.groups().find((g) => g.id === body.group);
      if (found === undefined) {
        throw new ApprovalFailure(
          422,
          "invalid_input",
          `部署 ${body.group} は groups.yaml にありません`,
        );
      }
      if (found.box !== "vm") {
        throw new ApprovalFailure(
          422,
          "invalid_input",
          `部署 ${found.id} は box: ${found.box} なので、vm のイメージは使いません`,
        );
      }
      if (found.packages.length === 0) {
        throw new ApprovalFailure(
          422,
          "invalid_input",
          `部署 ${found.id} には packages がないので、ベースのイメージを使います（部署を選ばずに作ってください）`,
        );
      }
      group = found.id;
    }
    let claudeVersion: string | null = null;
    if (body.claude_version !== undefined) {
      const v = body.claude_version;
      if (typeof v !== "string" || (v !== "latest" && !CLAUDE_VERSION_PATTERN.test(v))) {
        throw invalidInput(
          "claude_version（Claude Code の版）は 2.1.3 のように書いてください（書かなければ最新）",
        );
      }
      claudeVersion = v === "latest" ? null : v;
    }
    return { group, claudeVersion };
  };

  const unavailable = (message: string) => new ApprovalFailure(409, "unavailable", message);

  const addLine = (b: Build, raw: string) => {
    if (b.state !== "running") return;
    // D-383 の5：制御サーバー向けの1行は、読んで覚え、ログには出さない（形が違えば使わない）
    if (raw.startsWith(PACKAGES_MISSING_PREFIX)) {
      const report = parsePackagesMissing(raw);
      if (report !== null) {
        const into = b.packagesMissing ?? { branch: report.branch, groups: new Map() };
        for (const [group, names] of report.groups) into.groups.set(group, names);
        b.packagesMissing = into;
      }
      return;
    }
    const line = visibleText(raw).replace(UNPRINTABLE, "").trimEnd();
    if (line.trim() === "") return;
    const m = STAGE.exec(line.trim());
    if (m) b.stage = { index: Number(m[1]), total: Number(m[2]), label: (m[3] ?? "").trim() };
    b.lines.push(
      line.length > MAX_IMAGE_BUILD_LINE_CHARS
        ? `${line.slice(0, MAX_IMAGE_BUILD_LINE_CHARS)}…`
        : line,
    );
    if (b.lines.length > MAX_IMAGE_BUILD_LINES)
      b.lines.splice(0, b.lines.length - MAX_IMAGE_BUILD_LINES);
  };

  return {
    start(body, options = {}) {
      const request = parse(body);
      if (build?.state === "running") {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          "箱のイメージは、いま作っています（同時に1つだけです）。終わるまで待ってください",
        );
      }
      if (deps.platform === "win32") {
        throw unavailable(
          "Windows では vm の箱のイメージを作れません（Gondolin は Linux・macOS で動きます）。WSL2 の中で制御サーバーを動かしてください（設計書 4.3）",
        );
      }
      const runner = deps.runner;
      if (runner === undefined) {
        throw unavailable(
          "この制御サーバーは、イメージを作れません（aicoop daemon・aicoop start で起動したものだけが作れます）。ターミナルで aicoop image build を実行してください",
        );
      }
      // D-346 の3：ほかのプロセス（手で動かした aicoop image build）が作っているあいだは作らない
      const holder = deps.lockHolder?.() ?? null;
      if (holder !== null) {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          `ほかのプロセス（pid ${holder.pid ?? "不明"}）が箱のイメージを作っています。終わるまで待ってください`,
        );
      }
      const b: Build = {
        id: randomUUID(),
        state: "running",
        stage: null,
        lines: [],
        startedAt: now().toISOString(),
        finishedAt: null,
        message: null,
        abort: new AbortController(),
        done: Promise.resolve(),
        group: request.group,
        claudeVersion: request.claudeVersion,
        auto: options.auto === true,
        fallbackLatest: options.fallbackLatest === true,
        packagesMissing: null,
      };
      build = b;
      logger.info(
        { build_id: b.id, group: b.group, claude_version: b.claudeVersion, auto: b.auto },
        b.auto
          ? "箱のイメージを自動で作り始めました（D-346。aicoop image build）"
          : "箱のイメージを作り始めました（準備の画面。aicoop image build）",
      );
      // 1回だけ終える（時間切れのあとに子が終わっても、知らせは1回）
      const end = (
        state: "succeeded" | "failed",
        message: string,
        outcome: ImageBuildOutcome = { kind: state },
      ) => {
        if (b.state !== "running") return;
        b.state = state;
        b.message = message;
        b.finishedAt = now().toISOString();
        logger.info(
          { build_id: b.id, state: b.state },
          b.state === "succeeded" ? "箱のイメージを作りました" : "箱のイメージを作れませんでした",
        );
        try {
          deps.onFinished?.(view(b), outcome);
        } catch (error) {
          logger.error(
            { err: error, build_id: b.id },
            "イメージを作り終えたあとの処理に失敗しました",
          );
        }
      };
      // D-349 の1：時間切れなら、子（とそのプロセスグループ）を止めて、すぐ作れなかったものとする
      const timeoutMs = deps.timeoutMs ?? IMAGE_BUILD_TIMEOUT_MS;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        b.abort.abort();
        end(
          "failed",
          `作り始めてから${Math.max(1, Math.round(timeoutMs / 60_000))}分たっても終わらなかったので、止めました（作りかけは消します）`,
        );
      }, timeoutMs);
      timer.unref?.();
      b.done = (async () => {
        try {
          const { exitCode } = await runner({
            home: deps.home,
            ...(b.group !== null && { group: b.group }),
            ...(b.claudeVersion !== null && { claudeVersion: b.claudeVersion }),
            ...(b.claudeVersion !== null && b.fallbackLatest && { fallbackLatest: true }),
            onLine: (line) => addLine(b, line),
            signal: b.abort.signal,
          });
          if (timedOut) {
            // もう終えている
          } else if (b.abort.signal.aborted) {
            end("failed", "制御サーバーを止めたので、イメージを作るのを止めました");
          } else if (exitCode === 0) {
            end("succeeded", "箱のイメージを作りました。次の実行から使います");
          } else if (exitCode === IMAGE_BUILD_EXIT.packagesMissing && b.packagesMissing !== null) {
            const { branch, groups } = b.packagesMissing;
            end(
              "failed",
              `部署の packages に、Alpine（${branch}）にない名前があります（${[...groups]
                .map(([group, names]) => `部署 ${group}：${names.join("、")}`)
                .join(
                  "。",
                )}）。groups.yaml の packages を直してください（直すまで、その部署は自動では作り直しません）`,
              { kind: "packages_missing", branch, groups },
            );
          } else if (exitCode === IMAGE_BUILD_EXIT.busy) {
            end(
              "failed",
              "ほかのプロセスが箱のイメージを作っていたので、作りませんでした（作れなかった数には入れません）",
              { kind: "busy" },
            );
          } else {
            end(
              "failed",
              `イメージを作れませんでした（終了コード ${exitCode ?? "なし"}）。ログの最後の行を見てください`,
            );
          }
        } catch (error) {
          logger.error(
            { err: error, build_id: b.id },
            "箱のイメージを作る途中でエラーが起きました",
          );
          end("failed", "イメージを作る途中でエラーが起きました。daemon のログを見てください");
        } finally {
          clearTimeout(timer);
        }
      })();
      try {
        deps.onStarted?.(view(b));
      } catch (error) {
        logger.error(
          { err: error, build_id: b.id },
          "イメージを作り始めたときの処理に失敗しました",
        );
      }
      return view(b);
    },

    current: () => (build === undefined ? null : view(build)),

    async stop() {
      if (build?.state !== "running") return;
      build.abort.abort();
      await build.done;
    },
  };
}
