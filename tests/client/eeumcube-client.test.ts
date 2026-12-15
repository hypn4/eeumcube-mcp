import { describe, expect, test } from "bun:test";
import { BrowserLoginManager } from "../../src/auth/browser-login.ts";
import { MemorySessionStore } from "../../src/auth/session-store.ts";
import { EeumCubeClient, type FetchLike } from "../../src/client/eeumcube-client.ts";
import { resolveConfig } from "../../src/config.ts";
import { EeumCubeApiError } from "../../src/protocol/errors.ts";

function sseResponse(
  frames: Array<{ event: string; data: unknown }>,
  headers: Record<string, string> = {},
): Response {
  const payload = frames
    .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
    .join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...headers },
  });
}

function bootstrapHtml(loggedIn: boolean, uid = ""): string {
  return `<script>
var uid = "${uid}";
var uuid = "uuid-test";
var login_yn = "${loggedIn ? "Y" : "N"}";
var SF = { phase: "prod", iam: { login: ${loggedIn}, userID: "${loggedIn ? "u1" : ""}", userName: "${loggedIn ? "testuser" : ""}", age_over_14: "Y", adult: true, loginUrl: "https:\\/\\/logins.daum.net\\/accounts\\/loginform.do", logoutUrl: "\\/ai\\/moai\\/logout" } };
var aiTrend = {ticketUrl: "\\/ai\\/moai\\/trend\\/ticket", gatewayUrl: "https:\\/\\/gateway.daum.net\\/realtime-trend\\/web-v1\\/keywords"};
var aiFile = {ticketUrl: "\\/ai\\/moai\\/file\\/ticket", downloadTicketUrl: "\\/ai\\/moai\\/file\\/download-ticket", gatewayUrl: "https:\\/\\/gateway.daum.net\\/media\\/moai-artifacts\\/v1\\/artifacts\\/v1"};
</script>`;
}

describe("EeumCubeClient bootstrap, single-flight mutex, and drift handling", () => {
  test("coalesces concurrent anonymous bootstrap calls into a single GET /moai?w=ai", async () => {
    let bootstrapCount = 0;
    const gate = Promise.withResolvers<void>();
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        bootstrapCount += 1;
        await gate.promise;
        return new Response(bootstrapHtml(false), {
          status: 200,
          headers: {
            "content-type": "text/html",
            "set-cookie": "__Host-ai_sid=anon-1; Path=/; Secure; HttpOnly",
          },
        });
      }
      if (url.includes("/threads?")) {
        return Response.json(
          { success: true, data: { items: [], pinned: [], has_more: false, next_before: null } },
          { headers: { "x-ai-login": "none" } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    const pending = Promise.all([
      client.listThreads(),
      client.listThreads(),
      client.listThreads(),
      client.listThreads(),
      client.listThreads(),
    ]);
    await Promise.resolve();
    gate.resolve();
    await pending;

    expect(bootstrapCount).toBe(1);
    const auth = await client.getAuthStatus();
    expect(auth.loggedIn).toBe(false);
    expect(auth.authHint).toContain("eeumcube_auth_login");
  });

  test("handles concurrent X-AI-Login drift via single-flight re-bootstrap without corrupting state", async () => {
    const store = new MemorySessionStore();
    await store.save({
      version: 1,
      updatedAt: "2026-12-16T00:00:00.000Z",
      uid: "u_test_1",
      userName: "testuser",
      cookies: [
        {
          name: "PROF",
          value: "expired-token",
          domain: ".daum.net",
          path: "/",
          hostOnly: false,
          secure: true,
          httpOnly: true,
        },
      ],
    });

    let bootstrapCalls = 0;
    const driftGate = Promise.withResolvers<void>();
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        bootstrapCalls += 1;
        if (bootstrapCalls === 2) {
          await driftGate.promise;
        }
        // First bootstrap looks logged in; second bootstrap after drift shows logged out
        return new Response(
          bootstrapHtml(bootstrapCalls === 1, bootstrapCalls === 1 ? "u_test_1" : ""),
          {
            status: 200,
            headers: { "content-type": "text/html" },
          },
        );
      }
      if (url.includes("/threads?")) {
        return Response.json(
          { success: true, data: { items: [], pinned: [], has_more: false, next_before: null } },
          { headers: { "x-ai-login": "none" } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({ fetchImpl, sessionStore: store, config: resolveConfig() });
    await client.ensureBootstrapped();
    expect((await client.getAuthStatus()).loggedIn).toBe(true);

    // Concurrent calls all receive X-AI-Login: none while client believed it was logged in
    const concurrent = Promise.all([
      client.listThreads(),
      client.listThreads(),
      client.listThreads(),
    ]);
    await Promise.resolve();
    driftGate.resolve();
    await concurrent;
    expect(bootstrapCalls).toBe(2); // 1 initial + 1 coalesced drift recovery
    expect((await client.getAuthStatus()).loggedIn).toBe(false);
  });
});

describe("EeumCubeClient envelope rules, streaming, resume, cancel, and regenerate", () => {
  test("parses unwrapped JSON endpoints and tolerates empty-body 200 mutations", async () => {
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), { status: 200 });
      }
      if (url.includes("/users/me/terms")) {
        return Response.json({ agreed: true, agreed_at: "2026-12-16", need_agree: false });
      }
      if (url.includes("/users/me/file-usage")) {
        return Response.json({
          used_bytes: 128,
          file_count: 1,
          quota_bytes: 1073741824,
          retention_days: 30,
        });
      }
      if (url.includes("/cancel") && init?.method === "POST") {
        return new Response("", { status: 200 });
      }
      if (url.includes("/threads/t1") && init?.method === "DELETE") {
        return new Response("", { status: 200 });
      }
      throw new Error(`Unexpected: ${init?.method ?? "GET"} ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    const terms = await client.getTerms();
    expect(terms).toEqual({ agreed: true, agreedAt: "2026-12-16", needAgree: false });

    const usage = await client.getFileUsage();
    expect(usage.usedBytes).toBe(128);
    expect(usage.quotaBytes).toBe(1073741824);

    await client.cancelThread("t1");
    await client.deleteThread("t1");
  });

  test("executes ask SSE stream with headers, progress events, and resumes on base_seq gap", async () => {
    const seenHeaders: Record<string, string>[] = [];
    let resumeCalls = 0;

    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), { status: 200 });
      }
      if (url.includes("/ai/moai/stream?")) {
        seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
        return sseResponse([
          { event: "thread", data: { thread_id: "th-1" } },
          {
            event: "snapshot",
            data: {
              seq: 1,
              status: "running",
              activity: { code: "understanding" },
              thread_id: "th-1",
              item_id: "item1:assistant",
              aurora: {
                kind: "checkpoint",
                cursor: 1,
                document: {
                  root: "root",
                  components: [
                    { id: "root", component: "Column", children: ["t1"] },
                    { id: "t1", component: "Text", text: "부분 " },
                  ],
                },
              },
            },
          },
          // Intentional base_seq gap (base_seq: 5 !== 1) triggers resume!
          {
            event: "snapshot",
            data: {
              seq: 6,
              base_seq: 5,
              stream_update: { kind: "delta", removed: [] },
            },
          },
        ]);
      }
      if (url.includes("/threads/th-1/stream?")) {
        resumeCalls += 1;
        expect(url).toContain("after_seq=1");
        return sseResponse([
          {
            event: "snapshot",
            data: {
              seq: 2,
              base_seq: 1,
              status: "completed",
              stream_update: { kind: "delta", removed: ["activity"] },
              aurora: {
                kind: "patches",
                base_cursor: 1,
                cursor: 2,
                patches: [{ op: "append_text", id: "t1", text: "완료" }],
              },
            },
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    const stages: string[] = [];
    const res = await client.ask(
      { query: "테스트", optimizationMode: "speed" },
      {
        onProgress(stage) {
          stages.push(stage.code);
        },
      },
    );

    expect(resumeCalls).toBe(1);
    expect(res.threadId).toBe("th-1");
    expect(res.itemId).toBe("item1:assistant");
    expect(res.status).toBe("completed");
    expect(res.markdown).toBe("부분 완료");
    expect(stages).toContain("understanding");
    expect(seenHeaders[0]?.["x-requested-with"]).toBe("XMLHttpRequest");
    expect(seenHeaders[0]?.["x-ai-expected-user"]).toBe("u_test_1");
    expect(seenHeaders[0]?.referer).toBe("https://eeumcube.daum.net/moai?w=ai");
  });

  test("regenerate fetches paired user turn q/turn_seq/file_ids, sends retry_target_item_id, and never sets resend", async () => {
    let streamBody: Record<string, unknown> | null = null;

    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), { status: 200 });
      }
      if (url.includes("/threads/th-9/items?")) {
        return Response.json({
          success: true,
          data: {
            thread: { id: "th-9", title: "테스트" },
            items: [
              {
                id: "u1:user",
                thread_id: "th-9",
                type: "user_message",
                turn_seq: 1,
                content: [{ type: "input_text", text: "첫 질문" }],
              },
              {
                id: "u1:assistant",
                thread_id: "th-9",
                type: "assistant_message",
                turn_seq: 1,
                user_item_id: "u1:user",
                content: [{ type: "output_text", text: "첫 답변" }],
              },
              {
                id: "u2:user",
                thread_id: "th-9",
                type: "user_message",
                turn_seq: 2,
                content: [{ type: "input_text", text: "두 번째 질문" }],
                attachments: [{ file_id: "file-abc", name: "a.png" }],
              },
              {
                id: "u2:assistant",
                thread_id: "th-9",
                type: "assistant_message",
                turn_seq: 2,
                user_item_id: "u2:user",
                content: [{ type: "output_text", text: "두 번째 답변" }],
              },
            ],
            has_more: false,
            next_before: null,
          },
        });
      }
      if (url.includes("/ai/moai/stream?")) {
        streamBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse([
          {
            event: "thread.item.done",
            data: {
              type: "thread.item.done",
              item: {
                id: "u2:assistant",
                type: "assistant_message",
                content: [{ type: "output_text", text: "재생성 답변" }],
              },
            },
          },
          { event: "snapshot", data: { seq: 1, status: "completed", thread_id: "th-9" } },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    const out = await client.regenerate({
      threadId: "th-9",
      retryTargetItemId: "u2:assistant",
      optimizationMode: "quality",
    });

    expect(out.markdown).toBe("재생성 답변");
    expect(streamBody).not.toBeNull();
    expect(streamBody!.q).toBe("두 번째 질문");
    expect(streamBody!.turn).toBe(2);
    expect(streamBody!.thread_id).toBe("th-9");
    expect(streamBody!.retry_target_item_id).toBe("u2:assistant");
    expect(streamBody!.file_ids).toEqual(["file-abc"]);
    expect(streamBody!.optimization_mode).toBe("quality");
    expect("resend" in streamBody!).toBe(false);
  });

  test("validates upload extension/count/size before hitting server and omits cookies on gateway calls", async () => {
    let gatewayCookieHeader: string | null = "unset";
    let trendCookieHeader: string | null = "unset";

    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), {
          status: 200,
          headers: { "set-cookie": "__Host-ai_sid=secret; Path=/; Secure; HttpOnly" },
        });
      }
      if (url.includes("/ai/moai/file/ticket")) {
        return Response.json({
          items: [{ file_id: "fid-1", token: "tok-1", gateway_ticket: "gw-1" }],
        });
      }
      if (url.startsWith("https://gateway.daum.net/media/moai-artifacts/")) {
        const h = new Headers(init?.headers);
        gatewayCookieHeader = h.get("cookie");
        expect(h.get("authorization")).toBe("Bearer gw-1");
        expect(h.get("x-artifact-token")).toBe("tok-1");
        expect(h.get("origin")).toBe("https://eeumcube.daum.net");
        return Response.json({
          file_id: "fid-1",
          version: 1,
          filename: "img.png",
          size: 4,
          content_type: "image/png",
          created_at: "2026-12-16T00:00:00Z",
        });
      }
      if (url.includes("/ai/moai/trend/ticket")) {
        return Response.json({ ticket: "trend-jwt", expires_in: 60 });
      }
      if (url.startsWith("https://gateway.daum.net/realtime-trend/")) {
        const h = new Headers(init?.headers);
        trendCookieHeader = h.get("cookie");
        expect(h.get("authorization")).toBe("Bearer trend-jwt");
        expect(h.get("origin")).toBe("https://eeumcube.daum.net");
        return Response.json({
          createdAt: "2026-12-16T01:00:00+09:00",
          updatedAt: "2026-12-16T01:00:00+09:00",
          data: [{ id: "1", keyword: "테스트 이슈", rank: 1, displayRank: 1, category: "사회" }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    await expect(
      client.uploadFiles([{ filename: "bad.txt", data: new Uint8Array([1, 2, 3]) }]),
    ).rejects.toBeInstanceOf(EeumCubeApiError);

    const uploaded = await client.uploadFiles([
      { filename: "img.png", data: new Uint8Array([1, 2, 3, 4]) },
    ]);
    expect(uploaded[0]?.fileId).toBe("fid-1");
    expect(gatewayCookieHeader).toBeNull();

    const trends = await client.getTrends();
    expect(trends.keywords[0]?.keyword).toBe("테스트 이슈");
    expect(trendCookieHeader).toBeNull();
  });

  test("serializes logout/importCookies behind in-flight bootstrap and drops stale epoch cookies (#2)", async () => {
    const firstBootstrapGate = Promise.withResolvers<void>();
    let bootstrapCount = 0;

    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        bootstrapCount += 1;
        const n = bootstrapCount;
        const cookieHdr = new Headers(init?.headers).get("cookie") ?? "";
        if (n === 1) {
          await firstBootstrapGate.promise;
          return new Response(bootstrapHtml(false), {
            status: 200,
            headers: { "set-cookie": "__Host-ai_sid=stale-anon; Path=/; Secure; HttpOnly" },
          });
        }
        const hasProf = cookieHdr.includes("PROF=real-login");
        return new Response(bootstrapHtml(hasProf, hasProf ? "u_test_1" : ""), {
          status: 200,
          headers: hasProf
            ? { "set-cookie": "__Host-ai_sid=logged-sid; Path=/; Secure; HttpOnly" }
            : {},
        });
      }
      if (url.includes("/ai/moai/logout")) {
        return new Response("", { status: 302 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    // Start initial anonymous bootstrap (held at gate), then import real login cookies concurrently
    const initBootstrap = client.ensureBootstrapped();
    await Promise.resolve();
    const importPromise = client.importCookies({
      cookieHeader: "PROF=real-login",
      persist: true,
    });
    firstBootstrapGate.resolve();

    await initBootstrap;
    const imported = await importPromise;
    expect(imported.loggedIn).toBe(true);
    expect(imported.uid).toBe("u_test_1");

    // Verify subsequent logout clears state cleanly
    const afterLogout = await client.logout();
    expect(afterLogout.loggedIn).toBe(false);
  });

  test("matches CookieJar against actual request URL path for /ai/moai vs /moai (#9)", async () => {
    let seenThreadsCookie = "";
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(false), {
          status: 200,
          headers: [
            ["set-cookie", "moai_only=yes; Path=/moai"],
            ["set-cookie", "api_scoped=yes; Path=/ai/moai"],
          ],
        });
      }
      if (url.includes("/ai/moai/threads?")) {
        seenThreadsCookie = new Headers(init?.headers).get("cookie") ?? "";
        return Response.json({
          success: true,
          data: { items: [], pinned: [], has_more: false, next_before: null },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });
    await client.listThreads();
    expect(seenThreadsCookie).toContain("api_scoped=yes");
    expect(seenThreadsCookie).not.toContain("moai_only=yes");
  });

  test("rejects pre-aborted ask, resumes on premature SSE EOF and Aurora cursor mismatch, and throws when resumes exhaust (#8)", async () => {
    let streamPosts = 0;
    let resumeGets = 0;

    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), { status: 200 });
      }
      if (url.includes("/ai/moai/stream?")) {
        streamPosts += 1;
        // Premature EOF while still running (no terminal snapshot!)
        return sseResponse([
          { event: "thread", data: { thread_id: "th-eof" } },
          {
            event: "snapshot",
            data: {
              seq: 1,
              status: "running",
              thread_id: "th-eof",
              aurora: { kind: "checkpoint", cursor: 1, document: { root: "root", components: [] } },
            },
          },
        ]);
      }
      if (url.includes("/threads/th-eof/stream?")) {
        resumeGets += 1;
        // Keep returning non-terminal running so resumes exhaust
        return sseResponse([
          {
            event: "snapshot",
            data: {
              seq: resumeGets + 1,
              base_seq: resumeGets,
              status: "running",
              stream_update: { kind: "delta", removed: [] },
            },
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    const preAborted = new AbortController();
    preAborted.abort(new Error("already aborted"));
    await expect(
      client.ask({ query: "should not send" }, { signal: preAborted.signal }),
    ).rejects.toThrow();
    expect(streamPosts).toBe(0);

    await expect(client.ask({ query: "eof test" })).rejects.toMatchObject({
      code: "stream_interrupted",
    });
    expect(resumeGets).toBe(2);
  });

  test("regenerate paginates to locate older target items and throws 404 when target item does not exist (#10)", async () => {
    const captured: { streamBody: Record<string, unknown> | null } = { streamBody: null };
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), { status: 200 });
      }
      if (url.includes("/threads/th-long/items?")) {
        if (!url.includes("before=")) {
          return Response.json({
            success: true,
            data: {
              thread: { id: "th-long", title: "long" },
              items: [
                { id: "u2:user", type: "user_message", turn_seq: 2, content: [{ text: "Q2" }] },
                {
                  id: "u2:assistant",
                  type: "assistant_message",
                  turn_seq: 2,
                  user_item_id: "u2:user",
                  content: [{ text: "A2" }],
                },
              ],
              has_more: true,
              next_before: "cursor-page-2",
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            thread: { id: "th-long", title: "long" },
            items: [
              { id: "u1:user", type: "user_message", turn_seq: 1, content: [{ text: "Q1" }] },
              {
                id: "u1:assistant",
                type: "assistant_message",
                turn_seq: 1,
                user_item_id: "u1:user",
                content: [{ text: "A1" }],
              },
            ],
            has_more: false,
            next_before: null,
          },
        });
      }
      if (url.includes("/ai/moai/stream?")) {
        captured.streamBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse([
          { event: "snapshot", data: { seq: 1, status: "completed", thread_id: "th-long" } },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    await client.regenerate({ threadId: "th-long", retryTargetItemId: "u1:assistant" });
    expect(captured.streamBody?.q).toBe("Q1");
    expect(captured.streamBody?.turn).toBe(1);

    await expect(
      client.regenerate({ threadId: "th-long", retryTargetItemId: "nonexistent:assistant" }),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("resumes from after_seq=0 when Aurora patch base_cursor mismatches without advancing seq first (#1a)", async () => {
    const resumeUrls: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), { status: 200 });
      }
      if (url.includes("/ai/moai/stream?")) {
        return sseResponse([
          { event: "thread", data: { thread_id: "th-cur" } },
          {
            event: "snapshot",
            data: {
              seq: 1,
              status: "running",
              thread_id: "th-cur",
              aurora: {
                kind: "checkpoint",
                cursor: 1,
                document: {
                  root: "root",
                  components: [{ id: "root", component: "Text", text: "A" }],
                },
              },
            },
          },
          {
            // Valid snapshot delta (base_seq=1 -> seq=2), BUT Aurora base_cursor=99 mismatches cursor=1!
            event: "snapshot",
            data: {
              seq: 2,
              base_seq: 1,
              status: "running",
              stream_update: { kind: "delta", removed: [] },
              aurora: {
                kind: "patch",
                base_cursor: 99,
                cursor: 100,
                patches: [{ op: "append_text", id: "root", text: "B" }],
              },
            },
          },
        ]);
      }
      if (url.includes("/threads/th-cur/stream?")) {
        resumeUrls.push(url);
        return sseResponse([
          {
            event: "snapshot",
            data: {
              seq: 3,
              status: "completed",
              thread_id: "th-cur",
              aurora: {
                kind: "checkpoint",
                cursor: 3,
                document: {
                  root: "root",
                  components: [{ id: "root", component: "Text", text: "Recovered" }],
                },
              },
            },
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });
    const res = await client.ask({ query: "cursor gap" });
    expect(res.markdown).toBe("Recovered");
    expect(resumeUrls[0]).toContain("after_seq=0");
  });

  test("getThread with order=desc and markRead=true marks newest (first) assistant message (#3)", async () => {
    let markedItemId = "";
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), { status: 200 });
      }
      if (url.includes("/threads/th-ord/items?")) {
        return Response.json({
          success: true,
          data: {
            thread: { id: "th-ord", title: "desc order" },
            // desc order: newest first!
            items: [
              {
                id: "newest:assistant",
                type: "assistant_message",
                turn_seq: 2,
                content: [{ text: "new" }],
              },
              { id: "newest:user", type: "user_message", turn_seq: 2, content: [{ text: "q2" }] },
              {
                id: "oldest:assistant",
                type: "assistant_message",
                turn_seq: 1,
                content: [{ text: "old" }],
              },
              { id: "oldest:user", type: "user_message", turn_seq: 1, content: [{ text: "q1" }] },
            ],
            has_more: false,
            next_before: null,
          },
        });
      }
      if (url.includes("/threads/th-ord/read?")) {
        const body = JSON.parse(String(init?.body)) as { item_id?: string };
        markedItemId = body.item_id ?? "";
        return new Response("", { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });
    await client.getThread("th-ord", { order: "desc", markRead: true });
    expect(markedItemId).toBe("newest:assistant");
  });

  test("startBrowserLogin fails and does NOT overwrite session.json when bootstrap verifies loggedIn=false (#4)", async () => {
    const store = new MemorySessionStore();
    const mgr = new BrowserLoginManager({
      driverFactory: async () => ({
        async setCookie() {},
        async navigate() {},
        async checkLoginState() {
          return { loggedIn: true, uid: "FAKE", userName: "fake" };
        },
        async getAllCookies() {
          return [];
        },
        async close() {},
      }),
      pollIntervalMs: 5,
    });

    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        // Server still says NOT logged in!
        return new Response(bootstrapHtml(false), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: store,
      browserLoginManager: mgr,
      config: resolveConfig(),
    });

    const result = await client.startBrowserLogin({ wait: true, timeoutSeconds: 5 });
    expect(result.state).toBe("failed");
    expect(await store.load()).toBeNull();
  });

  test("checkSessionDrift clears stale persisted session.json on X-AI-Login: none without masking original API errors (#6)", async () => {
    const store = new MemorySessionStore();
    await store.save({
      version: 1,
      updatedAt: new Date().toISOString(),
      uid: "u_test_1",
      cookies: [
        {
          name: "PROF",
          value: "expired",
          domain: ".daum.net",
          path: "/",
          hostOnly: false,
          secure: true,
          httpOnly: true,
        },
      ],
    });

    let bootstrapCalls = 0;
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        bootstrapCalls += 1;
        // First bootstrap thinks logged in; after drift server confirms logged out
        return new Response(
          bootstrapHtml(bootstrapCalls === 1, bootstrapCalls === 1 ? "u_test_1" : ""),
          {
            status: 200,
          },
        );
      }
      if (url.includes("/ai/moai/threads?")) {
        return new Response(JSON.stringify({ code: "login_required" }), {
          status: 401,
          headers: { "content-type": "application/json", "x-ai-login": "none" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: store,
      config: resolveConfig(),
    });

    await expect(client.listThreads()).rejects.toMatchObject({ code: "login_required" });
    expect(await store.load()).toBeNull();
    const status = await client.getAuthStatus(false);
    expect(status.sessionSource).toBe("anonymous");
  });

  test("propagates 409 thread_running on ask instead of silently returning another turn's stream (#1)", async () => {
    let resumeCalled = false;
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/moai?w=ai")) {
        return new Response(bootstrapHtml(true, "u_test_1"), { status: 200 });
      }
      if (url.includes("/ai/moai/stream?")) {
        return new Response(
          JSON.stringify({ code: "thread_running", message: "already running" }),
          {
            status: 409,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (url.includes("/threads/th-busy/stream?")) {
        resumeCalled = true;
        return sseResponse([{ event: "snapshot", data: { seq: 1, status: "completed" } }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new EeumCubeClient({
      fetchImpl,
      sessionStore: new MemorySessionStore(),
      config: resolveConfig(),
    });

    await expect(
      client.ask({ query: "new prompt", threadId: "th-busy", turn: 2 }),
    ).rejects.toMatchObject({
      status: 409,
      code: "thread_running",
    });
    expect(resumeCalled).toBe(false);
  });
});
