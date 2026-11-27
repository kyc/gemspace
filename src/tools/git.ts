import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ServerConfig } from "../config.js";
import type { ToolActivityTracker } from "../http/mcp.js";
import { logEvent } from "../logger.js";
import type { WorkspaceRegistry } from "../workspace/registry.js";
import { HARDENED_GIT_BASE_ARGS } from "../workspace/snapshot.js";
import { applyOutputBudget, toolErrorResult, toolTextSuccess } from "./budget.js";

export { HARDENED_GIT_BASE_ARGS };

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 16 * 1024;

export interface GitToolDeps {
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  toolActivity: ToolActivityTracker;
}

export interface GitStatusResult {
  is_git_repo: boolean;
  branch?: string;
  ahead?: number;
  behind?: number;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  diff_stat: string;
  diff?: string;
  diff_truncated: boolean;
}

export function registerGitTools(server: McpServer, deps: GitToolDeps): void {
  const { config, workspaces, toolActivity } = deps;

  server.registerTool(
    "git_status",
    {
      title: "Git status and diff",
      description:
        "Inspect read-only Git repository status (branch, ahead/behind, staged, unstaged, untracked) and optional bounded diff without modifying any checkpoints or state. If combining git status/log/diff with grep or glob lookups, use batch_search(type='git') instead to save tool calls.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        path: z.string().optional().describe("Optional relative file or directory path to scope status and diff."),
        stat_only: z.boolean().optional().describe("When true, omit full diff text and return only status + diff_stat."),
        include_diff: z.boolean().optional().describe("Include unified diff output (defaults to true unless stat_only=true)."),
        max_diff_bytes: z.number().int().min(1_024).max(64 * 1024).optional().describe("Maximum byte budget for diff output (default 16384)."),
      }),
      outputSchema: z.object({
        is_git_repo: z.boolean(),
        branch: z.string().optional(),
        ahead: z.number().int().optional(),
        behind: z.number().int().optional(),
        staged: z.array(z.string()),
        unstaged: z.array(z.string()),
        untracked: z.array(z.string()),
        diff_stat: z.string(),
        diff: z.string().optional(),
        diff_truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, path, stat_only, include_diff, max_diff_bytes }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const scopedRelPath = path
            ? workspaces.toWorkspaceRelativePath(workspace, await workspaces.resolvePath(workspace, path))
            : undefined;

          const wantDiff = stat_only ? false : (include_diff ?? true);
          const result = await inspectGitStatus({
            cwd: workspace.canonicalRoot,
            scopedPath: scopedRelPath,
            includeDiff: wantDiff,
            maxDiffBytes: max_diff_bytes ?? DEFAULT_MAX_DIFF_BYTES,
          });

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "git_status",
              workspaceId: workspace_id,
              isGitRepo: result.is_git_repo,
              staged: result.staged.length,
              unstaged: result.unstaged.length,
              untracked: result.untracked.length,
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          return toolTextSuccess(
            formatGitStatusText(result),
            { ...result },
            config.outputBudgetBytes,
          );
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "git_status",
              workspaceId: workspace_id,
              success: false,
              error: error instanceof Error ? error.message : String(error),
              durationMs: Math.round(performance.now() - startedAt),
            });
          }
          return toolErrorResult(error);
        }
      }),
  );
}

async function inspectGitStatus(options: {
  cwd: string;
  scopedPath?: string;
  includeDiff: boolean;
  maxDiffBytes: number;
}): Promise<GitStatusResult> {
  const inside = await runGit(options.cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return {
      is_git_repo: false,
      staged: [],
      unstaged: [],
      untracked: [],
      diff_stat: "",
      diff_truncated: false,
    };
  }

  const pathArgs = options.scopedPath && options.scopedPath !== "." ? ["--", options.scopedPath] : [];
  const statusRun = await runGit(options.cwd, [
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain=v2",
    "--branch",
    ...pathArgs,
  ]);
  if (!statusRun.ok) {
    throw new Error(`git status failed: ${statusRun.stderr.trim()}`);
  }

  const parsed = parsePorcelainV2(statusRun.stdout);
  const hasHead = parsed.unborn !== undefined
    ? !parsed.unborn
    : (await runGit(options.cwd, ["rev-parse", "--verify", "HEAD"])).ok;

  let diffStat = "";
  let diffText: string | undefined;
  let diffTruncated = false;

  if (hasHead) {
    const [statRun, diffRun] = await Promise.all([
      runGit(options.cwd, [
        "-c",
        "core.quotePath=false",
        "diff",
        "HEAD",
        "--stat",
        ...pathArgs,
      ]),
      options.includeDiff
        ? runGit(options.cwd, [
            "-c",
            "core.quotePath=false",
            "diff",
            "--no-ext-diff",
            "HEAD",
            ...pathArgs,
          ])
        : Promise.resolve(undefined),
    ]);
    diffStat = statRun.ok ? statRun.stdout.trim() : "";

    if (options.includeDiff && diffRun) {
      if (diffRun.ok && diffRun.stdout.length > 0) {
        const bounded = applyOutputBudget(diffRun.stdout, options.maxDiffBytes);
        diffText = bounded.text;
        diffTruncated = bounded.truncated;
      } else {
        diffText = "";
      }
    }
  } else {
    // Unborn HEAD (fresh repo with no commits yet): combine staged (--cached) and unstaged diffs.
    const [cachedStat, unstagedStat, cachedDiff, unstagedDiff] = await Promise.all([
      runGit(options.cwd, ["-c", "core.quotePath=false", "diff", "--cached", "--stat", ...pathArgs]),
      runGit(options.cwd, ["-c", "core.quotePath=false", "diff", "--stat", ...pathArgs]),
      options.includeDiff
        ? runGit(options.cwd, ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--cached", ...pathArgs])
        : Promise.resolve(undefined),
      options.includeDiff
        ? runGit(options.cwd, ["-c", "core.quotePath=false", "diff", "--no-ext-diff", ...pathArgs])
        : Promise.resolve(undefined),
    ]);
    diffStat = [cachedStat.ok ? cachedStat.stdout.trim() : "", unstagedStat.ok ? unstagedStat.stdout.trim() : ""]
      .filter(Boolean)
      .join("\n");

    if (options.includeDiff) {
      const combinedDiff = [
        cachedDiff?.ok ? cachedDiff.stdout : "",
        unstagedDiff?.ok ? unstagedDiff.stdout : "",
      ]
        .filter((part) => part.length > 0)
        .join("\n");

      if (combinedDiff.length > 0) {
        const bounded = applyOutputBudget(combinedDiff, options.maxDiffBytes);
        diffText = bounded.text;
        diffTruncated = bounded.truncated;
      } else {
        diffText = "";
      }
    }
  }

  return {
    is_git_repo: true,
    ...(parsed.branch ? { branch: parsed.branch } : {}),
    ...(parsed.ahead !== undefined ? { ahead: parsed.ahead } : {}),
    ...(parsed.behind !== undefined ? { behind: parsed.behind } : {}),
    staged: parsed.staged,
    unstaged: parsed.unstaged,
    untracked: parsed.untracked,
    diff_stat: diffStat,
    ...(diffText !== undefined ? { diff: diffText } : {}),
    diff_truncated: diffTruncated,
  };
}

function parsePorcelainV2(output: string): {
  branch?: string;
  unborn?: boolean;
  ahead?: number;
  behind?: number;
  staged: string[];
  unstaged: string[];
  untracked: string[];
} {
  let branch: string | undefined;
  let unborn: boolean | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];

  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) {
      unborn = line.slice("# branch.oid ".length).trim() === "(initial)";
    } else if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line);
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
    } else if (line.startsWith("? ")) {
      untracked.push(line.slice(2));
    } else if (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) {
      const parts = line.split(" ");
      const xy = parts[1] ?? "..";
      let filePath = "";
      if (line.startsWith("2 ")) {
        const tabIdx = line.indexOf("\t");
        const beforeTab = tabIdx === -1 ? line : line.slice(0, tabIdx);
        const origPath = tabIdx === -1 ? undefined : line.slice(tabIdx + 1);
        const newPath = beforeTab.split(" ").slice(9).join(" ");
        filePath = origPath && newPath ? `${origPath} -> ${newPath}` : newPath;
      } else {
        filePath = parts.slice(line.startsWith("u ") ? 10 : 8).join(" ");
      }
      if (!filePath) continue;
      if (xy[0] && xy[0] !== ".") staged.push(`${xy[0]} ${filePath}`);
      if (xy[1] && xy[1] !== ".") unstaged.push(`${xy[1]} ${filePath}`);
    }
  }

  return { branch, unborn, ahead, behind, staged, unstaged, untracked };
}

function formatGitStatusText(result: GitStatusResult): string {
  if (!result.is_git_repo) {
    return "Workspace is not a Git repository.";
  }

  const lines: string[] = [];
  const ab = result.ahead !== undefined && result.behind !== undefined
    ? ` (+${result.ahead}/-${result.behind})`
    : "";
  lines.push(`Branch: ${result.branch ?? "unknown"}${ab}`);

  if (result.staged.length > 0) lines.push(`Staged (${result.staged.length}):\n  ${result.staged.join("\n  ")}`);
  if (result.unstaged.length > 0) lines.push(`Unstaged (${result.unstaged.length}):\n  ${result.unstaged.join("\n  ")}`);
  if (result.untracked.length > 0) lines.push(`Untracked (${result.untracked.length}):\n  ${result.untracked.join("\n  ")}`);

  if (result.staged.length === 0 && result.unstaged.length === 0 && result.untracked.length === 0) {
    lines.push("Working tree clean.");
  }

  if (result.diff_stat) {
    lines.push(`\nDiff stat:\n${result.diff_stat}`);
  }
  if (result.diff) {
    lines.push(`\nDiff${result.diff_truncated ? " [truncated]" : ""}:\n${result.diff}`);
  }

  return lines.join("\n");
}

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...HARDENED_GIT_BASE_ARGS, ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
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
