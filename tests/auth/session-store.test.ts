import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSessionStore } from "../../src/auth/session-store.ts";

let tempDir = "";

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("FileSessionStore", () => {
  test("creates parent dir with 0700 and writes session.json atomically with 0600 permissions", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "eeumcube-session-test-"));
    const sessionPath = join(tempDir, "nested", "session.json");
    const store = new FileSessionStore(sessionPath);

    expect(await store.load()).toBeNull();

    await store.save({
      version: 1,
      updatedAt: "2026-12-16T00:00:00.000Z",
      uid: "u_test_1",
      userName: "tester",
      cookies: [
        {
          name: "__Host-ai_sid",
          value: "secret-sid",
          domain: "eeumcube.daum.net",
          path: "/",
          hostOnly: true,
          secure: true,
          httpOnly: true,
        },
      ],
    });

    const dirStats = await stat(join(tempDir, "nested"));
    const fileStats = await stat(sessionPath);
    expect(dirStats.mode & 0o777).toBe(0o700);
    expect(fileStats.mode & 0o777).toBe(0o600);

    const loaded = await store.load();
    expect(loaded?.uid).toBe("u_test_1");
    expect(loaded?.cookies).toHaveLength(1);
    expect(loaded?.cookies[0]?.name).toBe("__Host-ai_sid");

    await store.clear();
    expect(await store.load()).toBeNull();
  });
});
