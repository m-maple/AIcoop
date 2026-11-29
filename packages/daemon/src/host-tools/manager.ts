/**
 * ホストの道具の起動と停止（5.12 の1〜3、7.2 の host_tool_state、5.10 の host_tool.state）。
 *
 * - 起動・停止ができるのは、CEO（start_host_tool・stop_host_tool）とオーナー（承認アプリ・
 *   `aicoop host-tool start|stop <id>`）だけ。呼ぶ側が決め、ここでは「操作した者」を監査ログに書く
 * - 起動の前に 5.12 の3 を確かめる（check.ts）。反したら起動せず `refused`（理由は承認アプリに出す）
 * - 起動コマンドはシェルを通さずに起こす。`health` が 200 を返したら `running`、
 *   `start_timeout_seconds` までに返さなければ止めて `stopped`（理由つき）
 * - すでにだれかが `health` のポートで答えていたら、起動しない（ほかの ComfyUI が動いている。HT-5）
 * - 制御サーバーが起こしたプロセスだけを止める。POSIX ではプロセスのグループごと止める
 * - 環境変数は daemon のものから、資格になりうるもの（HT-6）を除いて渡す
 * - daemon が止まるときは、起こした道具も止める。起動したときに `stopped`・`refused` でない記録は
 *   `stopped` に直す（前の daemon のプロセスは引き継がない。HT-5）
 * - `running` になったら `onRunning` を呼ぶ（道具待ちのタスクを順番待ちに戻す。5.12 の6）
 * - `runs_on: windows`（5.12 の10）は起動も停止もしない（start・stop は HostToolNotManagedError。D-57）。
 *   `health` を見て状態を出し、`generate_image` の前に毎回確かめる（`ready`。D-58・D-59）
 */
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AuditActor, ComfyuiConfig, CompanyConfig } from "@aicoop/shared";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import { appendAudit } from "../db/audit.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { hostToolState } from "../db/schema.ts";
import type { AicoopPaths } from "../paths.ts";
import { checkComfyuiStart, checkWindowsComfyui, expandHome } from "./check.ts";
import { defaultWindowsHost, type WindowsHost, windowsHostProblems } from "./windows.ts";

/** `runs_on: local` の道具の、起動を待つ上限の既定（6.9） */
const COMFYUI_DEFAULT_START_TIMEOUT_SECONDS = 120;

export type HostToolStatus = "stopped" | "starting" | "running" | "stopping" | "refused";

export interface HostToolInfo {
  readonly id: string;
  readonly status: HostToolStatus;
  readonly pid: number | null;
  readonly startedAt: string | null;
  readonly startedBy: string | null;
  /** 起動できなかった・止まった理由（利用者に見せる日本語） */
  readonly message: string | null;
  /** aicoop が起動・停止するか（`runs_on: windows` は false。D-57） */
  readonly managed: boolean;
}

/** `ready` の答え（`generate_image` が ComfyUI に送ってよいか） */
export type HostToolReady =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "host_tool_not_running" | "not_allowed";
      readonly message: string;
    };

export interface HostToolManagerDeps {
  readonly db: StateDb;
  readonly paths: AicoopPaths;
  readonly config: () => CompanyConfig;
  readonly logger?: Logger;
  readonly now?: () => Date;
  /** health を見る fetch（ループバックだけ。テストで差し替える） */
  readonly fetch?: typeof fetch;
  /** `~/` を展開する OS のホーム */
  readonly userHome?: string;
  /** 道具に渡す環境変数のもと（既定は daemon のもの） */
  readonly env?: NodeJS.ProcessEnv;
  /** health を見る間隔（ミリ秒、既定 1000） */
  readonly healthIntervalMs?: number;
  /** 止めてから SIGKILL するまで（ミリ秒、既定 10000） */
  readonly stopWaitMs?: number;
  /** 道具が running になったとき */
  readonly onRunning?: (id: string) => void;
  /** `runs_on: windows` の道具を確かめるための、この PC のこと（既定は本物。D-57・D-58） */
  readonly windows?: WindowsHost;
  /** `runs_on: windows` の道具の health を見る間隔（ミリ秒、既定 10000。D-59） */
  readonly externalPollMs?: number;
}

export interface HostToolManager {
  /** host_tools.yaml に登録されている道具の ID */
  ids(): string[];
  state(id: string): HostToolInfo | undefined;
  list(): HostToolInfo[];
  isRunning(id: string): boolean;
  /**
   * `generate_image` が ComfyUI に送る前に呼ぶ。`runs_on: local` は動いているかだけ、
   * `runs_on: windows` は毎回 D-58 の確かめをする（状態も直す）
   */
  ready(id: string): Promise<HostToolReady>;
  /**
   * 起動する。`runs_on: windows` の道具は HostToolNotManagedError（D-57）。`running`・`refused`・`stopped`（起動できなかった）のどれかになったら解決する。
   * すでに running なら、そのまま返す
   */
  start(id: string, by: AuditActor): Promise<HostToolInfo>;
  /** 起動が始まったことだけを待つ（API 用。結果は state で見る） */
  startInBackground(id: string, by: AuditActor): HostToolInfo;
  stop(id: string, by: AuditActor): Promise<HostToolInfo>;
  /** daemon を止めるとき */
  stopAll(): Promise<void>;
}

export class UnknownHostToolError extends Error {
  override name = "UnknownHostToolError";
}

/** aicoop が起動・停止しない道具（`runs_on: windows`）を、起動・停止しようとした（D-57） */
export class HostToolNotManagedError extends Error {
  override name = "HostToolNotManagedError";
}

const NOT_MANAGED_MESSAGE =
  "この ComfyUI は Windows で動かすもの（host_tools.yaml の runs_on: windows）で、aicoop は起動も停止もしません。オーナーが Windows で起動・停止してください";

const EXTERNAL_STOPPED_MESSAGE =
  "ComfyUI に届きません。Windows で ComfyUI を起動してください（--listen 127.0.0.1 を付けます。aicoop は起動・停止しません）";

/** 渡さない環境変数（HT-6）：資格になりうるもの */
const SECRET_ENV =
  /^(?:CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_.*|AICOOP_.*|GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT.*|.*_API_KEY|.*_SECRET.*|.*_TOKEN|.*PASSWORD.*)$/i;

export function hostToolEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !SECRET_ENV.test(k)) out[k] = v;
  }
  return out;
}

interface Running {
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
  stopping: boolean;
}

export function createHostToolManager(deps: HostToolManagerDeps): HostToolManager {
  const now = deps.now ?? (() => new Date());
  const hostFetch = deps.fetch ?? globalThis.fetch;
  const userHome = deps.userHome ?? homedir();
  const interval = deps.healthIntervalMs ?? 1000;
  const stopWait = deps.stopWaitMs ?? 10_000;
  const messages = new Map<string, string | null>();
  const procs = new Map<string, Running>();
  /** 起動中の start（同じ道具を二重に起こさない） */
  const pending = new Map<string, Promise<HostToolInfo>>();

  // HT-5：前の daemon のプロセスは引き継がない
  writeTransaction(deps.db, () => {
    for (const row of deps.db.orm.select().from(hostToolState).all()) {
      if (row.status !== "stopped" && row.status !== "refused") {
        deps.db.orm
          .update(hostToolState)
          .set({ status: "stopped", pid: null })
          .where(eq(hostToolState.toolId, row.toolId))
          .run();
      }
    }
  });

  const configOf = (id: string): ComfyuiConfig => {
    const tools = deps.config().hostTools;
    const tool = id === "comfyui" ? tools.comfyui : undefined;
    if (tool === undefined)
      throw new UnknownHostToolError(`ホストの道具「${id}」は登録されていません`);
    return tool;
  };

  function row(id: string) {
    return deps.db.orm.select().from(hostToolState).where(eq(hostToolState.toolId, id)).get();
  }

  function info(id: string): HostToolInfo {
    const r = row(id);
    return {
      id,
      status: r?.status ?? "stopped",
      pid: r?.pid ?? null,
      startedAt: r?.startedAt ?? null,
      startedBy: r?.startedBy ?? null,
      message: messages.get(id) ?? null,
      managed: !isExternal(id),
    };
  }

  /** aicoop が起動・停止しない道具か（`runs_on: windows`。D-57） */
  function isExternal(id: string): boolean {
    return configSafe(id)?.runs_on === "windows";
  }

  function save(
    id: string,
    patch: {
      status: HostToolStatus;
      pid?: number | null;
      startedAt?: string | null;
      startedBy?: string | null;
    },
    message: string | null,
  ): HostToolInfo {
    messages.set(id, message);
    const existing = row(id);
    const next = {
      toolId: id,
      status: patch.status,
      pid: patch.pid === undefined ? (existing?.pid ?? null) : patch.pid,
      startedAt: patch.startedAt === undefined ? (existing?.startedAt ?? null) : patch.startedAt,
      startedBy: patch.startedBy === undefined ? (existing?.startedBy ?? null) : patch.startedBy,
    };
    deps.db.orm
      .insert(hostToolState)
      .values(next)
      .onConflictDoUpdate({ target: hostToolState.toolId, set: next })
      .run();
    return info(id);
  }

  function audit(id: string, event: "start" | "stop", by: string): void {
    appendAudit(deps.db, {
      actor: by.startsWith("owner:") || by.startsWith("member:") ? (by as AuditActor) : "system",
      kind: "host_tool.state",
      subject: id,
      data: { tool: id, event, by },
    });
  }

  async function healthy(url: string): Promise<boolean> {
    try {
      const res = await hostFetch(url, { signal: AbortSignal.timeout(2000) });
      await res.body?.cancel().catch(() => {});
      return res.status === 200;
    } catch {
      return false;
    }
  }

  // ---- aicoop が起動しない道具（runs_on: windows。D-57〜D-59） ----

  let windowsCache: WindowsHost | undefined;
  const windowsHost = (): WindowsHost => {
    windowsCache ??= deps.windows ?? defaultWindowsHost();
    return windowsCache;
  };

  /** `GET /system_stats`（health）。200 なら本文の `system.argv`、届かなければ null */
  async function systemStats(url: string): Promise<{ readonly argv: unknown } | null> {
    try {
      const res = await hostFetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const body = (await res.json().catch(() => null)) as { system?: { argv?: unknown } } | null;
      return { argv: body?.system?.argv };
    } catch {
      return null;
    }
  }

  /** 状態を変える。running に変わったら道具待ちを戻す（5.12 の6、D-59） */
  function setExternal(id: string, status: HostToolStatus, message: string | null): void {
    const before = info(id);
    if (before.status === status && before.message === message) return;
    save(id, { status, pid: null }, message);
    if (status === "running" && before.status !== "running") {
      deps.logger?.info({ tool: id }, "Windows の側の ComfyUI につながりました");
      try {
        deps.onRunning?.(id);
      } catch (error) {
        deps.logger?.error({ err: error }, "道具待ちのタスクを戻せませんでした");
      }
    }
  }

  /** D-58 の (1)〜(4)。答えに合わせて状態も直す */
  async function verifyExternal(id: string, config: ComfyuiConfig): Promise<HostToolReady> {
    const stats = await systemStats(config.health);
    if (stats === null) {
      const host = windowsHost();
      const [problem] = windowsHostProblems({
        isWsl: host.isWsl(),
        networkingMode: host.networkingMode(),
      });
      const message =
        problem === undefined
          ? EXTERNAL_STOPPED_MESSAGE
          : `${EXTERNAL_STOPPED_MESSAGE}\n${problem.message}。${problem.hint}`;
      setExternal(id, "stopped", message);
      return { ok: false, code: "host_tool_not_running", message };
    }
    const check = checkWindowsComfyui(config, stats.argv, windowsHost());
    if (!check.ok) {
      const message = check.reasons.join("\n");
      if (info(id).status !== "refused") {
        deps.logger?.warn(
          { tool: id },
          "Windows の側の ComfyUI が確かめに通らないので、使いません",
        );
      }
      setExternal(id, "refused", message);
      return { ok: false, code: "not_allowed", message };
    }
    setExternal(id, "running", null);
    return { ok: true };
  }

  /** D-59：health を見て、答えが変わったときだけ確かめ直す */
  let lastAnswered: boolean | undefined;
  let polling = false;
  async function pollExternal(): Promise<void> {
    if (polling) return;
    const config = configSafe("comfyui");
    if (config?.runs_on !== "windows") {
      lastAnswered = undefined;
      return;
    }
    polling = true;
    try {
      const answered = await healthy(config.health);
      const status = info("comfyui").status;
      // 答えが変わったとき・答えているのに確かめに通っていないとき（直したかもしれない）・
      // 答えないのに stopped でないとき（再起動のあとなど）に確かめ直す
      if (
        answered !== lastAnswered ||
        (answered && status === "refused") ||
        (!answered && status !== "stopped")
      ) {
        lastAnswered = answered;
        await verifyExternal("comfyui", config);
      }
    } catch (error) {
      deps.logger?.error({ err: error }, "Windows の側の ComfyUI を確かめられませんでした");
    } finally {
      polling = false;
    }
  }
  const pollTimer = setInterval(() => void pollExternal(), deps.externalPollMs ?? 10_000);
  pollTimer.unref?.();
  void pollExternal();

  async function launch(id: string, by: AuditActor): Promise<HostToolInfo> {
    const config = configOf(id);
    // 起動を受け付けたことを、すぐ見えるようにする（前の理由は消す）
    save(id, { status: "starting", pid: null }, null);
    const check = checkComfyuiStart(config, userHome);
    if (!check.ok) {
      deps.logger?.warn(
        { tool: id, by },
        "ホストの道具を起動する前の確認に通らなかったので、起動しません",
      );
      return save(id, { status: "refused", pid: null }, check.reasons.join("\n"));
    }
    if (await healthy(config.health)) {
      return save(
        id,
        { status: "stopped", pid: null },
        `${config.health} で、すでにほかのプロセスが答えています（制御サーバーの外で ComfyUI が動いているなど）。止めてから起動してください`,
      );
    }
    // runs_on: local では start・cwd は必須（6.9。設定の検証で確かめてある）
    const [command, ...args] = (config.start ?? []).map((a) => expandHome(a, userHome));
    if (command === undefined || config.cwd === undefined) {
      return save(
        id,
        { status: "refused", pid: null },
        "host_tools.yaml に start・cwd がありません",
      );
    }
    const cwd = config.cwd;
    mkdirSync(deps.paths.logsDir, { recursive: true });
    const logFd = openSync(join(deps.paths.logsDir, `host-tool-${id}.log`), "a", 0o600);
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: expandHome(cwd, userHome),
        env: hostToolEnv(deps.env ?? process.env),
        stdio: ["ignore", logFd, logFd],
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      closeSync(logFd);
      return save(
        id,
        { status: "stopped", pid: null },
        `起動コマンドを動かせませんでした（${shortError(error)}）`,
      );
    }
    closeSync(logFd);
    let spawnError: string | null = null;
    const exited = new Promise<number | null>((resolve) => {
      child.once("error", (error) => {
        spawnError = shortError(error);
        resolve(null);
      });
      child.once("exit", (code) => resolve(code));
    });
    const startedAt = now().toISOString();
    save(id, { status: "starting", pid: child.pid ?? null, startedAt, startedBy: by }, null);
    audit(id, "start", by);
    deps.logger?.info({ tool: id, by, pid: child.pid }, "ホストの道具を起動しています");

    const running: Running = { child, exited, stopping: false };
    procs.set(id, running);
    let gone = false;
    void exited.then((code) => {
      gone = true;
      procs.delete(id);
      const current = info(id).status;
      if (running.stopping || current === "stopping") {
        save(id, { status: "stopped", pid: null }, null);
        return;
      }
      if (current === "running") {
        audit(id, "stop", "system");
        deps.logger?.warn({ tool: id, code }, "ホストの道具が止まりました");
        save(
          id,
          { status: "stopped", pid: null },
          `ComfyUI が止まりました（終了コード ${code ?? "不明"}）`,
        );
      } else if (current === "starting") {
        save(
          id,
          { status: "stopped", pid: null },
          spawnError !== null
            ? `起動コマンドを動かせませんでした（${spawnError}）`
            : `起動の途中で終わりました（終了コード ${code ?? "不明"}。ログ：logs/host-tool-${id}.log）`,
        );
      }
    });

    const timeoutSeconds = config.start_timeout_seconds ?? COMFYUI_DEFAULT_START_TIMEOUT_SECONDS;
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (!gone && !running.stopping && Date.now() < deadline) {
      if (await healthy(config.health)) {
        if (gone || running.stopping) break;
        const after = save(id, { status: "running" }, null);
        deps.logger?.info({ tool: id }, "ホストの道具が動き始めました");
        try {
          deps.onRunning?.(id);
        } catch (error) {
          deps.logger?.error({ err: error }, "道具待ちのタスクを戻せませんでした");
        }
        return after;
      }
      await sleep(interval);
    }
    if (!gone && !running.stopping) {
      await kill(id, running);
      return save(
        id,
        { status: "stopped", pid: null },
        `${timeoutSeconds}秒のうちに起動しませんでした（${config.health} が 200 を返しません。ログ：logs/host-tool-${id}.log）`,
      );
    }
    await exited;
    return info(id);
  }

  async function kill(id: string, running: Running): Promise<void> {
    running.stopping = true;
    const signal = (configSafe(id)?.stop ?? "SIGTERM") as NodeJS.Signals;
    signalTree(running.child, signal);
    const done = await Promise.race([
      running.exited.then(() => true),
      sleep(stopWait).then(() => false),
    ]);
    if (!done) {
      signalTree(running.child, "SIGKILL");
      await Promise.race([running.exited, sleep(2000)]);
    }
  }

  function configSafe(id: string): ComfyuiConfig | undefined {
    try {
      return configOf(id);
    } catch {
      return undefined;
    }
  }

  const manager: HostToolManager = {
    ids() {
      return deps.config().hostTools.comfyui === undefined ? [] : ["comfyui"];
    },
    state(id) {
      return manager.ids().includes(id) ? info(id) : undefined;
    },
    list() {
      return manager.ids().map((id) => info(id));
    },
    isRunning(id) {
      if (isExternal(id)) return info(id).status === "running";
      return info(id).status === "running" && procs.has(id);
    },
    async ready(id) {
      const config = configOf(id);
      if (config.runs_on === "windows") return verifyExternal(id, config);
      return manager.isRunning(id)
        ? { ok: true }
        : {
            ok: false,
            code: "host_tool_not_running",
            message: "ComfyUI が動いていません",
          };
    },
    start(id, by) {
      if (configOf(id).runs_on === "windows")
        throw new HostToolNotManagedError(NOT_MANAGED_MESSAGE);
      const waiting = pending.get(id);
      if (waiting !== undefined) return waiting;
      if (manager.isRunning(id)) return Promise.resolve(info(id));
      const settle = launch(id, by).catch((error: unknown) => {
        deps.logger?.error({ err: error, tool: id }, "ホストの道具を起動できませんでした");
        return save(
          id,
          { status: "stopped", pid: null },
          `起動できませんでした（${shortError(error)}）`,
        );
      });
      pending.set(id, settle);
      void settle.finally(() => pending.delete(id));
      return settle;
    },
    startInBackground(id, by) {
      void manager.start(id, by);
      return info(id);
    },
    async stop(id, by) {
      if (configOf(id).runs_on === "windows")
        throw new HostToolNotManagedError(NOT_MANAGED_MESSAGE);
      const running = procs.get(id);
      if (running === undefined) {
        const status = info(id).status;
        // 起こしていない（refused・stopped）なら、そのまま stopped にする
        return status === "stopped" ? info(id) : save(id, { status: "stopped", pid: null }, null);
      }
      save(id, { status: "stopping" }, null);
      audit(id, "stop", by);
      deps.logger?.info({ tool: id, by }, "ホストの道具を止めます");
      await kill(id, running);
      return save(id, { status: "stopped", pid: null }, null);
    },
    async stopAll() {
      // D-59：runs_on: windows の ComfyUI には何もしない（見るのをやめるだけ）
      clearInterval(pollTimer);
      await Promise.all([...procs.keys()].map((id) => manager.stop(id, "system")));
    },
  };
  return manager;
}

function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // もう止まっている
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function shortError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
