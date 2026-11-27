import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  defaultGemspaceConfig,
  loadConfig,
  writeGemspaceAuth,
  writeGemspaceConfig,
} from "../src/config.js";
import { GemspaceDatabase } from "../src/db.js";
import { createApp } from "../src/http/app.js";
import {
  ensureCanonicalWorktreeRoot,
  listGitWorktrees,
  ManagedWorktreeError,
  pruneOrphanedManagedWorktrees,
  removeManagedWorktree,
} from "../src/workspace/git-worktrees.js";
import { WorkspaceNotFoundError, WorkspaceRegistry } from "../src/workspace/registry.js";

const execFileAsync = promisify(execFile);

async function initSampleGitRepo(repoDir: string): Promise<{ firstSha: string; secondSha: string }> {
  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "wt@gemspace.invalid"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "GemSpace Worktree Test"], { cwd: repoDir });

  await writeFile(join(repoDir, "AGENTS.md"), "# Worktree Repo Rules\n", "utf8");
  await writeFile(join(repoDir, "app.txt"), "version-1\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "v1"], { cwd: repoDir });
  const firstSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();
  await execFileAsync("git", ["tag", "v1.0"], { cwd: repoDir });

  await writeFile(join(repoDir, "app.txt"), "version-2\n", "utf8");
  await execFileAsync("git", ["add", "app.txt"], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "v2"], { cwd: repoDir });
  const secondSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();

  return { firstSha, secondSha };
}

// Creates a realistic orphan: a genuine git worktree with gemspace naming whose
// workspace session no longer exists (e.g. after a lost/corrupted state DB).
async function createAbandonedWorktree(
  repoDir: string,
  worktreeRoot: string,
  wsId: string,
): Promise<string> {
  const target = join(worktreeRoot, `demo-repo-${wsId}`);
  await execFileAsync("git", ["worktree", "add", "--detach", "--", target, "HEAD"], {
    cwd: repoDir,
  });
  return target;
}

async function createWorktreeFixture() {
  const root = await mkdtemp(join(tmpdir(), "gemspace-wt-test-"));
  const allowedRoot = join(root, "allowed");
  const repoDir = join(allowedRoot, "demo-repo");
  const nonGitDir = join(allowedRoot, "plain-dir");
  const outsideDir = join(root, "outside");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const worktreeRoot = join(root, "managed-worktrees");

  await mkdir(nonGitDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  const shas = await initSampleGitRepo(repoDir);

  const base = defaultGemspaceConfig();
  writeGemspaceConfig(configDir, {
    ...base,
    storage: { stateDir },
    workspaces: {
      allowedRoots: [allowedRoot],
      worktreeRoot,
    },
    logging: { ...base.logging, level: "silent", requests: false, toolCalls: false },
    agentd: { ...base.agentd, enabled: false },
  });
  writeGemspaceAuth(configDir, "worktree-test-owner-password-123456");

  const config = loadConfig({
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  });

  const running = createApp({ config });
  const clientId = "gemspace-wt-client";
  running.db.saveClient({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: "Worktree Test",
    redirect_uris: ["https://gemini.google.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });

  const token = "wt-test-bearer";
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const resource = `${config.publicBaseUrl}/mcp`;
  running.db.saveTokenPair({
    accessTokenHash: createHash("sha256").update(token).digest("base64url"),
    accessToken: { clientId, scopes: ["gemspace"], expiresAt, resource },
    refreshTokenHash: createHash("sha256").update("wt-test-refresh").digest("base64url"),
    refreshToken: { clientId, scopes: ["gemspace"], expiresAt: expiresAt + 3600, resource },
  });

  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const baseUrl = ["http", "://", `127.0.0.1:${port}`].join("");

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `wt-${Math.random().toString(36).slice(2)}`,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const ct = res.headers.get("content-type") ?? "";
    const payload = ct.includes("text/event-stream")
      ? JSON.parse(
          (await res.text())
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data: "))
            .at(-1)!
            .slice(6),
        ) as Record<string, unknown>
      : ((await res.json()) as Record<string, unknown>);
    return payload.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };

  return {
    root,
    allowedRoot,
    repoDir,
    nonGitDir,
    outsideDir,
    worktreeRoot,
    stateDir,
    config,
    running,
    shas,
    callTool,
    cleanup: async () => {
      await running.close();
      listener.closeAllConnections();
      await new Promise<void>((resolveClose, rejectClose) =>
        listener.close((err) => (err ? rejectClose(err) : resolveClose())),
      );
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("open_workspace mode=worktree creates isolated detached worktrees, reports dirty source, and isolates writes", async (t) => {
  const fx = await createWorktreeFixture();
  t.after(() => fx.cleanup());

  // Make the source checkout dirty with an uncommitted change
  await writeFile(join(fx.repoDir, "app.txt"), "dirty-source-edit\n", "utf8");

  const opened1 = await fx.callTool("open_workspace", {
    path: fx.repoDir,
    mode: "worktree",
  });
  assert.notEqual(opened1.isError, true, opened1.content[0]?.text);
  const sc1 = opened1.structuredContent!;
  assert.equal(sc1.mode, "worktree");
  assert.equal(sc1.reused, false);
  assert.equal(sc1.source_root, fx.repoDir);

  const wt1 = sc1.worktree as {
    path: string;
    base_ref: string;
    base_sha: string;
    dirty_source: boolean;
    detached: boolean;
    managed: boolean;
  };
  assert.equal(wt1.base_ref, "HEAD");
  assert.equal(wt1.base_sha, fx.shas.secondSha);
  assert.equal(wt1.dirty_source, true);
  assert.equal(wt1.detached, true);
  assert.equal(wt1.managed, true);
  assert.ok(wt1.path.startsWith(fx.worktreeRoot));

  const wsId1 = String(sc1.workspace_id);

  // Reading app.txt inside worktree sees committed v2, NOT the dirty source edit
  const readRes = await fx.callTool("read_files", {
    workspace_id: wsId1,
    files: [{ path: "app.txt" }],
  });
  assert.notEqual(readRes.isError, true);
  const files = readRes.structuredContent?.files as Array<{ content?: string }>;
  assert.match(files[0]?.content ?? "", /1: version-2/);

  // Writing inside worktree does not affect the source checkout
  const writeRes = await fx.callTool("write_file", {
    workspace_id: wsId1,
    path: "isolated.txt",
    content: "only-in-worktree\n",
  });
  assert.notEqual(writeRes.isError, true);
  assert.equal(existsSync(join(fx.repoDir, "isolated.txt")), false);
  assert.equal(await readFile(join(wt1.path, "isolated.txt"), "utf8"), "only-in-worktree\n");

  // Path escape out of the managed worktree is still blocked
  const escapeRes = await fx.callTool("write_file", {
    workspace_id: wsId1,
    path: "../escaped.txt",
    content: "nope",
  });
  assert.equal(escapeRes.isError, true);

  // Second open_workspace(mode="worktree") creates a separate parallel worktree
  const opened2 = await fx.callTool("open_workspace", {
    path: fx.repoDir,
    mode: "worktree",
  });
  assert.notEqual(opened2.isError, true);
  assert.notEqual(opened2.structuredContent?.workspace_id, wsId1);
  assert.notEqual(opened2.structuredContent?.root, wt1.path);
  assert.equal(existsSync(join(String(opened2.structuredContent?.root), "isolated.txt")), false);
});

test("open_workspace mode=worktree supports custom base_ref, named branch, and rejects unsafe refs/non-git dirs", async (t) => {
  const fx = await createWorktreeFixture();
  t.after(() => fx.cleanup());

  // Open at historical tag v1.0 on a new named branch
  const opened = await fx.callTool("open_workspace", {
    path: fx.repoDir,
    mode: "worktree",
    base_ref: "v1.0",
    branch: "feat/from-v1",
  });
  assert.notEqual(opened.isError, true, opened.content[0]?.text);
  const sc = opened.structuredContent!;
  const wt = sc.worktree as {
    path: string;
    base_ref: string;
    base_sha: string;
    detached: boolean;
    branch?: string;
  };
  assert.equal(wt.base_ref, "v1.0");
  assert.equal(wt.base_sha, fx.shas.firstSha);
  assert.equal(wt.detached, false);
  assert.equal(wt.branch, "feat/from-v1");
  assert.equal(await readFile(join(wt.path, "app.txt"), "utf8"), "version-1\n");

  // git_status inside worktree shows the created branch
  const gitRes = await fx.callTool("git_status", {
    workspace_id: String(sc.workspace_id),
  });
  assert.equal(gitRes.structuredContent?.is_git_repo, true);
  assert.equal(gitRes.structuredContent?.branch, "feat/from-v1");

  // Duplicate branch name is rejected
  const dupBranch = await fx.callTool("open_workspace", {
    path: fx.repoDir,
    mode: "worktree",
    branch: "feat/from-v1",
  });
  assert.equal(dupBranch.isError, true);
  assert.match(dupBranch.content[0]?.text ?? "", /already exists/i);

  // Flag-like base_ref and branch are rejected
  const badRef = await fx.callTool("open_workspace", {
    path: fx.repoDir,
    mode: "worktree",
    base_ref: "--detach",
  });
  assert.equal(badRef.isError, true);

  const badBranch = await fx.callTool("open_workspace", {
    path: fx.repoDir,
    mode: "worktree",
    branch: "-evil",
  });
  assert.equal(badBranch.isError, true);

  // Non-git directory fails cleanly
  const nonGit = await fx.callTool("open_workspace", {
    path: fx.nonGitDir,
    mode: "worktree",
  });
  assert.equal(nonGit.isError, true);
  assert.match(nonGit.content[0]?.text ?? "", /Git repository/i);
});

test("Worktree lifecycle: persistence across restart, closeWorkspace removal, safety guard, and orphan pruning", async (t) => {
  const fx = await createWorktreeFixture();
  t.after(() => fx.cleanup());

  const opened = await fx.running.workspaces.openWorkspace({
    path: fx.repoDir,
    mode: "worktree",
  });
  const wsId = opened.workspace.id;
  const wtPath = opened.workspace.canonicalRoot;
  assert.equal(existsSync(wtPath), true);

  // Verify a fresh WorkspaceRegistry reading the same SQLite DB resolves the active worktree
  const db2 = new GemspaceDatabase(fx.stateDir);
  t.after(() => db2.close());
  const registry2 = new WorkspaceRegistry(fx.config, db2);
  const restored = await registry2.getWorkspace(wsId);
  assert.equal(restored.mode, "worktree");
  assert.equal(restored.canonicalRoot, wtPath);

  // Refusal to remove any path outside managed worktreeRoot
  await assert.rejects(
    () =>
      removeManagedWorktree({
        sourceRoot: fx.repoDir,
        worktreePath: fx.outsideDir,
        worktreeRoot: fx.worktreeRoot,
        force: true,
      }),
    (err: unknown) => err instanceof ManagedWorktreeError && err.code === "WORKTREE_PATH_UNSAFE",
  );

  // Orphan pruning: an abandoned managed worktree is removed, but foreign
  // directories inside the managed root are left untouched (H1 ownership guard).
  const orphanDir = await createAbandonedWorktree(fx.repoDir, fx.worktreeRoot, "ws_deadbeef01");
  const foreignDir = join(fx.worktreeRoot, "not-a-gemspace-worktree");
  await mkdir(foreignDir, { recursive: true });
  await writeFile(join(foreignDir, "precious.txt"), "do not delete me\n", "utf8");

  const pruneRes = await fx.running.workspaces.pruneOrphanedWorktrees();
  assert.deepEqual(pruneRes.pruned, [orphanDir]);
  assert.deepEqual(pruneRes.skippedForeign, [foreignDir]);
  assert.equal(existsSync(orphanDir), false);
  assert.equal(
    await readFile(join(foreignDir, "precious.txt"), "utf8"),
    "do not delete me\n",
    "Foreign directories inside worktreeRoot must never be pruned",
  );
  assert.ok(existsSync(join(fx.worktreeRoot, ".gemspace-managed")), "Ownership marker must exist");
  assert.equal(existsSync(wtPath), true, "Active worktree must not be pruned");

  // Close workspace removes the managed worktree from disk and git worktree list
  await fx.running.workspaces.closeWorkspace(wsId, { removeWorktree: true, force: true });
  assert.equal(existsSync(wtPath), false);

  const remaining = await listGitWorktrees(fx.repoDir);
  assert.equal(remaining.some((entry) => entry.path === wtPath), false);

  await assert.rejects(
    () => fx.running.workspaces.getWorkspace(wsId),
    WorkspaceNotFoundError,
  );
});

test("H1 ownership guard: foreign worktree roots are refused and never marked or cleaned", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemspace-wt-unmanaged-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // A foreign directory that happens to be configured as worktreeRoot
  const foreignRoot = join(root, "important-projects");
  const foreignProject = join(foreignRoot, "my-project");
  await mkdir(foreignProject, { recursive: true });
  await writeFile(join(foreignProject, "secret.txt"), "keep\n", "utf8");

  // Prune refuses and preserves everything on disk
  await assert.rejects(
    () => pruneOrphanedManagedWorktrees({ worktreeRoot: foreignRoot, activeWorktreePaths: new Set() }),
    (err: unknown) => err instanceof ManagedWorktreeError && err.code === "WORKTREE_ROOT_UNMANAGED",
  );
  assert.equal(await readFile(join(foreignProject, "secret.txt"), "utf8"), "keep\n");
  assert.equal(
    existsSync(join(foreignRoot, ".gemspace-managed")),
    false,
    "Foreign directories must never be silently claimed with a marker",
  );

  // The create/remove paths (ensureCanonicalWorktreeRoot) refuse the same directory
  await assert.rejects(
    () => ensureCanonicalWorktreeRoot(foreignRoot),
    (err: unknown) => err instanceof ManagedWorktreeError && err.code === "WORKTREE_ROOT_UNMANAGED",
  );

  // A stray file inside an otherwise-empty candidate root also blocks adoption
  const fileRoot = join(root, "file-root");
  await mkdir(fileRoot, { recursive: true });
  await writeFile(join(fileRoot, "notes.txt"), "stray\n", "utf8");
  await assert.rejects(
    () => ensureCanonicalWorktreeRoot(fileRoot),
    (err: unknown) => err instanceof ManagedWorktreeError && err.code === "WORKTREE_ROOT_UNMANAGED",
  );
});

test("Legacy worktree roots containing only managed worktrees are adopted and marked", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemspace-wt-adopt-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoDir = join(root, "repo");
  await initSampleGitRepo(repoDir);
  const wtRoot = join(root, "legacy-worktrees");
  await mkdir(wtRoot, { recursive: true });
  const abandoned = await createAbandonedWorktree(repoDir, wtRoot, "ws_aaaa000011");
  const abandonedReal = await realpath(abandoned);

  // Adoption requires every entry to look like a gemspace-managed worktree
  const canonical = await ensureCanonicalWorktreeRoot(wtRoot);
  assert.equal(canonical, await realpath(wtRoot));
  assert.ok(existsSync(join(wtRoot, ".gemspace-managed")), "Marker must be written on adoption");

  // The adopted root prunes the abandoned worktree normally
  const res = await pruneOrphanedManagedWorktrees({
    worktreeRoot: wtRoot,
    activeWorktreePaths: new Set(),
  });
  assert.deepEqual(res.pruned, [abandonedReal]);
  assert.equal(res.skippedForeign.length, 0);
  assert.equal(existsSync(abandoned), false);
});

test("H2: open_workspace refuses to load instruction files that are symbolic links", async (t) => {
  const fx = await createWorktreeFixture();
  t.after(() => fx.cleanup());

  // Simulate an untrusted repository: AGENTS.md is a symlink to a sensitive file
  // outside the workspace (the classic exfiltration vector).
  const secretPath = join(fx.root, "outside-secret.txt");
  await writeFile(secretPath, "TOP-SECRET-CONTENT\n", "utf8");
  await rm(join(fx.repoDir, "AGENTS.md"), { force: true });
  await symlink(secretPath, join(fx.repoDir, "AGENTS.md"));
  // A regular CLAUDE.md still loads
  await writeFile(join(fx.repoDir, "CLAUDE.md"), "# normal rules\n", "utf8");

  const opened = await fx.callTool("open_workspace", { path: fx.repoDir });
  assert.notEqual(opened.isError, true, opened.content[0]?.text);
  const sc = opened.structuredContent!;
  const agentsFiles = sc.agents_files as Array<{ path: string; content: string }>;
  const text = opened.content[0]?.text ?? "";

  assert.equal(
    agentsFiles.some((f) => f.path === "AGENTS.md"),
    false,
    "Symlinked AGENTS.md content must not be loaded",
  );
  assert.equal(text.includes("TOP-SECRET-CONTENT"), false);
  assert.ok(
    agentsFiles.some((f) => f.path === "CLAUDE.md" && f.content.includes("normal rules")),
    "Regular instruction files must still load",
  );
  assert.deepEqual(sc.skipped_instruction_files, ["AGENTS.md"]);
  assert.match(text, /Skipped instruction files.*AGENTS\.md/);
});

test("Concurrent checkout openWorkspace calls deduplicate into a single persisted session", async (t) => {
  const fx = await createWorktreeFixture();
  t.after(() => fx.cleanup());

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      fx.running.workspaces.openWorkspace({ path: fx.repoDir, mode: "checkout" }),
    ),
  );

  const uniqueIds = new Set(results.map((r) => r.workspace.id));
  assert.equal(uniqueIds.size, 1, "All concurrent opens must resolve to the same workspace_id");
  assert.equal(results.filter((r) => !r.reused).length, 1);
  assert.equal(results.filter((r) => r.reused).length, 4);

  const activeCheckouts = fx.running.db.listActiveWorkspaceSessions("checkout");
  assert.equal(activeCheckouts.length, 1);
});
