import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EeumCubeClient, UploadFileInput } from "../../client/eeumcube-client.ts";
import type { RuntimeConfig } from "../../config.ts";
import {
  isAllowedUploadFilename,
  MAX_INLINE_DOWNLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
} from "../../protocol/constants.ts";
import { errorToolResult, okToolResult } from "../schemas.ts";

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "application/pdf": "pdf",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/x-hwp": "hwp",
  "application/hwp+zip": "hwpx",
};

function sanitizeFilenameSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_") || "artifact";
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64(raw: string, filename: string): Uint8Array {
  const compact = raw.replace(/\s+/g, "");
  if (compact.length === 0 || !STRICT_BASE64_RE.test(compact)) {
    throw new Error(`Invalid base64 payload for inline file "${filename}".`);
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const estimatedBytes = (compact.length * 3) / 4 - padding;
  if (estimatedBytes > MAX_UPLOAD_BYTES) {
    throw new Error(
      `File "${filename}" (${estimatedBytes} bytes) exceeds maximum allowed size of 100 MiB.`,
    );
  }
  return new Uint8Array(Buffer.from(compact, "base64"));
}

async function canonicalizePathWithMissingTail(absPath: string): Promise<string> {
  const tailSegments: string[] = [];
  let cursor = absPath;
  while (true) {
    try {
      const real = await realpath(cursor);
      return tailSegments.length > 0 ? join(real, ...tailSegments.reverse()) : real;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = dirname(cursor);
      if (parent === cursor) return absPath;
      tailSegments.push(basename(cursor));
      cursor = parent;
    }
  }
}

async function resolveGuardedPath(
  targetPath: string,
  options: { isRemoteHttp: boolean; allowedDir?: string; mustExist: boolean },
): Promise<string> {
  if (options.isRemoteHttp && !options.allowedDir) {
    throw new Error(
      "Host filesystem paths are disabled in remote HTTP mode (--allow-remote). Pass inline base64 payloads or configure --allowed-dir.",
    );
  }

  const resolvedTarget = resolve(targetPath);
  if (options.allowedDir) {
    const canonicalRoot = await realpath(options.allowedDir);
    const canonicalTarget = options.mustExist
      ? await realpath(resolvedTarget)
      : await canonicalizePathWithMissingTail(resolvedTarget);

    const rel = relative(canonicalRoot, canonicalTarget);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`Path "${targetPath}" escapes configured --allowed-dir root.`);
    }
    return canonicalTarget;
  }

  return options.mustExist ? realpath(resolvedTarget) : resolvedTarget;
}

export function registerFileTools(
  server: McpServer,
  client: EeumCubeClient,
  config: RuntimeConfig,
  isRemoteHttp: boolean,
): void {
  server.registerTool(
    "eeumcube_upload_file",
    {
      title: "Upload Attachment File(s)",
      description:
        "Upload up to 5 files (local paths or inline base64) to EeumCube via file/ticket -> artifact gateway. Allowed extensions: png, jpg, jpeg, webp, bmp, tif, tiff, pdf, doc, docx, ppt, pptx, xls, xlsx, csv, tsv, hwp, hwpx (max 100 MiB each). Returns fileIds to pass into eeumcube_ask.",
      inputSchema: {
        paths: z
          .array(z.string().min(1))
          .max(MAX_UPLOAD_FILES)
          .optional()
          .describe("Local file paths (disabled in remote HTTP mode unless --allowed-dir is set)"),
        files: z
          .array(
            z.object({
              filename: z.string().min(1),
              contentBase64: z.string().min(1),
              mimeType: z.string().optional(),
            }),
          )
          .max(MAX_UPLOAD_FILES)
          .optional()
          .describe("Inline base64-encoded files (works in both stdio and remote HTTP modes)"),
      },
      outputSchema: z.object({
        files: z.array(
          z.object({
            fileId: z.string(),
            version: z.number().optional(),
            filename: z.string(),
            size: z.number(),
            contentType: z.string(),
            createdAt: z.string().optional(),
          }),
        ),
        fileIds: z.array(z.string()),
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
        const totalCount = (args.paths?.length ?? 0) + (args.files?.length ?? 0);
        if (totalCount === 0) {
          throw new Error("Provide at least one local path or inline base64 file.");
        }
        if (totalCount > MAX_UPLOAD_FILES) {
          throw new Error(
            `Maximum ${MAX_UPLOAD_FILES} files per upload batch (received ${totalCount}).`,
          );
        }

        const inputs: UploadFileInput[] = [];

        for (const rawPath of args.paths ?? []) {
          const safePath = await resolveGuardedPath(rawPath, {
            isRemoteHttp,
            ...(config.allowedDir ? { allowedDir: config.allowedDir } : {}),
            mustExist: true,
          });
          const filename = basename(safePath);
          if (!isAllowedUploadFilename(filename)) {
            throw new Error(
              `Unsupported file extension for "${filename}". Allowed: png, jpg, jpeg, webp, bmp, tif, tiff, pdf, doc, docx, ppt, pptx, xls, xlsx, csv, tsv, hwp, hwpx.`,
            );
          }
          const fileStat = await stat(safePath);
          if (!fileStat.isFile()) {
            throw new Error(`Path "${rawPath}" is not a regular file.`);
          }
          if (fileStat.size > MAX_UPLOAD_BYTES) {
            throw new Error(
              `File "${filename}" (${fileStat.size} bytes) exceeds maximum allowed size of 100 MiB.`,
            );
          }
          const buf = await readFile(safePath);
          inputs.push({ filename, data: new Uint8Array(buf) });
        }

        for (const inline of args.files ?? []) {
          const filename = basename(inline.filename);
          if (!isAllowedUploadFilename(filename)) {
            throw new Error(
              `Unsupported file extension for "${filename}". Allowed: png, jpg, jpeg, webp, bmp, tif, tiff, pdf, doc, docx, ppt, pptx, xls, xlsx, csv, tsv, hwp, hwpx.`,
            );
          }
          const data = decodeStrictBase64(inline.contentBase64, filename);
          inputs.push({
            filename,
            data,
            ...(inline.mimeType ? { mimeType: inline.mimeType } : {}),
          });
        }

        const uploaded = await client.uploadFiles(inputs);
        const fileIds = uploaded.map((u) => u.fileId);
        return okToolResult(
          `Uploaded ${uploaded.length} file(s): ${uploaded.map((u) => `${u.filename} -> ${u.fileId}`).join(", ")}`,
          { files: uploaded, fileIds },
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_download_file",
    {
      title: "Download Thread Attachment(s)",
      description:
        "Download one or more fileIds from a thread via download-ticket -> artifact gateway. Writes to outputDir when supplied (subject to remote --allowed-dir guard) or returns inline base64 (capped at 10 MiB per file).",
      inputSchema: {
        threadId: z.string().min(1),
        fileIds: z.array(z.string().min(1)).min(1).max(20),
        outputDir: z
          .string()
          .min(1)
          .optional()
          .describe("Directory to save downloaded files (omit to return base64)"),
      },
      outputSchema: z.object({
        files: z.array(
          z.object({
            fileId: z.string(),
            contentType: z.string(),
            size: z.number(),
            deleted: z.boolean(),
            savedPath: z.string().optional(),
            contentBase64: z.string().optional(),
          }),
        ),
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
        let safeOutputDir: string | undefined;
        if (args.outputDir) {
          safeOutputDir = await resolveGuardedPath(args.outputDir, {
            isRemoteHttp,
            ...(config.allowedDir ? { allowedDir: config.allowedDir } : {}),
            mustExist: false,
          });
          await mkdir(safeOutputDir, { recursive: true });
          // Re-verify canonical path after directory creation when allowedDir is active
          if (config.allowedDir) {
            safeOutputDir = await resolveGuardedPath(safeOutputDir, {
              isRemoteHttp,
              allowedDir: config.allowedDir,
              mustExist: true,
            });
          }
        }

        const downloaded = await client.downloadFiles(args.threadId, args.fileIds);
        const outFiles: Array<{
          fileId: string;
          contentType: string;
          size: number;
          deleted: boolean;
          savedPath?: string;
          contentBase64?: string;
        }> = [];

        for (const item of downloaded) {
          if (item.deleted) {
            outFiles.push({
              fileId: item.fileId,
              contentType: item.contentType,
              size: 0,
              deleted: true,
            });
            continue;
          }

          if (safeOutputDir) {
            const mimeKey = item.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
            const ext = MIME_TO_EXT[mimeKey];
            const base = sanitizeFilenameSegment(item.fileId);
            const filename = ext && !base.endsWith(`.${ext}`) ? `${base}.${ext}` : base;
            const dest = join(safeOutputDir, filename);
            await writeFile(dest, item.data);
            outFiles.push({
              fileId: item.fileId,
              contentType: item.contentType,
              size: item.data.byteLength,
              deleted: false,
              savedPath: dest,
            });
          } else {
            if (item.data.byteLength > MAX_INLINE_DOWNLOAD_BYTES) {
              throw new Error(
                `File ${item.fileId} (${item.data.byteLength} bytes) exceeds 10 MiB inline base64 cap; pass outputDir instead.`,
              );
            }
            outFiles.push({
              fileId: item.fileId,
              contentType: item.contentType,
              size: item.data.byteLength,
              deleted: false,
              contentBase64: Buffer.from(item.data).toString("base64"),
            });
          }
        }

        return okToolResult(
          `Downloaded ${outFiles.length} artifact(s) from thread ${args.threadId}.`,
          { files: outFiles },
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "eeumcube_file_usage",
    {
      title: "Get File Storage Usage",
      description:
        "Check current EeumCube attachment storage usage, quota, file count, and retention.",
      inputSchema: {},
      outputSchema: z.object({
        usedBytes: z.number(),
        quotaBytes: z.number(),
        fileCount: z.number(),
        retentionDays: z.number(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const usage = await client.getFileUsage();
        return okToolResult(
          `File usage: ${usage.usedBytes} / ${usage.quotaBytes} bytes (${usage.fileCount} files, ${usage.retentionDays}d retention).`,
          { ...usage },
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );
}
