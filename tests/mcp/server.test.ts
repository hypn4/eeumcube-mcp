import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySessionStore } from "../../src/auth/session-store.ts";
import { EeumCubeClient, type FetchLike } from "../../src/client/eeumcube-client.ts";
import { resolveConfig } from "../../src/config.ts";
import { createEeumCubeMcpServer } from "../../src/mcp/server.ts";

let tempDir = "";

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

function createMockFetch(): {
  fetchImpl: FetchLike;
  calls: { deleteAll: number; agreeTerms: number; uploadedCount: number };
} {
  const calls = { deleteAll: 0, agreeTerms: 0, uploadedCount: 0 };

  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (url.includes("/moai?w=ai")) {
      return new Response(
        `<script>
var uid = "";
var uuid = "u-1";
var login_yn = "N";
var SF = { phase: "prod", iam: { login: false, userID: "", userName: "", age_over_14: "A", adult: false, loginUrl: "https:\\/\\/logins.daum.net\\/accounts\\/loginform.do", logoutUrl: "\\/ai\\/moai\\/logout" } };
var aiTrend = {ticketUrl: "\\/ai\\/moai\\/trend\\/ticket", gatewayUrl: "https:\\/\\/gateway.daum.net\\/realtime-trend\\/web-v1\\/keywords"};
var aiFile = {ticketUrl: "\\/ai\\/moai\\/file\\/ticket", downloadTicketUrl: "\\/ai\\/moai\\/file\\/download-ticket", gatewayUrl: "https:\\/\\/gateway.daum.net\\/media\\/moai-artifacts\\/v1\\/artifacts\\/v1"};
</script>`,
        {
          status: 200,
          headers: { "set-cookie": "__Host-ai_sid=anon-mcp; Path=/; Secure; HttpOnly" },
        },
      );
    }

    if (url.includes("/ai/moai/stream?")) {
      const payload = [
        `event: thread\ndata: ${JSON.stringify({ thread_id: "th-mcp-1" })}\n\n`,
        `event: snapshot\ndata: ${JSON.stringify({
          seq: 1,
          status: "running",
          activity: { code: "understanding" },
          thread_id: "th-mcp-1",
          item_id: "m1:assistant",
          aurora: {
            kind: "checkpoint",
            cursor: 1,
            document: {
              root: "root",
              components: [
                { id: "root", component: "Column", children: ["t1"] },
                { id: "t1", component: "Text", text: "MCP 응답입니다." },
              ],
            },
          },
        })}\n\n`,
        `event: snapshot\ndata: ${JSON.stringify({
          seq: 2,
          base_seq: 1,
          status: "completed",
          stream_update: { kind: "delta", removed: ["activity"] },
        })}\n\n`,
      ].join("");

      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(payload));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }

    if (url.includes("/ai/moai/threads?") && method === "DELETE") {
      calls.deleteAll += 1;
      return new Response("", { status: 200 });
    }

    if (url.includes("/ai/moai/threads?")) {
      return Response.json({
        success: true,
        data: {
          items: [{ id: "th-mcp-1", title: "테스트 스레드", pinned: false, status: "completed" }],
          pinned: [],
          has_more: false,
          next_before: null,
        },
      });
    }

    if (url.includes("/threads/th-mcp-1/items?")) {
      return Response.json({
        success: true,
        data: {
          thread: { id: "th-mcp-1", title: "테스트 스레드", pinned: false },
          items: [
            {
              id: "m1:user",
              type: "user_message",
              turn_seq: 1,
              content: [{ type: "input_text", text: "안녕" }],
            },
            {
              id: "m1:assistant",
              type: "assistant_message",
              turn_seq: 1,
              content: [{ type: "output_text", text: "안녕하세요" }],
            },
          ],
          has_more: false,
          next_before: null,
        },
      });
    }

    if (url.includes("/users/me/terms/agree") && method === "POST") {
      calls.agreeTerms += 1;
      return new Response("", { status: 200 });
    }

    if (url.includes("/users/me/terms")) {
      return Response.json({ agreed: calls.agreeTerms > 0, need_agree: calls.agreeTerms === 0 });
    }

    if (url.includes("/ai/moai/trend/ticket")) {
      return Response.json({ ticket: "jwt-trend", expires_in: 60 });
    }

    if (url.startsWith("https://gateway.daum.net/realtime-trend/")) {
      return Response.json({
        updatedAt: "2026-12-16T01:00:00+09:00",
        data: [{ id: "1", rank: 1, displayRank: 1, keyword: "실시간 이슈", category: "IT" }],
      });
    }

    if (url.includes("/ai/moai/file/ticket")) {
      return Response.json({
        items: [{ file_id: "fid-up-1", token: "t-up", gateway_ticket: "gw-up" }],
      });
    }

    if (url.startsWith("https://gateway.daum.net/media/moai-artifacts/") && method === "POST") {
      calls.uploadedCount += 1;
      return Response.json({
        file_id: "fid-up-1",
        version: 1,
        filename: "a.png",
        size: 4,
        content_type: "image/png",
      });
    }

    if (url.includes("/ai/moai/file/download-ticket")) {
      return Response.json({
        token: "t-dl",
        files: [{ file_id: "fid-dl-1", gateway_ticket: "gw-dl" }],
      });
    }

    if (url.startsWith("https://gateway.daum.net/media/moai-artifacts/") && method === "GET") {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }

    throw new Error(`Unexpected mock fetch: ${method} ${url}`);
  };

  return { fetchImpl, calls };
}

async function connectPair(options: { isRemoteHttp?: boolean; allowedDir?: string } = {}) {
  const mock = createMockFetch();
  const config = resolveConfig(options.allowedDir ? { allowedDir: options.allowedDir } : {});
  const client = new EeumCubeClient({
    fetchImpl: mock.fetchImpl,
    sessionStore: new MemorySessionStore(),
    config,
  });
  const server = createEeumCubeMcpServer({
    client,
    config,
    isRemoteHttp: options.isRemoteHttp ?? false,
  });
  const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

  return {
    mcpClient,
    calls: mock.calls,
    async close() {
      await Promise.all([mcpClient.close(), server.close()]);
    },
  };
}

describe("EeumCube MCP server registration and contracts", () => {
  test("registers all 19 tools with outputSchema & annotations, 4 resources, and 2 prompts", async () => {
    const { mcpClient, close } = await connectPair();
    try {
      const tools = await mcpClient.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "eeumcube_ask",
        "eeumcube_auth_import_cookies",
        "eeumcube_auth_login",
        "eeumcube_auth_logout",
        "eeumcube_auth_status",
        "eeumcube_auth_terms",
        "eeumcube_cancel_turn",
        "eeumcube_delete_thread",
        "eeumcube_download_file",
        "eeumcube_file_usage",
        "eeumcube_get_thread",
        "eeumcube_get_trends",
        "eeumcube_list_threads",
        "eeumcube_pin_thread",
        "eeumcube_regenerate",
        "eeumcube_rename_thread",
        "eeumcube_share_thread",
        "eeumcube_thread_status",
        "eeumcube_upload_file",
      ]);

      for (const tool of tools.tools) {
        expect(tool.outputSchema).toBeDefined();
        expect(tool.annotations).toBeDefined();
      }

      const resources = await mcpClient.listResources();
      expect(resources.resources.map((r) => r.uri).sort()).toEqual([
        "eeumcube://auth/status",
        "eeumcube://threads",
        "eeumcube://trends",
      ]);

      const templates = await mcpClient.listResourceTemplates();
      expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toEqual([
        "eeumcube://threads/{threadId}",
      ]);

      const prompts = await mcpClient.listPrompts();
      expect(prompts.prompts.map((p) => p.name).sort()).toEqual([
        "eeumcube_research",
        "eeumcube_trend_briefing",
      ]);

      const trendRes = await mcpClient.readResource({ uri: "eeumcube://trends" });
      expect(
        trendRes.contents[0] && "text" in trendRes.contents[0] ? trendRes.contents[0].text : "",
      ).toContain("실시간 이슈");

      const threadRes = await mcpClient.readResource({ uri: "eeumcube://threads/th-mcp-1" });
      expect(
        threadRes.contents[0] && "text" in threadRes.contents[0] ? threadRes.contents[0].text : "",
      ).toContain("안녕하세요");

      const researchPrompt = await mcpClient.getPrompt({
        name: "eeumcube_research",
        arguments: { topic: "양자컴퓨팅", depth: "quality" },
      });
      expect(researchPrompt.messages.length).toBeGreaterThan(0);
    } finally {
      await close();
    }
  });

  test("executes eeumcube_ask with structuredContent, authHint, and MCP progress notifications", async () => {
    const { mcpClient, close } = await connectPair();
    try {
      const progressMsgs: string[] = [];
      const res = await mcpClient.callTool(
        {
          name: "eeumcube_ask",
          arguments: { query: "테스트", optimizationMode: "speed" },
        },
        undefined,
        {
          onprogress(p) {
            if (p.message) progressMsgs.push(p.message);
          },
        },
      );

      expect(res.isError).not.toBe(true);
      const sc = res.structuredContent as Record<string, unknown>;
      expect(sc.threadId).toBe("th-mcp-1");
      expect(sc.markdown).toBe("MCP 응답입니다.");
      expect(typeof sc.authHint).toBe("string");
      expect(progressMsgs.length).toBeGreaterThanOrEqual(1);
    } finally {
      await close();
    }
  });

  test("enforces destructive deleteAll confirmation and explicit terms agreement guard", async () => {
    const { mcpClient, calls, close } = await connectPair();
    try {
      const blocked = await mcpClient.callTool({
        name: "eeumcube_delete_thread",
        arguments: { deleteAll: true },
      });
      expect(blocked.isError).toBe(true);
      expect(calls.deleteAll).toBe(0);

      const allowed = await mcpClient.callTool({
        name: "eeumcube_delete_thread",
        arguments: { deleteAll: true, confirmDeleteAll: "DELETE_ALL_THREADS" },
      });
      expect(allowed.isError).not.toBe(true);
      expect(calls.deleteAll).toBe(1);

      const checkOnly = await mcpClient.callTool({
        name: "eeumcube_auth_terms",
        arguments: { agree: false },
      });
      expect(checkOnly.isError).not.toBe(true);
      expect(calls.agreeTerms).toBe(0);

      const agreed = await mcpClient.callTool({
        name: "eeumcube_auth_terms",
        arguments: { agree: true },
      });
      expect(agreed.isError).not.toBe(true);
      expect(calls.agreeTerms).toBe(1);
    } finally {
      await close();
    }
  });

  test("enforces remote HTTP filesystem and browser-spawning security guards while permitting base64 and allowedDir", async () => {
    // 1. Remote HTTP WITHOUT allowedDir: browser login & local paths blocked, base64 succeeds
    const remote1 = await connectPair({ isRemoteHttp: true });
    try {
      const browserBlocked = await remote1.mcpClient.callTool({
        name: "eeumcube_auth_login",
        arguments: { action: "start" },
      });
      expect(browserBlocked.isError).toBe(true);

      const localUploadBlocked = await remote1.mcpClient.callTool({
        name: "eeumcube_upload_file",
        arguments: { paths: ["/etc/passwd"] },
      });
      expect(localUploadBlocked.isError).toBe(true);

      const localDownloadBlocked = await remote1.mcpClient.callTool({
        name: "eeumcube_download_file",
        arguments: { threadId: "th-mcp-1", fileIds: ["fid-dl-1"], outputDir: "/tmp" },
      });
      expect(localDownloadBlocked.isError).toBe(true);

      const base64Upload = await remote1.mcpClient.callTool({
        name: "eeumcube_upload_file",
        arguments: {
          files: [
            { filename: "a.png", contentBase64: Buffer.from([137, 80, 78, 71]).toString("base64") },
          ],
        },
      });
      expect(base64Upload.isError).not.toBe(true);
      expect(remote1.calls.uploadedCount).toBe(1);

      const base64Download = await remote1.mcpClient.callTool({
        name: "eeumcube_download_file",
        arguments: { threadId: "th-mcp-1", fileIds: ["fid-dl-1"] },
      });
      expect(base64Download.isError).not.toBe(true);
      const dlSc = base64Download.structuredContent as { files: Array<{ contentBase64?: string }> };
      expect(dlSc.files[0]?.contentBase64).toBe(Buffer.from([137, 80, 78, 71]).toString("base64"));
    } finally {
      await remote1.close();
    }

    // 2. Remote HTTP WITH allowedDir: traversal outside allowedDir rejected, file inside succeeds
    tempDir = await mkdtemp(join(tmpdir(), "eeumcube-allowed-"));
    const goodPng = join(tempDir, "ok.png");
    await writeFile(goodPng, new Uint8Array([137, 80, 78, 71]));

    const remote2 = await connectPair({ isRemoteHttp: true, allowedDir: tempDir });
    try {
      const escapedPath = await remote2.mcpClient.callTool({
        name: "eeumcube_upload_file",
        arguments: { paths: [join(tempDir, "..", "escape.png")] },
      });
      expect(escapedPath.isError).toBe(true);

      const inside = await remote2.mcpClient.callTool({
        name: "eeumcube_upload_file",
        arguments: { paths: [goodPng] },
      });
      expect(inside.isError).not.toBe(true);

      // Valid filename starting with ".." inside allowedDir must NOT be falsely rejected (#4)
      const dotDotFile = join(tempDir, "..report.png");
      await writeFile(dotDotFile, new Uint8Array([137, 80, 78, 71]));
      const dotDotRes = await remote2.mcpClient.callTool({
        name: "eeumcube_upload_file",
        arguments: { paths: [dotDotFile] },
      });
      expect(dotDotRes.isError).not.toBe(true);

      // Combined paths + files > 5 must be rejected upfront (#5)
      const overLimit = await remote2.mcpClient.callTool({
        name: "eeumcube_upload_file",
        arguments: {
          paths: [goodPng, goodPng, goodPng],
          files: [
            { filename: "1.png", contentBase64: "iVBORw==" },
            { filename: "2.png", contentBase64: "iVBORw==" },
            { filename: "3.png", contentBase64: "iVBORw==" },
          ],
        },
      });
      expect(overLimit.isError).toBe(true);

      const dlToDir = await remote2.mcpClient.callTool({
        name: "eeumcube_download_file",
        arguments: { threadId: "th-mcp-1", fileIds: ["fid-dl-1"], outputDir: tempDir },
      });
      expect(dlToDir.isError).not.toBe(true);
      const saved = await readFile(join(tempDir, "fid-dl-1.png"));
      expect(saved[0]).toBe(137);
    } finally {
      await remote2.close();
    }
  });

  test("eeumcube_auth_login with wait=false does not bind extra.signal or post-completion onProgress (#7)", async () => {
    const config = resolveConfig();
    const capturedOpts: { signal: AbortSignal | undefined; onProgress: unknown } = {
      signal: undefined,
      onProgress: undefined,
    };
    const mock = createMockFetch();
    const client = new EeumCubeClient({
      fetchImpl: mock.fetchImpl,
      sessionStore: new MemorySessionStore(),
      config,
    });
    client.startBrowserLogin = async (opts = {}) => {
      capturedOpts.signal = opts.signal;
      capturedOpts.onProgress = opts.onProgress;
      return { state: "pending", message: "Browser opened" };
    };

    const server = createEeumCubeMcpServer({ client, config, isRemoteHttp: false });
    const mcpClient = new Client({ name: "login-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    try {
      const res = await mcpClient.callTool({
        name: "eeumcube_auth_login",
        arguments: { action: "start", wait: false },
      });
      expect(res.isError).not.toBe(true);
      expect(capturedOpts.signal).toBeUndefined();
      expect(capturedOpts.onProgress).toBeUndefined();
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  test("supports file-only ask (#7), rejects malformed inline base64 before decoding (#8), and marks download readOnlyHint=false (#13)", async () => {
    const { mcpClient, close } = await connectPair();
    try {
      const { tools } = await mcpClient.listTools();
      const dlTool = tools.find((t) => t.name === "eeumcube_download_file");
      expect(dlTool?.annotations?.readOnlyHint).toBe(false);

      // File-only ask with empty query string succeeds
      const fileOnlyAsk = await mcpClient.callTool({
        name: "eeumcube_ask",
        arguments: { query: "", fileIds: ["fid-1"] },
      });
      expect(fileOnlyAsk.isError).not.toBe(true);

      // Malformed base64 string must be rejected explicitly
      const badB64 = await mcpClient.callTool({
        name: "eeumcube_upload_file",
        arguments: { files: [{ filename: "ok.png", contentBase64: "!!!not-valid-base64!!!" }] },
      });
      expect(badB64.isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("redacts local sessionPath on remote Streamable HTTP in auth tools and auth status resource", async () => {
    const remote = await connectPair({ isRemoteHttp: true });
    try {
      const status = await remote.mcpClient.callTool({
        name: "eeumcube_auth_status",
        arguments: {},
      });
      const sc = status.structuredContent as { sessionPath: string };
      expect(sc.sessionPath).toBe("(redacted)");
      const textBlock = (status.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(textBlock).toContain("(redacted)");
      expect(textBlock).not.toContain(":memory:");

      const imported = await remote.mcpClient.callTool({
        name: "eeumcube_auth_import_cookies",
        arguments: { cookieHeader: "PROF=abc", persist: false },
      });
      expect((imported.structuredContent as { sessionPath: string }).sessionPath).toBe(
        "(redacted)",
      );

      const loggedOut = await remote.mcpClient.callTool({
        name: "eeumcube_auth_logout",
        arguments: {},
      });
      expect((loggedOut.structuredContent as { sessionPath: string }).sessionPath).toBe(
        "(redacted)",
      );

      const res = await remote.mcpClient.readResource({ uri: "eeumcube://auth/status" });
      const first = res.contents[0];
      expect(first && "text" in first).toBe(true);
      const parsed = JSON.parse(first && "text" in first ? first.text : "{}") as {
        sessionPath: string;
      };
      expect(parsed.sessionPath).toBe("(redacted)");
    } finally {
      await remote.close();
    }
  });
});
