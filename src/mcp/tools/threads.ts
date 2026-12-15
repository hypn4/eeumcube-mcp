import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EeumCubeClient } from "../../client/eeumcube-client.ts";
import {
  errorToolResult,
  okToolResult,
  ShareRecordSchema,
  ThreadMessageSchema,
  ThreadSummarySchema,
} from "../schemas.ts";

export function registerThreadTools(server: McpServer, client: EeumCubeClient): void {
  server.registerTool(
    "eeumcube_list_threads",
    {
      title: "List or Search EeumCube Threads",
      description: "List conversation threads or search threads by keyword with cursor pagination.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional search query across thread titles/messages"),
        limit: z.number().int().min(1).max(100).optional().describe("Max threads per page"),
        before: z.string().optional().describe("Pagination cursor from previous nextCursor"),
      },
      outputSchema: z.object({
        threads: z.array(ThreadSummarySchema),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
        authHint: z.string().optional(),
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
        const res = await client.listThreads({
          ...(args.query !== undefined ? { query: args.query } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.before !== undefined ? { before: args.before } : {}),
        });
        const lines =
          res.threads.length === 0
            ? ["No threads found."]
            : res.threads.map(
                (t) => `${t.pinned ? "[PIN] " : ""}${t.title} (${t.id}) [${t.status ?? "ok"}]`,
              );
        if (res.authHint) lines.push(`\nNote: ${res.authHint}`);
        return okToolResult(lines.join("\n"), { ...res });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_get_thread",
    {
      title: "Get EeumCube Thread Messages",
      description:
        "Retrieve messages, citations, and attachment metadata for a thread. Optionally marks the latest assistant message as read.",
      inputSchema: {
        threadId: z.string().min(1).describe("Thread ID"),
        limit: z.number().int().min(1).max(100).optional(),
        before: z.string().optional(),
        order: z.enum(["asc", "desc"]).optional(),
        markRead: z.boolean().optional().describe("When true, marks latest assistant message read"),
      },
      outputSchema: z.object({
        thread: ThreadSummarySchema,
        messages: z.array(ThreadMessageSchema),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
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
        const detail = await client.getThread(args.threadId, {
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.before !== undefined ? { before: args.before } : {}),
          ...(args.order !== undefined ? { order: args.order } : {}),
          ...(args.markRead !== undefined ? { markRead: args.markRead } : {}),
        });
        const transcript = detail.messages
          .map((m) => `### ${m.role.toUpperCase()} (${m.id})\n${m.markdown}`)
          .join("\n\n");
        return okToolResult(`# ${detail.thread.title} (${detail.thread.id})\n\n${transcript}`, {
          ...detail,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_rename_thread",
    {
      title: "Get or Rename Thread Title",
      description:
        "Rename a thread's title when `title` is supplied, or fetch its current title status when `title` is omitted.",
      inputSchema: {
        threadId: z.string().min(1),
        title: z.string().min(1).optional().describe("New thread title (omit to inspect current)"),
      },
      outputSchema: z.object({
        threadId: z.string(),
        title: z.string(),
        revision: z.number().optional(),
        pending: z.boolean().optional(),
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
        if (args.title) {
          const renamed = await client.renameThread(args.threadId, args.title);
          return okToolResult(`Renamed thread ${renamed.threadId} to "${renamed.title}".`, {
            ...renamed,
          });
        }
        const current = await client.getTitle(args.threadId);
        return okToolResult(
          `Thread ${current.threadId} title: "${current.title}" (pending=${current.pending})`,
          { ...current },
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_pin_thread",
    {
      title: "Pin or Unpin Thread",
      description: "Pin or unpin an EeumCube thread.",
      inputSchema: {
        threadId: z.string().min(1),
        pinned: z.boolean(),
      },
      outputSchema: z.object({
        threadId: z.string(),
        pinned: z.boolean(),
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
        const res = await client.pinThread(args.threadId, args.pinned);
        return okToolResult(`${res.pinned ? "Pinned" : "Unpinned"} thread ${res.threadId}.`, {
          ...res,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_delete_thread",
    {
      title: "Delete EeumCube Thread(s)",
      description:
        "Delete one thread by threadId, or delete ALL threads only when both deleteAll=true and confirmDeleteAll='DELETE_ALL_THREADS' are provided.",
      inputSchema: {
        threadId: z.string().min(1).optional().describe("Single thread ID to delete"),
        deleteAll: z.boolean().optional().describe("Set true to delete all threads"),
        confirmDeleteAll: z
          .string()
          .optional()
          .describe("Must equal 'DELETE_ALL_THREADS' when deleteAll=true"),
      },
      outputSchema: z.object({
        deleted: z.boolean(),
        scope: z.enum(["single", "all"]),
        threadId: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        if (args.deleteAll) {
          if (args.confirmDeleteAll !== "DELETE_ALL_THREADS") {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Refusing to delete all threads without confirmDeleteAll='DELETE_ALL_THREADS'.",
                },
              ],
            };
          }
          await client.deleteAllThreads();
          return okToolResult("Deleted all EeumCube threads.", { deleted: true, scope: "all" });
        }

        if (!args.threadId) {
          return {
            isError: true,
            content: [{ type: "text", text: "Provide threadId (or deleteAll=true with confirm)." }],
          };
        }

        await client.deleteThread(args.threadId);
        return okToolResult(`Deleted thread ${args.threadId}.`, {
          deleted: true,
          scope: "single",
          threadId: args.threadId,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_share_thread",
    {
      title: "Manage Thread Share Links",
      description:
        "Create ('create'), list ('list'), revoke ('delete'), or view ('get') EeumCube thread share links.",
      inputSchema: {
        action: z.enum(["create", "list", "delete", "get"]),
        threadId: z.string().min(1).optional().describe("Required for create, list, and delete"),
        shareId: z.string().min(1).optional().describe("Required for delete and get"),
      },
      outputSchema: z.object({
        action: z.enum(["create", "list", "delete", "get"]),
        share: ShareRecordSchema.optional(),
        shares: z.array(ShareRecordSchema).optional(),
        deleted: z.boolean().optional(),
        sharedThread: z
          .object({
            thread: ThreadSummarySchema,
            messages: z.array(ThreadMessageSchema),
            createdAt: z.string().optional(),
          })
          .optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        switch (args.action) {
          case "create": {
            if (!args.threadId) {
              return { isError: true, content: [{ type: "text", text: "threadId is required." }] };
            }
            const share = await client.createShare(args.threadId);
            return okToolResult(`Created share link: ${share.fullUrl} (id: ${share.id})`, {
              action: "create",
              share,
            });
          }
          case "list": {
            if (!args.threadId) {
              return { isError: true, content: [{ type: "text", text: "threadId is required." }] };
            }
            const shares = await client.listShares(args.threadId);
            const txt =
              shares.length === 0
                ? "No share links for this thread."
                : shares.map((s) => `${s.id}: ${s.fullUrl}`).join("\n");
            return okToolResult(txt, { action: "list", shares });
          }
          case "delete": {
            if (!args.threadId || !args.shareId) {
              return {
                isError: true,
                content: [{ type: "text", text: "threadId and shareId are required for delete." }],
              };
            }
            await client.deleteShare(args.threadId, args.shareId);
            return okToolResult(`Revoked share ${args.shareId}.`, {
              action: "delete",
              deleted: true,
            });
          }
          case "get": {
            if (!args.shareId) {
              return { isError: true, content: [{ type: "text", text: "shareId is required." }] };
            }
            const sharedThread = await client.getSharedThread(args.shareId);
            return okToolResult(
              `Shared thread "${sharedThread.thread.title}" (${sharedThread.messages.length} messages)`,
              { action: "get", sharedThread },
            );
          }
        }
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );
}
