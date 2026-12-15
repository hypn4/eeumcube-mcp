#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolveCookieInput } from "./auth/cookie-jar.ts";
import { EeumCubeClient } from "./client/eeumcube-client.ts";
import { resolveConfig } from "./config.ts";
import { SERVER_NAME, SERVER_VERSION } from "./mcp/server.ts";
import { startHttpServer } from "./transport/http.ts";
import { startStdioServer } from "./transport/stdio.ts";

const HELP_TEXT = `${SERVER_NAME} v${SERVER_VERSION} — Daum EeumCube MCP Server

Usage:
  eeumcube-mcp                         Start MCP server over stdio (default)
  eeumcube-mcp --http [options]        Start MCP server over Streamable HTTP (/mcp)
  eeumcube-mcp login [options]         Sign in via local Chromium browser or --cookie
  eeumcube-mcp status                  Show current EeumCube session status
  eeumcube-mcp logout                  Log out and remove saved session.json

Options:
  --http                  Serve MCP over Streamable HTTP instead of stdio
  --host <host>           HTTP bind host (default: 127.0.0.1)
  --port <port>           HTTP listen port (default: 3100)
  --auth-token <token>    Bearer token for HTTP mode (or env EEUMCUBE_MCP_AUTH_TOKEN)
  --allow-remote          Allow non-loopback HTTP binding (requires --auth-token)
  --allowed-dir <path>    Restrict file upload/download host paths to this directory
  --session-path <path>   Override session.json path (or env EEUMCUBE_SESSION_PATH)
  --browser <path>        Explicit Chromium/Chrome/Edge/Brave binary for login
  --cookie <header|->     Import Cookie header during login ("-" reads from stdin)
  --timeout <seconds>     Login timeout in seconds (default: 180)
  --no-transfer           Skip migrating anonymous threads after login
  -v, --version           Print version
  -h, --help              Show this help
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      http: { type: "boolean", default: false },
      host: { type: "string" },
      port: { type: "string" },
      "auth-token": { type: "string" },
      "allow-remote": { type: "boolean", default: false },
      "allowed-dir": { type: "string" },
      "session-path": { type: "string" },
      browser: { type: "string" },
      cookie: { type: "string" },
      timeout: { type: "string" },
      "no-transfer": { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (values.version) {
    process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`);
    return;
  }

  const config = resolveConfig({
    ...(values["session-path"] ? { sessionPath: values["session-path"] } : {}),
    ...(values.browser ? { browserPath: values.browser } : {}),
    ...(values["allowed-dir"] ? { allowedDir: values["allowed-dir"] } : {}),
  });

  const client = new EeumCubeClient({ config });
  const command = positionals[0];

  if (command === "login") {
    if (values.cookie) {
      const cookieHeader = await resolveCookieInput(values.cookie, async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }
        return Buffer.concat(chunks).toString("utf8");
      });
      const status = await client.importCookies({
        cookieHeader,
        persist: true,
        transferAnonThreads: !values["no-transfer"],
      });
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      if (!status.loggedIn) process.exitCode = 1;
      return;
    }

    const timeoutSeconds = values.timeout ? Number(values.timeout) : 180;
    process.stderr.write(
      `Opening local Chromium browser for Daum/Kakao login (timeout: ${timeoutSeconds}s)...\n`,
    );
    const result = await client.startBrowserLogin({
      wait: true,
      timeoutSeconds: Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds : 180,
      transferAnonThreads: !values["no-transfer"],
      ...(values.browser ? { browserPath: values.browser } : {}),
      onProgress: (elapsed, total, msg) => {
        process.stderr.write(`[${elapsed}s/${total}s] ${msg}\n`);
      },
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.state !== "completed") process.exitCode = 1;
    return;
  }

  if (command === "status") {
    const status = await client.getAuthStatus(true);
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }

  if (command === "logout") {
    const status = await client.logout();
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }

  if (command && command !== "serve") {
    process.stderr.write(`Unknown command: "${command}"\n\n${HELP_TEXT}`);
    process.exitCode = 1;
    return;
  }

  if (values.http) {
    const port = values.port !== undefined ? Number(values.port) : 3100;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid --port value: "${values.port}"`);
    }
    const authToken = values["auth-token"] ?? process.env.EEUMCUBE_MCP_AUTH_TOKEN;
    const running = await startHttpServer(client, config, {
      ...(values.host ? { host: values.host } : {}),
      port,
      allowRemote: values["allow-remote"],
      ...(authToken ? { authToken } : {}),
    });

    process.stderr.write(`${SERVER_NAME} Streamable HTTP listening at ${running.url}\n`);
    const shutdown = async () => {
      await running.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  await startStdioServer(client, config);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${SERVER_NAME} error: ${message}\n`);
  process.exit(1);
});
