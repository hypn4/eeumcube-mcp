import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { StoredCookie } from "./cookie-jar.ts";

export interface PersistedSession {
  version: 1;
  updatedAt: string;
  uid?: string;
  userName?: string;
  cookies: StoredCookie[];
}

export interface SessionStore {
  readonly path: string;
  load(): Promise<PersistedSession | null>;
  save(session: PersistedSession): Promise<void>;
  clear(): Promise<void>;
}

function isStoredCookie(value: unknown): value is StoredCookie {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.name === "string" &&
    c.name.length > 0 &&
    typeof c.value === "string" &&
    typeof c.domain === "string" &&
    typeof c.path === "string" &&
    typeof c.hostOnly === "boolean" &&
    typeof c.secure === "boolean" &&
    typeof c.httpOnly === "boolean"
  );
}

export class FileSessionStore implements SessionStore {
  readonly path: string;

  constructor(sessionPath: string) {
    this.path = sessionPath;
  }

  async load(): Promise<PersistedSession | null> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1 || !Array.isArray(obj.cookies)) return null;

    const cookies = obj.cookies.filter(isStoredCookie);
    return {
      version: 1,
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
      ...(typeof obj.uid === "string" && obj.uid ? { uid: obj.uid } : {}),
      ...(typeof obj.userName === "string" && obj.userName ? { userName: obj.userName } : {}),
      cookies,
    };
  }

  async save(session: PersistedSession): Promise<void> {
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => {});

    const tmpPath = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    const payload = `${JSON.stringify(session, null, 2)}\n`;

    try {
      await writeFile(tmpPath, payload, { mode: 0o600, encoding: "utf8" });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.path);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async clear(): Promise<void> {
    try {
      await unlink(this.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

export class MemorySessionStore implements SessionStore {
  readonly path = ":memory:";
  private session: PersistedSession | null = null;

  async load(): Promise<PersistedSession | null> {
    return this.session
      ? { ...this.session, cookies: this.session.cookies.map((c) => ({ ...c })) }
      : null;
  }

  async save(session: PersistedSession): Promise<void> {
    this.session = { ...session, cookies: session.cookies.map((c) => ({ ...c })) };
  }

  async clear(): Promise<void> {
    this.session = null;
  }
}
