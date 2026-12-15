import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface RuntimeConfig {
  sessionPath: string;
  cookieEnv?: string;
  browserPath?: string;
  allowedDir?: string;
  requestTimeoutMs: number;
  streamIdleTimeoutMs: number;
  streamOverallTimeoutMs: number;
  userAgent: string;
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function defaultSessionPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.EEUMCUBE_SESSION_PATH?.trim();
  if (explicit) return resolve(explicit);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const baseDir = xdg ? resolve(xdg) : join(homedir(), ".config");
  return join(baseDir, "eeumcube-mcp", "session.json");
}

export function resolveConfig(
  overrides: Partial<RuntimeConfig> = {},
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const cookieEnv = overrides.cookieEnv ?? env.EEUMCUBE_COOKIE?.trim() ?? undefined;
  const browserPath = overrides.browserPath ?? env.EEUMCUBE_BROWSER_PATH?.trim() ?? undefined;
  const rawAllowedDir = overrides.allowedDir ?? env.EEUMCUBE_ALLOWED_DIR?.trim() ?? undefined;

  return {
    sessionPath: overrides.sessionPath ? resolve(overrides.sessionPath) : defaultSessionPath(env),
    ...(cookieEnv ? { cookieEnv } : {}),
    ...(browserPath ? { browserPath } : {}),
    ...(rawAllowedDir ? { allowedDir: resolve(rawAllowedDir) } : {}),
    requestTimeoutMs: overrides.requestTimeoutMs ?? 30_000,
    streamIdleTimeoutMs: overrides.streamIdleTimeoutMs ?? 45_000,
    streamOverallTimeoutMs: overrides.streamOverallTimeoutMs ?? 300_000,
    userAgent: overrides.userAgent ?? DEFAULT_USER_AGENT,
  };
}
