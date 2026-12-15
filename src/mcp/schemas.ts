import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { EeumCubeApiError } from "../protocol/errors.ts";

export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export const SourceSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  url: z.string(),
  publisher: z.string(),
  summary: z.string().optional(),
  publishedAt: z.string().optional(),
  favicon: z.string().optional(),
  docId: z.string().optional(),
});

export const AskOutputSchema = z.object({
  threadId: z.string(),
  itemId: z.string().optional(),
  queryHash: z.string().optional(),
  turnSeq: z.number().optional(),
  status: z.string(),
  markdown: z.string(),
  sources: z.array(SourceSchema),
  followups: z.array(z.string()),
  disclaimer: z.string().optional(),
  blockedReason: z.string().optional(),
  stopped: z.boolean(),
  stopReason: z.string().optional(),
  rawComponents: z.array(z.record(z.string(), z.unknown())).optional(),
  authHint: z.string().optional(),
});

export const ThreadSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  pinned: z.boolean(),
  status: z.string().optional(),
  unread: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  latestAnswerItemId: z.string().nullable().optional(),
  searchSnippet: z.string().optional(),
  matchField: z.string().optional(),
});

export const AttachmentSchema = z.object({
  fileId: z.string(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().optional(),
  version: z.number().optional(),
  unreadable: z.boolean().optional(),
  unreadableReason: z.string().optional(),
});

export const ThreadMessageSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  turnSeq: z.number().optional(),
  turnType: z.string().optional(),
  markdown: z.string(),
  sources: z.array(SourceSchema),
  followups: z.array(z.string()),
  attachments: z.array(AttachmentSchema),
  queryHash: z.string().optional(),
  status: z.string().optional(),
  createdAt: z.string().optional(),
  disclaimer: z.string().optional(),
});

export const ShareRecordSchema = z.object({
  id: z.string(),
  url: z.string(),
  fullUrl: z.string(),
  createdAt: z.string().optional(),
});

export const BrowserLoginStatusSchema = z.object({
  state: z.enum(["idle", "pending", "completed", "failed", "cancelled"]),
  startedAt: z.string().optional(),
  message: z.string().optional(),
  uid: z.string().optional(),
  userName: z.string().optional(),
  transferredThreads: z.number().optional(),
  error: z.string().optional(),
});

export const AuthStatusOutputSchema = z.object({
  loggedIn: z.boolean(),
  mode: z.enum(["logged_in", "anonymous"]),
  uid: z.string(),
  userName: z.string(),
  sessionSource: z.enum(["env", "file", "anonymous"]),
  sessionPath: z.string(),
  loginFlow: BrowserLoginStatusSchema,
  needTermsAgree: z.boolean().nullable(),
  authHint: z.string().optional(),
  transferredThreads: z.number().optional(),
});

export function okToolResult<T extends Record<string, unknown>>(
  text: string,
  structured: T,
): CallToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
  };
}

export function errorToolResult(err: unknown): CallToolResult {
  if (err instanceof EeumCubeApiError) {
    const parts = [
      `EeumCube error [${err.code}] (HTTP ${err.status}): ${err.message}`,
      `Action: ${err.remediation}`,
    ];
    if (err.retryAfterSec !== undefined) {
      parts.push(`Retry-After: ${err.retryAfterSec}s`);
    }
    return {
      isError: true,
      content: [{ type: "text", text: parts.join("\n") }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export async function emitProgress(
  extra: ToolExtra,
  progress: number,
  total: number | undefined,
  message: string,
): Promise<void> {
  const token = extra._meta?.progressToken;
  if (token === undefined) return;
  await extra
    .sendNotification({
      method: "notifications/progress",
      params: {
        progressToken: token,
        progress,
        ...(total !== undefined ? { total } : {}),
        message,
      },
    })
    .catch(() => {});
}
