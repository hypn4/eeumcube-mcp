export interface SseFrame {
  event: string;
  data: string;
}

export type RunStatus = "running" | "completed" | "failed" | "cancelled" | "blocked";
export type TerminalRunStatus = "completed" | "failed" | "cancelled" | "blocked";

export interface SnapshotActivityObject {
  code?: string;
  count?: number;
}

export interface SnapshotResultInfo {
  outcome?: string;
  exit_reason?: string;
  failure_reason?: string;
  cancellation_reason?: string;
  code?: string;
  retry_after_seconds?: number;
}

export interface SnapshotAttachmentResult {
  file_id?: string;
  status?: string;
  reason?: string;
}

export interface SnapshotItemSummary {
  id?: string;
  type?: string;
  turn_seq?: number;
  query_hash?: string;
}

export interface SnapshotRecord {
  thread_id?: string;
  item_id?: string;
  turn_seq?: number;
  turn_type?: string;
  status?: RunStatus | string;
  body_complete?: boolean;
  activity?: string | SnapshotActivityObject;
  disclaimer?: string | { text?: string } | null;
  items?: SnapshotItemSummary[];
  result?: SnapshotResultInfo;
  attachment_results?: SnapshotAttachmentResult[];
  started_ts_ms?: number;
  first_response_ts_ms?: number;
  [key: string]: unknown;
}

export interface SnapshotDeltaState {
  snapshot: SnapshotRecord | null;
  seq: number | null;
}

export const INITIAL_SNAPSHOT_STATE: SnapshotDeltaState = {
  snapshot: null,
  seq: null,
};

const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024;
const STRIPPED_SNAPSHOT_KEYS = ["seq", "base_seq", "stream_update", "aurora"] as const;

function parseRawFrameBlock(rawBlock: string): SseFrame | null {
  let event = "message";
  const dataLines: string[] = [];

  for (const line of rawBlock.split("\n")) {
    if (line.startsWith(":") || line.length === 0) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim() || "message";
    } else if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }

  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

export async function parseSseFrames(
  stream: ReadableStream<Uint8Array>,
  onFrame: (frame: SseFrame) => unknown,
  options: { flushTail?: boolean; maxFrameBytes?: number } = {},
): Promise<{ end: "eof" | "stopped" }> {
  const flushTail = options.flushTail ?? false;
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      if (Buffer.byteLength(buffer, "utf8") > maxFrameBytes) {
        throw new Error(`SSE buffer exceeded maximum frame size (${maxFrameBytes} bytes)`);
      }

      const normalized = buffer.replace(/\r\n/g, "\n");
      const parts = normalized.split("\n\n");
      buffer = parts.pop() ?? "";

      for (const part of parts) {
        const frame = parseRawFrameBlock(part);
        if (frame && onFrame(frame) === false) {
          await reader.cancel().catch(() => {});
          return { end: "stopped" };
        }
      }
    }

    if (flushTail) {
      buffer += decoder.decode();
      const normalized = buffer.replace(/\r\n/g, "\n").trim();
      if (normalized.length > 0) {
        const frame = parseRawFrameBlock(normalized);
        if (frame && onFrame(frame) === false) {
          return { end: "stopped" };
        }
      }
    }

    return { end: "eof" };
  } finally {
    reader.releaseLock();
  }
}

function stripWireKeys(payload: Record<string, unknown>): SnapshotRecord {
  const copy: Record<string, unknown> = { ...payload };
  for (const key of STRIPPED_SNAPSHOT_KEYS) {
    delete copy[key];
  }
  return copy as SnapshotRecord;
}

export function applySnapshotDelta(
  state: SnapshotDeltaState,
  incoming: Record<string, unknown>,
): { applied: boolean; state: SnapshotDeltaState } {
  const nextSeq = typeof incoming.seq === "number" ? incoming.seq : state.seq;
  const streamUpdate =
    typeof incoming.stream_update === "object" && incoming.stream_update !== null
      ? (incoming.stream_update as { kind?: unknown; removed?: unknown })
      : null;

  if (streamUpdate?.kind !== "delta") {
    const clean = stripWireKeys(incoming);
    return {
      applied: true,
      state: {
        snapshot: typeof clean.status === "string" && clean.status.length > 0 ? clean : null,
        seq: nextSeq,
      },
    };
  }

  if (!state.snapshot || incoming.base_seq !== state.seq) {
    return { applied: false, state };
  }

  const merged: SnapshotRecord = {
    ...state.snapshot,
    ...stripWireKeys(incoming),
  };

  if (Array.isArray(streamUpdate.removed)) {
    for (const key of streamUpdate.removed) {
      if (typeof key === "string") {
        delete merged[key];
      }
    }
  }

  return {
    applied: true,
    state: { snapshot: merged, seq: nextSeq },
  };
}

export function isTerminalStatus(status: string | undefined): status is TerminalRunStatus {
  return (
    status === "completed" || status === "failed" || status === "cancelled" || status === "blocked"
  );
}
