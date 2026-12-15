import { describe, expect, test } from "bun:test";
import {
  applySnapshotDelta,
  INITIAL_SNAPSHOT_STATE,
  isTerminalStatus,
  parseSseFrames,
  type SseFrame,
} from "../../src/protocol/sse.ts";

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe("incremental SSE frame parser", () => {
  test("parses event names, multi-line data, comments, and CRLF separators", async () => {
    const raw =
      ": keep-alive comment\r\n\r\n" +
      'event: thread\r\ndata: {"thread_id":"t1"}\r\n\r\n' +
      "event: snapshot\ndata: line1\ndata: line2\n\n";
    const frames: SseFrame[] = [];
    const result = await parseSseFrames(
      streamFromChunks([new TextEncoder().encode(raw)]),
      (frame) => {
        frames.push(frame);
      },
    );

    expect(result.end).toBe("eof");
    expect(frames).toEqual([
      { event: "thread", data: '{"thread_id":"t1"}' },
      { event: "snapshot", data: "line1\nline2" },
    ]);
  });

  test("decodes multi-byte UTF-8 Korean Hangul characters split across Uint8Array chunk boundaries", async () => {
    const text = 'event: thread.item.done\ndata: {"text":"1+1은 2입니다. 가나다라마바사"}\n\n';
    const bytes = new TextEncoder().encode(text);
    // Split right through the middle of multi-byte UTF-8 Hangul sequences
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 2) {
      chunks.push(bytes.subarray(i, Math.min(i + 2, bytes.length)));
    }

    const frames: SseFrame[] = [];
    await parseSseFrames(streamFromChunks(chunks), (frame) => {
      frames.push(frame);
    });

    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toBe("thread.item.done");
    expect(frames[0]?.data).toBe('{"text":"1+1은 2입니다. 가나다라마바사"}');
    expect(frames[0]?.data).not.toContain("\uFFFD");
  });

  test("enforces maxFrameBytes using real UTF-8 byte length rather than UTF-16 code units (#12)", async () => {
    // 10 Hangul chars = 10 UTF-16 units but 30 UTF-8 bytes (+ "data: " = 36 UTF-8 bytes)
    const payload = new TextEncoder().encode("data: 가나다라마바사아자차\n\n");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    // Cap at 25 bytes: UTF-16 length (18) would wrongly pass, UTF-8 byte length (36) must reject
    await expect(parseSseFrames(stream, () => {}, { maxFrameBytes: 25 })).rejects.toThrow(
      /maximum frame size/i,
    );
  });

  test("stops immediately when callback returns false", async () => {
    const raw = "event: a\ndata: 1\n\nevent: b\ndata: 2\n\nevent: c\ndata: 3\n\n";
    const seen: string[] = [];
    const result = await parseSseFrames(
      streamFromChunks([new TextEncoder().encode(raw)]),
      (frame) => {
        seen.push(frame.event);
        return frame.event !== "b";
      },
    );

    expect(result.end).toBe("stopped");
    expect(seen).toEqual(["a", "b"]);
  });

  test("flushes unterminated trailing frame when flushTail is true", async () => {
    const raw = 'event: snapshot\ndata: {"status":"completed"}';
    const frames: SseFrame[] = [];
    await parseSseFrames(
      streamFromChunks([new TextEncoder().encode(raw)]),
      (f) => {
        frames.push(f);
      },
      { flushTail: true },
    );
    expect(frames).toEqual([{ event: "snapshot", data: '{"status":"completed"}' }]);
  });
});

describe("snapshot delta reducer", () => {
  test("applies full checkpoint snapshot, strips wire metadata, then merges delta and removes keys", () => {
    const s1 = applySnapshotDelta(INITIAL_SNAPSHOT_STATE, {
      seq: 1,
      thread_id: "t1",
      status: "running",
      activity: { code: "understanding" },
      body_complete: false,
      aurora: { kind: "checkpoint" },
    });
    expect(s1.applied).toBe(true);
    expect(s1.state.seq).toBe(1);
    expect(s1.state.snapshot?.status).toBe("running");
    expect("aurora" in (s1.state.snapshot ?? {})).toBe(false);
    expect("seq" in (s1.state.snapshot ?? {})).toBe(false);

    const s2 = applySnapshotDelta(s1.state, {
      seq: 2,
      base_seq: 1,
      status: "completed",
      body_complete: true,
      stream_update: { kind: "delta", removed: ["activity"] },
      aurora: { kind: "patches", patches: [] },
    });
    expect(s2.applied).toBe(true);
    expect(s2.state.seq).toBe(2);
    expect(s2.state.snapshot?.status).toBe("completed");
    expect(s2.state.snapshot?.body_complete).toBe(true);
    expect(s2.state.snapshot?.thread_id).toBe("t1");
    expect(s2.state.snapshot?.activity).toBeUndefined();
  });

  test("rejects out-of-sequence delta or delta before initial snapshot", () => {
    const beforeInit = applySnapshotDelta(INITIAL_SNAPSHOT_STATE, {
      seq: 2,
      base_seq: 1,
      stream_update: { kind: "delta", removed: [] },
    });
    expect(beforeInit.applied).toBe(false);

    const s1 = applySnapshotDelta(INITIAL_SNAPSHOT_STATE, {
      seq: 1,
      status: "running",
    });
    const gap = applySnapshotDelta(s1.state, {
      seq: 3,
      base_seq: 2,
      stream_update: { kind: "delta", removed: [] },
    });
    expect(gap.applied).toBe(false);
    expect(gap.state.seq).toBe(1);
  });

  test("recognizes terminal run statuses", () => {
    expect(isTerminalStatus("completed")).toBe(true);
    expect(isTerminalStatus("failed")).toBe(true);
    expect(isTerminalStatus("cancelled")).toBe(true);
    expect(isTerminalStatus("blocked")).toBe(true);
    expect(isTerminalStatus("running")).toBe(false);
    expect(isTerminalStatus(undefined)).toBe(false);
  });
});
