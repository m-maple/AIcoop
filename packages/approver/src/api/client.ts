/**
 * ローカルAPI（9.2）の呼び出し。承認アプリから API を呼ぶのは、ここの `request` 1か所だけにする。
 *
 * - 承認アプリは daemon と同じオリジン（`http://localhost:<port>`）で配られるので、`/api/v1` を
 *   同じオリジンのクッキー（`aicoop_session`）で呼ぶ
 * - 失敗は `ApiFailure`。`message` は利用者に見せる日本語（daemon の `ApiError.message` をそのまま）
 * - 401 ならログインへ戻す（`onUnauthorized`）。届かなければ `offline`（`onReachable(false)`）
 */
import type {
  ActivatePairingResponse,
  ApiError,
  ApiErrorCode,
  ApprovalAssertRequest,
  ApprovalAssertResponse,
  ApprovalConfirmRequest,
  ApprovalIntentRequest,
  ApprovalIntentResponse,
  AskCeoResponse,
  AuditVerifyResponse,
  AutoApprovedDetail,
  AutoApproveSettings,
  AutoApproveView,
  BackgroundId,
  BackgroundsResponse,
  CancelPairingResponse,
  CancelTaskResponse,
  CeoMessageRequest,
  CeoMessageResponse,
  CheckModelEndpointResponse,
  ConfigIssue,
  ConversationDirectoryBriefResponse,
  ConversationDirectoryResponse,
  ConversationUpdatesResponse,
  CreateConfigChangeRequest,
  CreateConfigChangeResponse,
  CreateConversationRequest,
  CreateConversationResponse,
  CreateOrgChangeRequest,
  CreateSecretChangeRequest,
  CreateSecretChangeResponse,
  CreateTaskRequest,
  CreateTaskResponse,
  DeleteConversationsResponse,
  ExtensionChangeRequest,
  ExtensionsResponse,
  ForkConversationRequest,
  GetConfigFileResponse,
  GetConversationResponse,
  GetHoldResponse,
  GetImageBuildResponse,
  GetMemoryCommitResponse,
  GetMemoryResponse,
  GetTaskResponse,
  GrantStatusView,
  HoldStatus,
  HostToolActionResponse,
  ImageAutoView,
  ImageBuildRequest,
  ImageBuildView,
  InstallExtensionRequest,
  InstallExtensionResponse,
  LaunchSettingsView,
  ListAuditResponse,
  ListConfigFilesResponse,
  ListConversationMessagesResponse,
  ListConversationsResponse,
  ListDevicesResponse,
  ListGrantsResponse,
  ListHoldsResponse,
  ListMemoryResponse,
  ListModelEndpointsResponse,
  ListOrgProposalsResponse,
  ListSecretsResponse,
  ListServicesResponse,
  ListTasksResponse,
  ListTicketsResponse,
  ListToolPinsResponse,
  ListWishesResponse,
  ListWorkSessionsResponse,
  ListWorkSessionTasksResponse,
  ListWorktreeAttentionResponse,
  LocalLoginModeResponse,
  LocalLoginRequest,
  LocalPairingStatusResponse,
  LoginOptionsResponse,
  LoginTerminalResponse,
  LoginVerifyRequest,
  LoginVerifyResponse,
  LogoutResponse,
  MemoryChangeResponse,
  MeResponse,
  ModelEndpointChangeRequest,
  OrgCronPreviewResponse,
  OrgProposalStatus,
  OrgProposalView,
  OrgResponse,
  PairingKind,
  PairingOptionsRequest,
  PairingOptionsResponse,
  PairingRegisterRequest,
  PairingRegisterResponse,
  PostConversationMessageRequest,
  PostConversationMessageResponse,
  QueueSettingsChangeRequest,
  QueueSettingsView,
  RegisterRelayRequest,
  RelayResponse,
  ReloadResponse,
  RepairSecretsPermissionResponse,
  RequestWishReviewResponse,
  RestartResponse,
  RevertOrgProposalResponse,
  RevokeDeviceResponse,
  SeenConversationResponse,
  ServiceChangeRequest,
  SetGroupBackgroundRequest,
  SetGroupBackgroundResponse,
  SetupCompanyRequest,
  SetupRepositoriesRequest,
  SetupResponse,
  ShutdownInfoResponse,
  ShutdownResponse,
  StartLocalPairingResponse,
  StatusResponse,
  StopConversationRequest,
  StopConversationResponse,
  TaskLogResponse,
  TicketLimitsView,
  TicketStatus,
  UsageResponse,
  WishSettingsRequest,
  WishState,
} from "@aicoop/shared/api";
import type { TaskStatus } from "../lib/labels.ts";

/** daemon の ApiErrorCode に、届かない（offline）・読めない応答（bad_response）を足したもの */
export type FailureCode = ApiErrorCode | "offline" | "bad_response";

export class ApiFailure extends Error {
  /** HTTP のステータス。届かなければ 0 */
  readonly status: number;
  readonly code: FailureCode;
  /** config_invalid のとき、設定の誤り（6.10。設定の画面で見せる） */
  readonly issues: readonly ConfigIssue[] | undefined;

  constructor(status: number, code: FailureCode, message: string, issues?: readonly ConfigIssue[]) {
    super(message);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

/** 設定の誤りの形（daemon の ConfigIssue）。知らない形のものは捨てずに、読める欄だけ残す */
function readIssues(value: unknown): ConfigIssue[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
    .map((v) => ({
      code: typeof v.code === "string" ? v.code : "?",
      message: typeof v.message === "string" ? v.message : "",
      ...(typeof v.source === "string" ? { source: v.source } : {}),
      ...(typeof v.path === "string" ? { path: v.path } : {}),
    })) as ConfigIssue[];
}

export const OFFLINE_MESSAGE =
  "制御サーバーに届いていません。PC で aicoop が動いているか（aicoop start）確かめてください";

export interface ApiClientOptions {
  readonly fetch?: typeof fetch;
  /** 既定 `/api/v1`（9.2） */
  readonly base?: string;
  readonly onUnauthorized?: () => void;
  readonly onReachable?: (reachable: boolean) => void;
}

/**
 * ログインと端末の登録（パスキーを作る側）は、ログインの前に呼ぶ道なので、401 でもログインへ戻さない。
 * 端末の画面から始めるペアリング（`/pairing/local`・`/pairing/relay`。D-145）はログインのあとの道
 */
function isAuthFree(path: string): boolean {
  return (
    path.startsWith("/auth/login/") || path === "/pairing/options" || path === "/pairing/register"
  );
}

function isApiError(value: unknown): value is ApiError {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.error === "string" && typeof v.message === "string" && v.message !== "";
}

function query(params: Record<string, string | number | readonly string[] | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    const text = Array.isArray(value)
      ? value.map((v: string) => encodeURIComponent(v)).join(",")
      : encodeURIComponent(String(value));
    if (text === "") continue;
    parts.push(`${encodeURIComponent(key)}=${text}`);
  }
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

const seg = encodeURIComponent;

export type ApiClient = ReturnType<typeof createApiClient>;

export function createApiClient(options: ApiClientOptions = {}) {
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const base = options.base ?? "/api/v1";

  async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const init: RequestInit = {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers,
    };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body ?? {});
    }

    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, init);
    } catch {
      options.onReachable?.(false);
      throw new ApiFailure(0, "offline", OFFLINE_MESSAGE);
    }
    options.onReachable?.(true);

    let parsed: unknown;
    let readable = true;
    try {
      parsed = JSON.parse(await res.text());
    } catch {
      readable = false;
    }

    if (!res.ok) {
      if (res.status === 401 && !isAuthFree(path)) options.onUnauthorized?.();
      if (readable && isApiError(parsed)) {
        throw new ApiFailure(
          res.status,
          parsed.error,
          parsed.message,
          readIssues((parsed as { issues?: unknown }).issues),
        );
      }
      throw new ApiFailure(
        res.status,
        "bad_response",
        `制御サーバーから読めない応答が返りました（HTTP ${res.status}）`,
      );
    }
    if (!readable || typeof parsed !== "object" || parsed === null) {
      throw new ApiFailure(
        res.status,
        "bad_response",
        `制御サーバーから読めない応答が返りました（HTTP ${res.status}）`,
      );
    }
    return parsed as T;
  }

  const get = <T>(path: string) => request<T>("GET", path);
  const post = <T>(path: string, body?: unknown) => request<T>("POST", path, body);

  return {
    // ---- ログイン・端末の登録（5.8 の2、9.2） ----
    me: () => get<MeResponse>("/auth/me"),
    logout: () => post<LogoutResponse>("/auth/logout"),
    loginOptions: () => post<LoginOptionsResponse>("/auth/login/options"),
    loginVerify: (req: LoginVerifyRequest) => post<LoginVerifyResponse>("/auth/login/verify", req),
    // 5.8 の9の2・D-61：PC のパスキーなしのログイン
    localMode: () => get<LocalLoginModeResponse>("/auth/local"),
    localLogin: (req: LocalLoginRequest) => post<MeResponse>("/auth/local/login", req),
    pairingOptions: (req: PairingOptionsRequest) =>
      post<PairingOptionsResponse>("/pairing/options", req),
    pairingRegister: (req: PairingRegisterRequest) =>
      post<PairingRegisterResponse>("/pairing/register", req),

    // ---- 稼働状況・タスク ----
    status: () => get<StatusResponse>("/status"),
    listTasks: (opts: { statuses?: readonly TaskStatus[]; limit?: number } = {}) =>
      get<ListTasksResponse>(`/tasks${query({ status: opts.statuses, limit: opts.limit })}`),
    getTask: (id: string) => get<GetTaskResponse>(`/tasks/${seg(id)}`),
    // 5.16 の4・D-141：実行の記録（aicoop logs と同じ整形）。after は受け取った行の数
    taskLog: (id: string, after: number) =>
      get<TaskLogResponse>(`/tasks/${seg(id)}/log${query({ after })}`),
    createTask: (req: CreateTaskRequest) => post<CreateTaskResponse>("/tasks", req),
    cancelTask: (id: string) => post<CancelTaskResponse>(`/tasks/${seg(id)}/cancel`),
    // 5.8 の7・D-34：CEOに聞いて自動で進める
    askCeo: (id: string) => post<AskCeoResponse>(`/tasks/${seg(id)}/ask-ceo`, {}),
    // 5.8 の4 (8)・5.11 の4：CEO に頼む
    ceoMessage: (req: CeoMessageRequest) => post<CeoMessageResponse>("/ceo/messages", req),

    // ---- 部署の背景（5.18、D-197・D-199） ----
    backgrounds: () => get<BackgroundsResponse>("/backgrounds"),
    /** オーナーが選ぶ。null は「CEO に任せる」（オーナーの選択を消す） */
    setGroupBackground: (group: string, background: BackgroundId | null) =>
      post<SetGroupBackgroundResponse>(`/backgrounds/${seg(group)}`, {
        background,
      } satisfies SetGroupBackgroundRequest),

    // ---- 会話（5.17、5.8 の10・11。中継（スマホ）からは SSE・消すが 404。D-157・D-188） ----
    conversationDirectory: () => get<ConversationDirectoryResponse>("/conversations/directory"),
    // D-188・D-189：同じ道を、最小限の形（中継の答え）として読む（スマホの新しい会話）
    conversationDirectoryBrief: () =>
      get<ConversationDirectoryBriefResponse>("/conversations/directory"),
    listConversations: () => get<ListConversationsResponse>("/conversations?limit=500"),
    createConversation: (req: CreateConversationRequest) =>
      post<CreateConversationResponse>("/conversations", req),
    getConversation: (id: string) => get<GetConversationResponse>(`/conversations/${seg(id)}`),
    conversationMessages: (id: string, opts: { after?: string; limit?: number } = {}) =>
      get<ListConversationMessagesResponse>(
        `/conversations/${seg(id)}/messages${query({ after: opts.after, limit: opts.limit })}`,
      ),
    postConversationMessage: (id: string, req: PostConversationMessageRequest) =>
      post<PostConversationMessageResponse>(`/conversations/${seg(id)}/messages`, req),
    stopConversation: (id: string, req: StopConversationRequest = {}) =>
      post<StopConversationResponse>(`/conversations/${seg(id)}/stop`, req),
    /** 5.17 の12・D-124：オーナーが見た最後の発言を進める */
    seenConversation: (id: string, messageId: string) =>
      post<SeenConversationResponse>(`/conversations/${seg(id)}/seen`, { message_id: messageId }),
    /** 5.17 の7の1・D-158：会話の出来事の取りに行き（スマホの中継用） */
    conversationUpdates: (
      id: string,
      opts: { cursor?: string | undefined; wait?: number | undefined } = {},
    ) =>
      get<ConversationUpdatesResponse>(
        `/conversations/${seg(id)}/updates${query({ cursor: opts.cursor, wait: opts.wait })}`,
      ),
    /** 5.17 の13・D-165〜D-167：会話を消す（まとめて。動いているターンは止めてから） */
    deleteConversations: (ids: readonly string[]) =>
      post<DeleteConversationsResponse>("/conversations/delete", { ids }),
    // 5.17 の14・D-246・D-248：社員の仕事のセッションと、そこから分けた会話（PC だけ。中継からは 404）
    workSessions: (member: string, limit?: number) =>
      get<ListWorkSessionsResponse>(`/conversations/work-sessions${query({ member, limit })}`),
    // 5.17 の14の11・D-361：仕事のセッションのタスク（新しいほうから limit 個を古い順に。before より前から）
    workSessionTasks: (
      member: string,
      thread: string,
      opts: { readonly limit?: number; readonly before?: string } = {},
    ) =>
      get<ListWorkSessionTasksResponse>(
        `/conversations/work-sessions/tasks${query({ member, thread, limit: opts.limit, before: opts.before })}`,
      ),
    forkConversation: (req: ForkConversationRequest) =>
      post<CreateConversationResponse>("/conversations/fork", req),

    // ---- 組織（5.15・5.11 の7、D-97。PC のブラウザだけ。中継からは 404） ----
    org: () => get<OrgResponse>("/org"),
    /** オーナーのフォーム。応答は設定の変更（`config_change`。`summary.org` つき） */
    createOrgChange: (req: CreateOrgChangeRequest) =>
      post<CreateConfigChangeResponse>("/org/changes", req),
    listOrgProposals: (statuses?: readonly OrgProposalStatus[]) =>
      get<ListOrgProposalsResponse>(`/org/proposals${query({ status: statuses })}`),
    getOrgProposal: (id: string) => get<OrgProposalView>(`/org/proposals/${seg(id)}`),
    /** D-238：承認なしで効いた案を元に戻す（署名なしの軽い確かめのあと） */
    revertOrgProposal: (id: string) =>
      post<RevertOrgProposalResponse>(`/org/proposals/${seg(id)}/revert`, {}),
    /** cron 式の次の3回の時刻（D-132） */
    orgCronPreview: (schedule: string) =>
      get<OrgCronPreviewResponse>(`/org/cron${query({ schedule })}`),

    // ---- 保留・一時権限・承認（5.7、5.8 の3） ----
    listHolds: (statuses?: readonly HoldStatus[]) =>
      get<ListHoldsResponse>(`/holds${query({ status: statuses })}`),
    getHold: (id: string) => get<GetHoldResponse>(`/holds/${seg(id)}`),
    listGrants: (statuses?: readonly GrantStatusView[]) =>
      get<ListGrantsResponse>(`/grants${query({ status: statuses })}`),
    // 5.3.5・D-42：説明文が変わった上流MCPの道具
    listToolPins: () => get<ListToolPinsResponse>("/tool-pins"),
    // 5.8 の14・D-334：作業ツリーの手当ての一覧（決めること・ホームの対応待ち）
    listWorktreeAttention: () => get<ListWorktreeAttentionResponse>("/decisions/worktrees"),
    // 5.12 の2・9.2：ホストの道具の起動・停止
    startHostTool: (id: string) => post<HostToolActionResponse>(`/host-tools/${seg(id)}/start`, {}),
    stopHostTool: (id: string) => post<HostToolActionResponse>(`/host-tools/${seg(id)}/stop`, {}),
    // D-88：社員の記憶（読むだけ。PC のブラウザだけ）
    listMemory: () => get<ListMemoryResponse>("/memory"),
    getMemory: (member: string) => get<GetMemoryResponse>(`/memory/${seg(member)}`),
    getMemoryCommit: (member: string, commit: string) =>
      get<GetMemoryCommitResponse>(`/memory/${seg(member)}/commits/${seg(commit)}`),
    // D-110：消す・戻す（軽い確かめの窓のあと。署名は要らない）
    resetMemory: (member: string) => post<MemoryChangeResponse>(`/memory/${seg(member)}/reset`, {}),
    restoreMemory: (member: string, commit: string) =>
      post<MemoryChangeResponse>(`/memory/${seg(member)}/restore`, { commit }),
    // 9.2・5.6：依頼票の一覧
    // 稼働状況の画面は新しい50件。全体図（D-326）は終わっていない状態だけを読む
    listTickets: (opts: { statuses?: readonly TicketStatus[]; limit?: number } = {}) =>
      get<ListTicketsResponse>(
        `/tickets${query({ status: opts.statuses, limit: opts.limit ?? 50 })}`,
      ),
    approvalIntent: (req: ApprovalIntentRequest) =>
      post<ApprovalIntentResponse>("/approvals/intent", req),
    approvalAssert: (req: ApprovalAssertRequest) =>
      post<ApprovalAssertResponse>("/approvals/assert", req),
    // 5.8 の9の3・D-62：パスキーなしのセッションで、確かめの窓のあとに確定する
    approvalConfirm: (req: ApprovalConfirmRequest) =>
      post<ApprovalAssertResponse>("/approvals/confirm", req),

    // ---- 利用枠・記録・端末 ----
    usage: () => get<UsageResponse>("/usage"),
    audit: (opts: { after: number; limit: number }) =>
      get<ListAuditResponse>(`/audit${query({ after: opts.after, limit: opts.limit })}`),
    // 5.16 の5・D-143：監査ログのつながりを確かめる
    verifyAudit: () => post<AuditVerifyResponse>("/audit/verify", {}),
    devices: () => get<ListDevicesResponse>("/devices"),
    revokeDevice: (id: string) => post<RevokeDeviceResponse>(`/devices/${seg(id)}/revoke`),

    // ---- 端末の登録と中継（5.16 の6、D-145〜D-148。PC のブラウザだけ） ----
    startPairing: (kind: PairingKind) => post<StartLocalPairingResponse>(`/pairing/${kind}`),
    pairingStatus: (kind: PairingKind, code: string) =>
      get<LocalPairingStatusResponse>(`/pairing/${kind}/${seg(code)}`),
    activatePairing: (kind: PairingKind, code: string) =>
      post<ActivatePairingResponse>(`/pairing/${kind}/${seg(code)}/activate`),
    cancelPairing: (kind: PairingKind, code: string) =>
      post<CancelPairingResponse>(`/pairing/${kind}/${seg(code)}/cancel`),
    relay: () => get<RelayResponse>("/relay"),
    registerRelay: (req: RegisterRelayRequest) => post<RelayResponse>("/relay/register", req),

    // ---- 設定の画面と資格の画面（5.14 の4・5。PC のブラウザだけ） ----
    listConfigFiles: () => get<ListConfigFilesResponse>("/config/files"),
    /** パスは `/` で区切ったまま、各段を符号にする（daemon は % を含むパスを受けない。形は画面で確かめてから渡す） */
    getConfigFile: (path: string) =>
      get<GetConfigFileResponse>(`/config/files/${path.split("/").map(seg).join("/")}`),
    createConfigChange: (req: CreateConfigChangeRequest) =>
      post<CreateConfigChangeResponse>("/config/changes", req),
    listSecrets: () => get<ListSecretsResponse>("/secrets"),
    createSecretChange: (req: CreateSecretChangeRequest) =>
      post<CreateSecretChangeResponse>("/secrets/changes", req),
    // 5.3.10・D-220：手元の MCP サーバーとプラグイン（入れる・登録・承認・消す）
    extensions: () => get<ExtensionsResponse>("/extensions"),
    installExtension: (req: InstallExtensionRequest) =>
      post<InstallExtensionResponse>("/extensions/install", req),
    createExtensionChange: (req: ExtensionChangeRequest) =>
      post<CreateConfigChangeResponse>("/extensions/changes", req),
    // 5.4.9・D-260・D-266：モデルの接続先（登録・変える・消すは設定の変更。確かめは1回の問い合わせ）
    modelEndpoints: () => get<ListModelEndpointsResponse>("/model-endpoints"),
    createModelEndpointChange: (req: ModelEndpointChangeRequest) =>
      post<CreateConfigChangeResponse>("/model-endpoints/changes", req),
    checkModelEndpoint: (id: string) =>
      post<CheckModelEndpointResponse>(`/model-endpoints/${seg(id)}/check`, {}),
    // 5.14 の4の9・D-280：依頼の上限（aicoop.yaml の tickets。変えるのは設定の変更）
    ticketLimits: () => get<TicketLimitsView>("/ticket-limits"),
    createTicketLimitsChange: (req: TicketLimitsView) =>
      post<CreateConfigChangeResponse>("/ticket-limits/changes", req),
    // 5.14 の4の10・D-298：同時に動かす数と順番待ち（変えるのは設定の変更）
    queueSettings: () => get<QueueSettingsView>("/queue-settings"),
    createQueueSettingsChange: (req: QueueSettingsChangeRequest) =>
      post<CreateConfigChangeResponse>("/queue-settings/changes", req),
    // 5.14 の4の11・D-343：起動したときに開く（aicoop.yaml の approver.open_on_start。変えるのは設定の変更）
    launchSettings: () => get<LaunchSettingsView>("/launch-settings"),
    createLaunchSettingsChange: (req: LaunchSettingsView) =>
      post<CreateConfigChangeResponse>("/launch-settings/changes", req),
    // 5.8 の16・D-375：承認を自動にする（オンにするのは設定の変更で PC だけ。止めるのはスマホからも・署名なし）
    autoApprove: () => get<AutoApproveView>("/auto-approve"),
    // D-374 の5：自動の承認の1件（道具は承認したときの前と後の定義）
    autoApprovedDetail: (id: string) =>
      get<AutoApprovedDetail>(`/auto-approve/approvals/${seg(id)}`),
    createAutoApproveChange: (req: AutoApproveSettings) =>
      post<CreateConfigChangeResponse>("/auto-approve/changes", req),
    stopAutoApprove: () => post<AutoApproveView>("/auto-approve/stop", {}),
    // 5.2.3・D-268〜D-274：サービス（HTTP の API。足す・変える・消すは設定の変更）
    services: () => get<ListServicesResponse>("/services"),
    createServiceChange: (req: ServiceChangeRequest) =>
      post<CreateConfigChangeResponse>("/services/changes", req),
    // 5.20・D-288：社員の要望（見直しを頼む・設定の変更）
    listWishes: (opts: {
      member?: string;
      group?: string;
      state?: WishState;
      before?: string;
      limit?: number;
    }) =>
      get<ListWishesResponse>(
        `/wishes${query({ member: opts.member, group: opts.group, state: opts.state, before: opts.before, limit: opts.limit })}`,
      ),
    requestWishReview: () => post<RequestWishReviewResponse>("/wishes/review", {}),
    proposeWishSettings: (req: WishSettingsRequest) =>
      post<CreateConfigChangeResponse>("/wishes/settings", req),

    // ---- 準備の画面（5.14 の3。PC のブラウザだけ） ----
    setup: () => get<SetupResponse>("/setup"),
    setupCompany: (req: SetupCompanyRequest) =>
      post<CreateConfigChangeResponse>("/setup/company", req),
    setupRepositories: (req: SetupRepositoriesRequest) =>
      post<CreateConfigChangeResponse>("/setup/github/repositories", req),
    /** D-105・D-106：WSL2 なら Windows の側にログインの窓を開く（窓の中身は受け取らない） */
    openLoginTerminal: (target: "claude" | "github") =>
      post<LoginTerminalResponse>(`/setup/${target}/login-terminal`, {}),
    startImageBuild: (req: ImageBuildRequest = {}) => post<ImageBuildView>("/images/build", req),
    imageBuild: () => get<GetImageBuildResponse>("/images/build"),
    // D-349 の3：自動で作れなかった箱のイメージを、すぐもう一度作る
    retryImageAuto: () => post<ImageAutoView>("/images/auto/retry", {}),

    // ---- 読み直す・起動し直す・止める（5.16 の2、D-67・D-74・D-111・D-112。PC のブラウザの設定の画面） ----
    reload: () => post<ReloadResponse>("/reload", {}),
    restart: () => post<RestartResponse>("/restart", {}),
    shutdownInfo: () => get<ShutdownInfoResponse>("/shutdown"),
    shutdown: () => post<ShutdownResponse>("/shutdown", {}),
    /** 5.16 の3・D-138：修理モードで、secrets.json の権限を 0600 に直して読み直す */
    fixSecretsPermission: () =>
      post<RepairSecretsPermissionResponse>("/repair/secrets-permission", {}),
  };
}
