// ローカルHTTP API の形（9.2）
export * from "./api/contract.ts";
// 承認の署名と、承認される対象の境界（5.8）
export { SESSION_COOKIE } from "./approvals/sessions.ts";
export { APPROVAL_TTL_MS, challengeFor, summarySha256 } from "./approvals/sign.ts";
export type { ApprovalSubject, ApprovalTarget, ApprovalTargets } from "./approvals/types.ts";
export { appOrigin, RP_ID } from "./approvals/webauthn.ts";
// 箱なし（none）のドライバー：CEO（5.11）
export { createHostDriver, type HostDriverOptions } from "./box/host.ts";
// srt の箱のドライバー（D-50・D-51）
export { createDaemonSrtDriver } from "./box/srt.ts";
// 箱の中のブラウザ（5.19、D-225〜D-229）：vm のイメージに入れる束・srt のホストの Chromium
export { locateHostBrowser } from "./browser/host.ts";
export { imageHasBrowser, stageBrowserBundle } from "./browser/image.ts";
// Claude へのログイン（オーナーが公式の Claude Code で AI 社員専用の場所にログインする。5.4.1、D-77・D-89。
// aicoop login・check が使う）
export {
  aicoopClaudeConfigDir,
  CLAUDE_LOGIN_HINT,
  type ClaudeLoginHost,
  checkClaudeLogin,
  claudeLoginItem,
  defaultClaudeLoginHost,
  ensureClaudeConfigDir,
  findClaudeCommand,
  readClaudeAuthStatus,
} from "./claude/login.ts";
export {
  acquireDaemonLock,
  isProcessAlive,
  liveLockOwner,
  readDaemonInfo,
} from "./daemon/runtime-files.ts";
// 制御サーバー本体（aicoop daemon）
export {
  type DaemonHandle,
  type DaemonRelauncher,
  DaemonStartError,
  type DaemonStartErrorCode,
  type SetupOptions,
  type StartDaemonOptions,
  startDaemon,
} from "./daemon/start.ts";
// state.db（7章）
export {
  AuditChainBrokenError,
  type AuditInput,
  appendAudit,
  listAuditLog,
  pruneAuditLog,
  verifyAuditLog,
} from "./db/audit.ts";
// 一時権限（判定に使う部分）と保留の記録（5.2.4 の2、5.2.6 の1）
export { activeGrantsFor } from "./db/grants.ts";
export { createHold, getHold, type Hold, type NewHoldInput } from "./db/holds.ts";
export {
  type OpenStateDbOptions,
  openStateDb,
  STATE_DB_VERSION,
  type StateDb,
  writeTransaction,
} from "./db/open.ts";
export { type RestartRecovery, recoverAfterRestart } from "./db/restart.ts";
export {
  createRun,
  finishRun,
  getRun,
  listOpenRuns,
  listRunsForTask,
  type NewRunInput,
  type Run,
  RunNotFoundError,
  RunStateError,
  setRunSessionId,
} from "./db/runs.ts";
export type { RunEndReason, UsageStatus } from "./db/schema.ts";
export * as schema from "./db/schema.ts";
export { getSession, type Session, saveSession, touchSession } from "./db/sessions.ts";
export {
  cancelTask,
  createTask,
  getTask,
  InvalidTaskTransitionError,
  listTasks,
  type NewTaskInput,
  recordTaskResult,
  type Task,
  TaskNotFoundError,
  TaskStateError,
  type TransitionOptions,
  taskResultFiles,
  transitionTask,
} from "./db/tasks.ts";
export { checkToolPin, toolPinHash } from "./db/tool-pins.ts";
export { getUsageState, setUsageState, type UsageState, usageGate } from "./db/usage.ts";
// 道具ゲート（5.3.1〜5.3.3、9.3）
export {
  type Gateway,
  type GatewayErrorCode,
  type GatewayOptions,
  openGateway,
  ReportRejectedError,
  type ReportResult,
} from "./gateway/server.ts";
export { createToolPinTarget, listToolPinViews } from "./gateway/tool-pin-approvals.ts";
// 上流MCP（5.3.4・D-41）と、道具の説明文の固定（5.3.5・D-42）
export {
  connectUpstreamTools,
  type UpstreamOptions,
  type UpstreamTools,
} from "./gateway/upstream.ts";
export type { LineStream } from "./log.ts";
// PC への OS の通知（5.8 の8の2）
export {
  createDesktopNotifier,
  type DesktopMessage,
  type DesktopNotifier,
  defaultDesktopNotifier,
  NO_DESKTOP_NOTIFIER,
  selectNotifier,
} from "./notify/desktop.ts";
// ~/.aicoop の中の置き場所（6.1）
export { type AicoopPaths, aicoopPaths, resolveAicoopHome } from "./paths.ts";
// WSL2 のディストリを、制御サーバーが動いているあいだ開いたままにする（D-398〜D-400）
export {
  defaultWslKeepAlive,
  type KeepAliveLog,
  type WslKeepAlive,
} from "./power/wsl-keepalive.ts";
// 承認アプリの「止める」のあとで WSL のディストリを止める（D-75）
export {
  type DistroTerminator,
  defaultDistroTerminator,
  NO_DISTRO_TERMINATOR,
} from "./power/wsl-terminate.ts";
// 資格プロキシの判定（5.2.4〜5.2.6 の1）
export {
  createProxyHandler,
  HOLD_FILE_FORMAT,
  MAX_HOLD_BODY_BYTES,
  type ProxyContext,
  readHoldFile,
  type SavedHoldRequest,
} from "./proxy/decide.ts";
// 1つのタスクを1回実行する（8.1）
export {
  type CleanupResult,
  cleanMemberHome,
  cleanupBeforeRun,
  QUARANTINE_DIR,
  quarantineWorkFiles,
} from "./run/cleanup.ts";
export { createStartRun, type StartRunOptions, startRun } from "./run/execute.ts";
export { GATEWAY_MCP_URL, managedSettings, mcpConfig } from "./run/managed-settings.ts";
export { GUEST_PATHS, vmMounts } from "./run/mounts.ts";
export { createRedactor, type Redactor } from "./run/redact.ts";
export { removeRuntimeDir } from "./run/runtime-files.ts";
export { parseStreamLine, type StreamEvent } from "./run/stream-json.ts";
// 実行と制御サーバーの境界
export type {
  BoxDrivers,
  CancelReason,
  RunEnvironment,
  RunHandle,
  RunOutcome,
  RunRequest,
  StartRun,
} from "./run/types.ts";
// GitHub CLI のログイン（D-81・D-83。aicoop daemon・aicoop check が本物を差し込む）
export {
  broadGhScopes,
  createGhCli,
  type GhCli,
  type GhCliOptions,
  type GhStatus,
  type GhTokenResult,
} from "./secrets/gh-cli.ts";
// 資格の用意（5.2.8 の4、5.4.1）
export {
  CredentialError,
  githubAppJwt,
  githubPermissionsFor,
  githubRepositoriesFor,
  type PreparedSecrets,
  type PrepareSecretsInput,
  prepareBoxSecrets,
} from "./secrets/issue.ts";
// 資格保管庫（5.2.8）
export {
  listSecrets,
  readSecret,
  removeSecret,
  type SecretListEntry,
  SecretStoreError,
  type SecretValue,
  type StoredSecret,
  setSecret,
  validateSecretValue,
} from "./secrets/store.ts";
export { defaultClaudeLoginCheck } from "./setup/host.ts";
// 準備の画面の箱のイメージ（5.14 の3の4。CLI が差し込む）
export type { ImageBuildRunner } from "./setup/image-build.ts";
// 準備の画面の「ログインの窓を開く」（D-105・D-106）
export {
  defaultLoginTerminal,
  type LoginTerminal,
  NO_LOGIN_TERMINAL,
} from "./setup/login-terminal.ts";
// 準備の確認（aicoop check の後半と、準備の画面の GET /setup。5.14 の3）
export {
  autoBuildsImages,
  checkHostReadiness,
  type ReadinessHost,
  type ReadinessItem,
  type ReadinessOptions,
} from "./setup/readiness.ts";
// github トリガー（5.5.2・D-40）：中継の受け口が Webhook を渡す
export {
  createGithubWebhookHandler,
  GITHUB_WEBHOOK_SECRET_ID,
  type GithubWebhookDeps,
  type GithubWebhookHandler,
  type GithubWebhookIgnoreReason,
  type GithubWebhookRejectReason,
  type GithubWebhookRequest,
  type GithubWebhookResult,
  MAX_WEBHOOK_BODY_BYTES,
} from "./triggers/github.ts";
