import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EeumCubeClient } from "../client/eeumcube-client.ts";

export function registerResources(
  server: McpServer,
  client: EeumCubeClient,
  isRemoteHttp = false,
): void {
  server.registerResource(
    "eeumcube_auth_status",
    "eeumcube://auth/status",
    {
      title: "EeumCube Authentication Status",
      description: "Current login/anonymous state, uid, and session storage metadata.",
      mimeType: "application/json",
    },
    async (uri) => {
      const rawStatus = await client.getAuthStatus(false);
      const status = isRemoteHttp ? { ...rawStatus, sessionPath: "(redacted)" } : rawStatus;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(status, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "eeumcube_trends",
    "eeumcube://trends",
    {
      title: "Daum Realtime Trends",
      description: "Current ranked Daum realtime trending keywords.",
      mimeType: "application/json",
    },
    async (uri) => {
      const trends = await client.getTrends();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(trends, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "eeumcube_threads",
    "eeumcube://threads",
    {
      title: "EeumCube Recent Threads",
      description: "List of recent EeumCube conversation threads.",
      mimeType: "application/json",
    },
    async (uri) => {
      const list = await client.listThreads({ limit: 30 });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(list, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "eeumcube_thread_detail",
    new ResourceTemplate("eeumcube://threads/{threadId}", { list: undefined }),
    {
      title: "EeumCube Thread Transcript",
      description: "Messages, citations, and attachments for a specific thread ID.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = variables.threadId;
      const threadId = Array.isArray(rawId) ? (rawId[0] ?? "") : (rawId ?? "");
      const detail = await client.getThread(threadId, { limit: 50 });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(detail, null, 2),
          },
        ],
      };
    },
  );
}
