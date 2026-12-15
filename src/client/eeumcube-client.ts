import { randomUUID } from "node:crypto";
import { type BootstrapPageState, parseBootstrapHtml } from "../auth/bootstrap-parser.ts";
import { BrowserLoginManager, type BrowserLoginStatus } from "../auth/browser-login.ts";
import { CookieJar, type StoredCookie } from "../auth/cookie-jar.ts";
import { FileSessionStore, type SessionStore } from "../auth/session-store.ts";
import { type RuntimeConfig, resolveConfig } from "../config.ts";
import {
  type AuroraComponent,
  type AuroraEnvelope,
  createAuroraReducer,
  type ExtractedSource,
  renderAuroraDocument,
} from "../protocol/aurora.ts";
import {
  buildApiUrl,
  DEFAULT_FILE_DOWNLOAD_TICKET_PATH,
  DEFAULT_FILE_GATEWAY_URL,
  DEFAULT_FILE_TICKET_PATH,
  DEFAULT_TREND_GATEWAY_URL,
  DEFAULT_TREND_TICKET_PATH,
  EEUMCUBE_LOGOUT_PATH,
  EEUMCUBE_ORIGIN,
  EEUMCUBE_PAGE_URL,
  formatActivityMessage,
  isAllowedUploadFilename,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
  mimeTypeForFilename,
  type OptimizationMode,
} from "../protocol/constants.ts";
import {
  classifyHttpError,
  EeumCubeApiError,
  normalizeErrorCode,
  parseAiLoginHeader,
} from "../protocol/errors.ts";
import {
  applySnapshotDelta,
  INITIAL_SNAPSHOT_STATE,
  isTerminalStatus,
  parseSseFrames,
  type SnapshotRecord,
} from "../protocol/sse.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface StreamProgressEvent {
  code: string;
  message: string;
  sourceCount?: number;
  seq?: number;
}

export interface AskParams {
  query: string;
  threadId?: string;
  turn?: number;
  optimizationMode?: OptimizationMode;
  planPreset?: string;
  fileIds?: string[];
  clientMessageId?: string;
  includeRawComponents?: boolean;
}

export interface RegenerateParams {
  threadId: string;
  retryTargetItemId: string;
  query?: string;
  optimizationMode?: OptimizationMode;
  includeRawComponents?: boolean;
}

export interface StreamHooks {
  onProgress?: (event: StreamProgressEvent) => Promise<void> | void;
  signal?: AbortSignal;
}

export interface AskResult {
  threadId: string;
  itemId?: string;
  queryHash?: string;
  turnSeq?: number;
  status: string;
  markdown: string;
  sources: ExtractedSource[];
  followups: string[];
  disclaimer?: string;
  blockedReason?: string;
  stopped: boolean;
  stopReason?: string;
  rawComponents?: AuroraComponent[];
  authHint?: string;
}

export interface ThreadSummary {
  id: string;
  title: string;
  pinned: boolean;
  status?: string;
  unread?: boolean;
  createdAt?: string;
  updatedAt?: string;
  latestAnswerItemId?: string | null;
  searchSnippet?: string;
  matchField?: string;
}

export interface ThreadListResult {
  threads: ThreadSummary[];
  hasMore: boolean;
  nextCursor: string | null;
  authHint?: string;
}

export interface ThreadMessageAttachment {
  fileId: string;
  name: string;
  mimeType: string;
  size?: number;
  version?: number;
  unreadable?: boolean;
  unreadableReason?: string;
}

export interface ThreadMessage {
  id: string;
  role: "user" | "assistant";
  turnSeq?: number;
  turnType?: string;
  markdown: string;
  sources: ExtractedSource[];
  followups: string[];
  attachments: ThreadMessageAttachment[];
  queryHash?: string;
  status?: string;
  createdAt?: string;
  disclaimer?: string;
}

export interface ThreadDetailResult {
  thread: ThreadSummary;
  messages: ThreadMessage[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface ShareRecord {
  id: string;
  url: string;
  fullUrl: string;
  createdAt?: string;
}

export interface UploadFileInput {
  filename: string;
  data: Uint8Array;
  mimeType?: string;
}

export interface UploadedFileResult {
  fileId: string;
  version?: number;
  filename: string;
  size: number;
  contentType: string;
  createdAt?: string;
}

export interface DownloadedFileResult {
  fileId: string;
  data: Uint8Array;
  contentType: string;
  deleted: boolean;
}

export interface FileUsageResult {
  usedBytes: number;
  quotaBytes: number;
  fileCount: number;
  retentionDays: number;
}

export interface TrendKeyword {
  id: string;
  rank: number;
  displayRank: number;
  keyword: string;
  expandedKeyword?: string;
  category?: string;
  score?: number;
  status?: string;
}

export interface TrendsResult {
  createdAt?: string;
  updatedAt?: string;
  keywords: TrendKeyword[];
}

export interface TermsStatus {
  agreed: boolean;
  agreedAt?: string;
  needAgree: boolean;
}

export interface AuthStatusResult {
  loggedIn: boolean;
  mode: "logged_in" | "anonymous";
  uid: string;
  userName: string;
  sessionSource: "env" | "file" | "anonymous";
  sessionPath: string;
  loginFlow: BrowserLoginStatus;
  needTermsAgree: boolean | null;
  authHint?: string;
}

interface RawThreadItem {
  id: string;
  thread_id?: string;
  type?: string;
  turn_seq?: number;
  turn_type?: string;
  created_at?: string;
  ts_ms?: number;
  content?: Array<{ type?: string; text?: string }>;
  attachments?: Array<{
    file_id?: string;
    name?: string;
    mime_type?: string;
    size?: number;
    version?: number;
    status?: string;
    reason?: string;
  }>;
  status?: string;
  outcome?: string;
  user_item_id?: string;
  query_hash?: string;
  read_only?: boolean;
  payload?: {
    aurora?: AuroraEnvelope;
    disclaimer?: string | { text?: string } | null;
    exit_reason?: string;
    cancellation_reason?: string;
  };
}

interface RawThreadRecord {
  id: string;
  title?: string;
  pinned?: boolean;
  status?: string;
  unread?: boolean;
  created_ts_ms?: number;
  updated_ts_ms?: number;
  latest_answer_item_id?: string | null;
  search_snippet?: string;
  match_field?: string;
}

const ANON_AUTH_HINT =
  "Currently using an anonymous EeumCube session (__Host-ai_sid). Call eeumcube_auth_login (or run `eeumcube-mcp login`) to unlock persistent history, higher quota, and full account features.";

function toIso(tsMs: unknown): string | undefined {
  return typeof tsMs === "number" && Number.isFinite(tsMs) && tsMs > 0
    ? new Date(tsMs).toISOString()
    : undefined;
}

function mapThreadSummary(raw: RawThreadRecord): ThreadSummary {
  const createdAt = toIso(raw.created_ts_ms);
  const updatedAt = toIso(raw.updated_ts_ms);
  return {
    id: raw.id,
    title: raw.title?.trim() || "새 대화",
    pinned: Boolean(raw.pinned),
    ...(raw.status ? { status: raw.status } : {}),
    ...(typeof raw.unread === "boolean" ? { unread: raw.unread } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(raw.latest_answer_item_id !== undefined
      ? { latestAnswerItemId: raw.latest_answer_item_id }
      : {}),
    ...(raw.search_snippet?.trim() ? { searchSnippet: raw.search_snippet.trim() } : {}),
    ...(raw.match_field ? { matchField: raw.match_field } : {}),
  };
}

function extractPlainContent(content?: Array<{ type?: string; text?: string }>): string {
  return (content ?? [])
    .map((part) => part.text ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function extractDisclaimer(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "object" && raw !== null && "text" in raw) {
    const text = raw.text;
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return undefined;
}

function mapThreadItem(item: RawThreadItem): ThreadMessage | null {
  const createdAt = item.created_at || toIso(item.ts_ms);
  if (item.type === "user_message") {
    const attachments: ThreadMessageAttachment[] = (item.attachments ?? [])
      .filter((a) => typeof a.file_id === "string" && a.file_id.length > 0)
      .map((a) => ({
        fileId: a.file_id!,
        name: a.name || "첨부 파일",
        mimeType: a.mime_type || "application/octet-stream",
        ...(typeof a.size === "number" ? { size: a.size } : {}),
        ...(typeof a.version === "number" ? { version: a.version } : {}),
        ...(a.status === "unreadable" ? { unreadable: true } : {}),
        ...(a.reason ? { unreadableReason: a.reason } : {}),
      }));

    return {
      id: item.id,
      role: "user",
      ...(typeof item.turn_seq === "number" ? { turnSeq: item.turn_seq } : {}),
      ...(item.turn_type ? { turnType: item.turn_type } : {}),
      markdown: extractPlainContent(item.content),
      sources: [],
      followups: [],
      attachments,
      ...(item.query_hash ? { queryHash: item.query_hash } : {}),
      ...(item.status ? { status: item.status } : {}),
      ...(createdAt ? { createdAt } : {}),
    };
  }

  if (item.type === "assistant_message") {
    const plainFallback = extractPlainContent(item.content);
    const reducer = createAuroraReducer();
    const doc = item.payload?.aurora ? reducer.apply(item.payload.aurora) : null;
    const rendered = renderAuroraDocument(doc, plainFallback);
    const disclaimer = extractDisclaimer(item.payload?.disclaimer);

    return {
      id: item.id,
      role: "assistant",
      ...(typeof item.turn_seq === "number" ? { turnSeq: item.turn_seq } : {}),
      ...(item.turn_type ? { turnType: item.turn_type } : {}),
      markdown: rendered.markdown,
      sources: rendered.sources,
      followups: rendered.followups,
      attachments: [],
      ...(item.query_hash ? { queryHash: item.query_hash } : {}),
      ...(item.status ? { status: item.status } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(disclaimer ? { disclaimer } : {}),
    };
  }

  return null;
}

function getSetCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function requireNonEmptyId(value: string, name: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new EeumCubeApiError(422, "validation", `${name} must be a non-empty string`, {
      retryable: false,
    });
  }
  return trimmed;
}

export interface EeumCubeClientOptions {
  fetchImpl?: FetchLike;
  config?: RuntimeConfig;
  sessionStore?: SessionStore;
  browserLoginManager?: BrowserLoginManager;
}

export class EeumCubeClient {
  readonly config: RuntimeConfig;
  private readonly fetchImpl: FetchLike;
  private readonly sessionStore: SessionStore;
  private readonly browserLoginManager: BrowserLoginManager;
  private readonly jar = new CookieJar();

  private bootstrapped = false;
  private sessionSource: "env" | "file" | "anonymous" = "anonymous";
  private pageState: BootstrapPageState = {
    loggedIn: false,
    uid: "",
    uuid: "",
    userId: "",
    userName: "",
    ageOver14: "A",
    adult: false,
    loginUrl: "https://logins.daum.net/accounts/loginform.do",
    logoutUrl: EEUMCUBE_LOGOUT_PATH,
    aiFile: {
      ticketUrl: DEFAULT_FILE_TICKET_PATH,
      downloadTicketUrl: DEFAULT_FILE_DOWNLOAD_TICKET_PATH,
      gatewayUrl: DEFAULT_FILE_GATEWAY_URL,
    },
    aiTrend: {
      ticketUrl: DEFAULT_TREND_TICKET_PATH,
      gatewayUrl: DEFAULT_TREND_GATEWAY_URL,
    },
    needTermsAgree: null,
  };

  /** Monotonic epoch incremented on every auth mutation (login/import/logout) to discard stale cookies. */
  private sessionEpoch = 0;
  /** Serialized auth transition queue so bootstrap, drift recovery, login, import, and logout never interleave. */
  private authQueue: Promise<void> = Promise.resolve();
  /** Single-flight promise shared by concurrent read-only bootstrap/drift callers within the same epoch. */
  private bootstrapFlight: Promise<BootstrapPageState> | null = null;

  constructor(options: EeumCubeClientOptions = {}) {
    this.config = options.config ?? resolveConfig();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sessionStore = options.sessionStore ?? new FileSessionStore(this.config.sessionPath);
    this.browserLoginManager = options.browserLoginManager ?? new BrowserLoginManager();
  }

  private get authHint(): string | undefined {
    return this.pageState.loggedIn ? undefined : ANON_AUTH_HINT;
  }

  private withAuthLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.authQueue.then(fn, fn);
    this.authQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private buildOriginHeaders(
    url: string,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    const cookieHeader = this.jar.getCookieHeader(url);
    return {
      "User-Agent": this.config.userAgent,
      "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
      Origin: EEUMCUBE_ORIGIN,
      Referer: EEUMCUBE_PAGE_URL,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
      ...(this.pageState.uid ? { "X-AI-Expected-User": this.pageState.uid } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...extra,
    };
  }

  private absorbResponseCookies(res: Response, url: string, expectedEpoch: number): void {
    if (expectedEpoch !== this.sessionEpoch) return;
    const setCookies = getSetCookies(res.headers);
    if (setCookies.length > 0) {
      this.jar.setFromSetCookieHeaders(setCookies, url);
    }
  }

  private async checkSessionDrift(res: Response, expectedEpoch: number): Promise<void> {
    if (expectedEpoch !== this.sessionEpoch || !this.pageState.loggedIn) return;
    const aiLogin = parseAiLoginHeader(res.headers);
    if (aiLogin !== "none" && aiLogin !== "changed") return;
    const prevSource = this.sessionSource;
    try {
      const nextState = await this.runSingleFlightBootstrap(false);
      if (expectedEpoch !== this.sessionEpoch) return;
      if (!nextState.loggedIn && prevSource === "file") {
        await this.sessionStore.clear().catch(() => {});
        this.sessionSource = "anonymous";
      } else if (aiLogin === "changed" && nextState.loggedIn && prevSource === "file") {
        await this.sessionStore
          .save({
            version: 1,
            updatedAt: new Date().toISOString(),
            ...(nextState.uid ? { uid: nextState.uid } : {}),
            ...(nextState.userName ? { userName: nextState.userName } : {}),
            cookies: this.jar.toJSON(),
          })
          .catch(() => {});
      }
    } catch {
      // Never let drift recovery failure mask the original HTTP response or error
    }
  }

  private async executeBootstrapLocked(loadPersisted: boolean): Promise<BootstrapPageState> {
    const epochAtStart = this.sessionEpoch;
    if (loadPersisted) {
      if (this.config.cookieEnv) {
        this.jar.clear();
        this.jar.setFromCookieHeader(this.config.cookieEnv);
        this.sessionSource = "env";
      } else {
        const saved = await this.sessionStore.load();
        if (saved && saved.cookies.length > 0) {
          this.jar.clear();
          this.jar.setCookies(saved.cookies);
          this.sessionSource = "file";
        } else {
          this.sessionSource = "anonymous";
        }
      }
    }

    const cookieHeader = this.jar.getCookieHeader(EEUMCUBE_PAGE_URL);
    const res = await this.fetchImpl(EEUMCUBE_PAGE_URL, {
      method: "GET",
      headers: {
        "User-Agent": this.config.userAgent,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });

    this.absorbResponseCookies(res, EEUMCUBE_PAGE_URL, epochAtStart);
    if (!res.ok) {
      throw classifyHttpError(res.status, null, res.headers, "bootstrap /moai?w=ai");
    }

    const html = await res.text();
    this.pageState = parseBootstrapHtml(html);
    if (!this.pageState.loggedIn && this.sessionSource !== "env") {
      this.sessionSource = "anonymous";
    }
    this.bootstrapped = true;
    return this.pageState;
  }

  private async runSingleFlightBootstrap(loadPersisted: boolean): Promise<BootstrapPageState> {
    if (this.bootstrapFlight) {
      return this.bootstrapFlight;
    }

    const flight = this.withAuthLock(() => this.executeBootstrapLocked(loadPersisted));
    this.bootstrapFlight = flight;
    try {
      return await flight;
    } finally {
      if (this.bootstrapFlight === flight) {
        this.bootstrapFlight = null;
      }
    }
  }

  async ensureBootstrapped(force = false): Promise<BootstrapPageState> {
    if (this.bootstrapped && !force) {
      return this.pageState;
    }
    return this.runSingleFlightBootstrap(!this.bootstrapped);
  }

  private async fetchApi(
    url: string,
    init: RequestInit = {},
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    await this.ensureBootstrapped();
    const epoch = this.sessionEpoch;
    const signal = init.signal ?? AbortSignal.timeout(this.config.requestTimeoutMs);
    const res = await this.fetchImpl(url, {
      ...init,
      headers: this.buildOriginHeaders(url, extraHeaders),
      signal,
    });
    this.absorbResponseCookies(res, url, epoch);
    await this.checkSessionDrift(res, epoch);
    return res;
  }

  private async parseJsonSafe(res: Response): Promise<unknown> {
    const text = await res.text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  private async requestWrapped<T>(
    url: string,
    context: string,
    init: RequestInit = {},
  ): Promise<T> {
    const res = await this.fetchApi(url, init);
    const body = await this.parseJsonSafe(res);
    if (!res.ok) {
      throw classifyHttpError(res.status, body, res.headers, context);
    }
    if (typeof body !== "object" || body === null) {
      throw new EeumCubeApiError(res.status, "aurora_error", `${context}: empty envelope`);
    }
    const obj = body as {
      success?: unknown;
      data?: unknown;
      code?: unknown;
      error?: unknown;
      limit?: unknown;
    };
    if (obj.success === false || obj.data === undefined) {
      const code = normalizeErrorCode(obj.code) ?? normalizeErrorCode(obj.error) ?? "aurora_error";
      const limit =
        typeof obj.limit === "number" && Number.isFinite(obj.limit) ? obj.limit : undefined;
      throw new EeumCubeApiError(res.status, code, `${context}: envelope failure (${code})`, {
        ...(limit !== undefined ? { limit } : {}),
      });
    }
    return obj.data as T;
  }

  private async requestVoidMutation(
    url: string,
    context: string,
    init: RequestInit = {},
  ): Promise<void> {
    const res = await this.fetchApi(url, init);
    const body = await this.parseJsonSafe(res);
    if (!res.ok) {
      throw classifyHttpError(res.status, body, res.headers, context);
    }
    if (body !== null && typeof body === "object") {
      const obj = body as { success?: unknown; code?: unknown; error?: unknown };
      if (obj.success === false) {
        const code =
          normalizeErrorCode(obj.code) ?? normalizeErrorCode(obj.error) ?? "aurora_error";
        throw new EeumCubeApiError(res.status, code, `${context}: mutation rejected (${code})`);
      }
    }
  }

  private async requestRawJson<T>(
    url: string,
    context: string,
    init: RequestInit = {},
  ): Promise<T> {
    const res = await this.fetchApi(url, init);
    const body = await this.parseJsonSafe(res);
    if (!res.ok) {
      throw classifyHttpError(res.status, body, res.headers, context);
    }
    return body as T;
  }

  // -------------------- Auth & Session --------------------

  async getAuthStatus(refresh = false): Promise<AuthStatusResult> {
    await this.ensureBootstrapped(refresh);
    return {
      loggedIn: this.pageState.loggedIn,
      mode: this.pageState.loggedIn ? "logged_in" : "anonymous",
      uid: this.pageState.uid,
      userName: this.pageState.userName,
      sessionSource: this.sessionSource,
      sessionPath: this.sessionStore.path,
      loginFlow: this.browserLoginManager.getStatus(),
      needTermsAgree: this.pageState.needTermsAgree,
      ...(this.authHint ? { authHint: this.authHint } : {}),
    };
  }

  async importCookies(input: {
    cookieHeader?: string;
    cookies?: StoredCookie[];
    persist?: boolean;
    transferAnonThreads?: boolean;
  }): Promise<AuthStatusResult & { transferredThreads?: number }> {
    const state = await this.withAuthLock(async () => {
      const prevAnonSid = !this.pageState.loggedIn
        ? this.jar.getCookie("__Host-ai_sid")
        : undefined;
      this.sessionEpoch += 1;
      this.jar.clear();
      if (input.cookieHeader?.trim()) {
        this.jar.setFromCookieHeader(input.cookieHeader);
      }
      if (input.cookies && input.cookies.length > 0) {
        this.jar.setCookies(input.cookies);
      }
      if (prevAnonSid && !this.jar.getCookie("__Host-ai_sid")) {
        this.jar.setCookie(prevAnonSid);
      }

      const nextState = await this.executeBootstrapLocked(false);
      if (input.persist !== false && nextState.loggedIn) {
        await this.sessionStore.save({
          version: 1,
          updatedAt: new Date().toISOString(),
          ...(nextState.uid ? { uid: nextState.uid } : {}),
          ...(nextState.userName ? { userName: nextState.userName } : {}),
          cookies: this.jar.toJSON(),
        });
        this.sessionSource = "file";
      }
      return nextState;
    });

    let transferredThreads: number | undefined;
    if (state.loggedIn && input.transferAnonThreads) {
      const tr = await this.transferAnonThreads().catch(() => null);
      if (tr && tr.kind === "done") transferredThreads = tr.transferredCount;
    }

    const status = await this.getAuthStatus(false);
    return {
      ...status,
      ...(transferredThreads !== undefined ? { transferredThreads } : {}),
    };
  }

  async startBrowserLogin(
    options: {
      wait?: boolean;
      timeoutSeconds?: number;
      browserPath?: string;
      transferAnonThreads?: boolean;
      onProgress?: (elapsedSec: number, totalSec: number, message: string) => Promise<void> | void;
      signal?: AbortSignal;
    } = {},
  ): Promise<BrowserLoginStatus> {
    await this.ensureBootstrapped().catch(() => {});
    const shouldTransfer = options.transferAnonThreads !== false;
    const anonSidCookie =
      shouldTransfer && !this.pageState.loggedIn ? this.jar.getCookie("__Host-ai_sid") : undefined;

    return this.browserLoginManager.start({
      wait: options.wait ?? true,
      timeoutSeconds: options.timeoutSeconds ?? 180,
      ...((options.browserPath ?? this.config.browserPath)
        ? { browserPath: options.browserPath ?? this.config.browserPath }
        : {}),
      ...(anonSidCookie ? { anonSidCookie } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      onComplete: async (result) => {
        const state = await this.withAuthLock(async () => {
          this.sessionEpoch += 1;
          this.jar.clear();
          this.jar.setCookies(result.cookies);
          if (anonSidCookie && !this.jar.getCookie("__Host-ai_sid")) {
            this.jar.setCookie(anonSidCookie);
          }

          const nextState = await this.executeBootstrapLocked(false);
          if (!nextState.loggedIn) {
            this.sessionSource = "anonymous";
            throw new Error(
              "Browser login reached EeumCube, but server bootstrap did not verify a logged-in session.",
            );
          }
          await this.sessionStore.save({
            version: 1,
            updatedAt: new Date().toISOString(),
            ...(nextState.uid ? { uid: nextState.uid } : {}),
            ...(nextState.userName ? { userName: nextState.userName } : {}),
            cookies: this.jar.toJSON(),
          });
          this.sessionSource = "file";
          return nextState;
        });

        let transferredThreads: number | undefined;
        if (shouldTransfer && state.loggedIn) {
          const tr = await this.transferAnonThreads().catch(() => null);
          if (tr && tr.kind === "done") transferredThreads = tr.transferredCount;
        }

        return {
          uid: state.uid || result.uid,
          userName: state.userName || result.userName,
          ...(transferredThreads !== undefined ? { transferredThreads } : {}),
        };
      },
    });
  }

  async cancelBrowserLogin(): Promise<BrowserLoginStatus> {
    return this.browserLoginManager.cancel();
  }

  async logout(): Promise<AuthStatusResult> {
    await this.browserLoginManager.cancel().catch(() => {});
    await this.withAuthLock(async () => {
      if (this.bootstrapped && this.pageState.loggedIn) {
        const logoutUrl = this.pageState.logoutUrl.startsWith("http")
          ? this.pageState.logoutUrl
          : `${EEUMCUBE_ORIGIN}${this.pageState.logoutUrl}`;
        await this.fetchImpl(logoutUrl, {
          method: "GET",
          headers: this.buildOriginHeaders(logoutUrl, { Accept: "text/html,*/*;q=0.8" }),
          redirect: "manual",
          signal: AbortSignal.timeout(this.config.requestTimeoutMs),
        }).catch(() => {});
      }

      this.sessionEpoch += 1;
      await this.sessionStore.clear();
      this.jar.clear();
      this.sessionSource = "anonymous";
      this.bootstrapped = false;
      await this.executeBootstrapLocked(false);
    });
    return this.getAuthStatus(false);
  }

  async getTerms(): Promise<TermsStatus> {
    const raw = await this.requestRawJson<{
      agreed?: boolean;
      agreed_at?: string;
      need_agree?: boolean;
      data?: { agreed?: boolean; agreed_at?: string; need_agree?: boolean };
    }>(buildApiUrl("/users/me/terms"), "terms status");
    const target = raw?.data ?? raw ?? {};
    const needAgree = target.need_agree === true;
    return {
      agreed: target.agreed ?? !needAgree,
      ...(typeof target.agreed_at === "string" ? { agreedAt: target.agreed_at } : {}),
      needAgree,
    };
  }

  async agreeTerms(): Promise<TermsStatus> {
    await this.requestVoidMutation(buildApiUrl("/users/me/terms/agree"), "terms agree", {
      method: "POST",
      body: "{}",
    });
    this.pageState = { ...this.pageState, needTermsAgree: false };
    return this.getTerms();
  }

  async transferAnonThreads(): Promise<
    { kind: "done"; transferredCount: number } | { kind: "running" } | { kind: "none" }
  > {
    try {
      const data = await this.requestWrapped<{ transferred_count?: number }>(
        buildApiUrl("/threads/transfer"),
        "threads transfer",
        { method: "POST", body: "{}" },
      );
      return {
        kind: "done",
        transferredCount: typeof data.transferred_count === "number" ? data.transferred_count : 0,
      };
    } catch (err) {
      if (err instanceof EeumCubeApiError) {
        if (err.status === 409) return { kind: "running" };
        if (err.code === "no_anon_session") return { kind: "none" };
      }
      throw err;
    }
  }

  // -------------------- Chat / Turn Streaming --------------------

  private async resolveNextTurnNumber(threadId: string): Promise<number> {
    try {
      const data = await this.requestWrapped<{ items?: RawThreadItem[] }>(
        buildApiUrl(`/threads/${encodeURIComponent(threadId)}/items`, {
          stream_format: "aurora",
          limit: 20,
        }),
        "resolve turn sequence",
      );
      const items = data.items ?? [];
      let maxSeq = 0;
      let userCount = 0;
      for (const item of items) {
        if (typeof item.turn_seq === "number" && item.turn_seq > maxSeq) {
          maxSeq = item.turn_seq;
        }
        if (item.type === "user_message" && !item.read_only) {
          userCount += 1;
        }
      }
      return Math.max(maxSeq, userCount, 1) + 1;
    } catch {
      return 2;
    }
  }

  private async runStream(
    initialBody: Record<string, unknown>,
    initialThreadId: string | undefined,
    includeRawComponents: boolean,
    hooks: StreamHooks = {},
  ): Promise<AskResult> {
    if (hooks.signal?.aborted) {
      throw hooks.signal.reason instanceof Error
        ? hooks.signal.reason
        : new DOMException("Aborted", "AbortError");
    }

    await this.ensureBootstrapped();

    if (hooks.signal?.aborted) {
      throw hooks.signal.reason instanceof Error
        ? hooks.signal.reason
        : new DOMException("Aborted", "AbortError");
    }

    const overallController = new AbortController();
    const overallTimer = setTimeout(() => {
      overallController.abort(new Error("EeumCube stream exceeded overall timeout"));
    }, this.config.streamOverallTimeoutMs);

    let threadId = initialThreadId ?? "";
    let itemId: string | undefined;
    let queryHash: string | undefined;
    let fallbackOutputText = "";
    let snapshotState = INITIAL_SNAPSHOT_STATE;
    const auroraReducer = createAuroraReducer();
    let lastActivityKey = "";

    const onExternalAbort = () => {
      overallController.abort(hooks.signal?.reason ?? new Error("Cancelled by caller"));
      if (threadId) {
        void this.cancelThread(threadId).catch(() => {});
      }
    };
    hooks.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const openInitial = () =>
      this.fetchApi(
        buildApiUrl("/stream"),
        {
          method: "POST",
          body: JSON.stringify(initialBody),
          signal: overallController.signal,
        },
        { Accept: "text/event-stream" },
      );

    const openResume = (targetThreadId: string, afterSeq: number) =>
      this.fetchApi(
        buildApiUrl(`/threads/${encodeURIComponent(targetThreadId)}/stream`, {
          after_seq: afterSeq,
          stream_format: "aurora",
          delivery: "delta",
        }),
        { method: "GET", signal: overallController.signal },
        { Accept: "text/event-stream" },
      );

    const progressPromises: Promise<void>[] = [];
    const maxResumes = 2;
    let resumeAttempts = 0;
    let currentOpener: () => Promise<Response> = openInitial;

    try {
      while (true) {
        const res = await currentOpener();
        if (!res.ok || !res.body) {
          const errBody = await this.parseJsonSafe(res);
          throw classifyHttpError(res.status, errBody, res.headers, "aurora stream");
        }

        const attempt: {
          needsResume: boolean;
          resetCheckpoint: boolean;
          resumeTarget: { threadId: string; afterSeq: number } | null;
          reachedTerminal: boolean;
          fatalStreamError: EeumCubeApiError | null;
        } = {
          needsResume: false,
          resetCheckpoint: false,
          resumeTarget: null,
          reachedTerminal: false,
          fatalStreamError: null,
        };

        let idleTimer: NodeJS.Timeout | undefined;
        const resetIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            overallController.abort(new Error("EeumCube stream idle timeout"));
          }, this.config.streamIdleTimeoutMs);
        };
        resetIdle();

        try {
          await parseSseFrames(
            res.body,
            (frame) => {
              resetIdle();
              let parsed: Record<string, unknown>;
              try {
                parsed = JSON.parse(frame.data) as Record<string, unknown>;
              } catch {
                return true;
              }

              switch (frame.event) {
                case "thread":
                case "followup": {
                  if (typeof parsed.thread_id === "string" && parsed.thread_id) {
                    threadId = parsed.thread_id;
                  }
                  break;
                }

                case "thread.item.added":
                case "thread.item.updated":
                case "thread.item.done":
                case "thread.item.replaced": {
                  const dataObj = (parsed.data as Record<string, unknown> | undefined) ?? parsed;
                  const item =
                    (dataObj.item as RawThreadItem | undefined) ??
                    (parsed as unknown as RawThreadItem);
                  if (item) {
                    if (
                      typeof item.id === "string" &&
                      (item.type === "assistant_message" || item.id.endsWith(":assistant"))
                    ) {
                      itemId = item.id;
                      const txt = extractPlainContent(item.content);
                      if (txt) fallbackOutputText = txt;
                    }
                    if (typeof item.query_hash === "string" && item.query_hash) {
                      queryHash = item.query_hash;
                    }
                  }
                  break;
                }

                case "snapshot": {
                  const applied = applySnapshotDelta(snapshotState, parsed);
                  if (!applied.applied) {
                    attempt.needsResume = true;
                    return false;
                  }
                  if (parsed.aurora && typeof parsed.aurora === "object") {
                    const auroraEnv = parsed.aurora as AuroraEnvelope;
                    const docResult = auroraReducer.apply(auroraEnv);
                    if (
                      docResult === null &&
                      !auroraEnv.document &&
                      !auroraEnv.reset &&
                      Array.isArray(auroraEnv.patches) &&
                      auroraEnv.patches.length > 0
                    ) {
                      attempt.needsResume = true;
                      attempt.resetCheckpoint = true;
                      return false;
                    }
                  }
                  snapshotState = applied.state;
                  const snap = snapshotState.snapshot;
                  if (snap) {
                    if (typeof snap.thread_id === "string" && snap.thread_id) {
                      threadId = snap.thread_id;
                    }
                    if (typeof snap.item_id === "string" && snap.item_id.endsWith(":assistant")) {
                      itemId = snap.item_id;
                    }
                    if (hooks.onProgress && snap.activity) {
                      const actCode =
                        typeof snap.activity === "string" ? snap.activity : snap.activity.code;
                      const actCount =
                        typeof snap.activity === "object" ? snap.activity.count : undefined;
                      const key = `${actCode ?? ""}:${actCount ?? ""}`;
                      if (actCode && key !== lastActivityKey) {
                        lastActivityKey = key;
                        const message = formatActivityMessage(actCode, actCount) ?? actCode;
                        const p = Promise.resolve(
                          hooks.onProgress({
                            code: actCode,
                            message,
                            ...(actCount !== undefined ? { sourceCount: actCount } : {}),
                            ...(snapshotState.seq !== null ? { seq: snapshotState.seq } : {}),
                          }),
                        ).catch(() => {});
                        progressPromises.push(p);
                      }
                    }
                    if (isTerminalStatus(snap.status)) {
                      attempt.reachedTerminal = true;
                      return false;
                    }
                  }
                  break;
                }

                case "error": {
                  const resume = parsed.resume as
                    | { thread_id?: unknown; after_seq?: unknown }
                    | undefined;
                  if (
                    resume &&
                    typeof resume.thread_id === "string" &&
                    typeof resume.after_seq === "number"
                  ) {
                    attempt.resumeTarget = {
                      threadId: resume.thread_id,
                      afterSeq: resume.after_seq,
                    };
                    attempt.needsResume = true;
                    return false;
                  }
                  const errMsg =
                    typeof parsed.message === "string" ? parsed.message : "Stream interrupted";
                  attempt.fatalStreamError = new EeumCubeApiError(
                    502,
                    normalizeErrorCode(parsed.code) ?? "stream_interrupted",
                    errMsg,
                    { retryable: parsed.retryable !== false },
                  );
                  return false;
                }
              }

              return true;
            },
            { flushTail: true },
          );
        } finally {
          clearTimeout(idleTimer);
        }

        if (attempt.fatalStreamError) throw attempt.fatalStreamError;
        if (attempt.reachedTerminal) break;

        const prematureRunningEof =
          snapshotState.snapshot?.status === "running" && Boolean(threadId);
        if (attempt.needsResume || prematureRunningEof) {
          if (resumeAttempts < maxResumes) {
            resumeAttempts += 1;
            const targetId = attempt.resumeTarget?.threadId ?? threadId;
            const afterSeq = attempt.resetCheckpoint
              ? 0
              : (attempt.resumeTarget?.afterSeq ?? snapshotState.seq ?? 0);
            if (attempt.resetCheckpoint) {
              snapshotState = INITIAL_SNAPSHOT_STATE;
              auroraReducer.apply({ reset: true });
            }
            if (!targetId) {
              throw new EeumCubeApiError(
                502,
                "stream_interrupted",
                "Stream interrupted without thread_id",
              );
            }
            currentOpener = () => openResume(targetId, afterSeq);
            continue;
          }
          throw new EeumCubeApiError(
            502,
            "stream_interrupted",
            `Stream ended before reaching a terminal status after ${resumeAttempts} resume attempt(s)`,
          );
        }

        break;
      }

      await Promise.all(progressPromises);

      const finalSnapshot: SnapshotRecord | null = snapshotState.snapshot;
      if (finalSnapshot?.status === "running") {
        throw new EeumCubeApiError(
          502,
          "stream_interrupted",
          "Stream terminated while turn was still running",
        );
      }
      const status = finalSnapshot?.status ?? (fallbackOutputText ? "completed" : "failed");
      const doc = auroraReducer.current();
      const rendered = renderAuroraDocument(doc, fallbackOutputText);
      const disclaimer = extractDisclaimer(finalSnapshot?.disclaimer);
      const failureReason = finalSnapshot?.result?.failure_reason?.trim();
      const cancelled = status === "cancelled" || finalSnapshot?.result?.outcome === "cancelled";

      return {
        threadId,
        ...(itemId ? { itemId } : {}),
        ...(queryHash ? { queryHash } : {}),
        ...(typeof finalSnapshot?.turn_seq === "number" ? { turnSeq: finalSnapshot.turn_seq } : {}),
        status,
        markdown: rendered.markdown,
        sources: rendered.sources,
        followups: rendered.followups,
        ...(disclaimer ? { disclaimer } : {}),
        ...(status === "blocked" && failureReason ? { blockedReason: failureReason } : {}),
        stopped: cancelled,
        ...(cancelled && finalSnapshot?.result?.cancellation_reason
          ? { stopReason: finalSnapshot.result.cancellation_reason }
          : {}),
        ...(includeRawComponents && doc ? { rawComponents: doc.components } : {}),
        ...(this.authHint ? { authHint: this.authHint } : {}),
      };
    } finally {
      clearTimeout(overallTimer);
      hooks.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async ask(params: AskParams, hooks: StreamHooks = {}): Promise<AskResult> {
    const query = params.query.trim();
    if (!query && (!params.fileIds || params.fileIds.length === 0)) {
      throw new EeumCubeApiError(422, "validation", "query or fileIds is required", {
        retryable: false,
      });
    }

    const threadId = params.threadId?.trim() || undefined;
    const turn = params.turn ?? (threadId ? await this.resolveNextTurnNumber(threadId) : 1);

    const payload: Record<string, unknown> = {
      ...(query ? { q: query } : {}),
      turn,
      delivery: "delta",
      keep_running: true,
      client_message_id: params.clientMessageId ?? randomUUID(),
      ...(threadId ? { thread_id: threadId } : {}),
      ...(params.optimizationMode ? { optimization_mode: params.optimizationMode } : {}),
      ...(params.planPreset ? { plan_preset: params.planPreset } : {}),
      ...(params.fileIds && params.fileIds.length > 0 ? { file_ids: params.fileIds } : {}),
    };

    return this.runStream(payload, threadId, params.includeRawComponents ?? false, hooks);
  }

  async regenerate(params: RegenerateParams, hooks: StreamHooks = {}): Promise<AskResult> {
    const threadId = requireNonEmptyId(params.threadId, "threadId");
    const retryTargetItemId = requireNonEmptyId(params.retryTargetItemId, "retryTargetItemId");

    // Paginate newest-to-older pages until retryTargetItemId is located (bounded at 20 pages)
    const collectedPages: RawThreadItem[][] = [];
    let cursor: string | undefined;
    let found = false;
    const maxPages = 20;

    for (let page = 0; page < maxPages; page += 1) {
      const raw = await this.requestWrapped<{
        items?: RawThreadItem[];
        has_more?: boolean;
        next_before?: string | null;
      }>(
        buildApiUrl(`/threads/${encodeURIComponent(threadId)}/items`, {
          stream_format: "aurora",
          limit: 100,
          ...(cursor ? { before: cursor } : {}),
        }),
        "regenerate item lookup",
      );
      const pageItems = raw.items ?? [];
      collectedPages.unshift(pageItems);
      if (pageItems.some((it) => it.id === retryTargetItemId)) {
        found = true;
        break;
      }
      if (!raw.has_more || !raw.next_before) break;
      cursor = raw.next_before;
    }

    const items = collectedPages.flat();
    const targetIdx = items.findIndex((it) => it.id === retryTargetItemId);
    if (!found || targetIdx < 0) {
      throw new EeumCubeApiError(
        404,
        "not_found",
        `Target item "${retryTargetItemId}" was not found in thread "${threadId}"`,
        { retryable: false },
      );
    }

    const targetItem = items[targetIdx]!;
    let pairedUser: RawThreadItem | undefined;
    if (targetItem.user_item_id) {
      pairedUser = items.find((it) => it.id === targetItem.user_item_id);
    }
    if (!pairedUser) {
      pairedUser = items
        .slice(0, targetIdx)
        .reverse()
        .find((it) => it.type === "user_message");
    }

    const prefixSlice = items.slice(0, targetIdx + 1);
    const countedTurns = prefixSlice.filter(
      (it) => it.type === "user_message" && !it.read_only,
    ).length;
    const turn = targetItem.turn_seq ?? pairedUser?.turn_seq ?? Math.max(countedTurns, 1);
    const query = params.query?.trim() || extractPlainContent(pairedUser?.content);
    const inheritedFileIds = (pairedUser?.attachments ?? [])
      .map((a) => a.file_id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);

    // Contract: NEVER set resend: true when retry_target_item_id is used
    const payload: Record<string, unknown> = {
      ...(query ? { q: query } : {}),
      turn,
      thread_id: threadId,
      retry_target_item_id: retryTargetItemId,
      delivery: "delta",
      keep_running: true,
      ...(params.optimizationMode ? { optimization_mode: params.optimizationMode } : {}),
      ...(inheritedFileIds.length > 0 ? { file_ids: inheritedFileIds } : {}),
    };

    return this.runStream(payload, threadId, params.includeRawComponents ?? false, hooks);
  }

  async cancelThread(threadId: string): Promise<void> {
    const id = requireNonEmptyId(threadId, "threadId");
    await this.requestVoidMutation(
      buildApiUrl(`/threads/${encodeURIComponent(id)}/cancel`),
      "thread cancel",
      { method: "POST", body: "{}" },
    );
  }

  async getThreadStatus(threadId: string): Promise<{
    threadId: string;
    status: string | null;
    turnSeq?: number;
    bodyComplete?: boolean;
    itemId?: string;
  }> {
    const id = requireNonEmptyId(threadId, "threadId");
    const data = await this.requestWrapped<SnapshotRecord>(
      buildApiUrl(`/threads/${encodeURIComponent(id)}/events`, {
        after_seq: 0,
        aurora_cursor: 0,
        stream_format: "aurora",
      }),
      "thread events",
    );
    return {
      threadId: id,
      status: typeof data.status === "string" ? data.status : null,
      ...(typeof data.turn_seq === "number" ? { turnSeq: data.turn_seq } : {}),
      ...(typeof data.body_complete === "boolean" ? { bodyComplete: data.body_complete } : {}),
      ...(typeof data.item_id === "string" ? { itemId: data.item_id } : {}),
    };
  }

  // -------------------- Threads --------------------

  async listThreads(
    params: { query?: string; limit?: number; before?: string } = {},
  ): Promise<ThreadListResult> {
    const data = await this.requestWrapped<{
      items?: RawThreadRecord[];
      pinned?: RawThreadRecord[];
      has_more?: boolean;
      next_before?: string | null;
    }>(
      buildApiUrl("/threads", {
        ...(params.query?.trim() ? { q: params.query.trim() } : {}),
        ...(params.limit ? { limit: params.limit } : {}),
        ...(params.before ? { before: params.before } : {}),
      }),
      "threads list",
    );

    const seen = new Set<string>();
    const merged: ThreadSummary[] = [];
    for (const raw of [...(data.pinned ?? []), ...(data.items ?? [])]) {
      if (seen.has(raw.id)) continue;
      seen.add(raw.id);
      merged.push(mapThreadSummary(raw));
    }

    return {
      threads: merged,
      hasMore: Boolean(data.has_more),
      nextCursor: data.has_more && data.next_before ? data.next_before : null,
      ...(this.authHint ? { authHint: this.authHint } : {}),
    };
  }

  async getThread(
    threadId: string,
    options: { limit?: number; before?: string; order?: "asc" | "desc"; markRead?: boolean } = {},
  ): Promise<ThreadDetailResult> {
    const id = requireNonEmptyId(threadId, "threadId");
    const data = await this.requestWrapped<{
      thread?: RawThreadRecord;
      items?: RawThreadItem[];
      has_more?: boolean;
      next_before?: string | null;
    }>(
      buildApiUrl(`/threads/${encodeURIComponent(id)}/items`, {
        stream_format: "aurora",
        limit: options.limit ?? 20,
        ...(options.before ? { before: options.before } : {}),
        ...(options.order ? { order: options.order } : {}),
      }),
      "thread items",
    );

    const messages = (data.items ?? [])
      .map(mapThreadItem)
      .filter((m): m is ThreadMessage => m !== null);

    if (options.markRead) {
      const latestAssistant =
        options.order === "desc"
          ? messages.find((m) => m.role === "assistant")
          : [...messages].reverse().find((m) => m.role === "assistant");
      if (latestAssistant) {
        await this.markThreadRead(id, latestAssistant.id).catch(() => {});
      }
    }

    const thread = data.thread
      ? mapThreadSummary(data.thread)
      : { id, title: "새 대화", pinned: false };
    return {
      thread,
      messages,
      hasMore: Boolean(data.has_more),
      nextCursor: data.has_more && data.next_before ? data.next_before : null,
    };
  }

  async getTitle(threadId: string): Promise<{
    threadId: string;
    title: string;
    revision?: number;
    pending: boolean;
  }> {
    const id = requireNonEmptyId(threadId, "threadId");
    const data = await this.requestWrapped<{
      title?: string;
      title_revision?: number;
      title_pending?: boolean;
    }>(buildApiUrl(`/threads/${encodeURIComponent(id)}/title`), "thread title");

    return {
      threadId: id,
      title: data.title?.trim() ?? "",
      ...(typeof data.title_revision === "number" ? { revision: data.title_revision } : {}),
      pending: data.title_pending === true,
    };
  }

  async renameThread(
    threadId: string,
    title: string,
  ): Promise<{ threadId: string; title: string }> {
    const id = requireNonEmptyId(threadId, "threadId");
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      throw new EeumCubeApiError(422, "validation", "title must be non-empty", {
        retryable: false,
      });
    }
    await this.requestVoidMutation(
      buildApiUrl(`/threads/${encodeURIComponent(id)}/title`),
      "thread rename",
      { method: "POST", body: JSON.stringify({ title: cleanTitle }) },
    );
    return { threadId: id, title: cleanTitle };
  }

  async pinThread(
    threadId: string,
    pinned: boolean,
  ): Promise<{ threadId: string; pinned: boolean }> {
    const id = requireNonEmptyId(threadId, "threadId");
    await this.requestVoidMutation(
      buildApiUrl(`/threads/${encodeURIComponent(id)}/pin`),
      "thread pin",
      { method: "POST", body: JSON.stringify({ pinned }) },
    );
    return { threadId: id, pinned };
  }

  async markThreadRead(threadId: string, itemId: string): Promise<void> {
    const id = requireNonEmptyId(threadId, "threadId");
    await this.requestVoidMutation(
      buildApiUrl(`/threads/${encodeURIComponent(id)}/read`),
      "thread read",
      { method: "POST", body: JSON.stringify({ item_id: itemId }) },
    );
  }

  async deleteThread(threadId: string): Promise<void> {
    const id = requireNonEmptyId(threadId, "threadId");
    await this.requestVoidMutation(
      buildApiUrl(`/threads/${encodeURIComponent(id)}`),
      "thread delete",
      { method: "DELETE" },
    );
  }

  async deleteAllThreads(): Promise<void> {
    await this.requestVoidMutation(buildApiUrl("/threads"), "threads delete all", {
      method: "DELETE",
    });
  }

  async createShare(threadId: string): Promise<ShareRecord> {
    const id = requireNonEmptyId(threadId, "threadId");
    const data = await this.requestWrapped<{ id?: string; url?: string; created_ts_ms?: number }>(
      buildApiUrl(`/threads/${encodeURIComponent(id)}/shares`),
      "thread share create",
      { method: "POST" },
    );
    if (!data.id || !data.url) {
      throw new EeumCubeApiError(502, "aurora_error", "thread share create: missing id or url");
    }
    const createdAt = toIso(data.created_ts_ms);
    return {
      id: data.id,
      url: data.url,
      fullUrl: data.url.startsWith("http") ? data.url : `${EEUMCUBE_ORIGIN}${data.url}`,
      ...(createdAt ? { createdAt } : {}),
    };
  }

  async listShares(threadId: string): Promise<ShareRecord[]> {
    const id = requireNonEmptyId(threadId, "threadId");
    const data = await this.requestWrapped<{
      items?: Array<{ id?: string; url?: string; created_ts_ms?: number }>;
    }>(buildApiUrl(`/threads/${encodeURIComponent(id)}/shares`), "thread share list");

    return (data.items ?? [])
      .filter((s): s is { id: string; url: string; created_ts_ms?: number } =>
        Boolean(s.id && s.url),
      )
      .map((s) => {
        const createdAt = toIso(s.created_ts_ms);
        return {
          id: s.id,
          url: s.url,
          fullUrl: s.url.startsWith("http") ? s.url : `${EEUMCUBE_ORIGIN}${s.url}`,
          ...(createdAt ? { createdAt } : {}),
        };
      });
  }

  async deleteShare(threadId: string, shareId: string): Promise<void> {
    const tid = requireNonEmptyId(threadId, "threadId");
    const sid = requireNonEmptyId(shareId, "shareId");
    await this.requestVoidMutation(
      buildApiUrl(`/threads/${encodeURIComponent(tid)}/shares/${encodeURIComponent(sid)}`),
      "thread share delete",
      { method: "DELETE" },
    );
  }

  async getSharedThread(shareId: string): Promise<{
    thread: ThreadSummary;
    messages: ThreadMessage[];
    createdAt?: string;
  }> {
    const sid = requireNonEmptyId(shareId, "shareId");
    const data = await this.requestWrapped<{
      thread?: RawThreadRecord;
      items?: RawThreadItem[];
      created_ts_ms?: number;
    }>(buildApiUrl(`/shares/${encodeURIComponent(sid)}`), "shared thread");

    if (!data.thread?.id) {
      throw new EeumCubeApiError(404, "not_found", "shared thread not found");
    }
    const createdAt = toIso(data.created_ts_ms);
    return {
      thread: mapThreadSummary(data.thread),
      messages: (data.items ?? []).map(mapThreadItem).filter((m): m is ThreadMessage => m !== null),
      ...(createdAt ? { createdAt } : {}),
    };
  }

  // -------------------- Files / Artifacts --------------------

  async uploadFiles(inputs: readonly UploadFileInput[]): Promise<UploadedFileResult[]> {
    if (inputs.length === 0) {
      throw new EeumCubeApiError(422, "validation", "At least one file is required", {
        retryable: false,
      });
    }
    if (inputs.length > MAX_UPLOAD_FILES) {
      throw new EeumCubeApiError(
        422,
        "validation",
        `Maximum ${MAX_UPLOAD_FILES} files per upload batch (received ${inputs.length})`,
        { retryable: false },
      );
    }

    for (const file of inputs) {
      if (!isAllowedUploadFilename(file.filename)) {
        throw new EeumCubeApiError(
          415,
          "validation",
          `Unsupported file extension for "${file.filename}". Allowed: png, jpg, jpeg, webp, bmp, tif, tiff, pdf, doc, docx, ppt, pptx, xls, xlsx, csv, tsv, hwp, hwpx.`,
          { retryable: false },
        );
      }
      if (file.data.byteLength > MAX_UPLOAD_BYTES) {
        throw new EeumCubeApiError(
          413,
          "validation",
          `File "${file.filename}" exceeds maximum allowed size of 100 MiB`,
          { retryable: false },
        );
      }
    }

    await this.ensureBootstrapped();
    const ticketUrl = this.pageState.aiFile.ticketUrl.startsWith("http")
      ? this.pageState.aiFile.ticketUrl
      : `${EEUMCUBE_ORIGIN}${this.pageState.aiFile.ticketUrl}`;
    const gatewayUrl = this.pageState.aiFile.gatewayUrl;

    const ticketData = await this.requestRawJson<{
      items?: Array<{ file_id?: string; token?: string; gateway_ticket?: string }>;
    }>(ticketUrl, "file upload ticket", {
      method: "POST",
      body: JSON.stringify({ file_count: inputs.length }),
    });

    const tickets = (ticketData?.items ?? []).filter(
      (t): t is { file_id: string; token: string; gateway_ticket: string } =>
        Boolean(t.file_id && t.token && t.gateway_ticket),
    );
    if (tickets.length !== inputs.length) {
      throw new EeumCubeApiError(502, "aurora_error", "file upload ticket response incomplete");
    }

    return Promise.all(
      inputs.map(async (file, idx) => {
        const ticket = tickets[idx]!;
        const contentType = file.mimeType || mimeTypeForFilename(file.filename);
        const formData = new FormData();
        const bytesCopy = new Uint8Array(file.data.byteLength);
        bytesCopy.set(file.data);
        formData.append("file", new Blob([bytesCopy], { type: contentType }), file.filename);

        // External gateway: NEVER send Daum cookies, but send Origin matching JWT origin claim
        const uploadRes = await this.fetchImpl(
          `${gatewayUrl}/${encodeURIComponent(ticket.file_id)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ticket.gateway_ticket}`,
              "X-Artifact-Token": ticket.token,
              Origin: EEUMCUBE_ORIGIN,
              Referer: `${EEUMCUBE_ORIGIN}/`,
              "User-Agent": this.config.userAgent,
            },
            body: formData,
            signal: AbortSignal.timeout(this.config.streamOverallTimeoutMs),
          },
        );
        const body = (await this.parseJsonSafe(uploadRes)) as Record<string, unknown> | null;
        if (!uploadRes.ok) {
          throw classifyHttpError(uploadRes.status, body, uploadRes.headers, "artifact upload");
        }

        const fileId =
          typeof body?.file_id === "string" && body.file_id ? body.file_id : ticket.file_id;
        return {
          fileId,
          ...(typeof body?.version === "number" ? { version: body.version } : {}),
          filename: typeof body?.filename === "string" ? body.filename : file.filename,
          size: typeof body?.size === "number" ? body.size : file.data.byteLength,
          contentType: typeof body?.content_type === "string" ? body.content_type : contentType,
          ...(typeof body?.created_at === "string" ? { createdAt: body.created_at } : {}),
        };
      }),
    );
  }

  async downloadFiles(
    threadId: string,
    fileIds: readonly string[],
  ): Promise<DownloadedFileResult[]> {
    const tid = requireNonEmptyId(threadId, "threadId");
    const uniqueIds = [...new Set(fileIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      throw new EeumCubeApiError(422, "validation", "At least one fileId is required", {
        retryable: false,
      });
    }

    await this.ensureBootstrapped();
    const downloadTicketUrl = this.pageState.aiFile.downloadTicketUrl.startsWith("http")
      ? this.pageState.aiFile.downloadTicketUrl
      : `${EEUMCUBE_ORIGIN}${this.pageState.aiFile.downloadTicketUrl}`;
    const gatewayUrl = this.pageState.aiFile.gatewayUrl;

    const ticketData = await this.requestRawJson<{
      token?: string;
      files?: Array<{ file_id?: string; gateway_ticket?: string }>;
    }>(downloadTicketUrl, "file download ticket", {
      method: "POST",
      body: JSON.stringify({ thread_id: tid, file_ids: uniqueIds }),
    });

    if (!ticketData?.token || !Array.isArray(ticketData.files)) {
      throw new EeumCubeApiError(502, "aurora_error", "file download ticket invalid");
    }

    const ticketByFileId = new Map<string, string>();
    for (const f of ticketData.files) {
      if (f.file_id && f.gateway_ticket) {
        ticketByFileId.set(f.file_id, f.gateway_ticket);
      }
    }

    return Promise.all(
      uniqueIds.map(async (fileId) => {
        const gwTicket = ticketByFileId.get(fileId);
        if (!gwTicket) {
          throw new EeumCubeApiError(
            404,
            "not_found",
            `Download ticket missing for fileId ${fileId}`,
          );
        }

        // External gateway: NEVER send Daum cookies, but send Origin matching JWT origin claim
        const res = await this.fetchImpl(`${gatewayUrl}/${encodeURIComponent(fileId)}`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${gwTicket}`,
            "X-Artifact-Token": ticketData.token!,
            Origin: EEUMCUBE_ORIGIN,
            Referer: `${EEUMCUBE_ORIGIN}/`,
            "User-Agent": this.config.userAgent,
          },
          signal: AbortSignal.timeout(this.config.streamOverallTimeoutMs),
        });

        if (res.status === 410) {
          return {
            fileId,
            data: new Uint8Array(),
            contentType: "application/octet-stream",
            deleted: true,
          };
        }
        if (!res.ok) {
          const errBody = await this.parseJsonSafe(res);
          throw classifyHttpError(res.status, errBody, res.headers, "artifact download");
        }

        const buf = new Uint8Array(await res.arrayBuffer());
        return {
          fileId,
          data: buf,
          contentType: res.headers.get("content-type") || "application/octet-stream",
          deleted: false,
        };
      }),
    );
  }

  async getFileUsage(): Promise<FileUsageResult> {
    const raw = await this.requestRawJson<{
      used_bytes?: number;
      quota_bytes?: number;
      file_count?: number;
      retention_days?: number;
    }>(buildApiUrl("/users/me/file-usage"), "file usage");

    return {
      usedBytes: typeof raw?.used_bytes === "number" ? raw.used_bytes : 0,
      quotaBytes: typeof raw?.quota_bytes === "number" ? raw.quota_bytes : 0,
      fileCount: typeof raw?.file_count === "number" ? raw.file_count : 0,
      retentionDays: typeof raw?.retention_days === "number" ? raw.retention_days : 0,
    };
  }

  // -------------------- Realtime Trends --------------------

  async getTrends(): Promise<TrendsResult> {
    await this.ensureBootstrapped();
    const ticketUrl = this.pageState.aiTrend.ticketUrl.startsWith("http")
      ? this.pageState.aiTrend.ticketUrl
      : `${EEUMCUBE_ORIGIN}${this.pageState.aiTrend.ticketUrl}`;
    const gatewayUrl = this.pageState.aiTrend.gatewayUrl;

    const ticketData = await this.requestRawJson<{ ticket?: string }>(ticketUrl, "trend ticket", {
      method: "POST",
    });
    if (!ticketData?.ticket) {
      throw new EeumCubeApiError(502, "aurora_error", "trend ticket missing");
    }

    // External gateway: NEVER send Daum cookies, but send Origin matching JWT origin claim
    const res = await this.fetchImpl(gatewayUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${ticketData.ticket}`,
        Origin: EEUMCUBE_ORIGIN,
        Referer: `${EEUMCUBE_ORIGIN}/`,
        "User-Agent": this.config.userAgent,
      },
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });
    const body = (await this.parseJsonSafe(res)) as {
      createdAt?: string;
      updatedAt?: string;
      data?: Array<{
        id?: string;
        keyword?: string;
        expandedKeyword?: string;
        rank?: number;
        displayRank?: number;
        category?: string;
        score?: number;
        status?: string;
      }>;
    } | null;

    if (!res.ok || !body) {
      throw classifyHttpError(res.status, body, res.headers, "trend keywords");
    }

    const keywords: TrendKeyword[] = (body.data ?? [])
      .filter((k) => typeof k.keyword === "string" && k.keyword.trim().length > 0)
      .map((k, idx) => ({
        id: k.id || String(idx + 1),
        rank: typeof k.rank === "number" ? k.rank : idx + 1,
        displayRank: typeof k.displayRank === "number" ? k.displayRank : idx + 1,
        keyword: k.keyword!.trim(),
        ...(k.expandedKeyword ? { expandedKeyword: k.expandedKeyword } : {}),
        ...(k.category ? { category: k.category } : {}),
        ...(typeof k.score === "number" ? { score: k.score } : {}),
        ...(k.status ? { status: k.status } : {}),
      }));

    return {
      ...(body.createdAt ? { createdAt: body.createdAt } : {}),
      ...(body.updatedAt ? { updatedAt: body.updatedAt } : {}),
      keywords,
    };
  }
}
