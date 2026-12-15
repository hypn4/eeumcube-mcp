import { describe, expect, test } from "bun:test";
import {
  BrowserLoginManager,
  type BrowserLoginSessionDriver,
  buildBrowserLaunchArgs,
  type CdpCookie,
  discoverSystemBrowser,
  filterDaumSessionCookies,
} from "../../src/auth/browser-login.ts";
import type { StoredCookie } from "../../src/auth/cookie-jar.ts";

describe("discoverSystemBrowser", () => {
  test("prefers explicit browserPath when it exists and discovers macOS/Linux/Windows Chromium binaries", () => {
    const macExists = (p: string) =>
      p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ||
      p === "/custom/browser";

    expect(discoverSystemBrowser("/custom/browser", "darwin", macExists)).toBe("/custom/browser");
    expect(discoverSystemBrowser(undefined, "darwin", macExists)).toBe(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );
    expect(discoverSystemBrowser(undefined, "linux", () => false)).toBeNull();
    expect(
      discoverSystemBrowser(
        undefined,
        "linux",
        (p) => p === "/usr/bin/chromium" || p === "/usr/bin/google-chrome",
      ),
    ).toBe("/usr/bin/google-chrome");
  });

  test("binds CDP remote debugging explicitly to 127.0.0.1 loopback", () => {
    const args = buildBrowserLaunchArgs("/tmp/profile-dir");
    expect(args).toContain("--remote-debugging-address=127.0.0.1");
    expect(args).toContain("--remote-debugging-port=0");
    expect(args).toContain("--user-data-dir=/tmp/profile-dir");
  });
});

describe("filterDaumSessionCookies", () => {
  test("retains .daum.net and eeumcube.daum.net cookies including HttpOnly and drops unrelated trackers", () => {
    const cdpCookies: CdpCookie[] = [
      {
        name: "__Host-ai_sid",
        value: "sid-abc",
        domain: "eeumcube.daum.net",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
      },
      {
        name: "PROF",
        value: "prof-secret",
        domain: ".daum.net",
        path: "/",
        expires: 1_800_000_000,
        httpOnly: true,
        secure: true,
      },
      {
        name: "_ga",
        value: "tracker",
        domain: ".google.com",
        path: "/",
        expires: 1_800_000_000,
        httpOnly: false,
        secure: false,
      },
      {
        name: "spoof",
        value: "bad",
        domain: ".evil-daum.net",
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: false,
      },
    ];

    const filtered = filterDaumSessionCookies(cdpCookies);
    expect(filtered.map((c) => c.name)).toEqual(["__Host-ai_sid", "PROF"]);
    expect(filtered[0]?.hostOnly).toBe(true);
    expect(filtered[0]?.expiresAtMs).toBeUndefined();
    expect(filtered[1]?.hostOnly).toBe(false);
    expect(filtered[1]?.expiresAtMs).toBe(1_800_000_000_000);
  });
});

describe("BrowserLoginManager", () => {
  test("bridges anonymous __Host-ai_sid before navigating, completes wait=true login, and cleans up", async () => {
    const calls: string[] = [];
    let checks = 0;

    const fakeDriverFactory = async (): Promise<BrowserLoginSessionDriver> => ({
      async setCookie(cookie: StoredCookie) {
        calls.push(`setCookie:${cookie.name}=${cookie.value}`);
      },
      async navigate(url: string) {
        calls.push(`navigate:${url}`);
      },
      async checkLoginState() {
        checks += 1;
        return checks >= 2
          ? { loggedIn: true, uid: "u_test_1", userName: "testuser" }
          : { loggedIn: false, uid: "", userName: "" };
      },
      async getAllCookies() {
        return [
          {
            name: "PROF",
            value: "token123",
            domain: ".daum.net",
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: true,
          },
        ];
      },
      async close() {
        calls.push("close");
      },
    });

    const mgr = new BrowserLoginManager({
      driverFactory: fakeDriverFactory,
      pollIntervalMs: 10,
      progressIntervalMs: 10,
    });

    const progressEvents: number[] = [];
    const status = await mgr.start({
      timeoutSeconds: 5,
      wait: true,
      anonSidCookie: {
        name: "__Host-ai_sid",
        value: "anon-sid-1",
        domain: "eeumcube.daum.net",
        path: "/",
        hostOnly: true,
        secure: true,
        httpOnly: true,
      },
      onProgress(elapsed) {
        progressEvents.push(elapsed);
      },
      async onComplete(result) {
        expect(result.uid).toBe("u_test_1");
        expect(result.cookies.map((c) => c.name)).toContain("PROF");
        return { uid: result.uid, userName: result.userName, transferredThreads: 2 };
      },
    });

    expect(status.state).toBe("completed");
    expect(status.uid).toBe("u_test_1");
    expect(status.transferredThreads).toBe(2);
    expect(calls[0]).toBe("setCookie:__Host-ai_sid=anon-sid-1");
    expect(calls[1]).toContain("logins.daum.net/accounts/oauth/login.do");
    expect(calls).toContain("close");
    expect(progressEvents.length).toBeGreaterThanOrEqual(1);
  });

  test("enforces single concurrent login session in wait=false mode and allows cancellation", async () => {
    let closed = false;
    let spawnCount = 0;

    const fakeDriverFactory = async (): Promise<BrowserLoginSessionDriver> => {
      spawnCount += 1;
      return {
        async setCookie() {},
        async navigate() {},
        async checkLoginState() {
          return { loggedIn: false, uid: "", userName: "" };
        },
        async getAllCookies() {
          return [];
        },
        async close() {
          closed = true;
        },
      };
    };

    const mgr = new BrowserLoginManager({
      driverFactory: fakeDriverFactory,
      pollIntervalMs: 25,
    });

    const first = await mgr.start({
      timeoutSeconds: 10,
      wait: false,
      async onComplete() {
        return { uid: "", userName: "" };
      },
    });
    expect(first.state).toBe("pending");
    expect(spawnCount).toBe(1);

    // Second start while pending returns pending without spawning duplicate window
    const second = await mgr.start({
      timeoutSeconds: 10,
      wait: false,
      async onComplete() {
        return { uid: "", userName: "" };
      },
    });
    expect(second.state).toBe("pending");
    expect(spawnCount).toBe(1);

    const cancelled = await mgr.cancel();
    expect(cancelled.state).toBe("cancelled");
    expect(closed).toBe(true);
  });

  test("coalesces concurrent start() during driver launch and closes driver if cancelled mid-launch (#6)", async () => {
    const launchGate = Promise.withResolvers<void>();
    let spawnCount = 0;
    let closeCount = 0;

    const slowDriverFactory = async (): Promise<BrowserLoginSessionDriver> => {
      spawnCount += 1;
      await launchGate.promise;
      return {
        async setCookie() {},
        async navigate() {},
        async checkLoginState() {
          return { loggedIn: false, uid: "", userName: "" };
        },
        async getAllCookies() {
          return [];
        },
        async close() {
          closeCount += 1;
        },
      };
    };

    const mgr = new BrowserLoginManager({
      driverFactory: slowDriverFactory,
      pollIntervalMs: 10,
    });

    const p1 = mgr.start({
      timeoutSeconds: 10,
      wait: false,
      async onComplete() {
        return { uid: "", userName: "" };
      },
    });
    const p2 = mgr.start({
      timeoutSeconds: 10,
      wait: false,
      async onComplete() {
        return { uid: "", userName: "" };
      },
    });

    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1.state).toBe("pending");
    expect(s2.state).toBe("pending");
    expect(spawnCount).toBe(1);

    const cancelPromise = mgr.cancel();
    launchGate.resolve();
    const cancelled = await cancelPromise;
    expect(cancelled.state).toBe("cancelled");
    expect(closeCount).toBe(1);
  });

  test("does not hang on cancel() when checkLoginState() stalls and forwards progress to wait=true joiner (#2)", async () => {
    const checkStarted = Promise.withResolvers<void>();
    const neverResolves = new Promise<{ loggedIn: boolean; uid: string; userName: string }>(
      () => {},
    );
    let closed = false;

    const stallingDriver: BrowserLoginSessionDriver = {
      async setCookie() {},
      async navigate() {},
      async checkLoginState() {
        checkStarted.resolve();
        return neverResolves;
      },
      async getAllCookies() {
        return [];
      },
      async close() {
        closed = true;
      },
    };

    const mgr = new BrowserLoginManager({
      driverFactory: async () => stallingDriver,
      pollIntervalMs: 10,
      progressIntervalMs: 10,
    });

    await mgr.start({
      timeoutSeconds: 10,
      wait: false,
      async onComplete() {
        return { uid: "", userName: "" };
      },
    });
    await checkStarted.promise;

    // cancel() must resolve promptly even while checkLoginState() never settles
    const cancelled = await Promise.race([
      mgr.cancel(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("cancel hung")), 500)),
    ]);
    expect(cancelled.state).toBe("cancelled");
    expect(closed).toBe(true);

    // Second start(wait=true) joining a pending wait=false login receives onProgress ticks
    let polls = 0;
    const mgr2 = new BrowserLoginManager({
      driverFactory: async () => ({
        async setCookie() {},
        async navigate() {},
        async checkLoginState() {
          polls += 1;
          if (polls >= 3) return { loggedIn: true, uid: "U2", userName: "joiner" };
          return { loggedIn: false, uid: "", userName: "" };
        },
        async getAllCookies() {
          return [];
        },
        async close() {},
      }),
      pollIntervalMs: 15,
      progressIntervalMs: 10,
    });

    const pBg = mgr2.start({
      timeoutSeconds: 10,
      wait: false,
      async onComplete(r) {
        return { uid: r.uid, userName: r.userName };
      },
    });
    await pBg;

    const joinerProgress: string[] = [];
    const joined = await mgr2.start({
      timeoutSeconds: 10,
      wait: true,
      onProgress: (_e, _t, msg) => {
        joinerProgress.push(msg);
      },
      async onComplete(r) {
        return { uid: r.uid, userName: r.userName };
      },
    });
    expect(joined.state).toBe("completed");
    expect(joinerProgress.length).toBeGreaterThan(0);
  });
});
