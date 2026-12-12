export { isBlockedAddress, isLocalNetworkAddress, isLoopbackAddress } from "./address.ts";
export {
  AUDIT_MIN_RETENTION_DAYS,
  type AuditActor,
  type AuditBreakReason,
  type AuditDataMap,
  type AuditEntry,
  type AuditKind,
  type AuditRow,
  type AuditVerifyResult,
  buildAuditRow,
  type CheckpointData,
  checkpointEntry,
  computeAuditHash,
  GENESIS_HASH,
  verifyAuditChain,
} from "./audit.ts";
// 部署の背景（5.18、D-196）
export {
  BACKGROUND_IDS,
  BACKGROUNDS,
  type BackgroundId,
  type BackgroundSource,
  backgroundName,
  defaultBackgroundFor,
  isBackgroundId,
  resolveBackground,
} from "./backgrounds.ts";
export type {
  Box,
  BoxDriver,
  BoxKind,
  BoxPurpose,
  BoxSecret,
  BoxSpec,
  ExecHandle,
  ExecLine,
  Mount,
  NetworkPolicy,
  ProxiedRequest,
  ProxyDecision,
  StdioHandle,
} from "./box.ts";
export {
  type Brain,
  type BrainKey,
  brainKey,
  brainText,
  CLAUDE_BRAIN,
  endpointLabel,
  isBrainKey,
  isClaudeModelName,
  memberBrain,
  roleBrain,
  usesClaudeQuota,
} from "./brain.ts";
export { canonicalJson } from "./canonical-json.ts";
// Claude のログイン（公式の Claude Code に、オーナーが AI 社員専用の場所へログインしたもの。5.4.1、D-77〜D-79・D-89〜D-91）
export {
  boxPassthroughHosts,
  CLAUDE_CREDENTIALS_FILE,
  CLAUDE_LOGIN_REFRESH_HOSTS,
  CLAUDE_TOKEN_MASK,
  type ClaudeAuthStatus,
  isClaudeLoginFailure,
  isUnpassedAnthropicHost,
  maskClaudeTokens,
  parseClaudeAuthStatus,
} from "./claude-login.ts";
// Claude Code の組み込みの道具の付け外し（6.4 の claude_tools、D-241〜D-244）
export {
  CEO_CLAUDE_TOOL_GROUPS,
  CLAUDE_TOOL_GROUPS,
  CLAUDE_TOOL_LABELS,
  CLAUDE_TOOL_NAMES,
  type ClaudeToolGroup,
  type ClaudeToolsConfig,
  ceoAllowedClaudeTools,
  ceoDeniedClaudeTools,
  claudeToolsForBrain,
  disabledClaudeToolGroups,
  disabledClaudeToolNames,
  isClaudeToolGroupEnabled,
  isClaudeToolName,
  normalizeClaudeTools,
  readWithoutEditConflict,
} from "./claude-tools.ts";
export * from "./config/index.ts";
export { type ConfigIssue, isError, type ParseResult } from "./config-issue.ts";
export {
  AICOOP_DECISION_HEADER,
  type DecisionResponse,
  type DenyReason,
  denyResponse,
  denyResponseFor,
  HOLD_MESSAGE,
  holdResponse,
} from "./decision-response.ts";
// GitHub 以外の外へ送る操作（5.8 の16、D-388）
export { GITHUB_SERVICE_ID, opSendsOutsideGitHub, sendsOutsideGitHub } from "./external-send.ts";
export { matchesGlob } from "./glob.ts";
export { ID_PREFIXES, type IdKind, idKind, isId, newId } from "./ids.ts";
export {
  blockedAddressCheck,
  type DestinationTarget,
  isBlockedAddressFor,
  isDestinationHost,
  isLocalDestination,
  isLoopbackHostName,
  isReservedLoopbackPort,
  type LocalDestination,
  localDestinationOf,
  normalizeDestinationHost,
  reserveLoopbackPort,
} from "./local-destination.ts";
// 社員の記憶（D-86）
export {
  excerptMemoryIndex,
  MEMORY_INDEX_FILE,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  type MemoryExcerpt,
  validateMemoryContent,
} from "./memory.ts";
export {
  identifyOperations,
  judgedMethod,
  METHOD_OVERRIDE_HEADERS,
  needsBodyToJudge,
  normalizeHost,
  type OperationMatch,
  type RequestTarget,
} from "./operation.ts";
// 組織の変更・組織の提案・組織図（5.15・5.11 の7、D-96〜D-99）
export * from "./org/index.ts";
export { compilePathPattern, type PathPattern, PathPatternError } from "./path-pattern.ts";
export {
  type EffectivePermission,
  type EvaluateOptions,
  effectivePermissions,
  evaluateRequest,
  type GrantInput,
  type GrantStatus,
  hostScopeText,
  isHostNameBound,
  isRepoOwnerBound,
  type Mode,
  modeSchema,
  type PermissionItem,
  type PermissionItemInput,
  permissionItemSchema,
  type RuleDecision,
} from "./permission.ts";
export {
  BROWSER_SERVER_NAME,
  type BrowserPromptInfo,
  buildCeoToolsAndRules,
  buildChatPrompt,
  buildClaudeMd,
  buildTaskPrompt,
  buildToolsAndRules,
  type CeoToolsAndRulesInput,
  type ChatPromptInput,
  type ClaudeMdParts,
  type ContactsPromptInfo,
  EXTERNAL_TEXT_BEGIN,
  EXTERNAL_TEXT_END,
  fenceExternalText,
  type HoldResultInput,
  type HoldResultStatus,
  PARALLEL_WORK_NOTE,
  PEER_REQUEST_NOTE,
  sanitizeExternalText,
  type TaskPromptInput,
  type ToolsAndRulesInput,
  type WishPromptMode,
  type WithdrawnGrantInput,
} from "./prompt.ts";
// クエリに入れる資格（5.2.1 の6、D-366）
export {
  isQuerySecretValue,
  mentionsInRequest,
  placeQuerySecret,
  type QuerySecretInput,
  type QuerySecretPlacement,
  type QuerySecretProblem,
  responseEchoesSecret,
  type UpstreamResponseHead,
} from "./query-secret.ts";
export {
  QUEUE_REVIEW_THREAD_PREFIX,
  type QueueGroupStats,
  type QueueMemberStats,
  type QueueReviewThresholds,
  type QueueStats,
  type QueueTaskInput,
  queuePositions,
  queueReviewReason,
  queueReviewThread,
  queueStats,
} from "./queue.ts";
// 本文の項目で照らす照合（5.2.3 の10、D-405）
export {
  type JsonFields,
  MAX_MATCH_BODY_BYTES,
  readJsonFields,
  readJsonFieldsOf,
} from "./request-body.ts";
export {
  type ActiveBox,
  compareTasks,
  isUsageBlocked,
  type PickedTask,
  pickTasksToStart,
  SAME_GROUP_TICKET_PRIORITY,
  type SchedulableTask,
  TRIGGER_KINDS,
  TRIGGER_PRIORITY,
  type TriggerKind,
  USAGE_RETRY_DELAY_MS,
  type UsageGate,
} from "./scheduler.ts";
export {
  allowsPlainHttpSecret,
  type CompiledMatcher,
  type CompiledOperation,
  type CompiledService,
  createServiceCatalog,
  defaultPortOf,
  HOST_PARAM,
  type HttpMethod,
  httpMethodSchema,
  isNamedHostGlob,
  namedHostProblem,
  type OperationAccess,
  type OperationDefinition,
  type OperationTag,
  operationAccessSchema,
  operationTagSchema,
  overrideServices,
  parseServiceDefinition,
  parseServiceYaml,
  requiresNamedHost,
  type SecretKind,
  type ServiceCatalog,
  type ServiceDefinition,
  type ServiceNetwork,
  type ServiceScheme,
  type ServiceSecretKind,
  type SummaryKind,
  secretIdOf,
  secretKindSchema,
  serviceDefinitionSchema,
  serviceNetworkSchema,
  serviceSchemeSchema,
  serviceSecretKindSchema,
  summaryKindSchema,
  validateServiceCatalog,
} from "./service.ts";
// 設定の画面の「サービス（HTTP の API）」のフォーム（5.2.3、D-268）
export {
  type ParsedServiceEntry,
  parseServiceEntry,
  serviceEntryOf,
  serviceFormUnsupported,
  serviceYamlFrom,
} from "./service-form.ts";
export {
  canTransitionTask,
  isTaskStatus,
  isTerminalTaskStatus,
  TASK_STATUSES,
  type TaskStatus,
} from "./task-state.ts";
// 端末の画面の記録を見える文字にする（箱のイメージを作るときのログ。5.14 の3の4）
export { visibleText } from "./terminal-text.ts";
// 社員の要望（ハーネスへの要望。5.20、D-282〜D-285）
export {
  isNoWish,
  maskCredentialLike,
  normalizeWishText,
  parseWish,
  WISH_MASK,
  WISH_MAX_CHARS,
  type WishParse,
} from "./wish.ts";
// スレッドごとの作業ツリー（5.1.9、D-300〜D-309）
export {
  isOneShotThread,
  isSharedBranchName,
  isThreadWorktreeKey,
  isWorktreeMergeOk,
  isWorktreeOwnerStatus,
  isWorktreeRepoPath,
  threadWorktreeBranch,
  threadWorktreeKey,
  threadWorktreePath,
  threadWorktreesEnabled,
  WORKTREE_BRANCH_PREFIX,
  WORKTREE_DIR,
  WORKTREE_MERGE_STATUSES,
  WORKTREE_PREPARE_STATES,
  WORKTREE_SCRIPT_SHA256,
  WORKTREE_SKIP_REASONS,
  type WorktreeMergeStatus,
  type WorktreePrepareState,
  type WorktreePromptInfo,
  type WorktreeSkipReason,
} from "./worktree.ts";
