/**
 * 準備の画面の「箱のイメージ」（5.14 の3の4、5.1.8）：`aicoop image build` と同じことを daemon から行う。
 *
 * - Gondolin を daemon から直接呼ばない（4.4 の境界）。作る部品（`ImageBuildRunner`）は CLI が差し込む
 *   （`aicoop daemon` が、`aicoop image build` を子のプロセスで動かすものを渡す）
 * - 同時に1つだけ。進み具合（段階と、ログの最後の行）をメモリにだけ持つ
 * - Windows（win32）では作れない（Gondolin は Linux・macOS だけ）
 * - 監査ログには書かない（`aicoop image build` も書かない。5.10 の表にない）。daemon のログに始めと終わりを書く
 * - 制御サーバーが自動で作るもの（D-346。`image-auto.ts`）も、同じ枠で作る（`start(…, { auto: true })`）。
 *   終わったら `onFinished` に知らせる（自動で作るものが、次を作るか・失敗を数えるかを決める）
 */
import { randomUUID } from "node:crypto";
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
 * 出力を1行ずつ `onLine` に渡し、終わったら終了コードで解決する。`signal` が来たら止める
 */
export type ImageBuildRunner = (input: {
  readonly home: string;
  readonly group?: string;
  readonly claudeVersion?: string;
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
  /** 作り終えたとき（済み・失敗・止めた）に、終わった進み具合を渡す（D-346 の3） */
  readonly onFinished?: (view: ImageBuildView) => void;
}

export interface ImageBuilds {
  /**
   * 作り始める（202）。本文は空・`{}`・`{ group?, claude_version? }`（D-150）。作っているあいだは 409。
   * `auto` は制御サーバーが自動で始めたもの（D-346。進み具合の `auto` に出す）
   */
  start(body?: unknown, options?: { readonly auto?: boolean }): ImageBuildView;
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
      };
      build = b;
      logger.info(
        { build_id: b.id, group: b.group, claude_version: b.claudeVersion, auto: b.auto },
        b.auto
          ? "箱のイメージを自動で作り始めました（D-346。aicoop image build）"
          : "箱のイメージを作り始めました（準備の画面。aicoop image build）",
      );
      const end = (state: "succeeded" | "failed", message: string) => {
        if (b.state !== "running") return;
        b.state = state;
        b.message = message;
        b.finishedAt = now().toISOString();
      };
      b.done = (async () => {
        try {
          const { exitCode } = await runner({
            home: deps.home,
            ...(b.group !== null && { group: b.group }),
            ...(b.claudeVersion !== null && { claudeVersion: b.claudeVersion }),
            onLine: (line) => addLine(b, line),
            signal: b.abort.signal,
          });
          if (b.abort.signal.aborted) {
            end("failed", "制御サーバーを止めたので、イメージを作るのを止めました");
          } else if (exitCode === 0) {
            end("succeeded", "箱のイメージを作りました。次の実行から使います");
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
        }
        logger.info(
          { build_id: b.id, state: b.state },
          b.state === "succeeded" ? "箱のイメージを作りました" : "箱のイメージを作れませんでした",
        );
        try {
          deps.onFinished?.(view(b));
        } catch (error) {
          logger.error(
            { err: error, build_id: b.id },
            "イメージを作り終えたあとの処理に失敗しました",
          );
        }
      })();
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
