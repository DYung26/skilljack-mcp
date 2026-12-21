/**
 * Cross-process filesystem locks for shared Skilljack caches.
 *
 * Lock acquisition uses atomic mkdir. The owner record lets another process
 * distinguish a live owner from a crashed process and safely recover stale
 * locks. Locks are intended for processes sharing one local filesystem.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";

interface LockOwner {
  pid: number;
  hostname: string;
  startedAt: number;
  updatedAt: number;
  token: string;
  processStartId?: string;
}

type LocalProcessStatus =
  | { alive: false }
  | { alive: true; startId: string | null };

export interface FileLockOptions {
  /** Maximum time to wait for another process to release the lock. */
  timeoutMs?: number;
  /** Delay between acquisition attempts. */
  retryMs?: number;
  /** How long to trust an owner record from another host without renewal. */
  remoteStaleMs?: number;
}

const OWNER_FILE = "owner.json";
const LOCKS_DIR_NAME = ".skilljack-locks";
const OWNER_WRITE_GRACE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_RETRY_MS = 150;
const DEFAULT_REMOTE_STALE_MS = 10 * 60_000;
const DEFAULT_LEASE_RENEW_MS = 60_000;
const MIN_LEASE_RENEW_MS = 10;
const PROC_STAT_STATE_INDEX = 0;
const PROC_STAT_STARTTIME_INDEX = 19;
const PS_TIMEOUT_MS = 1_000;
const POSIX_PS_PLATFORMS = new Set<NodeJS.Platform>([
  "darwin",
  "freebsd",
  "openbsd",
  "netbsd",
]);

let cachedLinuxBootId: string | null | undefined;
let cachedSelfStartId: { pid: number; startId: string | null } | null = null;

/**
 * Build a collision-free lock path inside a dedicated hidden locks directory
 * under `cacheDir`, keeping lock directories separate from cache entries.
 */
export function getScopedLockPath(
  cacheDir: string,
  scope: string,
  key: string,
): string {
  const digest = createHash("sha256").update(key).digest("hex");
  return path.join(cacheDir, LOCKS_DIR_NAME, `${scope}-${digest}.lock`);
}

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
    const processStartId =
      "processStartId" in parsed &&
      typeof parsed.processStartId === "string" &&
      parsed.processStartId.length > 0
        ? parsed.processStartId
        : undefined;
    return {
      pid: parsed.pid as number,
      hostname: parsed.hostname,
      startedAt: parsed.startedAt,
      updatedAt,
      token: parsed.token,
      ...(processStartId !== undefined ? { processStartId } : {}),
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

function getLinuxBootId(): string | null {
  if (cachedLinuxBootId !== undefined) {
    return cachedLinuxBootId;
  }
  try {
    const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
    cachedLinuxBootId = bootId.length > 0 ? bootId : null;
  } catch {
    cachedLinuxBootId = null;
  }
  return cachedLinuxBootId;
}

function readLinuxProcessStatus(pid: number): LocalProcessStatus {
  let stat: string;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") {
      return { alive: false };
    }
    return { alive: true, startId: null };
  }

  const rparen = stat.lastIndexOf(")");
  if (rparen === -1) {
    return { alive: true, startId: null };
  }

  const fields = stat.slice(rparen + 2).trim().split(/\s+/);
  const state = fields[PROC_STAT_STATE_INDEX];
  if (state === "Z" || state === "X") {
    return { alive: false };
  }

  const startTime = fields[PROC_STAT_STARTTIME_INDEX];
  if (!startTime || !/^\d+$/.test(startTime)) {
    return { alive: true, startId: null };
  }

  const bootId = getLinuxBootId();
  return {
    alive: true,
    startId: bootId ? `linux:${bootId}:${startTime}` : `linux:${startTime}`,
  };
}

function readPosixProcessStartId(pid: number): string | null {
  try {
    const output = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf-8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PS_TIMEOUT_MS,
    }).trim();
    return output.length > 0 ? `ps:${output}` : null;
  } catch {
    return null;
  }
}

function inspectLocalProcess(pid: number): LocalProcessStatus {
  if (!isProcessAlive(pid)) {
    return { alive: false };
  }

  if (process.platform === "linux") {
    return readLinuxProcessStatus(pid);
  }

  if (POSIX_PS_PLATFORMS.has(process.platform)) {
    const startId = readPosixProcessStartId(pid);
    if (startId !== null) {
      return { alive: true, startId };
    }
    if (!isProcessAlive(pid)) {
      return { alive: false };
    }
  }

  return { alive: true, startId: null };
}

function getCurrentProcessStartId(): string | null {
  if (cachedSelfStartId?.pid === process.pid) {
    return cachedSelfStartId.startId;
  }
  const status = inspectLocalProcess(process.pid);
  const startId = status.alive ? status.startId : null;
  cachedSelfStartId = { pid: process.pid, startId };
  return startId;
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
    const localProcess = inspectLocalProcess(owner.pid);
    if (!localProcess.alive) {
      return true;
    }
    if (owner.processStartId !== undefined && localProcess.startId !== null) {
      return localProcess.startId !== owner.processStartId;
    }
    return now - owner.updatedAt > remoteStaleMs;
  }

  return now - owner.updatedAt > remoteStaleMs;
}

function tryAcquireRecoveryMutex(recoveryPath: string): boolean {
  try {
    fs.mkdirSync(recoveryPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }

  try {
    if (Date.now() - fs.statSync(recoveryPath).mtimeMs <= OWNER_WRITE_GRACE_MS) {
      return false;
    }
  } catch {
    return false;
  }

  const staleRecoveryPath = `${recoveryPath}.stale-${process.pid}-${randomUUID()}`;
  try {
    fs.renameSync(recoveryPath, staleRecoveryPath);
  } catch {
    return false;
  }
  fs.rmSync(staleRecoveryPath, { recursive: true, force: true });

  try {
    fs.mkdirSync(recoveryPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

function recoverStaleLock(absolutePath: string, remoteStaleMs: number): boolean {
  const recoveryPath = `${absolutePath}.recovery`;
  if (!tryAcquireRecoveryMutex(recoveryPath)) {
    return false;
  }

  try {
    const owner = readOwner(absolutePath);
    if (!isStale(absolutePath, owner, remoteStaleMs)) {
      return false;
    }

    const stalePath = `${absolutePath}.stale-${process.pid}-${randomUUID()}`;
    try {
      fs.renameSync(absolutePath, stalePath);
    } catch (renameError) {
      const code = (renameError as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") {
        throw renameError;
      }
      return false;
    }
    fs.rmSync(stalePath, { recursive: true, force: true });

    try {
      fs.mkdirSync(absolutePath);
      return true;
    } catch (acquireError) {
      if ((acquireError as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw acquireError;
    }
  } finally {
    fs.rmSync(recoveryPath, { recursive: true, force: true });
  }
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

    if (!recoverStaleLock(absolutePath, remoteStaleMs)) {
      return null;
    }
  }

  const now = Date.now();
  const processStartId = getCurrentProcessStartId();
  const owner: LockOwner = {
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: now,
    updatedAt: now,
    token: randomUUID(),
    ...(processStartId !== null ? { processStartId } : {}),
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
