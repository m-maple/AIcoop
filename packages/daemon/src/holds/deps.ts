/**
 * 保留・一時権限の仕事（`holds/`）が使うもの。daemon（`daemon/start.ts`）と1件の実行（`run/execute.ts`）が渡す。
 */
import type { CompanyConfig, LocalDestination } from "@aicoop/shared";
import type { Logger } from "pino";
import type { StateDb } from "../db/open.ts";
import type { AicoopPaths } from "../paths.ts";
import type { HostLookup } from "../proxy/address.ts";
import type { GhCli } from "../secrets/gh-cli.ts";

export interface HoldDeps {
  readonly db: StateDb;
  readonly paths: AicoopPaths;
  /** いまの設定（daemon では読み直すと変わる。実行の中では、その実行の設定） */
  readonly config: () => CompanyConfig;
  /** 外への HTTP（再送・要約のための取得・資格の発行） */
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly logger?: Logger;
  /** タスクを作ったとき（順番待ちを見直す） */
  readonly onTaskCreated?: () => void;
  /** その社員のタスクを、この daemon で動かせるか（on_hold_resolved のタスクを作る前に確かめる） */
  readonly canRun: (config: CompanyConfig, memberId: string) => boolean;
  /**
   * その部署の箱が動いている（かもしれない）か（SEC-1）。動いているあいだは、その部署の作業フォルダを読み書きしない。
   * 渡されなければ、動いているものとして扱う（拒否側）
   */
  readonly groupBusy?: (groupId: string) => boolean;
  /** GitHub CLI のログイン（D-81）。再送・要約で、`gh_cli` のサービスの資格を取るときに使う */
  readonly ghCli?: GhCli;
  /**
   * 宛先の名前を引く（保留にする前・再送の直前。D-226 の8）。なければホストの DNS。
   * テストでは差し替えて、本物の DNS を引かない
   */
  readonly lookup?: HostLookup;
  /**
   * D-267：その社員（役職）が使ってよい、オーナーが登録した内向きの宛先（host:port）。再送の直前の宛先の確かめを、
   * 箱の網と同じ判定（`isBlockedAddressFor`）で照らす。なければ空（内向きのアドレスへは送らない）
   */
  readonly localDestinations?: (
    config: CompanyConfig,
    memberId: string,
  ) => readonly LocalDestination[];
  /**
   * 承認を自動にする設定（5.8 の16、D-378 の4）：オーナーを待つものを作ったその場で、自動で承認させる。
   * 承認したら変わったあとの状態、自動にしない・できなければ null。なければ自動にしない（制御サーバーの見回りに任せる）
   */
  readonly autoApprove?: (type: "hold" | "grant", id: string) => string | null;
}
