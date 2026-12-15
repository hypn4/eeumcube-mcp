import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { EeumCubeClient } from "../client/eeumcube-client.ts";
import type { RuntimeConfig } from "../config.ts";
import { createEeumCubeMcpServer, SERVER_NAME, SERVER_VERSION } from "../mcp/server.ts";

export interface HttpServerOptions {
  host?: string;
  port?: number;
  allowRemote?: boolean;
  authToken?: string;
  sessionIdleTtlMs?: number;
  maxBodyBytes?: number;
  maxSessions?: number;
}

export interface RunningHttpServer {
  origin: string;
  url: string;
  host: string;
  port: number;
  close: () => Promise<void>;
}

interface HttpSessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActiveMs: number;
}

const DEFAULT_MAX_BODY_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 100;

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds limit (${maxBytes} bytes)`);
    this.name = "PayloadTooLargeError";
  }
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  const unwrapped =
    normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  return unwrapped === "127.0.0.1" || unwrapped === "localhost" || unwrapped === "::1";
}

function isLoopbackOrigin(originHeader: string): boolean {
  try {
    const parsed = new URL(originHeader);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function parseHostHeader(hostHeader: string | undefined): string | null {
  if (!hostHeader?.trim()) return null;
  try {
    const parsed = new URL(`http://${hostHeader.trim()}`);
    if (
      parsed.pathname !== "/" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.hostname;
  } catch {
    return null;
  }
}

function bearerMatches(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader?.startsWith("Bearer ")) return false;
  const supplied = authHeader.slice(7).trim();
  const a = Buffer.from(supplied, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export async function startHttpServer(
  client: EeumCubeClient,
  config: RuntimeConfig,
  options: HttpServerOptions = {},
): Promise<RunningHttpServer> {
  const host = options.host?.trim() || "127.0.0.1";
  const port = options.port ?? 3100;
  const allowRemote = options.allowRemote ?? false;
  const authToken = options.authToken?.trim() || undefined;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
  const isRemote = !isLoopbackHost(host);

  if (isRemote && !allowRemote) {
    throw new Error(
      `Refusing to bind Streamable HTTP to non-loopback host "${host}" without --allow-remote.`,
    );
  }
  if ((isRemote || allowRemote) && !authToken) {
    throw new Error(
      `Refusing to enable remote Streamable HTTP mode ("${host}") without --auth-token (or EEUMCUBE_MCP_AUTH_TOKEN).`,
    );
  }

  const sessions = new Map<string, HttpSessionEntry>();
  const idleTtlMs = options.sessionIdleTtlMs ?? 30 * 60 * 1000;

  const pruneIdleSessions = () => {
    const cutoff = Date.now() - idleTtlMs;
    for (const [id, entry] of sessions) {
      if (entry.lastActiveMs < cutoff) {
        sessions.delete(id);
        void entry.transport.close().catch(() => {});
        void entry.server.close().catch(() => {});
      }
    }
  };

  const reaper = setInterval(pruneIdleSessions, 60_000);
  reaper.unref();

  const httpServer = createServer(async (req, res) => {
    try {
      const parsedHost = parseHostHeader(req.headers.host);
      if (!parsedHost) {
        sendJson(res, 400, { error: "Missing or malformed Host header" });
        return;
      }

      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? "/", `http://${req.headers.host}`);
      } catch {
        sendJson(res, 400, { error: "Malformed request URL" });
        return;
      }

      // Host validation (DNS rebinding protection across ALL endpoints including /healthz)
      if (!allowRemote && !isLoopbackHost(parsedHost)) {
        sendJson(res, 403, { error: "Forbidden host" });
        return;
      }

      if (reqUrl.pathname === "/healthz" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          name: SERVER_NAME,
          version: SERVER_VERSION,
          sessions: sessions.size,
        });
        return;
      }

      if (reqUrl.pathname !== "/mcp") {
        sendJson(res, 404, { error: "Not found. Use /mcp for Streamable HTTP MCP endpoint." });
        return;
      }

      const originHeader = req.headers.origin;
      if (originHeader && !allowRemote && !isLoopbackOrigin(originHeader)) {
        sendJson(res, 403, { error: "Forbidden origin" });
        return;
      }

      // Optional / remote-mandatory bearer auth
      if (authToken && !bearerMatches(req.headers.authorization, authToken)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      const rawSessionId = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

      if (req.method === "POST") {
        let parsedBody: unknown;
        try {
          parsedBody = await readJsonBody(req, maxBodyBytes);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: err.message });
            return;
          }
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : "Invalid JSON payload",
            },
            id: null,
          });
          return;
        }

        if (sessionId && sessions.has(sessionId)) {
          const entry = sessions.get(sessionId)!;
          entry.lastActiveMs = Date.now();
          await entry.transport.handleRequest(req, res, parsedBody);
          return;
        }

        if (!sessionId && isInitializeRequest(parsedBody)) {
          pruneIdleSessions();
          if (sessions.size >= maxSessions) {
            sendJson(res, 503, { error: "Too many active MCP sessions" });
            return;
          }
          const mcpServer = createEeumCubeMcpServer({
            client,
            config,
            isRemoteHttp: isRemote || allowRemote,
          });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              sessions.set(sid, {
                server: mcpServer,
                transport,
                lastActiveMs: Date.now(),
              });
            },
          });

          transport.onclose = () => {
            if (transport.sessionId) {
              sessions.delete(transport.sessionId);
            }
            void mcpServer.close().catch(() => {});
          };

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        sendJson(res, sessionId ? 404 : 400, {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: sessionId
              ? "Unknown or expired mcp-session-id"
              : "Missing mcp-session-id for non-initialize request",
          },
          id: null,
        });
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        if (!sessionId || !sessions.has(sessionId)) {
          sendJson(res, sessionId ? 404 : 400, { error: "Invalid or missing mcp-session-id" });
          return;
        }
        const entry = sessions.get(sessionId)!;
        entry.lastActiveMs = Date.now();
        await entry.transport.handleRequest(req, res);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : "Internal MCP HTTP transport error",
        });
      }
    }
  });

  const { promise, resolve, reject } = Promise.withResolvers<RunningHttpServer>();
  httpServer.once("error", reject);
  httpServer.listen(port, host, () => {
    httpServer.off("error", reject);
    const addr = httpServer.address() as AddressInfo;
    const boundHost = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
    const origin = `http://${boundHost}:${addr.port}`;

    resolve({
      origin,
      url: `${origin}/mcp`,
      host: addr.address,
      port: addr.port,
      async close() {
        clearInterval(reaper);
        for (const [id, entry] of sessions) {
          sessions.delete(id);
          await entry.transport.close().catch(() => {});
          await entry.server.close().catch(() => {});
        }
        await client.cancelBrowserLogin().catch(() => {});
        const closeDone = Promise.withResolvers<void>();
        httpServer.close(() => closeDone.resolve());
        await closeDone.promise;
      },
    });
  });

  return promise;
}
