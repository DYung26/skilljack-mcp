import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquireFileLock,
  getScopedLockPath,
  tryAcquireFileLockSync,
  withFileLock,
} from "./file-lock.js";

describe("filesystem locks", () => {
  let tempDir: string;

  afterEach(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function makeLockPath(): string {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "skilljack-lock-"));
    return path.join(tempDir, "cache.lock");
  }

  it("allows only one owner and releases idempotently", () => {
    const lockPath = makeLockPath();
    const release = tryAcquireFileLockSync(lockPath);
    expect(release).toBeTypeOf("function");
    expect(tryAcquireFileLockSync(lockPath)).toBeNull();
    release?.();
    release?.();
    const nextRelease = tryAcquireFileLockSync(lockPath);
    expect(nextRelease).toBeTypeOf("function");
    nextRelease?.();
  });

  it("recovers a lock whose local owner process no longer exists", () => {
    const lockPath = makeLockPath();
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: 2147483647,
      hostname: os.hostname(),
      startedAt: Date.now() - 60_000,
      token: "dead-owner",
    }));
    const release = tryAcquireFileLockSync(lockPath);
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("does not replace a stale lock while another process is recovering it", () => {
    const lockPath = makeLockPath();
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: 2147483647,
      hostname: os.hostname(),
      startedAt: Date.now() - 60_000,
      token: "dead-owner",
    }));
    const recoveryPath = `${lockPath}.recovery`;
    fs.mkdirSync(recoveryPath);

    expect(tryAcquireFileLockSync(lockPath)).toBeNull();
    expect(fs.existsSync(path.join(lockPath, "owner.json"))).toBe(true);
    expect(fs.readFileSync(path.join(lockPath, "owner.json"), "utf-8")).toContain("dead-owner");

    fs.rmSync(recoveryPath, { recursive: true, force: true });
    const release = tryAcquireFileLockSync(lockPath);
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("reclaims an abandoned stale recovery mutex", () => {
    const lockPath = makeLockPath();
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: 2147483647,
      hostname: os.hostname(),
      startedAt: Date.now() - 60_000,
      token: "dead-owner",
    }));
    const recoveryPath = `${lockPath}.recovery`;
    fs.mkdirSync(recoveryPath);
    const expired = new Date(Date.now() - 60_000);
    fs.utimesSync(recoveryPath, expired, expired);

    const release = tryAcquireFileLockSync(lockPath);
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("waits for a live owner and then acquires the lock", async () => {
    const lockPath = makeLockPath();
    const release = tryAcquireFileLockSync(lockPath);
    let acquired = false;
    const waiting = acquireFileLock(lockPath, { timeoutMs: 1000, retryMs: 5 }).then((unlock) => {
      acquired = true;
      unlock();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(acquired).toBe(false);
    release?.();
    await waiting;
    expect(acquired).toBe(true);
  });

  it("always releases the lock when the operation throws", async () => {
    const lockPath = makeLockPath();
    await expect(withFileLock(lockPath, async () => {
      throw new Error("operation failed");
    })).rejects.toThrow("operation failed");
    const release = tryAcquireFileLockSync(lockPath);
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("renews owner updatedAt while a lock is held beyond remoteStaleMs", () => {
    vi.useFakeTimers();
    try {
      const lockPath = makeLockPath();
      const release = tryAcquireFileLockSync(lockPath, { remoteStaleMs: 300 });
      expect(release).toBeTypeOf("function");

      const initialOwner = JSON.parse(
        fs.readFileSync(path.join(lockPath, "owner.json"), "utf-8"),
      ) as { startedAt: number; updatedAt: number };
      expect(initialOwner.updatedAt).toBe(initialOwner.startedAt);

      vi.advanceTimersByTime(450);

      const renewedOwner = JSON.parse(
        fs.readFileSync(path.join(lockPath, "owner.json"), "utf-8"),
      ) as { startedAt: number; updatedAt: number };
      expect(renewedOwner.startedAt).toBe(initialOwner.startedAt);
      expect(renewedOwner.updatedAt).toBeGreaterThan(initialOwner.startedAt);
      expect(Date.now() - renewedOwner.updatedAt).toBeLessThan(300);

      release?.();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reclaim a remote lock whose lease has been refreshed", () => {
    const lockPath = makeLockPath();
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: 12345,
      hostname: `${os.hostname()}-remote`,
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now(),
      token: "active-remote-owner",
    }));

    expect(tryAcquireFileLockSync(lockPath, { remoteStaleMs: 5_000 })).toBeNull();
  });

  it("reclaims a remote lock whose lease has expired", () => {
    const lockPath = makeLockPath();
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: 12345,
      hostname: `${os.hostname()}-remote`,
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 10_000,
      token: "expired-remote-owner",
    }));

    const release = tryAcquireFileLockSync(lockPath, { remoteStaleMs: 5_000 });
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("reclaims a local lock when the live PID has a different process start identity", () => {
    const lockPath = makeLockPath();
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt: Date.now(),
      updatedAt: Date.now(),
      token: "reused-pid-owner",
      processStartId: "stale-boot:0",
    }));

    const release = tryAcquireFileLockSync(lockPath);
    expect(release).toBeTypeOf("function");

    const owner = JSON.parse(
      fs.readFileSync(path.join(lockPath, "owner.json"), "utf-8"),
    ) as { pid: number; token: string; processStartId?: string };
    expect(owner.pid).toBe(process.pid);
    expect(owner.token).not.toBe("reused-pid-owner");
    if (process.platform === "linux" || process.platform === "darwin") {
      expect(owner.processStartId).toBeTruthy();
      expect(owner.processStartId).not.toBe("stale-boot:0");
    }

    release?.();
  });

  it("falls back to lease expiry for local locks without a process start identity", () => {
    const lockPath = makeLockPath();
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt: Date.now(),
      updatedAt: Date.now(),
      token: "legacy-live-owner",
    }));

    expect(tryAcquireFileLockSync(lockPath, { remoteStaleMs: 5_000 })).toBeNull();

    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 10_000,
      token: "legacy-expired-owner",
    }));

    const release = tryAcquireFileLockSync(lockPath, { remoteStaleMs: 5_000 });
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("places scoped locks inside a dedicated hidden locks directory", () => {
    const lockA = getScopedLockPath("/cache", "github-sync", "owner\0foo");
    const lockB = getScopedLockPath("/cache", "github-sync", "owner\0foo.skilljack-lock");
    const pollLockA = getScopedLockPath("/cache", "github-polling", "owner\0foo");

    expect(path.dirname(lockA)).toBe(path.join("/cache", ".skilljack-locks"));
    expect(lockA).not.toBe(path.join("/cache", "owner", "foo.skilljack-lock"));
    expect(lockA).not.toBe(lockB);
    expect(lockA).not.toBe(pollLockA);
  });
});
