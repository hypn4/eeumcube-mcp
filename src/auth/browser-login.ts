import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DAUM_LOGIN_OAUTH_URL, EEUMCUBE_ORIGIN } from "../protocol/constants.ts";
import type { StoredCookie } from "./cookie-jar.ts";

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
}

export interface BrowserLoginStatus {
  state: "idle" | "pending" | "completed" | "failed" | "cancelled";
  startedAt?: string;
  message?: string;
  uid?: string;
  userName?: string;
  transferredThreads?: number;
  error?: string;
}

export interface BrowserLoginResult {
  cookies: StoredCookie[];
  uid: string;
  userName: string;
}

export interface BrowserLoginSessionDriver {
  setCookie(cookie: StoredCookie): Promise<void>;
  navigate(url: string): Promise<void>;
  checkLoginState(): Promise<{ loggedIn: boolean; uid: string; userName: string }>;
  getAllCookies(): Promise<CdpCookie[]>;
  close(): Promise<void>;
}

export type BrowserDriverFactory = (browserPath: string) => Promise<BrowserLoginSessionDriver>;

export interface StartBrowserLoginOptions {
  timeoutSeconds: number;
  wait: boolean;
  browserPath?: string;
  anonSidCookie?: StoredCookie;
  onProgress?: (elapsedSec: number, totalSec: number, message: string) => Promise<void> | void;
  onComplete: (
    result: BrowserLoginResult,
  ) => Promise<{ uid: string; userName: string; transferredThreads?: number }>;
  signal?: AbortSignal;
}

const BROWSER_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Arc.app/Contents/MacOS/Arc",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/brave-browser",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
  ],
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  ],
};

export function discoverSystemBrowser(
  explicitPath?: string,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
): string | null {
  if (explicitPath?.trim()) {
    return exists(explicitPath.trim()) ? explicitPath.trim() : null;
  }
  const candidates = BROWSER_CANDIDATES[platform] ?? BROWSER_CANDIDATES.linux ?? [];
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function filterDaumSessionCookies(cdpCookies: readonly CdpCookie[]): StoredCookie[] {
  const result: StoredCookie[] = [];
  for (const c of cdpCookies) {
    const dom = c.domain.toLowerCase();
    const isDaumDomain = dom === "daum.net" || dom === ".daum.net" || dom.endsWith(".daum.net");
    if (!isDaumDomain) continue;

    const hostOnly = !dom.startsWith(".");
    const expiresAtMs =
      typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0
        ? Math.round(c.expires * 1000)
        : undefined;

    result.push({
      name: c.name,
      value: c.value,
      domain: dom,
      path: c.path || "/",
      hostOnly,
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    });
  }
  return result;
}

class MinimalCdpSocket {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(raw) as { id?: number; result?: unknown; error?: { message?: string } };
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || "CDP command failed"));
      } else {
        entry.resolve(msg.result);
      }
    });
    ws.addEventListener("close", () => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  static connect(wsUrl: string): Promise<MinimalCdpSocket> {
    const { promise, resolve, reject } = Promise.withResolvers<MinimalCdpSocket>();
    const ws = new WebSocket(wsUrl);
    const onOpen = () => {
      ws.removeEventListener("error", onError);
      resolve(new MinimalCdpSocket(ws));
    };
    const onError = () => {
      ws.removeEventListener("open", onOpen);
      reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`));
    };
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
    return promise;
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 5_000,
  ): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    if (this.ws.readyState !== WebSocket.OPEN) {
      reject(new Error(`CDP socket is not open when sending ${method}`));
      return promise;
    }
    const id = this.nextId++;
    const timer = setTimeout(() => {
      if (this.pending.delete(id)) {
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    this.pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v as T);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    this.ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
    return promise;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
  }
}

async function waitForDevToolsPort(
  profileDir: string,
  child: ChildProcess,
  timeoutMs = 15_000,
): Promise<number> {
  let stderrPort: number | null = null;
  let exited = false;

  const onStderr = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(text);
    if (m?.[1]) stderrPort = Number(m[1]);
  };
  const onExit = () => {
    exited = true;
  };

  child.stderr?.on("data", onStderr);
  child.once("exit", onExit);

  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (stderrPort !== null) return stderrPort;
      if (exited) {
        throw new Error("Browser exited before exposing DevTools debugging port.");
      }
      try {
        const content = await readFile(join(profileDir, "DevToolsActivePort"), "utf8");
        const firstLine = content.split(/\r?\n/)[0]?.trim();
        const port = Number(firstLine);
        if (Number.isInteger(port) && port > 0) return port;
      } catch {
        // file not written yet
      }
      await delay(100);
    }
    throw new Error("Timed out waiting for system browser DevTools debugging port.");
  } finally {
    child.stderr?.off("data", onStderr);
    child.stderr?.resume();
    child.off("exit", onExit);
  }
}

async function findPageWsUrl(port: number, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = (await res.json()) as Array<{
          type?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (pageTarget?.webSocketDebuggerUrl) return pageTarget.webSocketDebuggerUrl;
      }
    } catch {
      // retry until ready
    }
    await delay(150);
  }
  throw new Error("Timed out locating browser page target over CDP.");
}

export function buildBrowserLaunchArgs(profileDir: string): string[] {
  return [
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--new-window",
    "about:blank",
  ];
}

async function createSystemCdpDriver(browserPath: string): Promise<BrowserLoginSessionDriver> {
  const profileDir = await mkdtemp(join(tmpdir(), "eeumcube-mcp-login-"));
  const child = spawn(browserPath, buildBrowserLaunchArgs(profileDir), {
    stdio: ["ignore", "ignore", "pipe"],
    detached: false,
  });

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  let socket: MinimalCdpSocket | null = null;
  const cleanup = async () => {
    socket?.close();
    socket = null;
    if (!exited && child.pid) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await delay(300);
      if (!exited) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const port = await waitForDevToolsPort(profileDir, child);
    const wsUrl = await findPageWsUrl(port);
    socket = await MinimalCdpSocket.connect(wsUrl);
    await socket.send("Page.enable");
    await socket.send("Network.enable");
    await socket.send("Runtime.enable");
  } catch (err) {
    await cleanup();
    throw err;
  }

  return {
    async setCookie(cookie: StoredCookie): Promise<void> {
      if (!socket) throw new Error("CDP session closed");
      await socket.send("Network.setCookie", {
        url: `${EEUMCUBE_ORIGIN}/`,
        name: cookie.name,
        value: cookie.value,
        path: cookie.path || "/",
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        ...(!cookie.hostOnly ? { domain: cookie.domain } : {}),
      });
    },

    async navigate(url: string): Promise<void> {
      if (!socket) throw new Error("CDP session closed");
      await socket.send("Page.navigate", { url });
    },

    async checkLoginState(): Promise<{ loggedIn: boolean; uid: string; userName: string }> {
      if (exited || !socket) {
        throw new Error("Login browser window was closed before login completed.");
      }
      const res = await socket.send<{
        result?: {
          value?: { origin?: string; loggedIn?: boolean; uid?: string; userName?: string };
        };
      }>("Runtime.evaluate", {
        expression: `(() => ({
          origin: location.origin,
          loggedIn: Boolean(window.SF && window.SF.iam && window.SF.iam.login),
          uid: String(window.uid || ""),
          userName: String((window.SF && window.SF.iam && window.SF.iam.userName) || "")
        }))()`,
        returnByValue: true,
      });
      const val = res.result?.value;
      const loggedIn = val?.origin === EEUMCUBE_ORIGIN && val?.loggedIn === true;
      return {
        loggedIn,
        uid: val?.uid ?? "",
        userName: val?.userName ?? "",
      };
    },

    async getAllCookies(): Promise<CdpCookie[]> {
      if (!socket) throw new Error("CDP session closed");
      const res = await socket.send<{ cookies?: CdpCookie[] }>("Network.getAllCookies");
      return res.cookies ?? [];
    },

    close: cleanup,
  };
}

export class BrowserLoginManager {
  private readonly driverFactory: BrowserDriverFactory;
  private readonly pollIntervalMs: number;
  private readonly progressIntervalMs: number;

  private status: BrowserLoginStatus = { state: "idle" };
  private activeAbort: AbortController | null = null;
  private activePromise: Promise<BrowserLoginStatus> | null = null;
  private activeDriver: BrowserLoginSessionDriver | null = null;
  private readonly progressListeners = new Set<
    NonNullable<StartBrowserLoginOptions["onProgress"]>
  >();

  constructor(
    options: {
      driverFactory?: BrowserDriverFactory;
      pollIntervalMs?: number;
      progressIntervalMs?: number;
    } = {},
  ) {
    this.driverFactory = options.driverFactory ?? createSystemCdpDriver;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_500;
    this.progressIntervalMs = options.progressIntervalMs ?? 3_000;
  }

  getStatus(): BrowserLoginStatus {
    return { ...this.status };
  }

  private raceWithAbortAndTimeout<T>(
    op: Promise<T>,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(new Error("Login aborted"));
    }
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Login aborted"));
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", onAbort);
        reject(new Error("Login poll step timed out"));
      },
      Math.max(1, timeoutMs),
    );
    signal.addEventListener("abort", onAbort, { once: true });

    op.then(
      (value) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
    return promise;
  }

  async start(options: StartBrowserLoginOptions): Promise<BrowserLoginStatus> {
    if (this.status.state === "pending" && this.activePromise) {
      if (!options.wait) {
        return this.getStatus();
      }
      const listener = options.onProgress;
      if (listener) this.progressListeners.add(listener);
      const joinAbort = () => {
        this.activeAbort?.abort();
      };
      options.signal?.addEventListener("abort", joinAbort, { once: true });
      try {
        return await this.activePromise;
      } finally {
        if (listener) this.progressListeners.delete(listener);
        options.signal?.removeEventListener("abort", joinAbort);
      }
    }

    const browserPath =
      this.driverFactory === createSystemCdpDriver
        ? discoverSystemBrowser(options.browserPath)
        : (options.browserPath ?? "injected-driver");

    if (!browserPath) {
      this.status = {
        state: "failed",
        error:
          "No Chromium-family browser (Chrome, Edge, Brave, Chromium, Arc) was found. Pass EEUMCUBE_BROWSER_PATH or use eeumcube_auth_import_cookies.",
      };
      return this.getStatus();
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;
    const startedAt = new Date().toISOString();
    this.status = {
      state: "pending",
      startedAt,
      message: "Browser opened for Kakao/Daum login. Complete sign-in in the browser window.",
    };

    const onExternalAbort = () => abortController.abort();
    if (options.signal?.aborted) {
      abortController.abort();
    } else {
      options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    }

    if (options.onProgress) {
      this.progressListeners.add(options.onProgress);
    }

    const runLoop = async (): Promise<BrowserLoginStatus> => {
      const startMs = Date.now();
      const timeoutMs = Math.max(1, options.timeoutSeconds) * 1000;
      let lastProgressMs = 0;
      let driver: BrowserLoginSessionDriver | null = null;

      try {
        driver = await this.driverFactory(browserPath);
        this.activeDriver = driver;
        if (abortController.signal.aborted) {
          this.status = { state: "cancelled", startedAt, message: "Login cancelled." };
          return this.getStatus();
        }
        if (options.anonSidCookie) {
          await this.raceWithAbortAndTimeout(
            driver.setCookie(options.anonSidCookie),
            abortController.signal,
            timeoutMs,
          );
        }
        await this.raceWithAbortAndTimeout(
          driver.navigate(DAUM_LOGIN_OAUTH_URL),
          abortController.signal,
          timeoutMs,
        );

        while (Date.now() - startMs < timeoutMs) {
          if (abortController.signal.aborted) {
            this.status = { state: "cancelled", startedAt, message: "Login cancelled." };
            return this.getStatus();
          }

          const remainingMs = timeoutMs - (Date.now() - startMs);
          if (remainingMs <= 0) break;

          const check = await this.raceWithAbortAndTimeout(
            driver.checkLoginState(),
            abortController.signal,
            Math.min(remainingMs, 5_000),
          ).catch((err: unknown) => {
            if (abortController.signal.aborted) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("closed")) throw err;
            return { loggedIn: false, uid: "", userName: "" };
          });

          if (check.loggedIn) {
            const rawCookies = await this.raceWithAbortAndTimeout(
              driver.getAllCookies(),
              abortController.signal,
              Math.max(1_000, timeoutMs - (Date.now() - startMs)),
            );
            const cookies = filterDaumSessionCookies(rawCookies);
            const completed = await options.onComplete({
              cookies,
              uid: check.uid,
              userName: check.userName,
            });
            this.status = {
              state: "completed",
              startedAt,
              uid: completed.uid,
              userName: completed.userName,
              ...(completed.transferredThreads !== undefined
                ? { transferredThreads: completed.transferredThreads }
                : {}),
              message: "Logged in to EeumCube and saved session.",
            };
            return this.getStatus();
          }

          const now = Date.now();
          if (this.progressListeners.size > 0 && now - lastProgressMs >= this.progressIntervalMs) {
            lastProgressMs = now;
            const elapsedSec = Math.floor((now - startMs) / 1000);
            for (const listener of [...this.progressListeners]) {
              await Promise.resolve(
                listener(
                  elapsedSec,
                  options.timeoutSeconds,
                  "Waiting for Kakao/Daum login completion in browser...",
                ),
              ).catch(() => {});
            }
          }

          await delay(this.pollIntervalMs, undefined, { signal: abortController.signal }).catch(
            () => {},
          );
        }

        if (abortController.signal.aborted) {
          this.status = { state: "cancelled", startedAt, message: "Login cancelled." };
          return this.getStatus();
        }

        this.status = {
          state: "failed",
          startedAt,
          error: `Timed out after ${options.timeoutSeconds}s waiting for Kakao/Daum login.`,
        };
        return this.getStatus();
      } catch (err) {
        if (abortController.signal.aborted) {
          this.status = { state: "cancelled", startedAt, message: "Login cancelled." };
        } else {
          this.status = {
            state: "failed",
            startedAt,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        return this.getStatus();
      } finally {
        options.signal?.removeEventListener("abort", onExternalAbort);
        if (options.onProgress) {
          this.progressListeners.delete(options.onProgress);
        }
        if (this.activeDriver === driver) {
          this.activeDriver = null;
        }
        await driver?.close().catch(() => {});
        if (this.activeAbort === abortController) {
          this.activeAbort = null;
          this.activePromise = null;
          this.progressListeners.clear();
        }
      }
    };

    const loopPromise = runLoop();
    this.activePromise = loopPromise;

    if (!options.wait) {
      // Keep running in background; prevent unhandled rejection warnings
      void loopPromise.catch(() => {});
      return this.getStatus();
    }

    return loopPromise;
  }

  async cancel(): Promise<BrowserLoginStatus> {
    if (!this.activeAbort) {
      return this.getStatus();
    }
    this.activeAbort.abort();
    await this.activeDriver?.close().catch(() => {});
    if (this.activePromise) {
      await this.activePromise.catch(() => {});
    }
    return this.getStatus();
  }
}
