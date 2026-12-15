import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AuthStatusResult, EeumCubeClient } from "../../client/eeumcube-client.ts";
import {
  AuthStatusOutputSchema,
  BrowserLoginStatusSchema,
  emitProgress,
  errorToolResult,
  okToolResult,
} from "../schemas.ts";

const StoredCookieInputSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
  domain: z.string().min(1),
  path: z.string().default("/"),
  hostOnly: z.boolean().default(false),
  secure: z.boolean().default(true),
  httpOnly: z.boolean().default(false),
  expiresAtMs: z.number().optional(),
});

function sanitizeAuthStatusForTransport(
  status: AuthStatusResult,
  isRemoteHttp: boolean,
): AuthStatusResult {
  return isRemoteHttp ? { ...status, sessionPath: "(redacted)" } : status;
}

export function registerAuthTools(
  server: McpServer,
  client: EeumCubeClient,
  isRemoteHttp: boolean,
): void {
  server.registerTool(
    "eeumcube_auth_status",
    {
      title: "Get EeumCube Auth Status",
      description:
        "Inspect current EeumCube authentication mode (logged_in vs anonymous), uid, session storage path, terms status, and active browser login flow state.",
      inputSchema: {
        refresh: z
          .boolean()
          .optional()
          .describe("When true, re-fetches /moai?w=ai to verify live server session"),
      },
      outputSchema: AuthStatusOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const status = sanitizeAuthStatusForTransport(
          await client.getAuthStatus(args.refresh ?? false),
          isRemoteHttp,
        );
        const lines = [
          `Mode: ${status.mode} (loggedIn=${status.loggedIn})`,
          `UID: ${status.uid || "(none)"}${status.userName ? ` | User: ${status.userName}` : ""}`,
          `Session source: ${status.sessionSource} (${status.sessionPath})`,
          `Browser login flow: ${status.loginFlow.state}`,
        ];
        if (status.authHint) lines.push(`Hint: ${status.authHint}`);
        return okToolResult(lines.join("\n"), { ...status });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_auth_login",
    {
      title: "Login to EeumCube via Browser",
      description:
        "Open a locally installed Chromium-family browser (Chrome/Edge/Brave/Chromium) to complete Kakao/Daum login directly from MCP, capture session cookies, save them with 0600 permissions, and hot-reload the active client without restarting MCP. Use wait=false if your MCP client has a strict short tool timeout.",
      inputSchema: {
        action: z
          .enum(["start", "status", "cancel"])
          .default("start")
          .describe("Start login browser, check pending login status, or cancel an active login"),
        wait: z
          .boolean()
          .default(true)
          .describe(
            "When true, wait for login completion with progress notifications; when false, return immediately while background watcher finishes",
          ),
        timeoutSeconds: z.number().int().min(15).max(600).default(180),
        transferAnonThreads: z
          .boolean()
          .default(true)
          .describe(
            "When true, bridge current anonymous __Host-ai_sid and migrate anonymous threads into the logged-in account",
          ),
        browserPath: z
          .string()
          .optional()
          .describe("Optional explicit path to Chromium-family browser executable"),
      },
      outputSchema: BrowserLoginStatusSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        if (args.action === "status") {
          const auth = await client.getAuthStatus(false);
          return okToolResult(`Browser login state: ${auth.loginFlow.state}`, {
            ...auth.loginFlow,
          });
        }
        if (args.action === "cancel") {
          const cancelled = await client.cancelBrowserLogin();
          return okToolResult(`Browser login cancelled (state=${cancelled.state}).`, {
            ...cancelled,
          });
        }

        if (isRemoteHttp) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Interactive local browser login is disabled on remote Streamable HTTP (--allow-remote). Use eeumcube_auth_import_cookies or run `eeumcube-mcp login` locally on the host.",
              },
            ],
          };
        }

        const result = await client.startBrowserLogin({
          wait: args.wait,
          timeoutSeconds: args.timeoutSeconds,
          transferAnonThreads: args.transferAnonThreads,
          ...(args.browserPath ? { browserPath: args.browserPath } : {}),
          ...(args.wait
            ? {
                signal: extra.signal,
                onProgress: async (elapsed, total, message) => {
                  await emitProgress(extra, elapsed, total, message);
                },
              }
            : {}),
        });

        if (result.state === "failed") {
          return {
            isError: true,
            content: [{ type: "text", text: result.error ?? "Browser login failed." }],
          };
        }

        const summary =
          result.state === "completed"
            ? `Logged in as ${result.userName || result.uid || "user"} (uid=${result.uid ?? ""})${result.transferredThreads ? `, transferred ${result.transferredThreads} anonymous thread(s)` : ""}.`
            : result.message || `Browser login state: ${result.state}`;

        return okToolResult(summary, { ...result });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_auth_import_cookies",
    {
      title: "Import EeumCube Session Cookies",
      description:
        "Import a raw Cookie header string or JSON cookie array (useful for headless/remote environments), validate against EeumCube, persist to 0600 session.json by default, and hot-reload the client.",
      inputSchema: {
        cookieHeader: z.string().min(1).optional().describe("Raw HTTP Cookie header value"),
        cookies: z.array(StoredCookieInputSchema).optional().describe("Structured cookie entries"),
        persist: z.boolean().default(true).describe("Save validated cookies to session.json"),
        transferAnonThreads: z.boolean().default(false),
      },
      outputSchema: AuthStatusOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        if (!args.cookieHeader && (!args.cookies || args.cookies.length === 0)) {
          return {
            isError: true,
            content: [{ type: "text", text: "Provide either cookieHeader or cookies[]." }],
          };
        }
        const status = sanitizeAuthStatusForTransport(
          await client.importCookies({
            ...(args.cookieHeader ? { cookieHeader: args.cookieHeader } : {}),
            ...(args.cookies
              ? {
                  cookies: args.cookies.map((c) => ({
                    name: c.name,
                    value: c.value,
                    domain: c.domain,
                    path: c.path,
                    hostOnly: c.hostOnly,
                    secure: c.secure,
                    httpOnly: c.httpOnly,
                    ...(c.expiresAtMs !== undefined ? { expiresAtMs: c.expiresAtMs } : {}),
                  })),
                }
              : {}),
            persist: args.persist,
            transferAnonThreads: args.transferAnonThreads,
          }),
          isRemoteHttp,
        );
        return okToolResult(
          status.loggedIn
            ? `Imported cookies and verified logged-in session (uid=${status.uid}).`
            : "Imported cookies, but EeumCube still reports anonymous mode (check HttpOnly Daum auth cookies).",
          { ...status },
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_auth_logout",
    {
      title: "Log Out of EeumCube",
      description:
        "Call EeumCube logout, delete local session.json, and reset the client to a fresh anonymous session.",
      inputSchema: {},
      outputSchema: AuthStatusOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const status = sanitizeAuthStatusForTransport(await client.logout(), isRemoteHttp);
        return okToolResult("Logged out and removed saved EeumCube session.", { ...status });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_auth_terms",
    {
      title: "Check or Accept EeumCube Service Terms",
      description:
        "Check whether EeumCube service terms require agreement. Set agree=true ONLY when the user explicitly consents to accept the terms.",
      inputSchema: {
        agree: z
          .boolean()
          .default(false)
          .describe("Set true ONLY with explicit user consent to POST /users/me/terms/agree"),
      },
      outputSchema: z.object({
        agreed: z.boolean(),
        agreedAt: z.string().optional(),
        needAgree: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const res = args.agree ? await client.agreeTerms() : await client.getTerms();
        return okToolResult(
          `Terms agreed=${res.agreed}, needAgree=${res.needAgree}${res.agreedAt ? ` (agreedAt=${res.agreedAt})` : ""}.`,
          { ...res },
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );
}
