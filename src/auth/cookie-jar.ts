import { EEUMCUBE_ORIGIN } from "../protocol/constants.ts";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  hostOnly: boolean;
  secure: boolean;
  httpOnly: boolean;
  expiresAtMs?: number;
}

function normalizePath(rawPath: string | undefined): string {
  if (!rawPath?.startsWith("/")) return "/";
  return rawPath;
}

function domainMatches(hostname: string, cookie: StoredCookie): boolean {
  const host = hostname.toLowerCase();
  const domain = cookie.domain.toLowerCase();
  if (cookie.hostOnly) {
    return host === domain;
  }
  const bare = domain.startsWith(".") ? domain.slice(1) : domain;
  return host === bare || host.endsWith(`.${bare}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (cookiePath === "/") return true;
  if (requestPath === cookiePath) return true;
  if (requestPath.startsWith(cookiePath)) {
    return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
  }
  return false;
}

function normalizeCookieDomain(rawDomain: string, hostOnly: boolean): string {
  const lowered = rawDomain.trim().toLowerCase();
  const bare = lowered.replace(/^\.+/, "");
  return hostOnly ? bare : `.${bare}`;
}

function isValidSetCookieDomain(requestHostname: string, attrDomain: string): boolean {
  const host = requestHostname.trim().toLowerCase();
  const bare = attrDomain.trim().toLowerCase().replace(/^\.+/, "");
  if (!bare || bare.endsWith(".")) return false;
  if (host === bare) return true;
  // Reject bare single-label TLDs like "net" or "com" for subdomain scoping
  if (!bare.includes(".")) return false;
  return host.endsWith(`.${bare}`);
}

function cookieKey(c: Pick<StoredCookie, "name" | "domain" | "path" | "hostOnly">): string {
  return `${c.name}\0${normalizeCookieDomain(c.domain, c.hostOnly)}\0${c.path}`;
}

export function parseSetCookieHeader(
  headerValue: string,
  requestUrl: string,
  nowMs = Date.now(),
): StoredCookie | null {
  const segments = headerValue
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const first = segments[0];
  if (!first) return null;

  const eqIdx = first.indexOf("=");
  if (eqIdx <= 0) return null;

  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();
  if (!name) return null;

  const parsedUrl = new URL(requestUrl);
  let domain = parsedUrl.hostname.toLowerCase();
  let hostOnly = true;
  let path = "/";
  let secure = false;
  let httpOnly = false;
  let expiresAtMs: number | undefined;

  for (const attr of segments.slice(1)) {
    const idx = attr.indexOf("=");
    const attrName = (idx >= 0 ? attr.slice(0, idx) : attr).trim().toLowerCase();
    const attrValue = idx >= 0 ? attr.slice(idx + 1).trim() : "";

    if (attrName === "domain" && attrValue) {
      if (!isValidSetCookieDomain(parsedUrl.hostname, attrValue)) {
        return null;
      }
      domain = normalizeCookieDomain(attrValue, false);
      hostOnly = false;
    } else if (attrName === "path" && attrValue) {
      path = normalizePath(attrValue);
    } else if (attrName === "secure") {
      secure = true;
    } else if (attrName === "httponly") {
      httpOnly = true;
    } else if (attrName === "max-age") {
      const sec = Number(attrValue);
      if (Number.isFinite(sec)) {
        expiresAtMs = sec <= 0 ? nowMs - 1 : nowMs + sec * 1000;
      }
    } else if (attrName === "expires" && expiresAtMs === undefined && attrValue) {
      const parsedDate = Date.parse(attrValue);
      if (Number.isFinite(parsedDate)) {
        expiresAtMs = parsedDate;
      }
    }
  }

  // RFC 6265bis __Host- prefix enforces host-only, secure, path=/
  if (name.startsWith("__Host-")) {
    domain = parsedUrl.hostname.toLowerCase();
    hostOnly = true;
    path = "/";
    secure = true;
  }

  return {
    name,
    value,
    domain,
    path,
    hostOnly,
    secure,
    httpOnly,
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
  };
}

export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();

  constructor(initial: readonly StoredCookie[] = []) {
    for (const cookie of initial) {
      const normalized: StoredCookie = {
        ...cookie,
        domain: normalizeCookieDomain(cookie.domain, cookie.hostOnly),
      };
      this.cookies.set(cookieKey(normalized), normalized);
    }
  }

  setCookie(cookie: StoredCookie, nowMs = Date.now()): void {
    const normalized: StoredCookie = {
      ...cookie,
      domain: normalizeCookieDomain(cookie.domain, cookie.hostOnly),
    };
    const key = cookieKey(normalized);
    if (normalized.expiresAtMs !== undefined && normalized.expiresAtMs <= nowMs) {
      this.cookies.delete(key);
      return;
    }
    this.cookies.set(key, normalized);
  }

  setCookies(cookies: readonly StoredCookie[], nowMs = Date.now()): void {
    for (const cookie of cookies) {
      this.setCookie(cookie, nowMs);
    }
  }

  setFromSetCookieHeaders(
    headers: readonly string[],
    requestUrl: string,
    nowMs = Date.now(),
  ): void {
    for (const raw of headers) {
      const parsed = parseSetCookieHeader(raw, requestUrl, nowMs);
      if (parsed) {
        this.setCookie(parsed, nowMs);
      }
    }
  }

  setFromCookieHeader(header: string, defaultDomain = ".daum.net"): void {
    const hostHostname = new URL(EEUMCUBE_ORIGIN).hostname;
    for (const part of header.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (!name) continue;
      const isHostPrefixed = name.startsWith("__Host-");
      this.setCookie({
        name,
        value,
        domain: isHostPrefixed ? hostHostname : defaultDomain,
        path: "/",
        hostOnly: isHostPrefixed,
        secure: isHostPrefixed,
        httpOnly: isHostPrefixed,
      });
    }
  }

  getCookieHeader(requestUrl: string, nowMs = Date.now()): string {
    const parsedUrl = new URL(requestUrl);
    const isHttps = parsedUrl.protocol === "https:";
    const matched: StoredCookie[] = [];

    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= nowMs) {
        this.cookies.delete(key);
        continue;
      }
      if (cookie.secure && !isHttps) continue;
      if (!domainMatches(parsedUrl.hostname, cookie)) continue;
      if (!pathMatches(parsedUrl.pathname || "/", cookie.path)) continue;
      matched.push(cookie);
    }

    // Prefer longer paths first (RFC 6265)
    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  getCookie(name: string, requestUrl = EEUMCUBE_ORIGIN): StoredCookie | undefined {
    const parsedUrl = new URL(requestUrl);
    const nowMs = Date.now();
    for (const cookie of this.cookies.values()) {
      if (cookie.name !== name) continue;
      if (cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= nowMs) continue;
      if (domainMatches(parsedUrl.hostname, cookie)) return { ...cookie };
    }
    return undefined;
  }

  toJSON(nowMs = Date.now()): StoredCookie[] {
    const out: StoredCookie[] = [];
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= nowMs) {
        this.cookies.delete(key);
        continue;
      }
      out.push({ ...cookie });
    }
    return out;
  }

  clear(): void {
    this.cookies.clear();
  }

  get size(): number {
    return this.cookies.size;
  }
}

export async function resolveCookieInput(
  rawValue: string,
  readStdin: () => Promise<string>,
): Promise<string> {
  if (rawValue !== "-") {
    return rawValue;
  }
  const value = (await readStdin()).trim();
  if (!value) {
    throw new Error("Cookie header read from stdin is empty.");
  }
  return value;
}
