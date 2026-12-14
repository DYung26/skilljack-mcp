/**
 * Cross-process filesystem locks for shared Skilljack caches.
 *
 * Lock acquisition uses atomic mkdir. The owner record lets another process
 * distinguish a live owner from a crashed process and safely recover stale
 * locks. Locks are intended for processes sharing one local filesystem.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

interface LockOwner {
  pid: number;
  hostname: string;
  startedAt: number;
  updatedAt: number;
  token: string;
}

export interface FileLockOptions {
  /** Maximum time to wait for another process to release the lock. */
  timeoutMs?: number;
  /** Delay between acquisition attempts. */
  retryMs?: number;
  /** How long to trust an owner record from another host without renewal. */
  remoteStaleMs?: number;
}

const OWNER_FILE = "owner.json";
const OWNER_WRITE_GRACE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_RETRY_MS = 150;
const DEFAULT_REMOTE_STALE_MS = 10 * 60_000;
const DEFAULT_LEASE_RENEW_MS = 60_000;
const MIN_LEASE_RENEW_MS = 10;

function readOwner(lockPath: string): LockOwner | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(lockPath, OWNER_FILE), "utf-8"),
    );
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("pid" in parsed) ||
      !Number.isInteger(parsed.pid) ||
      !("hostname" in parsed) ||
      typeof parsed.hostname !== "string" ||
      !("startedAt" in parsed) ||
      typeof parsed.startedAt !== "number" ||
      !Number.isFinite(parsed.startedAt) ||
      !("token" in parsed) ||
      typeof parsed.token !== "string"
    ) {
      return null;
    }
    const updatedAt =
      "updatedAt" in parsed &&
      typeof parsed.updatedAt === "number" &&
      Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : parsed.startedAt;
    return {
      pid: parsed.pid as number,
      hostname: parsed.hostname,
      startedAt: parsed.startedAt,
      updatedAt,
      token: parsed.token,
    };
  } catch {
    return null;
  }
}

function renewOwner(lockPath: string, owner: LockOwner): boolean {
  if (readOwner(lockPath)?.token !== owner.token) {
    return false;
  }

  const renewed: LockOwner = {
    ...owner,
    updatedAt: Date.now(),
  };
  const ownerPath = path.join(lockPath, OWNER_FILE);
  const tempPath = path.join(lockPath, `${OWNER_FILE}.tmp-${process.pid}-${randomUUID()}`);
  try {
    fs.writeFileSync(tempPath, JSON.stringify(renewed), { mode: 0o600 });
    if (readOwner(lockPath)?.token !== owner.token) {
      fs.rmSync(tempPath, { force: true });
      return false;
    }
    fs.renameSync(tempPath, ownerPath);
    return true;
  } catch {
    fs.rmSync(tempPath, { force: true });
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isStale(lockPath: string, owner: LockOwner | null, remoteStaleMs: number): boolean {
  const now = Date.now();
  if (!owner) {
    try {
      return now - fs.statSync(lockPath).mtimeMs > OWNER_WRITE_GRACE_MS;
    } catch {
      return true;
    }
  }

  if (owner.hostname === os.hostname()) {
    return !isProcessAlive(owner.pid);
  }

  return now - owner.updatedAt > remoteStaleMs;
}

/**
 * Try to acquire a lock synchronously. Returns a release function on success,
 * or null when another live process owns it.
 */
export function tryAcquireFileLockSync(
  lockPath: string,
  options: Pick<FileLockOptions, "remoteStaleMs"> = {},
): (() => void) | null {
  const absolutePath = path.resolve(lockPath);
  const remoteStaleMs = options.remoteStaleMs ?? DEFAULT_REMOTE_STALE_MS;
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });

  try {
    fs.mkdirSync(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }

    const owner = readOwner(absolutePath);
    if (!isStale(absolutePath, owner, remoteStaleMs)) {
      return null;
    }

    // Rename first so only one contender can claim the stale directory.
    const stalePath = `${absolutePath}.stale-${process.pid}-${randomUUID()}`;
    try {
      fs.renameSync(absolutePath, stalePath);
      fs.rmSync(stalePath, { recursive: true, force: true });
    } catch (renameError) {
      const code = (renameError as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") {
        throw renameError;
      }
      return null;
    }

    try {
      fs.mkdirSync(absolutePath);
    } catch (acquireError) {
      if ((acquireError as NodeJS.ErrnoException).code === "EEXIST") {
        return null;
      }
      throw acquireError;
    }
  }

  const now = Date.now();
  const owner: LockOwner = {
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: now,
    updatedAt: now,
    token: randomUUID(),
  };

  try {
    fs.writeFileSync(
      path.join(absolutePath, OWNER_FILE),
      JSON.stringify(owner),
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    fs.rmSync(absolutePath, { recursive: true, force: true });
    throw error;
  }

  let released = false;
  let renewTimer: NodeJS.Timeout | null = null;
  const stopRenewal = () => {
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  };

  if (remoteStaleMs > 0) {
    const renewIntervalMs = Math.max(
      MIN_LEASE_RENEW_MS,
      Math.min(DEFAULT_LEASE_RENEW_MS, Math.floor(remoteStaleMs / 3)),
    );
    renewTimer = setInterval(() => {
      if (released || !renewOwner(absolutePath, owner)) {
        stopRenewal();
      }
    }, renewIntervalMs);
    renewTimer.unref();
  }

  return () => {
    if (released) return;
    released = true;
    stopRenewal();

    const currentOwner = readOwner(absolutePath);
    if (currentOwner?.token !== owner.token) return;

    fs.rmSync(absolutePath, { recursive: true, force: true });
  };
}

/**
 * Acquire a lock asynchronously, waiting for a live owner to finish.
 */
export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {},
): Promise<() => void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const startedAt = Date.now();

  while (true) {
    const release = tryAcquireFileLockSync(lockPath, options);
    if (release) return release;

    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`Timed out waiting for filesystem lock: ${lockPath}`);
    }

    await new Promise<void>((resolve) => setTimeout(resolve, retryMs));
  }
}

/**
 * Run an operation while holding a cross-process filesystem lock.
 */
export async function withFileLock<T>(
  lockPath: string,
  operation: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const release = await acquireFileLock(lockPath, options);
  try {
    return await operation();
  } finally {
    release();
  }
}
