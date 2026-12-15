import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MemorySessionStore } from "../../src/auth/session-store.ts";
import { EeumCubeClient, type FetchLike } from "../../src/client/eeumcube-client.ts";
import { resolveConfig } from "../../src/config.ts";
import { startHttpServer } from "../../src/transport/http.ts";

function makeTestClient(): EeumCubeClient {
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes("/moai?w=ai")) {
      return new Response(
        `<script>
var uid = "";
var uuid = "u-http";
var login_yn = "N";
var SF = { phase: "prod", iam: { login: false, userID: "", userName: "", age_over_14: "A", adult: false, loginUrl: "https:\\/\\/logins.daum.net\\/accounts\\/loginform.do", logoutUrl: "\\/ai\\/moai\\/logout" } };
</script>`,
        {
          status: 200,
          headers: { "set-cookie": "__Host-ai_sid=http-sid; Path=/; Secure; HttpOnly" },
        },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  return new EeumCubeClient({
    fetchImpl,
    sessionStore: new MemorySessionStore(),
    config: resolveConfig(),
  });
}

describe("Streamable HTTP MCP transport", () => {
  test("refuses non-loopback host unless both allowRemote and authToken are set", async () => {
    const client = makeTestClient();
    const config = resolveConfig();

    await expect(
      startHttpServer(client, config, { host: "0.0.0.0", port: 0, allowRemote: false }),
    ).rejects.toThrow(/allow-remote/i);

    await expect(
      startHttpServer(client, config, { host: "0.0.0.0", port: 0, allowRemote: true }),
    ).rejects.toThrow(/auth-token/i);

    // allowRemote=true even on 127.0.0.1 must also require authToken so Origin bypass is never unauthenticated
    await expect(
      startHttpServer(client, config, { host: "127.0.0.1", port: 0, allowRemote: true }),
    ).rejects.toThrow(/auth-token/i);
  });

  test("rejects non-loopback Host headers (DNS rebinding), malformed Host (400), allows IPv6 [::1] Origin, and returns 413 over maxBodyBytes", async () => {
    const client = makeTestClient();
    const config = resolveConfig();
    const server = await startHttpServer(client, config, {
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: 1024,
    });

    try {
      // DNS rebinding Host header -> 403
      const rebind = await fetch(server.url, {
        method: "POST",
        headers: {
          host: "evil.example.com:3100",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(rebind.status).toBe(403);

      // Malformed Host header -> 400 (not 500)
      const badHost = await fetch(server.url, {
        method: "POST",
        headers: {
          host: "bad host ::::",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(badHost.status).toBe(400);

      // IPv6 loopback Origin must NOT be rejected with 403
      const ipv6Origin = await fetch(server.url, {
        method: "POST",
        headers: {
          origin: "http://[::1]:3100",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(ipv6Origin.status).not.toBe(403);

      // DNS rebinding on /healthz must also return 403 (#9)
      const rebindHealth = await fetch(`${server.origin}/healthz`, {
        method: "GET",
        headers: { host: "evil.example.com:3100" },
      });
      expect(rebindHealth.status).toBe(403);

      // Oversized body -> 413 Payload Too Large
      const tooBig = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(2048) }),
      });
      expect(tooBig.status).toBe(413);
    } finally {
      await server.close();
    }
  });

  test("enforces maxSessions limit with HTTP 503 (#9)", async () => {
    const client = makeTestClient();
    const config = resolveConfig();
    const server = await startHttpServer(client, config, {
      host: "127.0.0.1",
      port: 0,
      maxSessions: 1,
    });

    const c1 = new Client({ name: "c1", version: "1.0.0" });
    try {
      await c1.connect(new StreamableHTTPClientTransport(new URL(server.url)));

      // Second concurrent initialize must be rejected with 503
      const secondInit = await fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "c2", version: "1.0.0" },
          },
        }),
      });
      expect(secondInit.status).toBe(503);
    } finally {
      await c1.close().catch(() => {});
      await server.close();
    }
  });

  test("enforces bearer auth token and Origin checks and completes Streamable HTTP MCP round-trip", async () => {
    const client = makeTestClient();
    const config = resolveConfig();
    const server = await startHttpServer(client, config, {
      host: "127.0.0.1",
      port: 0,
      authToken: "secret-test-token",
    });

    try {
      // Health check responds OK without auth
      const health = await fetch(`${server.origin}/healthz`);
      expect(health.status).toBe(200);

      // Missing bearer token -> 401
      const unauth = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(unauth.status).toBe(401);

      // Invalid external Origin -> 403
      const badOrigin = await fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-test-token",
          origin: "https://evil.example.com",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(badOrigin.status).toBe(403);

      // Authorized StreamableHTTPClientTransport round-trip
      const mcpClient = new Client({ name: "http-test-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
          headers: {
            Authorization: "Bearer secret-test-token",
          },
        },
      });
      await mcpClient.connect(transport);
      try {
        const tools = await mcpClient.listTools();
        expect(tools.tools.length).toBe(19);

        const res = await mcpClient.callTool({
          name: "eeumcube_auth_status",
          arguments: {},
        });
        expect(res.isError).not.toBe(true);
        const sc = res.structuredContent as { mode?: string };
        expect(sc.mode).toBe("anonymous");
      } finally {
        await mcpClient.close();
      }
    } finally {
      await server.close();
    }
  });
});
