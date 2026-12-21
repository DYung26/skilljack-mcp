import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPollingManager, PollingManager } from "./github-polling.js";
import { GitHubRepoSpec, getRepoLockPath } from "./github-config.js";
import { SyncOptions } from "./github-sync.js";

const { tryAcquireFileLockSync } = vi.hoisted(() => ({
  tryAcquireFileLockSync: vi.fn(() => vi.fn()),
}));

vi.mock("./file-lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./file-lock.js")>();
  return { ...actual, tryAcquireFileLockSync };
});

vi.mock("./github-sync.js", () => ({
  hasRemoteUpdates: vi.fn().mockResolvedValue(false),
  syncRepo: vi.fn().mockResolvedValue({ updated: false }),
}));

import { hasRemoteUpdates, syncRepo } from "./github-sync.js";

describe("createPollingManager", () => {
  const specs: GitHubRepoSpec[] = [
    { owner: "owner1", repo: "repo1" },
    { owner: "owner2", repo: "repo2" },
  ];
  const syncOptions: SyncOptions = { cacheDir: "/cache" };
  const onUpdate = vi.fn();
  const onError = vi.fn();

  let manager: PollingManager;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tryAcquireFileLockSync).mockImplementation(() => vi.fn());
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    manager?.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("isRunning returns false initially", () => {
    manager = createPollingManager(specs, syncOptions, { intervalMs: 1000, onUpdate });
    expect(manager.isRunning()).toBe(false);
  });

  it("start sets up interval and isRunning returns true", () => {
    manager = createPollingManager(specs, syncOptions, { intervalMs: 1000, onUpdate });
    manager.start();
    expect(manager.isRunning()).toBe(true);
  });

  it("stop clears interval and isRunning returns false", () => {
    manager = createPollingManager(specs, syncOptions, { intervalMs: 1000, onUpdate });
    manager.start();
    manager.stop();
    expect(manager.isRunning()).toBe(false);
  });

  it("does not start when intervalMs <= 0", () => {
    manager = createPollingManager(specs, syncOptions, { intervalMs: 0, onUpdate });
    manager.start();
    expect(manager.isRunning()).toBe(false);
  });

  it("polls version-shaped refs so branches named like tags stay fresh", async () => {
    const versionedSpecs: GitHubRepoSpec[] = [
      { owner: "owner1", repo: "repo1", ref: "v1.2.3" },
      { owner: "owner1", repo: "repo1", ref: "1.x" },
    ];
    manager = createPollingManager(versionedSpecs, syncOptions, { intervalMs: 1000, onUpdate });
    manager.start();
    expect(manager.isRunning()).toBe(true);
    await manager.checkNow();
    expect(hasRemoteUpdates).toHaveBeenNthCalledWith(1, versionedSpecs[0], syncOptions);
    expect(hasRemoteUpdates).toHaveBeenNthCalledWith(2, versionedSpecs[1], syncOptions);
  });

  it("delegates hash-shaped refs to hasRemoteUpdates so branches still poll", async () => {
    const hashSpecs: GitHubRepoSpec[] = [
      { owner: "owner1", repo: "repo1", ref: "abc1234567" },
      { owner: "owner1", repo: "repo1", ref: "deadbee" },
    ];
    manager = createPollingManager(hashSpecs, syncOptions, { intervalMs: 1000, onUpdate });
    manager.start();
    expect(manager.isRunning()).toBe(true);
    await manager.checkNow();
    expect(hasRemoteUpdates).toHaveBeenNthCalledWith(1, hashSpecs[0], syncOptions);
    expect(hasRemoteUpdates).toHaveBeenNthCalledWith(2, hashSpecs[1], syncOptions);
  });

  it("checks each repository under its own polling lock", async () => {
    manager = createPollingManager(specs, syncOptions, { intervalMs: 60000, onUpdate });
    await manager.checkNow();
    expect(tryAcquireFileLockSync).toHaveBeenNthCalledWith(1, getRepoLockPath(specs[0], "/cache", "polling"));
    expect(tryAcquireFileLockSync).toHaveBeenNthCalledWith(2, getRepoLockPath(specs[1], "/cache", "polling"));
    expect(hasRemoteUpdates).toHaveBeenCalledTimes(2);
    for (const result of vi.mocked(tryAcquireFileLockSync).mock.results) {
      expect(result.value).toHaveBeenCalledOnce();
    }
  });

  it("continues checking other repositories when one polling lock is held", async () => {
    const release = vi.fn();
    vi.mocked(tryAcquireFileLockSync)
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(release);
    manager = createPollingManager(specs, syncOptions, { intervalMs: 60000, onUpdate });
    await manager.checkNow();
    expect(hasRemoteUpdates).toHaveBeenCalledOnce();
    expect(hasRemoteUpdates).toHaveBeenCalledWith(specs[1], syncOptions);
    expect(release).toHaveBeenCalledOnce();
  });

  it("skips repositories whose polling locks are held", async () => {
    vi.mocked(tryAcquireFileLockSync).mockReturnValue(null);
    manager = createPollingManager(specs, syncOptions, { intervalMs: 60000, onUpdate });
    await manager.checkNow();
    expect(tryAcquireFileLockSync).toHaveBeenCalledTimes(2);
    expect(hasRemoteUpdates).not.toHaveBeenCalled();
  });

  it("calls onUpdate when updates are synced", async () => {
    vi.mocked(hasRemoteUpdates).mockResolvedValue(true);
    vi.mocked(syncRepo).mockResolvedValue({
      spec: specs[0],
      localPath: "/cache/owner1/repo1",
      clonePath: "/cache/owner1/repo1",
      updated: true,
    });
    manager = createPollingManager(specs, syncOptions, { intervalMs: 60000, onUpdate });
    await manager.checkNow();
    expect(onUpdate).toHaveBeenCalled();
  });

  it("calls onError when a repository check fails", async () => {
    vi.mocked(hasRemoteUpdates).mockRejectedValue(new Error("network error"));
    manager = createPollingManager(specs, syncOptions, { intervalMs: 60000, onUpdate, onError });
    await manager.checkNow();
    expect(onError).toHaveBeenCalled();
  });

  it("reports polling lock errors via onError and continues polling other repos", async () => {
    const release = vi.fn();
    vi.mocked(tryAcquireFileLockSync)
      .mockImplementationOnce(() => {
        throw new Error("EACCES: read-only cache");
      })
      .mockReturnValueOnce(release);
    manager = createPollingManager(specs, syncOptions, { intervalMs: 60000, onUpdate, onError });
    await manager.checkNow();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(specs[0], expect.objectContaining({ message: "EACCES: read-only cache" }));
    expect(hasRemoteUpdates).toHaveBeenCalledOnce();
    expect(hasRemoteUpdates).toHaveBeenCalledWith(specs[1], syncOptions);
    expect(release).toHaveBeenCalledOnce();
  });

  it("releases the lease and recovers its guard when an error callback throws", async () => {
    let throwOnce = true;
    const throwingOnError = vi.fn(() => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("callback failed");
      }
    });
    vi.mocked(hasRemoteUpdates).mockRejectedValue(new Error("network error"));
    manager = createPollingManager(specs, syncOptions, {
      intervalMs: 60000,
      onUpdate,
      onError: throwingOnError,
    });

    await expect(manager.checkNow()).rejects.toThrow("callback failed");
    expect(vi.mocked(tryAcquireFileLockSync).mock.results[0].value).toHaveBeenCalledOnce();

    vi.mocked(hasRemoteUpdates).mockResolvedValue(false);
    await manager.checkNow();
    expect(hasRemoteUpdates).toHaveBeenCalledTimes(3);
  });

  it("triggers check after interval elapses", async () => {
    manager = createPollingManager(specs, syncOptions, { intervalMs: 5000, onUpdate });
    manager.start();
    expect(hasRemoteUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(hasRemoteUpdates).toHaveBeenCalled();
  });

  it("does not start twice", () => {
    manager = createPollingManager(specs, syncOptions, { intervalMs: 1000, onUpdate });
    manager.start();
    manager.start();
    expect(manager.isRunning()).toBe(true);
  });
});
