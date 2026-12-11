/**
 * 1つのタスクを1回実行する部品（実行）と、順番待ち・トリガー・API（制御サーバー）の境界。
 *
 * 制御サーバーは、順番が来たタスク（5.5.4）ごとに `StartRun` を呼び、返ってきた `RunHandle` を
 * 「動いている箱」として数える。実行の側は、箱を起こしてから壊すまで（8.1）と、
 * タスクの状態の変化（starting → running → 終わりの状態。5.5.3）を受け持つ。
 */

import type { BoxDriver, BoxKind, CompanyConfig, TaskStatus } from "@aicoop/shared";
import type { ImageAutoView } from "@aicoop/shared/api";
import type { Logger } from "pino";
import type { BackgroundService } from "../backgrounds/service.ts";
import type { HostBrowserResult } from "../browser/host.ts";
import type { ClaudeLoginHost } from "../claude/login.ts";
import type { StateDb } from "../db/open.ts";
import type { Task } from "../db/tasks.ts";
import type { HostToolManager } from "../host-tools/manager.ts";
import type { MemoryHistory } from "../memory/history.ts";
import type { MemoryRecordQueue } from "../memory/pending.ts";
import type { OrgService } from "../org/service.ts";
import type { AicoopPaths } from "../paths.ts";
import type { HostLookup } from "../proxy/address.ts";
import type { GhCli } from "../secrets/gh-cli.ts";

/** 箱の種類ごとのドライバー。無い種類の部署のタスクは、分かりやすい理由で failed にする */
export type BoxDrivers = Partial<Record<BoxKind, BoxDriver>>;

/** daemon が起動してから止まるまで変わらないもの */
export interface RunEnvironment {
  readonly db: StateDb;
  readonly paths: AicoopPaths;
  readonly drivers: BoxDrivers;
  /**
   * 手元の MCP サーバーの箱（`purpose: "mcp_server"`。D-216）のドライバー。なければ `drivers.srt`。
   * どちらもなければ、手元の MCP サーバーは動かさない（箱の外では動かさない）
   */
  readonly mcpDriver?: BoxDriver;
  /**
   * オーナーの Claude のログイン（5.4.1、D-77・D-78）の場所。実行のたびに、社員のホームの
   * `.claude/.credentials.json` にハードリンクを作る（中身は開かない）
   */
  readonly claudeLogin: ClaudeLoginHost;
  readonly logger: Logger;
  /** 外への HTTP（資格の発行など）。テストで差し替える */
  readonly fetch?: typeof fetch;
  /** 保留にする前に宛先の名前を引く（D-226 の8）。なければホストの DNS。テストで差し替える */
  readonly lookup?: HostLookup;
  /** 時刻の元。なければ `db.now` */
  readonly now?: () => Date;
  /**
   * 実行の中でタスクを作ったとき（部長のレビュー・on_hold_resolved。5.7.1 の2、5.2.6 の4）。
   * daemon は順番待ちを見直す（なくても、数秒ごとの見直しで始まる）
   */
  readonly onTaskCreated?: () => void;
  /**
   * 承認を自動にする設定（5.8 の16、D-378 の4）：オーナーを待つ一時権限の申請を、作ったその場で自動で承認させる。
   * daemon は、そのときに読み込んでいる設定で決める。なければ自動にしない（daemon の見回りに任せる）
   */
  readonly autoApprove?: (type: "hold" | "grant", id: string) => string | null;
  /**
   * 実行がタスクの状態を変えて終わったとき（done・failed・blocked_host_tool など）。daemon は依頼票を終え
   * （5.6 の5・6）、道具待ちなら CEO にタスクを作る（5.12 の6）。取り消し・再起動で終わったものは、
   * daemon が1分ごとに拾う
   */
  readonly onTaskFinished?: (taskId: string) => void;
  /** 社員の要望を記録したとき（5.20、D-286 の3。daemon は見直しの条件を見る） */
  readonly onWishRecorded?: () => void;
  /**
   * その部署の箱が動いている（かもしれない）か（SEC-1）。daemon は、その部署のタスクを順番待ちから取り出してから、
   * 実行が終わって外すまでを「動いている」とする（CEO の none は数えない）。渡されなければ、動いているものとして扱う
   */
  readonly groupBusy?: (groupId: string) => boolean;
  /**
   * D-292・D-293：この実行のほかに、同じ部署・同じ社員で動いている実行の数（CEO の none も数える）。
   * 渡されなければ、ほかの実行が動いているものとして扱う（拒否側。D-293 の6：掃除の隔離は箱から見えない所へ、
   * 記憶の記録・届けもの・ブラウザの置き場所はホストで行わない）
   */
  readonly concurrentRuns?: (self: {
    readonly taskId: string;
    readonly groupId: string;
    readonly memberId: string;
  }) => { readonly sameGroup: number; readonly sameMember: number };
  /**
   * D-292 の5：記憶の「実行のあと」の記録を、その社員の実行がすべて終わってから1回する所（daemon では順番待ちが
   * 実行を外したときに記録する）。なければ、実行の終わりにその場で記録する（ほかの実行が動いていれば記録しない）
   */
  readonly memoryRecords?: MemoryRecordQueue;
  /** ホストの道具（5.12）。なければ generate_image は動いていないものとして扱う */
  readonly hostTools?: HostToolManager;
  /**
   * GitHub CLI のログイン（D-81）。`gh_cli` のサービスに資格が登録されていないときに使う。
   * なければ gh を使わない（`aicoop daemon` が本物を差し込む。テストでは本物の gh を動かさない）
   */
  readonly ghCli?: GhCli;
  /**
   * 社員の記憶の履歴（D-87）。実行の前と後に、記憶のフォルダを git で記録する。
   * なければ記録しない（記憶のフォルダは、なくても用意して箱に見せる）
   */
  readonly memoryHistory?: MemoryHistory;
  /**
   * 会話のターン（トリガー chat。5.17）の出来事。実行は、ターンのときだけ呼ぶ。文は、実行の記録と同じ
   * 伏せ字（11.5）と、制御文字・向きを変える文字の取り除きをしてから渡す（D-93）
   */
  readonly onChatEvent?: (taskId: string, event: ChatRunEvent) => void;
  /** 組織（CEO の propose_org_change・get_org。5.11 の7、D-99）。なければ、その道具は not_allowed */
  readonly org?: () => OrgService | undefined;
  /** 部署の背景（CEO の set_group_background・get_org の backgrounds。5.18、D-198）。なければ、その道具は not_allowed */
  readonly backgrounds?: () => BackgroundService | undefined;
  /**
   * 箱のイメージを自動で作る状態（CEO の get_status の images。D-351 の1）。なければ、イメージの記録を読んで出す
   */
  readonly images?: () => ImageAutoView | undefined;
  /**
   * CEO が assign_task でタスクを作ったとき（D-121）。daemon は、CEO のタスクが会話のターンなら、
   * その会話に「頼みました」を出す
   */
  readonly onTaskAssigned?: (sourceTaskId: string, task: Task) => void;
  /**
   * srt の箱のブラウザが使うホストのもの（5.1.8 の7、D-229 の2）。なければ実行のたびに探す
   * （`locateHostBrowser`）。テストで差し替える
   */
  readonly browserHost?: () => HostBrowserResult;
}

/** 会話のターンの実行の出来事（5.17 の3・4、D-92・D-93） */
export type ChatRunEvent =
  /** Claude Code が動き始めた */
  | { readonly kind: "running" }
  /** 返事の文（assistant の text。4000文字まで） */
  | { readonly kind: "text"; readonly text: string }
  /** 使っている道具の名前と短い要約（120文字まで） */
  | { readonly kind: "tool"; readonly name: string; readonly summary: string | null }
  /** 実行が終わった（タスクの状態を変えたあと）。返事は最後の result の文（なければ null） */
  | {
      readonly kind: "finished";
      readonly status: TaskStatus;
      readonly reply: string | null;
      readonly error: string | null;
    };

export interface RunRequest {
  /** queued のタスク */
  readonly taskId: string;
  /**
   * このタスクに使う設定。タスクが始まったときのものを最後まで使う
   * （6.1：実行中のタスクは、始まったときの設定のまま最後まで動く）
   */
  readonly config: CompanyConfig;
  /**
   * D-292：この実行のセッションの枠（ホームは枠1が `home/`、枠 k が `home-<k>/`）。順番待ちが決める。
   * 書かなければ1
   */
  readonly slot?: number;
}

export interface RunOutcome {
  readonly taskId: string;
  /** 実行が終わったあとのタスクの状態（done・failed・timeout・waiting_limit など） */
  readonly status: TaskStatus;
  /** 箱を起こす前に失敗したときは null */
  readonly runId: string | null;
}

export type CancelReason =
  /** オーナーが取り消した（aicoop cancel）→ タスクは cancelled */
  | "cancelled"
  /** daemon を止める（aicoop stop）→ タスクは failed（error: daemon_stopped） */
  | "daemon_stop";

export interface RunHandle {
  readonly taskId: string;
  readonly groupId: string;
  readonly memberId: string;
  readonly boxKind: BoxKind;
  /** タスクのスレッド（5.4.5。同じ（社員, スレッド）は同時に動かさない） */
  readonly thread: string;
  /** この実行のセッションの枠（D-292） */
  readonly slot: number;
  /** 順番が来た時刻 */
  readonly startedAt: string;
  /** 実行の ID（箱を起こす前は null） */
  runId(): string | null;
  /** 実行が終わったら解決する。拒否はしない（失敗もタスクの状態として返す） */
  readonly done: Promise<RunOutcome>;
  /** Claude Code を止め、箱を壊して、タスクを理由に合った状態にする。`done` が解決するまで待つ */
  cancel(reason: CancelReason): Promise<void>;
}

/** 順番が来た queued のタスクを1つ実行し始める。すぐに返る（箱の起動などは裏で進む） */
export type StartRun = (env: RunEnvironment, request: RunRequest) => RunHandle;
