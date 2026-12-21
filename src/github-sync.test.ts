import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "node:fs";
import { syncRepo, syncAllRepos, hasRemoteUpdates, SyncOptions } from "./github-sync.js";
import { GitHubRepoSpec, getRepoClonePath, getRepoLockPath } from "./github-config.js";

// Mock simple-git
const mockGitInstance = {
  clone: vi.fn().mockResolvedValue(undefined),
  pull: vi.fn().mockResolvedValue(undefined),
  fetch: vi.fn().mockResolvedValue(undefined),
  checkout: vi.fn().mockResolvedValue(undefined),
  revparse: vi.fn().mockResolvedValue("abc123"),
  tags: vi.fn().mockResolvedValue({ all: [] }),
  branchLocal: vi.fn().mockResolvedValue({ current: "main", all: ["main"], branches: {} }),
  raw: vi.fn().mockResolvedValue("origin/main\n"),
};

const { withFileLock } = vi.hoisted(() => ({
  withFileLock: vi.fn(
    async (_lockPath: string, operation: () => Promise<unknown>) => operation(),
  ),
}));

vi.mock("./file-lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./file-lock.js")>();
  return { ...actual, withFileLock };
});

vi.mock("simple-git", () => ({
  simpleGit: vi.fn(() => mockGitInstance),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(false),
    mkdirSync: vi.fn(),
  };
});

describe("syncRepo", () => {
  const spec: GitHubRepoSpec = { owner: "test-owner", repo: "test-repo" };
  const options: SyncOptions = { cacheDir: "/cache" };

  beforeEach(() => {
    vi.clearAllMocks();
    withFileLock.mockImplementation(
      async (_lockPath: string, operation: () => Promise<unknown>) => operation(),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockGitInstance.branchLocal.mockResolvedValue({
      current: "main",
      all: ["main"],
      branches: {},
    });
    mockGitInstance.raw.mockResolvedValue("origin/main\n");
    // Suppress console.error during tests
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("clones when repo does not exist", async () => {
    // .git directory doesn't exist -> needs cloning
    vi.mocked(fs.existsSync).mockReturnValue(false);

    const result = await syncRepo(spec, options);

    expect(result.updated).toBe(true);
    expect(result.error).toBeUndefined();
    expect(mockGitInstance.clone).toHaveBeenCalledWith(
      expect.stringContaining("github.com/test-owner/test-repo"),
      expect.any(String),
      expect.arrayContaining(["--depth", "1"])
    );
  });

  it("clones a hash-shaped branch ref as a branch", async () => {
    const branchSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "deadbee",
    };
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockGitInstance.raw.mockResolvedValueOnce("0123456\trefs/heads/deadbee\n");

    const result = await syncRepo(branchSpec, options);

    expect(result.error).toBeUndefined();
    expect(mockGitInstance.clone).toHaveBeenCalledWith(
      expect.stringContaining("github.com/test-owner/test-repo"),
      expect.any(String),
      expect.arrayContaining(["--depth", "1", "--branch", "deadbee"])
    );
    expect(mockGitInstance.fetch).not.toHaveBeenCalled();
    expect(mockGitInstance.checkout).not.toHaveBeenCalled();
  });

  it("fetches a hash-shaped commit ref after cloning without --branch", async () => {
    const commitSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "deadbee",
    };
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockGitInstance.raw.mockResolvedValueOnce("");

    const result = await syncRepo(commitSpec, options);

    expect(result.error).toBeUndefined();
    const cloneOptions = mockGitInstance.clone.mock.calls[0][2] as string[];
    expect(cloneOptions).not.toContain("--branch");
    expect(mockGitInstance.fetch).toHaveBeenCalledWith(["origin", "deadbee"]);
    expect(mockGitInstance.checkout).toHaveBeenCalledWith("deadbee");
  });

  it("reuses an existing cache during startup without pulling", async () => {
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));

    const result = await syncRepo(spec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(false);
    expect(result.error).toBeUndefined();
    expect(mockGitInstance.clone).not.toHaveBeenCalled();
    expect(mockGitInstance.pull).not.toHaveBeenCalled();
  });

  it("reuses an existing cache during startup when the configured subpath exists", async () => {
    const subpathSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      subpath: "skills/team",
    };
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => String(p).endsWith(".git") || String(p).endsWith("skills/team"),
    );

    const result = await syncRepo(subpathSpec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(false);
    expect(result.error).toBeUndefined();
    expect(mockGitInstance.pull).not.toHaveBeenCalled();
  });

  it("pulls updates during startup when the cached ref matches but the configured subpath is missing", async () => {
    const subpathSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      subpath: "skills/new-dir",
    };
    let pulled = false;
    vi.mocked(fs.existsSync).mockImplementation((p) => {
      const pathStr = String(p);
      if (pathStr.endsWith(".git")) return true;
      if (pathStr.endsWith("skills/new-dir")) return pulled;
      return false;
    });
    mockGitInstance.pull.mockImplementationOnce(async () => {
      pulled = true;
    });
    mockGitInstance.revparse
      .mockResolvedValueOnce("before-head")
      .mockResolvedValueOnce("after-head");

    const result = await syncRepo(subpathSpec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(true);
    expect(result.error).toBeUndefined();
    expect(mockGitInstance.pull).toHaveBeenCalledWith("origin", "main", ["--ff-only"]);
  });

  it("reports a missing subpath error when the subpath is still absent after pulling", async () => {
    const subpathSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      subpath: "skills/missing-dir",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));

    const result = await syncRepo(subpathSpec, { ...options, skipIfExists: true });

    expect(mockGitInstance.pull).toHaveBeenCalledWith("origin", "main", ["--ff-only"]);
    expect(result.error).toContain("Subpath not found in repository: skills/missing-dir");
  });

  it("places repository sync locks outside repository clone paths", async () => {
    const baseSpec: GitHubRepoSpec = { owner: "owner", repo: "foo" };
    const siblingSpec: GitHubRepoSpec = { owner: "owner", repo: "foo.skilljack-lock" };

    await syncRepo(baseSpec, options);

    const expectedLockPath = getRepoLockPath(baseSpec, options.cacheDir, "sync");
    expect(withFileLock).toHaveBeenCalledWith(expectedLockPath, expect.any(Function));
    expect(expectedLockPath).not.toBe(getRepoClonePath(siblingSpec, options.cacheDir));
  });

  it("pulls when repo already exists", async () => {
    // .git directory exists -> pull instead of clone
    vi.mocked(fs.existsSync).mockImplementation((p) => {
      const pathStr = String(p);
      return pathStr.endsWith(".git");
    });
    mockGitInstance.revparse
      .mockResolvedValueOnce("before-head")
      .mockResolvedValueOnce("after-head");

    const result = await syncRepo(spec, options);

    expect(result.updated).toBe(true);
    expect(mockGitInstance.clone).not.toHaveBeenCalled();
  });

  it("skips pull for commit hash refs", async () => {
    const pinnedSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "abc1234",
    };

    vi.mocked(fs.existsSync).mockImplementation((p) => {
      const pathStr = String(p);
      return pathStr.endsWith(".git");
    });
    mockGitInstance.tags.mockResolvedValue({ all: [] });

    const result = await syncRepo(pinnedSpec, options);

    expect(result.updated).toBe(false);
    expect(mockGitInstance.fetch).toHaveBeenCalledWith(["origin", "abc1234"]);
    expect(mockGitInstance.checkout).toHaveBeenCalledWith("abc1234");
    expect(mockGitInstance.pull).not.toHaveBeenCalled();
  });

  it("skips pull for tag refs", async () => {
    const tagSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "v1.0.0",
    };

    vi.mocked(fs.existsSync).mockImplementation((p) => {
      const pathStr = String(p);
      return pathStr.endsWith(".git");
    });
    mockGitInstance.tags.mockResolvedValue({ all: ["v1.0.0", "v2.0.0"] });

    const result = await syncRepo(tagSpec, options);

    expect(result.updated).toBe(false);
    expect(mockGitInstance.checkout).toHaveBeenCalledWith("v1.0.0");
    expect(mockGitInstance.pull).not.toHaveBeenCalled();
  });

  it("pulls updates for a hash-shaped branch ref", async () => {
    const branchSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "deadbee",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: [] });
    mockGitInstance.branchLocal.mockResolvedValue({
      current: "deadbee",
      all: ["deadbee"],
      branches: {},
    });
    mockGitInstance.revparse
      .mockResolvedValueOnce("before-head")
      .mockResolvedValueOnce("after-head");

    const result = await syncRepo(branchSpec, options);

    expect(result.updated).toBe(true);
    expect(mockGitInstance.fetch).toHaveBeenCalledWith(["origin", "deadbee"]);
    expect(mockGitInstance.checkout).toHaveBeenCalledWith("deadbee");
    expect(mockGitInstance.pull).toHaveBeenCalledWith("origin", "deadbee", ["--ff-only"]);
  });

  it("reuses a cached hash-shaped branch ref during startup", async () => {
    const branchSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "deadbee",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: [] });
    mockGitInstance.branchLocal.mockResolvedValue({
      current: "deadbee",
      all: ["deadbee"],
      branches: {},
    });

    const result = await syncRepo(branchSpec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(false);
    expect(result.error).toBeUndefined();
    expect(mockGitInstance.fetch).not.toHaveBeenCalled();
    expect(mockGitInstance.pull).not.toHaveBeenCalled();
  });

  it("checks a hash-shaped branch ref for remote updates", async () => {
    const branchSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "deadbee",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: [] });
    mockGitInstance.branchLocal.mockResolvedValue({
      current: "deadbee",
      all: ["deadbee"],
      branches: {},
    });
    mockGitInstance.revparse
      .mockResolvedValueOnce("local-head")
      .mockResolvedValueOnce("remote-head");

    expect(await hasRemoteUpdates(branchSpec, options)).toBe(true);
    expect(mockGitInstance.fetch).toHaveBeenCalledWith(["origin"]);
  });

  it("treats a commit hash ref as pinned when polling for updates", async () => {
    const commitSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "abc1234",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: [] });
    mockGitInstance.branchLocal.mockResolvedValue({
      current: "main",
      all: ["main"],
      branches: {},
    });

    expect(await hasRemoteUpdates(commitSpec, options)).toBe(false);
    expect(mockGitInstance.fetch).not.toHaveBeenCalled();
  });

  it("treats a cached version-shaped tag ref as pinned when polling for updates", async () => {
    const tagSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "v1.2.3",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: ["v1.2.3"] });

    expect(await hasRemoteUpdates(tagSpec, options)).toBe(false);
    expect(mockGitInstance.fetch).not.toHaveBeenCalled();
  });

  it("checks a version-shaped branch ref for remote updates", async () => {
    const branchSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "v1.2.3",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: [] });
    mockGitInstance.revparse
      .mockResolvedValueOnce("local-head")
      .mockResolvedValueOnce("remote-head");

    expect(await hasRemoteUpdates(branchSpec, options)).toBe(true);
    expect(mockGitInstance.fetch).toHaveBeenCalledWith(["origin"]);
  });

  it("does not reuse an existing cache when the configured branch differs", async () => {
    const branchSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "release",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.branchLocal.mockResolvedValue({ current: "main", all: ["main"], branches: {} });
    mockGitInstance.tags.mockResolvedValue({ all: [] });

    await syncRepo(branchSpec, { ...options, skipIfExists: true });

    expect(mockGitInstance.fetch).toHaveBeenCalledWith(["origin", "release"]);
    expect(mockGitInstance.checkout).toHaveBeenCalledWith("release");
    expect(mockGitInstance.pull).toHaveBeenCalledWith("origin", "release", ["--ff-only"]);
  });

  it("reuses a cache when the configured tag already matches HEAD", async () => {
    const tagSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "v1.0.0",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: ["v1.0.0"] });
    mockGitInstance.revparse.mockResolvedValue("tag-head");

    const result = await syncRepo(tagSpec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(false);
    expect(mockGitInstance.fetch).not.toHaveBeenCalled();
    expect(mockGitInstance.checkout).not.toHaveBeenCalled();
  });

  it("checks out the configured tag when the cached tag differs", async () => {
    const tagSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "v2.0.0",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: ["v1.0.0", "v2.0.0"] });
    mockGitInstance.revparse
      .mockResolvedValueOnce("old-head")
      .mockResolvedValueOnce("new-tag-head")
      .mockResolvedValueOnce("old-head")
      .mockResolvedValueOnce("new-tag-head");

    const result = await syncRepo(tagSpec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(true);
    expect(mockGitInstance.checkout).toHaveBeenCalledWith("v2.0.0");
    expect(mockGitInstance.pull).not.toHaveBeenCalled();
  });

  it("reuses a cached version-shaped branch ref during startup", async () => {
    const branchSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "v1.2.3",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: [] });
    mockGitInstance.branchLocal.mockResolvedValue({
      current: "v1.2.3",
      all: ["v1.2.3"],
      branches: {},
    });

    const result = await syncRepo(branchSpec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(false);
    expect(result.error).toBeUndefined();
    expect(mockGitInstance.fetch).not.toHaveBeenCalled();
    expect(mockGitInstance.checkout).not.toHaveBeenCalled();
    expect(mockGitInstance.pull).not.toHaveBeenCalled();
  });

  it("pulls updates for a version-shaped branch ref instead of fetching a tag", async () => {
    const branchSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "v1.2.3",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: [] });
    mockGitInstance.branchLocal.mockResolvedValue({
      current: "main",
      all: ["main"],
      branches: {},
    });
    mockGitInstance.raw.mockResolvedValue("abc1234\trefs/heads/v1.2.3\n");
    mockGitInstance.revparse
      .mockResolvedValueOnce("before-head")
      .mockResolvedValueOnce("after-head");

    const result = await syncRepo(branchSpec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(true);
    expect(result.error).toBeUndefined();
    expect(mockGitInstance.fetch).toHaveBeenCalledWith(["origin", "v1.2.3"]);
    expect(mockGitInstance.checkout).toHaveBeenCalledWith("v1.2.3");
    expect(mockGitInstance.pull).toHaveBeenCalledWith("origin", "v1.2.3", ["--ff-only"]);
  });

  it("fetches and checks out an uncached remote tag ref", async () => {
    const tagSpec: GitHubRepoSpec = {
      owner: "test-owner",
      repo: "test-repo",
      ref: "v2.0.0",
    };
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith(".git"));
    mockGitInstance.tags.mockResolvedValue({ all: [] });
    mockGitInstance.branchLocal.mockResolvedValue({
      current: "main",
      all: ["main"],
      branches: {},
    });
    mockGitInstance.raw.mockResolvedValue("def5678\trefs/tags/v2.0.0\n");
    mockGitInstance.revparse
      .mockResolvedValueOnce("before-head")
      .mockResolvedValueOnce("after-head");

    const result = await syncRepo(tagSpec, { ...options, skipIfExists: true });

    expect(result.updated).toBe(true);
    expect(result.error).toBeUndefined();
    expect(mockGitInstance.fetch).toHaveBeenCalledWith([
      "origin",
      "refs/tags/v2.0.0:refs/tags/v2.0.0",
    ]);
    expect(mockGitInstance.checkout).toHaveBeenCalledWith("v2.0.0");
    expect(mockGitInstance.pull).not.toHaveBeenCalled();
  });

  it("returns a per-source error when lock acquisition fails", async () => {
    withFileLock.mockRejectedValueOnce(new Error("EACCES: permission denied"));

    const result = await syncRepo(spec, options);

    expect(result.updated).toBe(false);
    expect(result.error).toContain("EACCES: permission denied");
  });

  it("returns error for auth failures", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockGitInstance.clone.mockRejectedValue(new Error("Authentication failed"));

    const result = await syncRepo(spec, options);

    expect(result.error).toContain("Authentication failed");
  });

  it("returns error for 404s", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockGitInstance.clone.mockRejectedValue(new Error("not found (404)"));

    const result = await syncRepo(spec, options);

    expect(result.error).toContain("not found");
  });

});

describe("syncAllRepos", () => {
  const options: SyncOptions = { cacheDir: "/cache" };

  beforeEach(() => {
    vi.clearAllMocks();
    withFileLock.mockImplementation(
      async (_lockPath: string, operation: () => Promise<unknown>) => operation(),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("syncs multiple repos sequentially", async () => {
    const specs: GitHubRepoSpec[] = [
      { owner: "owner1", repo: "repo1" },
      { owner: "owner2", repo: "repo2" },
    ];

    const results = await syncAllRepos(specs, options);

    expect(results).toHaveLength(2);
    expect(results[0].spec.owner).toBe("owner1");
    expect(results[1].spec.owner).toBe("owner2");
  });

  it("continues syncing remaining repos when one repo fails to acquire its lock", async () => {
    const specs: GitHubRepoSpec[] = [
      { owner: "owner1", repo: "repo1" },
      { owner: "owner2", repo: "repo2" },
    ];
    withFileLock.mockRejectedValueOnce(new Error("Timed out waiting for filesystem lock"));

    const results = await syncAllRepos(specs, options);

    expect(results).toHaveLength(2);
    expect(results[0].error).toContain("Timed out waiting for filesystem lock");
    expect(results[1].error).toBeUndefined();
    expect(results[1].updated).toBe(true);
  });

});
