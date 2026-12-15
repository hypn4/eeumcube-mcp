import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { EeumCubeClient } from "../client/eeumcube-client.ts";
import type { RuntimeConfig } from "../config.ts";
import { createEeumCubeMcpServer } from "../mcp/server.ts";

export async function startStdioServer(
  client: EeumCubeClient,
  config: RuntimeConfig,
): Promise<void> {
  const server = createEeumCubeMcpServer({ client, config, isRemoteHttp: false });
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    await client.cancelBrowserLogin().catch(() => {});
    await server.close().catch(() => {});
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  await server.connect(transport);
}
