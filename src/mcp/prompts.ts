import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "eeumcube_research",
    {
      title: "EeumCube Deep Research",
      description:
        "Guide the assistant to run a cited research query through EeumCube and synthesize verified findings.",
      argsSchema: {
        topic: z.string().min(1).describe("Topic or question to research"),
        depth: z
          .enum(["speed", "balanced", "quality"])
          .optional()
          .describe("EeumCube optimization_mode depth"),
      },
    },
    ({ topic, depth }) => {
      const mode = depth ?? "quality";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Use the \`eeumcube_ask\` tool with \`optimizationMode: "${mode}"\` to research: ${topic}.`,
                "After receiving the response:",
                "1. Summarize key findings clearly with inline citations matching the returned `sources`.",
                "2. If key claims need deeper follow-up, ask a second turn on the same `threadId`.",
                "3. Clearly distinguish verified cited facts from open uncertainties.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "eeumcube_trend_briefing",
    {
      title: "Daum Realtime Trend Briefing",
      description:
        "Fetch current Daum realtime trends and summarize the top issues via EeumCube's trending_topic preset.",
      argsSchema: {
        count: z.string().optional().describe("Number of top trends to cover (default 5)"),
      },
    },
    ({ count }) => {
      const topN = Number(count) > 0 ? Math.min(20, Number(count)) : 5;
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `1. Call \`eeumcube_get_trends\` with \`limit: ${topN}\` to get the current top ${topN} Daum realtime trends.`,
                `2. For the top trends, call \`eeumcube_ask\` with \`planPreset: "trending_topic"\` and \`optimizationMode: "speed"\` to get concise context and citations.`,
                "3. Produce a crisp briefing listing rank, topic, 2-sentence summary, and primary source link.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}
