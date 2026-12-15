import { describe, expect, test } from "bun:test";
import { CookieJar, resolveCookieInput } from "../../src/auth/cookie-jar.ts";

describe("CookieJar", () => {
  test("parses Set-Cookie headers with domain, host-only __Host- prefix, path, Secure, and Max-Age", () => {
    const jar = new CookieJar();
    jar.setFromSetCookieHeaders(
      [
        "__Host-ai_sid=sid123; Path=/; Secure; HttpOnly; SameSite=Lax",
        "_ksk=ksk456; Domain=.daum.net; Path=/; Max-Age=3600",
        "only_moai=abc; Path=/ai/moai; Secure",
        "expired_one=old; Domain=.daum.net; Path=/; Max-Age=0",
      ],
      "https://eeumcube.daum.net/moai?w=ai",
    );

    const headerForApi = jar.getCookieHeader("https://eeumcube.daum.net/ai/moai/threads");
    expect(headerForApi).toContain("__Host-ai_sid=sid123");
    expect(headerForApi).toContain("_ksk=ksk456");
    expect(headerForApi).toContain("only_moai=abc");
    expect(headerForApi).not.toContain("expired_one");

    // Host-only cookie must NOT leak to sibling subdomain
    const headerForOtherSub = jar.getCookieHeader("https://gateway.daum.net/realtime-trend");
    expect(headerForOtherSub).toContain("_ksk=ksk456");
    expect(headerForOtherSub).not.toContain("__Host-ai_sid");
    expect(headerForOtherSub).not.toContain("only_moai");

    // Suffix spoofing domain must NOT match .daum.net
    const headerForSpoof = jar.getCookieHeader("https://evil-daum.net/ai/moai/threads");
    expect(headerForSpoof).toBe("");

    // Secure cookies must NOT be sent over plain HTTP
    const headerForHttp = jar.getCookieHeader("http://eeumcube.daum.net/ai/moai/threads");
    expect(headerForHttp).not.toContain("__Host-ai_sid");
    expect(headerForHttp).toContain("_ksk=ksk456");
  });

  test("imports raw Cookie header string and overwrites duplicate cookie names cleanly", () => {
    const jar = new CookieJar();
    jar.setFromCookieHeader("HM_CU=first; _ksk=abc; __Host-ai_sid=s1");
    jar.setFromCookieHeader("HM_CU=second");

    expect(jar.getCookie("HM_CU")?.value).toBe("second");
    expect(jar.getCookie("__Host-ai_sid")?.hostOnly).toBe(true);
    expect(jar.getCookie("__Host-ai_sid")?.domain).toBe("eeumcube.daum.net");
    expect(jar.getCookie("_ksk")?.domain).toBe(".daum.net");
  });

  test("evicts cookies past expiresAtMs", () => {
    const jar = new CookieJar([
      {
        name: "short",
        value: "v1",
        domain: ".daum.net",
        path: "/",
        hostOnly: false,
        secure: true,
        httpOnly: true,
        expiresAtMs: 1_000,
      },
    ]);
    expect(jar.getCookieHeader("https://eeumcube.daum.net/", 500)).toBe("short=v1");
    expect(jar.getCookieHeader("https://eeumcube.daum.net/", 1_500)).toBe("");
  });

  test("rejects cross-domain and TLD Set-Cookie Domain attributes and normalizes leading dots to prevent duplicates (#5)", () => {
    const jar = new CookieJar();
    jar.setFromSetCookieHeaders(
      [
        "evil=1; Domain=evil.com; Path=/",
        "tld=1; Domain=net; Path=/",
        "legit=1; Domain=daum.net; Path=/",
      ],
      "https://eeumcube.daum.net/moai?w=ai",
    );

    expect(jar.getCookie("evil", "https://evil.com/")).toBeUndefined();
    expect(jar.getCookie("tld", "https://eeumcube.daum.net/")).toBeUndefined();
    expect(jar.getCookie("legit", "https://eeumcube.daum.net/")?.value).toBe("1");

    // Importing non-hostOnly cookie without leading dot and updating via Set-Cookie with leading dot must NOT duplicate
    jar.setCookie({
      name: "PROF",
      value: "old",
      domain: "daum.net",
      path: "/",
      hostOnly: false,
      secure: true,
      httpOnly: true,
    });
    jar.setFromSetCookieHeaders(
      ["PROF=new; Domain=.daum.net; Path=/; Secure; HttpOnly"],
      "https://eeumcube.daum.net/moai?w=ai",
    );
    const hdr = jar.getCookieHeader("https://eeumcube.daum.net/ai/moai/threads");
    expect(hdr.match(/PROF=/g)?.length).toBe(1);
    expect(hdr).toContain("PROF=new");
  });

  test("resolves --cookie - from stdin and rejects empty stdin payload", async () => {
    let called = false;
    const direct = await resolveCookieInput("PROF=abc", async () => {
      called = true;
      return "";
    });
    expect(direct).toBe("PROF=abc");
    expect(called).toBe(false);

    const fromStdin = await resolveCookieInput("-", async () => "  PROF=abc; HTS=xyz\r\n");
    expect(fromStdin).toBe("PROF=abc; HTS=xyz");

    await expect(resolveCookieInput("-", async () => "   \n")).rejects.toThrow(/empty/i);
  });
});
