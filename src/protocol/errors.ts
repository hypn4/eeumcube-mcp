import { KNOWN_ERROR_CODES } from "./constants.ts";

export type EeumCubeErrorCode =
  | "captcha_required"
  | "forbidden"
  | "guard_forbidden"
  | "csrf_header"
  | "referer"
  | "tiara_invalid"
  | "login_required"
  | "anon_quota_exceeded"
  | "aurora_error"
  | "thread_running"
  | "file_ids_rejected"
  | "identity_transferred"
  | "rate_limited"
  | "upstream_at_capacity"
  | "thread_quota_exceeded"
  | "pin_limit_exceeded"
  | "too_many_streams"
  | "host_at_capacity"
  | "auth_unavailable"
  | "search_unavailable"
  | "no_anon_session"
  | "maintenance"
  | "service_unavailable"
  | "not_found"
  | "validation"
  | "stream_interrupted"
  | "session_drifted"
  | "http";

export type AiLoginHeader = "same" | "changed" | "none";

export interface EeumCubeErrorMetadata {
  captchaUrl?: string;
  retryAfterSec?: number;
  limit?: number;
  loginHeader?: AiLoginHeader;
  retryable?: boolean;
  requestId?: string;
}

const ERROR_CODE_ALIASES: Readonly<Record<string, EeumCubeErrorCode>> = {
  service_at_capacity: "host_at_capacity",
  service_rate_limited: "host_at_capacity",
};

const RETRYABLE_CODES: Readonly<Partial<Record<EeumCubeErrorCode, true>>> = {
  aurora_error: true,
  http: true,
  service_unavailable: true,
  rate_limited: true,
  host_at_capacity: true,
  upstream_at_capacity: true,
  stream_interrupted: true,
};

export class EeumCubeApiError extends Error {
  readonly status: number;
  readonly code: EeumCubeErrorCode;
  readonly captchaUrl: string | undefined;
  readonly retryAfterSec: number | undefined;
  readonly limit: number | undefined;
  readonly loginHeader: AiLoginHeader | undefined;
  readonly retryable: boolean;
  readonly requestId: string | undefined;

  constructor(
    status: number,
    code: EeumCubeErrorCode,
    message: string,
    meta: EeumCubeErrorMetadata = {},
  ) {
    super(message);
    this.name = "EeumCubeApiError";
    this.status = status;
    this.code = code;
    this.captchaUrl = meta.captchaUrl;
    this.retryAfterSec = meta.retryAfterSec;
    this.limit = meta.limit;
    this.loginHeader = meta.loginHeader;
    this.retryable = meta.retryable ?? Boolean(RETRYABLE_CODES[code]);
    this.requestId = meta.requestId;
  }

  get remediation(): string {
    return remediationForError(this.code, {
      ...(this.captchaUrl ? { captchaUrl: this.captchaUrl } : {}),
      ...(this.retryAfterSec !== undefined ? { retryAfterSec: this.retryAfterSec } : {}),
    });
  }
}

export function normalizeErrorCode(raw: unknown): EeumCubeErrorCode | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const lowered = raw.toLowerCase();
  const mapped = ERROR_CODE_ALIASES[lowered] ?? lowered;
  return Object.hasOwn(KNOWN_ERROR_CODES, mapped) ? (mapped as EeumCubeErrorCode) : undefined;
}

export function parseRetryAfter(headers?: Headers): number | undefined {
  const raw = headers?.get("retry-after");
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function parseAiLoginHeader(headers?: Headers): AiLoginHeader | undefined {
  const raw = headers?.get("x-ai-login")?.toLowerCase();
  if (raw === "same" || raw === "changed" || raw === "none") return raw;
  return undefined;
}

export function classifyHttpError(
  status: number,
  body: unknown,
  headers?: Headers,
  context = "eeumcube request",
): EeumCubeApiError {
  const obj =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const knownCode = normalizeErrorCode(obj?.code) ?? normalizeErrorCode(obj?.error);
  const rawCode = typeof obj?.code === "string" && obj.code !== "" ? obj.code : undefined;

  let code: EeumCubeErrorCode;
  if (status === 429 && !knownCode && rawCode) {
    code = "host_at_capacity";
  } else if (knownCode) {
    code = knownCode;
  } else if (status === 403) {
    code = "guard_forbidden";
  } else if (status === 404) {
    code = "not_found";
  } else if (status === 429) {
    code = "rate_limited";
  } else if (status === 422) {
    code = "validation";
  } else {
    code = "http";
  }

  const rawRetryAfter = obj?.retry_after_sec;
  const retryAfterSec =
    typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter)
      ? rawRetryAfter
      : parseRetryAfter(headers);
  const rawLimit = obj?.limit;
  const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) ? rawLimit : undefined;
  const captchaUrl =
    code === "captcha_required" && typeof obj?.captcha_url === "string" && obj.captcha_url !== ""
      ? obj.captcha_url
      : undefined;
  const loginHeader = parseAiLoginHeader(headers);
  const requestId = headers?.get("x-request-id") ?? undefined;
  const detail =
    typeof obj?.message === "string" && obj.message.trim() !== "" ? `: ${obj.message.trim()}` : "";

  return new EeumCubeApiError(status, code, `${context}: HTTP ${status} (${code})${detail}`, {
    ...(captchaUrl ? { captchaUrl } : {}),
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(loginHeader ? { loginHeader } : {}),
    ...(requestId ? { requestId } : {}),
  });
}

export function remediationForError(
  code: EeumCubeErrorCode,
  extra: { captchaUrl?: string | undefined; retryAfterSec?: number | undefined } = {},
): string {
  switch (code) {
    case "login_required":
    case "anon_quota_exceeded":
    case "session_drifted":
      return "Run eeumcube_auth_login (or CLI `eeumcube-mcp login`) to sign in with Kakao/Daum, or import cookies via eeumcube_auth_import_cookies.";
    case "captcha_required":
      return extra.captchaUrl
        ? `Human CAPTCHA verification required at ${extra.captchaUrl}. Complete it in a browser, then refresh cookies via eeumcube_auth_login.`
        : "Human CAPTCHA verification required. Open https://eeumcube.daum.net/moai?w=ai in a browser to clear the challenge.";
    case "rate_limited":
    case "host_at_capacity":
    case "upstream_at_capacity":
      return extra.retryAfterSec !== undefined
        ? `Service is rate-limited or at capacity. Retry after ${extra.retryAfterSec}s.`
        : "Service is rate-limited or at capacity. Wait briefly and retry.";
    case "thread_running":
      return "A turn is already running in this thread. Wait for completion or call eeumcube_cancel_turn.";
    case "file_ids_rejected":
      return "One or more attached fileIds were rejected or expired. Re-upload via eeumcube_upload_file.";
    case "csrf_header":
    case "referer":
    case "tiara_invalid":
      return "Session/anti-CSRF cookies or headers were rejected. Re-bootstrap or re-login via eeumcube_auth_login.";
    case "maintenance":
    case "service_unavailable":
      return "EeumCube is temporarily unavailable or under maintenance. Retry later.";
    case "pin_limit_exceeded":
      return "Maximum pinned threads reached. Unpin an existing thread before pinning another.";
    case "thread_quota_exceeded":
      return "Thread quota reached. Delete older threads via eeumcube_delete_thread.";
    case "not_found":
      return "Requested resource was not found. Verify the threadId, shareId, or fileId via eeumcube_list_threads.";
    default:
      return "Inspect the error code and retry or check session health with eeumcube_auth_status.";
  }
}
