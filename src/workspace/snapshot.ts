import { execFile } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_SNAPSHOT_MAX_BYTES = 1_536;
const DEFAULT_GIT_TIMEOUT_MS = 400;
const MAX_MANIFEST_READ_BYTES = 64 * 1024;
const MAX_SCRIPTS_SHOWN = 20;
const MAX_COMMIT_SUBJECT_CHARS = 72;

export const HARDENED_GIT_BASE_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gpg.program=false",
  "-c",
  "gpg.openpgp.program=false",
  "-c",
  "gpg.ssh.program=false",
  "-c",
  "gpg.x509.program=false",
  "--no-pager",
] as const;

const IGNORED_UNTRACKED_ROOTS = new Set([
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

export interface WorkspaceGitSnapshot {
  branch: string;
  unborn?: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  recent_commits: string[];
}

export interface WorkspaceProjectSnapshot {
  manifests: string[];
  package_manager?: string;
  scripts?: string[];
  details?: string[];
}

export interface WorkspaceSnapshot {
  git?: WorkspaceGitSnapshot;
  project?: WorkspaceProjectSnapshot;
  summary: string;
  bytes: number;
}

export interface CollectSnapshotOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * Collects a compact, fail-open workspace snapshot (Git summary + manifest scripts)
 * bounded to `maxBytes` UTF-8 (default 1.5 KB) so `open_workspace` eliminates
 * cold-start exploratory tool calls.
 */
export async function collectWorkspaceSnapshot(
  canonicalRoot: string,
  options: CollectSnapshotOptions = {},
): Promise<WorkspaceSnapshot | undefined> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;

  const [git, project] = await Promise.all([
    collectGitSnapshot(canonicalRoot, timeoutMs).catch(() => undefined),
    collectProjectSnapshot(canonicalRoot).catch(() => undefined),
  ]);

  if (!git && !project) {
    return undefined;
  }

  const rawSummary = formatSnapshotSummary(git, project);
  const summary = truncateUtf8WithNotice(rawSummary, maxBytes);

  return {
    ...(git ? { git } : {}),
    ...(project ? { project } : {}),
    summary,
    bytes: Buffer.byteLength(summary, "utf8"),
  };
}

async function runQuickGit(
  cwd: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await execFileAsync("git", [...HARDENED_GIT_BASE_ARGS, ...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

async function collectGitSnapshot(
  cwd: string,
  timeoutMs: number,
): Promise<WorkspaceGitSnapshot | undefined> {
  const [branchRes, symRefRes, statusRes, logRes] = await Promise.all([
    runQuickGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], timeoutMs),
    runQuickGit(cwd, ["symbolic-ref", "--short", "HEAD"], timeoutMs),
    runQuickGit(cwd, ["-c", "core.quotePath=false", "status", "--porcelain=v1"], timeoutMs),
    runQuickGit(cwd, ["log", "-n", "3", "--format=%h %s"], timeoutMs),
  ]);

  if (!branchRes.ok && !symRefRes.ok && !statusRes.ok) {
    return undefined;
  }

  const branch =
    (branchRes.ok && branchRes.stdout.trim()) ||
    (symRefRes.ok && symRefRes.stdout.trim()) ||
    "HEAD";
  const unborn = !branchRes.ok && symRefRes.ok;

  let staged = 0;
  let unstaged = 0;
  let untracked = 0;

  if (statusRes.ok) {
    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
      if (rawLine.length < 3) continue;
      if (rawLine.startsWith("?? ")) {
        const topSeg = rawLine.slice(3).split("/")[0]?.replace(/\/$/, "");
        if (topSeg && IGNORED_UNTRACKED_ROOTS.has(topSeg)) continue;
        untracked += 1;
        continue;
      }
      const x = rawLine[0]!;
      const y = rawLine[1]!;
      if (x !== " " && x !== "?") staged += 1;
      if (y !== " " && y !== "?") unstaged += 1;
    }
  }

  const recentCommits = logRes.ok
    ? logRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 3)
        .map((line) =>
          line.length > MAX_COMMIT_SUBJECT_CHARS
            ? `${line.slice(0, MAX_COMMIT_SUBJECT_CHARS - 1)}…`
            : line,
        )
    : [];

  return {
    branch,
    ...(unborn ? { unborn: true } : {}),
    staged,
    unstaged,
    untracked,
    recent_commits: recentCommits,
  };
}

async function readSmallFile(fullPath: string): Promise<string | undefined> {
  try {
    const st = await stat(fullPath);
    if (!st.isFile() || st.size > MAX_MANIFEST_READ_BYTES) return undefined;
    return await readFile(fullPath, "utf8");
  } catch {
    return undefined;
  }
}

async function fileExists(fullPath: string): Promise<boolean> {
  try {
    await access(fullPath);
    return true;
  } catch {
    return false;
  }
}

async function detectJsPackageManager(root: string, declared?: string): Promise<string | undefined> {
  if (declared) {
    const name = declared.split("@")[0]?.trim();
    if (name) return name;
  }
  const checks: Array<[string, string]> = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"],
    ["package-lock.json", "npm"],
  ];
  const results = await Promise.all(checks.map(([file]) => fileExists(join(root, file))));
  for (let i = 0; i < checks.length; i += 1) {
    if (results[i]) return checks[i]![1];
  }
  return undefined;
}

async function collectProjectSnapshot(root: string): Promise<WorkspaceProjectSnapshot | undefined> {
  const [pkgRaw, goModRaw, pyprojectRaw, cargoRaw, makefileRaw] = await Promise.all([
    readSmallFile(join(root, "package.json")),
    readSmallFile(join(root, "go.mod")),
    readSmallFile(join(root, "pyproject.toml")),
    readSmallFile(join(root, "Cargo.toml")),
    readSmallFile(join(root, "Makefile")),
  ]);

  const manifests: string[] = [];
  const details: string[] = [];
  let packageManager: string | undefined;
  let scripts: string[] | undefined;

  if (pkgRaw !== undefined) {
    manifests.push("package.json");
    try {
      const parsed = JSON.parse(pkgRaw) as {
        name?: unknown;
        packageManager?: unknown;
        scripts?: Record<string, unknown>;
      };
      packageManager = await detectJsPackageManager(
        root,
        typeof parsed.packageManager === "string" ? parsed.packageManager : undefined,
      );
      if (parsed.scripts && typeof parsed.scripts === "object") {
        const keys = Object.keys(parsed.scripts).filter((k) => k.trim().length > 0);
        if (keys.length > 0) {
          scripts = keys.slice(0, MAX_SCRIPTS_SHOWN);
        }
      }
    } catch {
      // Malformed package.json: still record presence, fail open.
    }
  }

  if (goModRaw !== undefined) {
    manifests.push("go.mod");
    const modMatch = /^module\s+(\S+)/m.exec(goModRaw);
    const goVerMatch = /^go\s+(\S+)/m.exec(goModRaw);
    if (modMatch?.[1]) {
      details.push(`go: ${modMatch[1]}${goVerMatch?.[1] ? ` (go ${goVerMatch[1]})` : ""}`);
    }
  }

  if (pyprojectRaw !== undefined) {
    manifests.push("pyproject.toml");
    const nameMatch = /^name\s*=\s*["']([^"']+)["']/m.exec(pyprojectRaw);
    if (nameMatch?.[1]) {
      details.push(`python: ${nameMatch[1]}`);
    }
  }

  if (cargoRaw !== undefined) {
    manifests.push("Cargo.toml");
    const nameMatch = /^name\s*=\s*["']([^"']+)["']/m.exec(cargoRaw);
    if (nameMatch?.[1]) {
      details.push(`rust: ${nameMatch[1]}`);
    }
  }

  if (makefileRaw !== undefined) {
    manifests.push("Makefile");
    const targets: string[] = [];
    for (const line of makefileRaw.split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_.-]+)\s*:(?![=])/.exec(line);
      if (m?.[1] && !m[1].startsWith(".") && !targets.includes(m[1])) {
        targets.push(m[1]);
        if (targets.length >= 10) break;
      }
    }
    if (targets.length > 0) {
      details.push(`make targets: ${targets.join(", ")}`);
    }
  }

  if (manifests.length === 0) {
    return undefined;
  }

  return {
    manifests,
    ...(packageManager ? { package_manager: packageManager } : {}),
    ...(scripts && scripts.length > 0 ? { scripts } : {}),
    ...(details.length > 0 ? { details } : {}),
  };
}

function formatSnapshotSummary(
  git?: WorkspaceGitSnapshot,
  project?: WorkspaceProjectSnapshot,
): string {
  const lines: string[] = [];

  if (git) {
    const dirtyParts: string[] = [];
    if (git.staged > 0) dirtyParts.push(`${git.staged} staged`);
    if (git.unstaged > 0) dirtyParts.push(`${git.unstaged} unstaged`);
    if (git.untracked > 0) dirtyParts.push(`${git.untracked} untracked`);
    const state = dirtyParts.length > 0 ? dirtyParts.join(", ") : "clean";
    const unbornNote = git.unborn ? " (unborn)" : "";
    lines.push(`Git: ${git.branch}${unbornNote} [${state}]`);
    if (git.recent_commits.length > 0) {
      lines.push(`Recent commits: ${git.recent_commits.join(" | ")}`);
    }
  }

  if (project) {
    const pm = project.package_manager ? ` (${project.package_manager})` : "";
    lines.push(`Manifests: ${project.manifests.join(", ")}${pm}`);
    if (project.scripts && project.scripts.length > 0) {
      lines.push(`Scripts: ${project.scripts.join(", ")}`);
    }
    if (project.details && project.details.length > 0) {
      for (const detail of project.details) {
        lines.push(detail);
      }
    }
  }

  return lines.join("\n");
}

function truncateUtf8WithNotice(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const notice = "\n... [snapshot truncated]";
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  const cutoff = Math.max(0, maxBytes - noticeBytes);
  let end = cutoff;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return `${buf.subarray(0, end).toString("utf8").trimEnd()}${notice}`;
}
