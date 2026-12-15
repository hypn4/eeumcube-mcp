import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EeumCubeClient } from "../../client/eeumcube-client.ts";
import { errorToolResult, okToolResult } from "../schemas.ts";

export function registerTrendTools(server: McpServer, client: EeumCubeClient): void {
  server.registerTool(
    "eeumcube_get_trends",
    {
      title: "Get Daum Realtime Trends",
      description:
        "Fetch current Daum realtime trending keywords via EeumCube's trend ticket -> realtime-trend gateway.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Optional maximum number of ranked keywords to return"),
      },
      outputSchema: z.object({
        createdAt: z.string().optional(),
        updatedAt: z.string().optional(),
        keywords: z.array(
          z.object({
            id: z.string(),
            rank: z.number(),
            displayRank: z.number(),
            keyword: z.string(),
            expandedKeyword: z.string().optional(),
            category: z.string().optional(),
            score: z.number().optional(),
            status: z.string().optional(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const res = await client.getTrends();
        const keywords = args.limit ? res.keywords.slice(0, args.limit) : res.keywords;
        const text =
          keywords.length === 0
            ? "No realtime trend keywords returned."
            : keywords
                .map((k) => `${k.displayRank}. ${k.keyword}${k.category ? ` [${k.category}]` : ""}`)
                .join("\n");
        return okToolResult(text, { ...res, keywords });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );
}
