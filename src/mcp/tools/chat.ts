import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AskResult, EeumCubeClient } from "../../client/eeumcube-client.ts";
import { OPTIMIZATION_MODES } from "../../protocol/constants.ts";
import { AskOutputSchema, emitProgress, errorToolResult, okToolResult } from "../schemas.ts";

function formatAskText(res: AskResult): string {
  const parts: string[] = [];
  if (res.markdown) parts.push(res.markdown);
  if (res.blockedReason) parts.push(`Blocked: ${res.blockedReason}`);
  if (res.stopped) parts.push(`Stopped (${res.stopReason ?? "cancelled"}).`);
  if (res.sources.length > 0) {
    parts.push(
      `Sources:\n${res.sources.map((s, i) => `${s.id ?? i + 1}. [${s.title}](${s.url}) (${s.publisher})`).join("\n")}`,
    );
  }
  if (res.followups.length > 0) {
    parts.push(`Suggested follow-ups:\n${res.followups.map((f) => `- ${f}`).join("\n")}`);
  }
  if (res.disclaimer) parts.push(`Disclaimer: ${res.disclaimer}`);
  parts.push(`Thread ID: ${res.threadId}${res.itemId ? ` | Item ID: ${res.itemId}` : ""}`);
  if (res.authHint) parts.push(`Note: ${res.authHint}`);
  return parts.join("\n\n");
}

export function registerChatTools(server: McpServer, client: EeumCubeClient): void {
  server.registerTool(
    "eeumcube_ask",
    {
      title: "Ask EeumCube",
      description:
        "Send a question to Daum EeumCube (AURORA_CHAT), either starting a new thread or continuing an existing threadId. Streams real-time stage progress and returns Markdown answer, citations, follow-up suggestions, and threadId.",
      inputSchema: {
        query: z
          .string()
          .default("")
          .describe("Question or prompt to ask EeumCube (may be empty when fileIds are provided)"),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe("Existing thread ID for multi-turn continuation"),
        turn: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Explicit 1-based turn sequence (auto-detected when omitted)"),
        optimizationMode: z
          .enum(OPTIMIZATION_MODES)
          .optional()
          .describe("Research depth: auto, speed (fast), balanced, or quality (deep research)"),
        planPreset: z.string().optional().describe("Optional plan preset such as 'trending_topic'"),
        fileIds: z
          .array(z.string().min(1))
          .max(5)
          .optional()
          .describe("Attached file IDs previously returned by eeumcube_upload_file"),
        includeRawComponents: z
          .boolean()
          .optional()
          .describe("Include raw Aurora UI components in structured output"),
      },
      outputSchema: AskOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        let step = 0;
        const result = await client.ask(
          {
            query: args.query,
            ...(args.threadId ? { threadId: args.threadId } : {}),
            ...(args.turn !== undefined ? { turn: args.turn } : {}),
            ...(args.optimizationMode ? { optimizationMode: args.optimizationMode } : {}),
            ...(args.planPreset ? { planPreset: args.planPreset } : {}),
            ...(args.fileIds ? { fileIds: args.fileIds } : {}),
            ...(args.includeRawComponents !== undefined
              ? { includeRawComponents: args.includeRawComponents }
              : {}),
          },
          {
            signal: extra.signal,
            onProgress: async (ev) => {
              step += 1;
              await emitProgress(extra, step, undefined, `[${ev.code}] ${ev.message}`);
            },
          },
        );
        return okToolResult(formatAskText(result), { ...result });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_regenerate",
    {
      title: "Regenerate EeumCube Answer",
      description:
        "Regenerate a specific assistant message in an existing thread using retry_target_item_id, automatically restoring the original user prompt, turn sequence, and file attachments.",
      inputSchema: {
        threadId: z.string().min(1).describe("Thread ID containing the target assistant item"),
        retryTargetItemId: z
          .string()
          .min(1)
          .describe("Assistant item ID (e.g. '<id>:assistant') to regenerate"),
        query: z.string().optional().describe("Optional override prompt text"),
        optimizationMode: z.enum(OPTIMIZATION_MODES).optional(),
        includeRawComponents: z.boolean().optional(),
      },
      outputSchema: AskOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        let step = 0;
        const result = await client.regenerate(
          {
            threadId: args.threadId,
            retryTargetItemId: args.retryTargetItemId,
            ...(args.query !== undefined ? { query: args.query } : {}),
            ...(args.optimizationMode ? { optimizationMode: args.optimizationMode } : {}),
            ...(args.includeRawComponents !== undefined
              ? { includeRawComponents: args.includeRawComponents }
              : {}),
          },
          {
            signal: extra.signal,
            onProgress: async (ev) => {
              step += 1;
              await emitProgress(extra, step, undefined, `[${ev.code}] ${ev.message}`);
            },
          },
        );
        return okToolResult(formatAskText(result), { ...result });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_cancel_turn",
    {
      title: "Cancel Running Turn",
      description: "Cancel an in-progress generation on the specified EeumCube thread.",
      inputSchema: {
        threadId: z.string().min(1).describe("Thread ID to cancel"),
      },
      outputSchema: z.object({
        threadId: z.string(),
        cancelled: z.boolean(),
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
        await client.cancelThread(args.threadId);
        return okToolResult(`Cancelled running turn for thread ${args.threadId}.`, {
          threadId: args.threadId,
          cancelled: true,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_thread_status",
    {
      title: "Get Thread Run Status",
      description: "Fetch the latest run status and checkpoint metadata for a thread.",
      inputSchema: {
        threadId: z.string().min(1).describe("Thread ID to inspect"),
      },
      outputSchema: z.object({
        threadId: z.string(),
        status: z.string().nullable(),
        turnSeq: z.number().optional(),
        bodyComplete: z.boolean().optional(),
        itemId: z.string().optional(),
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
        const status = await client.getThreadStatus(args.threadId);
        return okToolResult(
          `Thread ${status.threadId}: status=${status.status ?? "unknown"}${status.turnSeq ? `, turn=${status.turnSeq}` : ""}`,
          { ...status },
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );
}
