import { execFile } from "node:child_process";
import { chmod, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { expandHomePath } from "../config.js";
import { isMissingPathError, isPathInsideRoot, resolveCanonicalAllowedPath } from "./roots.js";

const execFileAsync = promisify(execFile);
const GIT_WORKTREE_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;

/** Ownership marker file written into the managed worktree root. */
const MANAGED_ROOT_MARKER = ".gemspace-managed";
/** Managed worktree directory names are `<repoSlug>-ws_<10 hex chars>`. */
const MANAGED_WORKTREE_NAME_RE = /-ws_[a-f0-9]{10}$/;

export type ManagedWorktreeErrorCode =
  | "NOT_A_GIT_REPO"
  | "SOURCE_OUTSIDE_ALLOWED_ROOTS"
  | "INVALID_BASE_REF"
  | "INVALID_BRANCH"
  | "WORKTREE_PATH_UNSAFE"
  | "WORKTREE_ROOT_UNMANAGED"
  | "WORKTREE_CREATE_FAILED"
  | "WORKTREE_REMOVE_FAILED";

export class ManagedWorktreeError extends Error {
  constructor(
    readonly code: ManagedWorktreeErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ManagedWorktreeError";
  }
}

export interface ManagedWorktreeInfo {
  /** Canonical path to the created worktree root. */
  path: string;
  /** Canonical path to the source Git repository top-level. */
  sourceRoot: string;
  /** Requested base ref (defaults to "HEAD"). */
  baseRef: string;
  /** Resolved 40-char (or 64-char SHA-256) commit hash. */
  baseSha: string;
  /** Whether the source checkout had uncommitted or untracked changes at creation time. */
  dirtySource: boolean;
  /** True when checked out in detached HEAD mode; false when checked out on a new branch. */
  detached: boolean;
  /** Created branch name when detached is false. */
  branch?: string;
  /** Always true for worktrees created and managed under worktreeRoot. */
  managed: true;
}

export interface CreateManagedWorktreeInput {
  sourcePath: string;
  workspaceId: string;
  allowedRoots: readonly string[];
  worktreeRoot: string;
  baseRef?: string;
  branch?: string;
}

export interface GitWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
  bare: boolean;
  prunable: boolean;
}

export async function createManagedWorktree(
  input: CreateManagedWorktreeInput,
): Promise<ManagedWorktreeInfo> {
  const baseRef = normalizeBaseRef(input.baseRef);
  const branch = input.branch !== undefined ? normalizeBranchName(input.branch) : undefined;

  const toplevelRun = await runGit(input.sourcePath, ["rev-parse", "--show-toplevel"]);
  if (!toplevelRun.ok || !toplevelRun.stdout.trim()) {
    throw new ManagedWorktreeError(
      "NOT_A_GIT_REPO",
      `Worktree mode requires a Git repository: ${input.sourcePath}`,
    );
  }

  let canonicalSourceRoot: string;
  try {
    canonicalSourceRoot = await resolveCanonicalAllowedPath(
      toplevelRun.stdout.trim(),
      input.sourcePath,
      input.allowedRoots,
    );
  } catch (cause) {
    throw new ManagedWorktreeError(
      "SOURCE_OUTSIDE_ALLOWED_ROOTS",
      "Git repository top-level is outside configured allowed roots.",
      { cause },
    );
  }

  const shaRun = await runGit(canonicalSourceRoot, [
    "rev-parse",
    "--verify",
    `${baseRef}^{commit}`,
  ]);
  if (!shaRun.ok || !shaRun.stdout.trim()) {
    throw new ManagedWorktreeError(
      "INVALID_BASE_REF",
      `Cannot resolve git base_ref "${baseRef}" to a commit in ${canonicalSourceRoot}: ${shaRun.stderr.trim() || "unknown ref"}`,
    );
  }
  const baseSha = shaRun.stdout.trim();

  if (branch) {
    const checkBranch = await runGit(canonicalSourceRoot, [
      "check-ref-format",
      "--branch",
      branch,
    ]);
    if (!checkBranch.ok) {
      throw new ManagedWorktreeError(
        "INVALID_BRANCH",
        `Invalid git branch name "${branch}".`,
      );
    }
    const existingBranch = await runGit(canonicalSourceRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    if (existingBranch.ok) {
      throw new ManagedWorktreeError(
        "INVALID_BRANCH",
        `Git branch "${branch}" already exists in ${canonicalSourceRoot}.`,
      );
    }
  }

  const statusRun = await runGit(canonicalSourceRoot, ["status", "--porcelain"]);
  const dirtySource = statusRun.ok && statusRun.stdout.trim().length > 0;

  const canonicalWorktreeRoot = await ensureCanonicalWorktreeRoot(input.worktreeRoot);
  const repoSlug = sanitizeSlug(basename(canonicalSourceRoot));
  const idSlug = sanitizeSlug(input.workspaceId);
  const targetPath = resolve(canonicalWorktreeRoot, `${repoSlug}-${idSlug}`);

  assertStrictlyInsideWorktreeRoot(targetPath, canonicalWorktreeRoot);

  const addArgs = branch
    ? ["worktree", "add", "-b", branch, "--", targetPath, baseSha]
    : ["worktree", "add", "--detach", "--", targetPath, baseSha];

  const addRun = await runGit(canonicalSourceRoot, addArgs);
  if (!addRun.ok) {
    throw new ManagedWorktreeError(
      "WORKTREE_CREATE_FAILED",
      `git worktree add failed: ${addRun.stderr.trim() || addRun.stdout.trim() || "unknown error"}`,
    );
  }

  let canonicalWorktreePath: string;
  try {
    canonicalWorktreePath = await realpath(targetPath);
    assertStrictlyInsideWorktreeRoot(canonicalWorktreePath, canonicalWorktreeRoot);
  } catch (cause) {
    // Best-effort cleanup if post-creation containment verification ever fails.
    await runGit(canonicalSourceRoot, ["worktree", "remove", "--force", "--", targetPath]).catch(
      () => undefined,
    );
    throw cause instanceof ManagedWorktreeError
      ? cause
      : new ManagedWorktreeError(
          "WORKTREE_PATH_UNSAFE",
          "Created worktree escaped the managed worktree root.",
          { cause },
        );
  }

  return {
    path: canonicalWorktreePath,
    sourceRoot: canonicalSourceRoot,
    baseRef,
    baseSha,
    dirtySource,
    detached: !branch,
    ...(branch ? { branch } : {}),
    managed: true,
  };
}

export async function removeManagedWorktree(options: {
  sourceRoot: string;
  worktreePath: string;
  worktreeRoot: string;
  force?: boolean;
}): Promise<void> {
  const canonicalWorktreeRoot = await ensureCanonicalWorktreeRoot(options.worktreeRoot);
  const resolvedTarget = await resolveTargetForRemoval(options.worktreePath, canonicalWorktreeRoot);
  assertStrictlyInsideWorktreeRoot(resolvedTarget, canonicalWorktreeRoot);

  const removeArgs = options.force
    ? ["worktree", "remove", "--force", "--", resolvedTarget]
    : ["worktree", "remove", "--", resolvedTarget];

  const removeRun = await runGit(options.sourceRoot, removeArgs);
  if (!removeRun.ok) {
    // If the directory was already removed externally, prune git metadata instead of failing.
    const exists = await stat(resolvedTarget).then(() => true, () => false);
    if (!exists) {
      await runGit(options.sourceRoot, ["worktree", "prune"]);
      return;
    }
    throw new ManagedWorktreeError(
      "WORKTREE_REMOVE_FAILED",
      `git worktree remove failed: ${removeRun.stderr.trim() || removeRun.stdout.trim() || "unknown error"}`,
    );
  }
}

export async function checkWorktreeDirty(worktreePath: string): Promise<boolean> {
  const run = await runGit(worktreePath, ["status", "--porcelain"]);
  return run.ok && run.stdout.trim().length > 0;
}

export async function listGitWorktrees(sourceRoot: string): Promise<GitWorktreeEntry[]> {
  const run = await runGit(sourceRoot, ["worktree", "list", "--porcelain"]);
  if (!run.ok) {
    throw new ManagedWorktreeError(
      "NOT_A_GIT_REPO",
      `git worktree list failed: ${run.stderr.trim() || "not a git repository"}`,
    );
  }

  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | undefined;

  const flush = () => {
    if (current) {
      entries.push(current);
      current = undefined;
    }
  };

  for (const rawLine of run.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = {
        path: line.slice("worktree ".length).trim(),
        detached: false,
        bare: false,
        prunable: false,
      };
    } else if (current) {
      if (line.startsWith("HEAD ")) {
        current.head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") {
        current.detached = true;
      } else if (line === "bare") {
        current.bare = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        current.prunable = true;
      }
    }
  }
  flush();
  return entries;
}

export async function ensureCanonicalWorktreeRoot(worktreeRoot: string): Promise<string> {
  const resolved = resolve(expandHomePath(worktreeRoot));
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  try {
    await chmod(resolved, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
  await ensureManagedRootMarker(resolved);
  return realpath(resolved);
}

/**
 * Writes the `.gemspace-managed` ownership marker into `dir`.
 *
 * A pre-existing directory is adopted only when every entry either already is
 * the marker or looks like a gemspace-managed worktree (`<slug>-ws_<hex>` with a
 * `.git` pointer into `<repo>/.git/worktrees/`). Anything foreign aborts so a
 * misconfigured `worktreeRoot` (e.g. pointing at a project directory) can never
 * be marked, chmod'ed, or cleaned by gemspace.
 */
async function ensureManagedRootMarker(dir: string, options?: { writeMarker?: boolean }): Promise<void> {
  const markerPath = join(dir, MANAGED_ROOT_MARKER);
  if (await stat(markerPath).then(() => true, () => false)) return;

  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === MANAGED_ROOT_MARKER) continue;
    if (!entry.isDirectory()) {
      throw new ManagedWorktreeError(
        "WORKTREE_ROOT_UNMANAGED",
        `Refusing to manage worktree root ${dir}: unexpected file "${entry.name}". Point workspaces.worktreeRoot at a directory dedicated to gemspace worktrees.`,
      );
    }
    if (!(await isManagedWorktreeDirectory(join(dir, entry.name)))) {
      throw new ManagedWorktreeError(
        "WORKTREE_ROOT_UNMANAGED",
        `Refusing to manage worktree root ${dir}: "${entry.name}" is not a gemspace-managed worktree. Point workspaces.worktreeRoot at a directory dedicated to gemspace worktrees.`,
      );
    }
  }

  if (options?.writeMarker === false) return;
  await writeFile(
    markerPath,
    `${JSON.stringify({ managed: true, created_at: new Date().toISOString() })}\n`,
    { mode: 0o600 },
  );
}

/** True when `candidatePath` carries the gemspace-managed signature: sanctioned name AND a `.git` gitdir pointer into `<repo>/.git/worktrees/<basename>`. */
async function isManagedWorktreeDirectory(candidatePath: string): Promise<boolean> {
  if (!MANAGED_WORKTREE_NAME_RE.test(basename(candidatePath))) return false;
  try {
    const gitFile = await readFile(join(candidatePath, ".git"), "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(gitFile);
    if (!match?.[1]) return false;
    const gitDir = resolve(candidatePath, match[1].trim());
    if (basename(gitDir) !== basename(candidatePath)) return false;
    if (basename(dirname(gitDir)) !== "worktrees") return false;
    if (basename(dirname(dirname(gitDir))) !== ".git") return false;
    return true;
  } catch {
    return false;
  }
}

export async function isPathInsideManagedWorktreeRoot(
  targetPath: string,
  worktreeRoot: string,
): Promise<boolean> {
  try {
    const canonicalRoot = await ensureCanonicalWorktreeRoot(worktreeRoot);
    const canonicalTarget = await realpath(resolve(expandHomePath(targetPath)));
    return (
      canonicalTarget !== canonicalRoot &&
      isPathInsideRoot(canonicalTarget, canonicalRoot)
    );
  } catch {
    return false;
  }
}

export interface PruneOrphanedWorktreesResult {
  pruned: string[];
  /** Directories inside the managed root that were left untouched because they do not carry the managed-worktree signature. */
  skippedForeign: string[];
}

export async function pruneOrphanedManagedWorktrees(options: {
  worktreeRoot: string;
  activeWorktreePaths: ReadonlySet<string>;
  dryRun?: boolean;
}): Promise<PruneOrphanedWorktreesResult> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(resolve(expandHomePath(options.worktreeRoot)));
  } catch (error) {
    if (isMissingPathError(error)) return { pruned: [], skippedForeign: [] };
    throw error;
  }

  // Refuse to clean a directory we do not own; adopt (and mark) only roots that
  // exclusively contain gemspace-managed worktrees. Keeps the marker write out of dry runs.
  await ensureManagedRootMarker(canonicalRoot, { writeMarker: options.dryRun ? false : undefined });

  const entries = await readdir(canonicalRoot, { withFileTypes: true });
  const pruned: string[] = [];
  const skippedForeign: string[] = [];

  for (const entry of entries) {
    if (entry.name === MANAGED_ROOT_MARKER) continue;
    const candidate = join(canonicalRoot, entry.name);
    if (!entry.isDirectory()) {
      skippedForeign.push(candidate);
      continue;
    }
    let canonicalCandidate: string;
    try {
      canonicalCandidate = await realpath(candidate);
    } catch {
      continue;
    }
    if (!isPathInsideRoot(canonicalCandidate, canonicalRoot) || canonicalCandidate === canonicalRoot) {
      continue;
    }
    if (!(await isManagedWorktreeDirectory(canonicalCandidate))) {
      skippedForeign.push(canonicalCandidate);
      continue;
    }
    if (options.activeWorktreePaths.has(canonicalCandidate)) continue;

    if (!options.dryRun) {
      // Best-effort git worktree remove if we can locate the parent repo via .git pointer.
      const sourceRepo = await resolveSourceRepoFromWorktreeGitFile(canonicalCandidate);
      if (sourceRepo) {
        await runGit(sourceRepo, ["worktree", "remove", "--force", "--", canonicalCandidate]).catch(
          () => undefined,
        );
        await runGit(sourceRepo, ["worktree", "prune"]).catch(() => undefined);
      }

      // Ensure directory is cleaned up if git remove didn't delete it.
      await rm(canonicalCandidate, { recursive: true, force: true }).catch(() => undefined);
    }
    pruned.push(canonicalCandidate);
  }

  return { pruned, skippedForeign };
}

async function resolveSourceRepoFromWorktreeGitFile(worktreePath: string): Promise<string | undefined> {
  try {
    const gitFile = await readFile(join(worktreePath, ".git"), "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(gitFile);
    if (!match?.[1]) return undefined;
    const gitDir = resolve(worktreePath, match[1].trim());
    // Typical layout: <repo>/.git/worktrees/<name>
    const maybeWorktreesDir = dirname(gitDir);
    if (basename(maybeWorktreesDir) === "worktrees") {
      const dotGitDir = dirname(maybeWorktreesDir);
      if (basename(dotGitDir) === ".git") {
        return dirname(dotGitDir);
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function resolveTargetForRemoval(targetPath: string, canonicalWorktreeRoot: string): Promise<string> {
  const expanded = resolve(expandHomePath(targetPath));
  try {
    return await realpath(expanded);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    // Target already deleted: verify its logical parent resolves inside canonicalWorktreeRoot.
    const parentReal = await realpath(dirname(expanded)).catch(() => undefined);
    if (!parentReal || !isPathInsideRoot(parentReal, canonicalWorktreeRoot)) {
      throw new ManagedWorktreeError(
        "WORKTREE_PATH_UNSAFE",
        `Refusing to remove worktree path outside managed root: ${targetPath}`,
      );
    }
    return resolve(parentReal, basename(expanded));
  }
}

function assertStrictlyInsideWorktreeRoot(targetPath: string, canonicalWorktreeRoot: string): void {
  const rel = relative(canonicalWorktreeRoot, targetPath);
  if (!rel || rel === "." || !isPathInsideRoot(targetPath, canonicalWorktreeRoot)) {
    throw new ManagedWorktreeError(
      "WORKTREE_PATH_UNSAFE",
      `Managed worktree path must be strictly inside ${canonicalWorktreeRoot}: ${targetPath}`,
    );
  }
}

function normalizeBaseRef(raw: string | undefined): string {
  const value = (raw ?? "HEAD").trim();
  if (!value) {
    throw new ManagedWorktreeError("INVALID_BASE_REF", "base_ref must not be empty.");
  }
  if (value.startsWith("-") || value.includes("\u0000") || /[\r\n]/.test(value)) {
    throw new ManagedWorktreeError("INVALID_BASE_REF", `Unsafe base_ref value: "${value}".`);
  }
  return value;
}

function normalizeBranchName(raw: string): string {
  const value = raw.trim();
  if (!value) {
    throw new ManagedWorktreeError("INVALID_BRANCH", "branch must not be empty.");
  }
  if (value.startsWith("-") || value.includes("\u0000") || /[\r\n]/.test(value)) {
    throw new ManagedWorktreeError("INVALID_BRANCH", `Unsafe branch value: "${value}".`);
  }
  return value;
}

function sanitizeSlug(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "repo";
}

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: GIT_WORKTREE_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return { ok: true, stdout, stderr };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? String(error),
    };
  }
}
