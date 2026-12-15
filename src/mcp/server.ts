import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EeumCubeClient } from "../client/eeumcube-client.ts";
import type { RuntimeConfig } from "../config.ts";
import { registerPrompts } from "./prompts.ts";
import { registerResources } from "./resources.ts";
import { registerAuthTools } from "./tools/auth.ts";
import { registerChatTools } from "./tools/chat.ts";
import { registerFileTools } from "./tools/files.ts";
import { registerThreadTools } from "./tools/threads.ts";
import { registerTrendTools } from "./tools/trends.ts";

export const SERVER_NAME = "eeumcube-mcp";
export const SERVER_VERSION = "0.1.0";

export interface CreateServerDeps {
  client: EeumCubeClient;
  config: RuntimeConfig;
  isRemoteHttp?: boolean;
}

export function createEeumCubeMcpServer(deps: CreateServerDeps): McpServer {
  const isRemoteHttp = deps.isRemoteHttp ?? false;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Daum EeumCube (AURORA_CHAT) MCP server. Queries work immediately via automatic anonymous session bootstrap; call eeumcube_auth_login for interactive Kakao/Daum sign-in to unlock persistent thread history and higher quota.",
    },
  );

  registerChatTools(server, deps.client);
  registerThreadTools(server, deps.client);
  registerFileTools(server, deps.client, deps.config, isRemoteHttp);
  registerTrendTools(server, deps.client);
  registerAuthTools(server, deps.client, isRemoteHttp);
  registerResources(server, deps.client, isRemoteHttp);
  registerPrompts(server);

  return server;
}
