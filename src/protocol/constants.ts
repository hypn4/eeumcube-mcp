/**
 * Verified Daum EeumCube (`AURORA_CHAT`) protocol constants.
 * Measured against https://eeumcube.daum.net/moai?w=ai (aio-ai.js v1.0.3) on 2026-12-16.
 */

export const EEUMCUBE_ORIGIN = "https://eeumcube.daum.net";
export const EEUMCUBE_PAGE_URL = `${EEUMCUBE_ORIGIN}/moai?w=ai`;
export const EEUMCUBE_API_PREFIX = "/ai/moai";
export const AURORA_PROFILE = "AURORA_CHAT";

export const DAUM_LOGIN_OAUTH_URL =
  "https://logins.daum.net/accounts/oauth/login.do?url=https%3A%2F%2Feeumcube.daum.net%2Fmoai%3Fw%3Dai&keepLogin=false";

export const EEUMCUBE_LOGOUT_PATH =
  "/ai/moai/logout?url=https%3A%2F%2Feeumcube.daum.net%2Fmoai%3Fw%3Dai";

export const DEFAULT_TREND_TICKET_PATH = "/ai/moai/trend/ticket";
export const DEFAULT_TREND_GATEWAY_URL = "https://gateway.daum.net/realtime-trend/web-v1/keywords";

export const DEFAULT_FILE_TICKET_PATH = "/ai/moai/file/ticket";
export const DEFAULT_FILE_DOWNLOAD_TICKET_PATH = "/ai/moai/file/download-ticket";
export const DEFAULT_FILE_GATEWAY_URL =
  "https://gateway.daum.net/media/moai-artifacts/v1/artifacts/v1";

export const OPTIMIZATION_MODES = ["auto", "speed", "balanced", "quality"] as const;
export type OptimizationMode = (typeof OPTIMIZATION_MODES)[number];

/** Verified from frontend bundle constants Cp = 5, PT = 100 * 1024 * 1024. */
export const MAX_UPLOAD_FILES = 5;
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_INLINE_DOWNLOAD_BYTES = 10 * 1024 * 1024;

export const ALLOWED_IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "bmp",
  "tif",
  "tiff",
] as const;

export const ALLOWED_DOC_EXTENSIONS = [
  "pdf",
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "csv",
  "tsv",
  "hwp",
  "hwpx",
] as const;

export const ALLOWED_UPLOAD_EXTENSIONS = [
  ...ALLOWED_IMAGE_EXTENSIONS,
  ...ALLOWED_DOC_EXTENSIONS,
] as const;

const ALLOWED_EXTENSION_TABLE: Readonly<Record<string, true>> = Object.fromEntries(
  ALLOWED_UPLOAD_EXTENSIONS.map((ext) => [ext, true] as const),
);

export const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  hwp: "application/x-hwp",
  hwpx: "application/hwp+zip",
};

export const KNOWN_ERROR_CODES: Readonly<Record<string, true>> = {
  captcha_required: true,
  forbidden: true,
  csrf_header: true,
  referer: true,
  tiara_invalid: true,
  login_required: true,
  anon_quota_exceeded: true,
  aurora_error: true,
  thread_running: true,
  file_ids_rejected: true,
  identity_transferred: true,
  rate_limited: true,
  upstream_at_capacity: true,
  thread_quota_exceeded: true,
  pin_limit_exceeded: true,
  too_many_streams: true,
  host_at_capacity: true,
  auth_unavailable: true,
  search_unavailable: true,
  no_anon_session: true,
  maintenance: true,
  service_unavailable: true,
  not_found: true,
};

export const ACTIVITY_LABELS: Readonly<Record<string, string>> = {
  understand: "질문을 이해하는 중입니다",
  understanding: "질문을 이해하는 중입니다",
  analyzing_attachment: "파일을 분석하고 있습니다",
  planning: "필요한 자료를 파악하는 중입니다",
  research: "질문에 맞는 자료를 고르는 중입니다",
  checking: "질문에 맞는 자료를 고르는 중입니다",
  analyzing: "찾은 문서를 확인하는 중입니다",
  verifying: "내용이 정확한지 검토하는 중입니다",
  creating_file: "파일을 만드는 중입니다",
  outlining: "답변 순서를 정리하는 중입니다",
  answer: "답변을 작성하는 중입니다",
  writing: "답변을 작성하는 중입니다",
  finishing: "답변을 마무리하는 중입니다",
  generating_followups: "더 궁금할 만한 질문을 준비하는 중입니다",
};

export function extractFileExtension(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "";
  return base.slice(dotIdx + 1).toLowerCase();
}

export function isAllowedUploadFilename(filename: string): boolean {
  const ext = extractFileExtension(filename);
  return ext.length > 0 && Object.hasOwn(ALLOWED_EXTENSION_TABLE, ext);
}

export function mimeTypeForFilename(filename: string): string {
  const ext = extractFileExtension(filename);
  return EXTENSION_MIME_MAP[ext] ?? "application/octet-stream";
}

export function buildApiUrl(
  path: string,
  params?: Record<string, string | number | boolean | undefined | null>,
): string {
  const qs = new URLSearchParams({ profile: AURORA_PROFILE });
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        qs.set(key, String(value));
      }
    }
  }
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${EEUMCUBE_ORIGIN}${EEUMCUBE_API_PREFIX}${normalizedPath}?${qs.toString()}`;
}

export function formatActivityMessage(
  code: string | undefined,
  count?: number,
): string | undefined {
  if (!code) return undefined;
  if (code === "analyzing" && typeof count === "number") {
    return `문서 ${count}개를 확인하는 중입니다`;
  }
  return ACTIVITY_LABELS[code] ?? code;
}
