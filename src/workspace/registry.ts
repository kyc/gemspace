import { randomBytes } from "node:crypto";
import { lstat, opendir, readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { ServerConfig } from "../config.js";
import type { GemspaceDatabase, WorkspaceMode, WorkspaceSessionRecord } from "../db.js";
import { logEvent } from "../logger.js";
import {
  checkWorktreeDirty,
  createManagedWorktree,
  isPathInsideManagedWorktreeRoot,
  pruneOrphanedManagedWorktrees,
  removeManagedWorktree,
  type ManagedWorktreeInfo,
  type PruneOrphanedWorktreesResult,
} from "./git-worktrees.js";
import {
  AccessDeniedError,
  isMissingPathError,
  resolveCanonicalAllowedPath,
  resolvePathInsideCanonicalRoot,
} from "./roots.js";
import { collectWorkspaceSnapshot, type WorkspaceSnapshot } from "./snapshot.js";

const INSTRUCTION_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;
const IGNORED_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target",
]);
const MAX_NESTED_SCAN_DEPTH = 4;
const MAX_NESTED_INSTRUCTION_FILES = 32;
const MAX_INSTRUCTION_FILE_BYTES = 64 * 1024;
const MAX_TOP_LEVEL_ENTRIES = 100;

export interface LoadedAgentsFile {
  path: string;
  content: string;
}

interface RootInstructionLoadResult {
  loaded: LoadedAgentsFile[];
  /** Instruction files that were symbolic links and therefore not loaded. */
  skippedSymlinks: string[];
}

export interface TopLevelEntry {
  name: string;
  kind: "dir" | "file" | "symlink" | "other";
}

export interface Workspace {
  id: string;
  root: string;
  canonicalRoot: string;
  mode: WorkspaceMode;
  sourceRoot?: string;
  baseRef?: string;
  baseSha?: string;
  worktree?: ManagedWorktreeInfo;
}

export interface OpenWorkspaceResult {
  workspace: Workspace;
  reused: boolean;
  topLevelEntries: TopLevelEntry[];
  agentsFiles: LoadedAgentsFile[];
  skippedInstructionSymlinks: string[];
  availableAgentsFiles: string[];
  snapshot?: WorkspaceSnapshot;
}

export class WorkspaceNotFoundError extends Error {
  constructor(workspaceId: string) {
    super(`Unknown or closed workspace_id: ${workspaceId}. Call open_workspace first.`);
    this.name = "WorkspaceNotFoundError";
  }
}

export class WorkspaceRegistry {
  private readonly cache = new Map<string, Workspace>();
  private readonly pendingCheckoutOpens = new Map<string, Promise<OpenWorkspaceResult>>();

  constructor(
    private readonly config: ServerConfig,
    private readonly db: GemspaceDatabase,
  ) {}

  async openWorkspace(input: {
    path: string;
    mode?: WorkspaceMode;
    baseRef?: string;
    branch?: string;
  }): Promise<OpenWorkspaceResult> {
    const mode: WorkspaceMode = input.mode ?? "checkout";

    const canonicalInputRoot = await resolveCanonicalAllowedPath(
      input.path,
      process.cwd(),
      this.config.allowedRoots,
    );

    const stats = await stat(canonicalInputRoot).catch((error) => {
      if (isMissingPathError(error)) {
        throw new Error(`Workspace directory does not exist: ${input.path}`);
      }
      throw error;
    });

    if (!stats.isDirectory()) {
      throw new Error(`Workspace path is not a directory: ${input.path}`);
    }

    if (mode === "checkout") {
      const pending = this.pendingCheckoutOpens.get(canonicalInputRoot);
      if (pending) {
        const result = await pending;
        return { ...result, reused: true };
      }

      const openPromise = this.openCheckoutWorkspace(canonicalInputRoot);
      this.pendingCheckoutOpens.set(canonicalInputRoot, openPromise);
      try {
        return await openPromise;
      } finally {
        if (this.pendingCheckoutOpens.get(canonicalInputRoot) === openPromise) {
          this.pendingCheckoutOpens.delete(canonicalInputRoot);
        }
      }
    }

    const nowIso = new Date().toISOString();
    const id = `ws_${randomBytes(5).toString("hex")}`;
    const worktree = await createManagedWorktree({
      sourcePath: canonicalInputRoot,
      workspaceId: id,
      allowedRoots: this.config.allowedRoots,
      worktreeRoot: this.config.worktreeRoot,
      baseRef: input.baseRef,
      branch: input.branch,
    });

    const record: WorkspaceSessionRecord = {
      id,
      root: worktree.path,
      canonicalRoot: worktree.path,
      mode: "worktree",
      sourceRoot: worktree.sourceRoot,
      baseRef: worktree.baseRef,
      baseSha: worktree.baseSha,
      status: "active",
      createdAt: nowIso,
      lastUsedAt: nowIso,
    };
    this.db.upsertWorkspaceSession(record);
    const workspace: Workspace = { ...sessionToWorkspace(record), worktree };
    this.cache.set(workspace.id, workspace);

    return this.buildOpenWorkspaceResult(workspace, false);
  }

  private async openCheckoutWorkspace(canonicalInputRoot: string): Promise<OpenWorkspaceResult> {
    const nowIso = new Date().toISOString();
    let workspace: Workspace;
    let reused = false;

    const existing = this.db.findActiveCheckoutByCanonicalRoot(canonicalInputRoot);
    if (existing) {
      workspace = sessionToWorkspace(existing);
      this.db.touchWorkspaceSession(existing.id, nowIso);
      reused = true;
    } else {
      const id = `ws_${randomBytes(5).toString("hex")}`;
      const record: WorkspaceSessionRecord = {
        id,
        root: canonicalInputRoot,
        canonicalRoot: canonicalInputRoot,
        mode: "checkout",
        status: "active",
        createdAt: nowIso,
        lastUsedAt: nowIso,
      };
      this.db.upsertWorkspaceSession(record);
      workspace = sessionToWorkspace(record);
    }

    this.cache.set(workspace.id, workspace);
    return this.buildOpenWorkspaceResult(workspace, reused);
  }

  private async buildOpenWorkspaceResult(
    workspace: Workspace,
    reused: boolean,
  ): Promise<OpenWorkspaceResult> {
    const [topLevelEntries, instructionResult, availableAgentsFiles, snapshot] = await Promise.all([
      listTopLevelEntries(workspace.canonicalRoot),
      loadRootInstructionFiles(workspace.canonicalRoot),
      discoverNestedInstructionFiles(workspace.canonicalRoot),
      collectWorkspaceSnapshot(workspace.canonicalRoot),
    ]);

    if (instructionResult.skippedSymlinks.length > 0) {
      logEvent(this.config.logging, "warn", "agents_file_symlink_skipped", {
        workspaceId: workspace.id,
        root: workspace.canonicalRoot,
        files: instructionResult.skippedSymlinks,
      });
    }

    return {
      workspace,
      reused,
      topLevelEntries,
      agentsFiles: instructionResult.loaded,
      skippedInstructionSymlinks: instructionResult.skippedSymlinks,
      availableAgentsFiles,
      ...(snapshot ? { snapshot } : {}),
    };
  }

  async closeWorkspace(
    workspaceId: string,
    options: { removeWorktree?: boolean; force?: boolean } = {},
  ): Promise<void> {
    const cached = this.cache.get(workspaceId);
    const session = cached
      ? {
          id: cached.id,
          root: cached.root,
          canonicalRoot: cached.canonicalRoot,
          mode: cached.mode,
          sourceRoot: cached.sourceRoot,
          status: "active" as const,
        }
      : this.db.getWorkspaceSession(workspaceId);

    if (!session || session.status !== "active") {
      throw new WorkspaceNotFoundError(workspaceId);
    }

    if (
      session.mode === "worktree" &&
      (options.removeWorktree ?? true) &&
      session.sourceRoot
    ) {
      await removeManagedWorktree({
        sourceRoot: session.sourceRoot,
        worktreePath: session.canonicalRoot,
        worktreeRoot: this.config.worktreeRoot,
        force: options.force,
      });
    }

    this.cache.delete(workspaceId);
    this.db.closeWorkspaceSession(workspaceId);
  }

  async pruneOrphanedWorktrees(options: { dryRun?: boolean } = {}): Promise<PruneOrphanedWorktreesResult> {
    const activeSessions = this.db.listActiveWorkspaceSessions("worktree");
    const activePaths = new Set(activeSessions.map((s) => s.canonicalRoot));
    return pruneOrphanedManagedWorktrees({
      worktreeRoot: this.config.worktreeRoot,
      activeWorktreePaths: activePaths,
      dryRun: options.dryRun,
    });
  }

  async pruneStaleWorktrees(options: {
    maxIdleMs: number;
    dryRun?: boolean;
    nowMs?: number;
    /** "skip" (default) keeps stale worktrees with uncommitted changes; "force" removes them anyway. */
    dirtyPolicy?: "skip" | "force";
    isBusy?: (workspaceId: string, session: WorkspaceSessionRecord) => boolean | Promise<boolean>;
  }): Promise<{ closed: string[]; skippedBusy: string[]; skippedDirty: string[]; errors: string[] }> {
    if (options.maxIdleMs <= 0) {
      return { closed: [], skippedBusy: [], skippedDirty: [], errors: [] };
    }
    const cutoffIso = new Date((options.nowMs ?? Date.now()) - options.maxIdleMs).toISOString();
    const dirtyPolicy = options.dirtyPolicy ?? "skip";
    const staleSessions = this.db.listStaleActiveWorktreeSessions(cutoffIso);
    const closed: string[] = [];
    const skippedBusy: string[] = [];
    const skippedDirty: string[] = [];
    const errors: string[] = [];

    for (const session of staleSessions) {
      if (await options.isBusy?.(session.id, session)) {
        skippedBusy.push(session.canonicalRoot);
        continue;
      }
      // A stale worktree with uncommitted work is user data: refuse to
      // force-remove it unless the caller explicitly opted in.
      if (dirtyPolicy !== "force" && (await checkWorktreeDirty(session.canonicalRoot))) {
        skippedDirty.push(session.canonicalRoot);
        continue;
      }
      if (options.dryRun) {
        closed.push(session.canonicalRoot);
        continue;
      }
      try {
        await this.closeWorkspace(session.id, { removeWorktree: true, force: true });
        closed.push(session.canonicalRoot);
      } catch (error) {
        errors.push(
          `Failed to prune stale worktree ${session.id} (${session.canonicalRoot}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return { closed, skippedBusy, skippedDirty, errors };
  }

  async getWorkspace(workspaceId: string): Promise<Workspace> {
    const cached = this.cache.get(workspaceId);
    if (cached) {
      await this.assertWorkspaceStillValid(cached);
      this.db.touchWorkspaceSession(cached.id);
      return cached;
    }

    const session = this.db.getWorkspaceSession(workspaceId);
    if (!session || session.status !== "active") {
      throw new WorkspaceNotFoundError(workspaceId);
    }

    const workspace = sessionToWorkspace(session);
    await this.assertWorkspaceStillValid(workspace);
    this.cache.set(workspace.id, workspace);
    this.db.touchWorkspaceSession(workspace.id);
    return workspace;
  }

  async resolvePath(workspace: Workspace, relativeOrAbsolutePath: string): Promise<string> {
    return resolvePathInsideCanonicalRoot(
      relativeOrAbsolutePath,
      workspace.root,
      workspace.root,
      workspace.canonicalRoot,
    );
  }

  async resolveWorkingDirectory(workspace: Workspace, subdir?: string): Promise<string> {
    if (!subdir || subdir === ".") {
      return workspace.canonicalRoot;
    }
    const target = await this.resolvePath(workspace, subdir);
    const stats = await stat(target).catch((error) => {
      if (isMissingPathError(error)) {
        throw new Error(`Working directory does not exist: ${subdir}`);
      }
      throw error;
    });
    if (!stats.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${subdir}`);
    }
    return target;
  }

  toWorkspaceRelativePath(workspace: Workspace, absolutePath: string): string {
    const rel = relative(workspace.canonicalRoot, absolutePath);
    return rel === "" ? "." : rel.split(sep).join("/");
  }

  private async assertWorkspaceStillValid(workspace: Workspace): Promise<void> {
    if (workspace.mode === "worktree") {
      if (!workspace.sourceRoot) {
        this.cache.delete(workspace.id);
        throw new AccessDeniedError(`Managed worktree workspace is missing sourceRoot: ${workspace.id}`);
      }
      await resolveCanonicalAllowedPath(
        workspace.sourceRoot,
        workspace.sourceRoot,
        this.config.allowedRoots,
      );
      const stats = await stat(workspace.canonicalRoot).catch(() => undefined);
      if (!stats?.isDirectory()) {
        this.cache.delete(workspace.id);
        this.db.closeWorkspaceSession(workspace.id);
        throw new WorkspaceNotFoundError(workspace.id);
      }
      const insideManaged = await isPathInsideManagedWorktreeRoot(
        workspace.canonicalRoot,
        this.config.worktreeRoot,
      );
      if (!insideManaged) {
        this.cache.delete(workspace.id);
        throw new AccessDeniedError(`Worktree root is outside managed worktreeRoot: ${workspace.id}`);
      }
      return;
    }

    const resolved = await resolveCanonicalAllowedPath(
      workspace.canonicalRoot,
      workspace.canonicalRoot,
      this.config.allowedRoots,
    );
    if (resolved !== workspace.canonicalRoot) {
      this.cache.delete(workspace.id);
      throw new AccessDeniedError(`Workspace root changed unexpectedly: ${workspace.id}`);
    }
    const stats = await stat(workspace.canonicalRoot).catch(() => undefined);
    if (!stats?.isDirectory()) {
      this.cache.delete(workspace.id);
      this.db.closeWorkspaceSession(workspace.id);
      throw new WorkspaceNotFoundError(workspace.id);
    }
  }
}

function sessionToWorkspace(record: WorkspaceSessionRecord): Workspace {
  return {
    id: record.id,
    root: record.root,
    canonicalRoot: record.canonicalRoot,
    mode: record.mode,
    sourceRoot: record.sourceRoot,
    baseRef: record.baseRef,
    baseSha: record.baseSha,
  };
}

async function listTopLevelEntries(root: string): Promise<TopLevelEntry[]> {
  const entries = await readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.name !== ".git")
    .sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1;
      const bDir = b.isDirectory() ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.name.localeCompare(b.name);
    })
    .slice(0, MAX_TOP_LEVEL_ENTRIES)
    .map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory()
        ? "dir"
        : entry.isFile()
          ? "file"
          : entry.isSymbolicLink()
            ? "symlink"
            : "other",
    }));
}

async function loadRootInstructionFiles(root: string): Promise<RootInstructionLoadResult> {
  const loaded: LoadedAgentsFile[] = [];
  const skippedSymlinks: string[] = [];

  for (const filename of INSTRUCTION_FILENAMES) {
    const fullPath = join(root, filename);
    try {
      // lstat (never follow symlinks): an instruction file that is a symbolic
      // link could point outside the workspace and exfiltrate local file
      // contents into the model context, so it is skipped and reported.
      const linkStats = await lstat(fullPath);
      // A dangling symlink still shows up in lstat, so check the link first.
      if (linkStats.isSymbolicLink()) {
        skippedSymlinks.push(filename);
        continue;
      }
      if (!linkStats.isFile()) continue;
      let content = await readFile(fullPath, "utf8");
      if (Buffer.byteLength(content, "utf8") > MAX_INSTRUCTION_FILE_BYTES) {
        content = `${content.slice(0, MAX_INSTRUCTION_FILE_BYTES)}\n... [truncated]`;
      }
      loaded.push({ path: filename, content });
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }

  return { loaded, skippedSymlinks };
}

async function discoverNestedInstructionFiles(root: string): Promise<string[]> {
  const found: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_NESTED_SCAN_DEPTH || found.length >= MAX_NESTED_INSTRUCTION_FILES) return;

    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      return;
    }

    const subdirs: string[] = [];
    for await (const entry of handle) {
      if (found.length >= MAX_NESTED_INSTRUCTION_FILES) break;
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (!IGNORED_SCAN_DIRS.has(entry.name)) {
          subdirs.push(join(dir, entry.name));
        }
      } else if (
        depth > 0 &&
        entry.isFile() &&
        (entry.name === "AGENTS.md" || entry.name === "CLAUDE.md")
      ) {
        const rel = relative(root, join(dir, entry.name)).split(sep).join("/");
        found.push(rel);
      }
    }

    subdirs.sort((a, b) => a.localeCompare(b));
    for (const subdir of subdirs) {
      if (found.length >= MAX_NESTED_INSTRUCTION_FILES) break;
      await walk(subdir, depth + 1);
    }
  }

  await walk(root, 0);
  return found.sort((a, b) => a.localeCompare(b));
}
