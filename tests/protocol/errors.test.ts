import { describe, expect, test } from "bun:test";
import { defaultSessionPath, resolveConfig } from "../../src/config.ts";
import {
  ALLOWED_DOC_EXTENSIONS,
  ALLOWED_IMAGE_EXTENSIONS,
  AURORA_PROFILE,
  buildApiUrl,
  EEUMCUBE_ORIGIN,
  isAllowedUploadFilename,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
} from "../../src/protocol/constants.ts";
import {
  classifyHttpError,
  EeumCubeApiError,
  parseRetryAfter,
  remediationForError,
} from "../../src/protocol/errors.ts";

describe("protocol constants", () => {
  test("builds AURORA_CHAT API URLs with encoded params and skips undefined/empty", () => {
    const url = buildApiUrl("/threads", {
      limit: 20,
      q: "안녕",
      before: undefined,
      empty: "",
    });
    expect(url).toBe(
      `${EEUMCUBE_ORIGIN}/ai/moai/threads?profile=${AURORA_PROFILE}&limit=20&q=%EC%95%88%EB%85%95`,
    );
  });

  test("validates allowed upload extensions case-insensitively and rejects unsupported types", () => {
    expect(MAX_UPLOAD_FILES).toBe(5);
    expect(MAX_UPLOAD_BYTES).toBe(100 * 1024 * 1024);
    expect(ALLOWED_IMAGE_EXTENSIONS).toContain("png");
    expect(ALLOWED_DOC_EXTENSIONS).toContain("hwpx");

    expect(isAllowedUploadFilename("photo.png")).toBe(true);
    expect(isAllowedUploadFilename("REPORT.PDF")).toBe(true);
    expect(isAllowedUploadFilename("문서.hwpx")).toBe(true);
    expect(isAllowedUploadFilename("table.csv")).toBe(true);

    expect(isAllowedUploadFilename("notes.txt")).toBe(false);
    expect(isAllowedUploadFilename("payload.exe")).toBe(false);
    expect(isAllowedUploadFilename("noextension")).toBe(false);
    expect(isAllowedUploadFilename(".hidden")).toBe(false);
  });
});

describe("protocol error classification", () => {
  test("normalizes service capacity aliases to host_at_capacity", () => {
    const err1 = classifyHttpError(503, { code: "service_at_capacity", retry_after_sec: 12 });
    expect(err1).toBeInstanceOf(EeumCubeApiError);
    expect(err1.code).toBe("host_at_capacity");
    expect(err1.retryAfterSec).toBe(12);
    expect(err1.retryable).toBe(true);

    const err2 = classifyHttpError(429, { error: "service_rate_limited" });
    expect(err2.code).toBe("host_at_capacity");
  });

  test("maps 429 unknown string code to host_at_capacity and empty 429 to rate_limited", () => {
    const e1 = classifyHttpError(429, { code: "custom_bucket_full" });
    expect(e1.code).toBe("host_at_capacity");

    const e2 = classifyHttpError(429, null, new Headers({ "Retry-After": "45" }));
    expect(e2.code).toBe("rate_limited");
    expect(e2.retryAfterSec).toBe(45);
  });

  test("maps 403 unknown to guard_forbidden, 404 to non-retryable not_found, and 422 to validation", () => {
    expect(classifyHttpError(403, {}).code).toBe("guard_forbidden");
    const err404 = classifyHttpError(404, {});
    expect(err404.code).toBe("not_found");
    expect(err404.retryable).toBe(false);
    expect(err404.remediation).toContain("eeumcube_list_threads");
    expect(classifyHttpError(422, {}).code).toBe("validation");
    expect(classifyHttpError(500, null).code).toBe("http");
  });

  test("preserves captcha_url and limit fields", () => {
    const err = classifyHttpError(403, {
      code: "captcha_required",
      captcha_url: "https://eeumcube.daum.net/captcha/123",
      limit: 10,
    });
    expect(err.code).toBe("captcha_required");
    expect(err.captchaUrl).toBe("https://eeumcube.daum.net/captcha/123");
    expect(err.limit).toBe(10);
    expect(remediationForError(err.code, { captchaUrl: err.captchaUrl })).toContain(
      "https://eeumcube.daum.net/captcha/123",
    );
  });

  test("parses Retry-After header only for non-negative finite numbers", () => {
    expect(parseRetryAfter(new Headers({ "Retry-After": "30" }))).toBe(30);
    expect(parseRetryAfter(new Headers({ "Retry-After": "0" }))).toBe(0);
    expect(parseRetryAfter(new Headers({ "Retry-After": "-5" }))).toBeUndefined();
    expect(parseRetryAfter(new Headers({ "Retry-After": "invalid" }))).toBeUndefined();
  });

  test("provides actionable remediation for login_required and anon_quota_exceeded", () => {
    expect(remediationForError("login_required")).toContain("eeumcube_auth_login");
    expect(remediationForError("anon_quota_exceeded")).toContain("eeumcube_auth_login");
  });
});

describe("runtime config", () => {
  test("resolves default session path under XDG_CONFIG_HOME or ~/.config", () => {
    expect(defaultSessionPath({ XDG_CONFIG_HOME: "/tmp/xdg-test" })).toBe(
      "/tmp/xdg-test/eeumcube-mcp/session.json",
    );
    const cfg = resolveConfig({ requestTimeoutMs: 15_000 });
    expect(cfg.requestTimeoutMs).toBe(15_000);
    expect(cfg.streamIdleTimeoutMs).toBeGreaterThan(0);
    expect(cfg.sessionPath.endsWith("session.json")).toBe(true);
  });
});
