import { execFile, spawn } from "node:child_process";
import { opendir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ServerConfig } from "../config.js";
import type { ToolActivityTracker } from "../http/mcp.js";
import { logEvent } from "../logger.js";
import type { Workspace, WorkspaceRegistry } from "../workspace/registry.js";
import { isPathInsideRoot } from "../workspace/roots.js";
import { HARDENED_GIT_BASE_ARGS } from "../workspace/snapshot.js";
import {
  allocateWaterFillingBudgets,
  applyOutputBudget,
  normalizeTerminalOutput,
  toolErrorResult,
  toolTextSuccess,
} from "./budget.js";

export { allocateWaterFillingBudgets };

const execFileAsync = promisify(execFile);

const DEFAULT_GLOB_MAX_RESULTS = 200;
const MAX_GLOB_RESULTS = 1_000;
const MAX_GLOB_WALK_ENTRIES = 50_000;
const DEFAULT_GREP_MAX_MATCHES = 80;
const MAX_GREP_MATCHES = 500;
const MAX_GREP_LINE_CHARS = 300;
const MAX_NODE_SCAN_FILE_BYTES = 1024 * 1024;
const MAX_NODE_SCAN_FILES = 10_000;
const NODE_GREP_TIMEOUT_MS = 10_000;
const RG_TIMEOUT_MS = 15_000;
const MAX_BATCH_SEARCH_QUERIES = 15;
const DEFAULT_BATCH_GREP_MAX = 30;
const DEFAULT_BATCH_GLOB_MAX = 50;
const MAX_BATCH_SUBQUERY_RESULTS = 200;
const BATCH_GIT_TIMEOUT_MS = 10_000;
const BATCH_GIT_MAX_BUFFER = 2 * 1024 * 1024;

const DEFAULT_IGNORED_DIRS = new Set([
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

export type GrepOutputMode = "content" | "files_with_matches" | "count";

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
  before?: string[];
  after?: string[];
}

export interface GrepCountEntry {
  path: string;
  count: number;
}

export interface GrepOptions {
  pattern: string;
  searchRoot: string;
  workspaceRoot: string;
  glob?: string;
  literal?: boolean;
  contextLines?: number;
  maxMatches: number;
  outputMode?: GrepOutputMode;
  forceNodeFallback?: boolean;
}

export interface GrepResult {
  output_mode?: GrepOutputMode;
  matches: GrepMatch[];
  files?: string[];
  counts?: GrepCountEntry[];
  truncated: boolean;
  engine: "rg" | "node";
}

export interface GlobResult {
  matches: string[];
  total: number;
  truncated: boolean;
}

export interface SearchToolDeps {
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  toolActivity: ToolActivityTracker;
}

export function registerSearchTools(server: McpServer, deps: SearchToolDeps): void {
  const { config, workspaces, toolActivity } = deps;
  const compactProfile = config.toolProfile === "compact";

  if (!compactProfile) {
  // --- glob ---
  server.registerTool(
    "glob",
    {
      title: "Find files by glob",
      description:
        "Single glob query only; if running multiple glob/grep/read-only git lookups, combine them into one batch_search call instead. Find files in a workspace matching a glob pattern (e.g. '**/*.ts', 'src/**/*.json'), automatically skipping .git, node_modules, and build output directories.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        pattern: z.string().min(1).describe("Glob pattern relative to dir (or workspace root)."),
        dir: z.string().optional().describe("Optional subdirectory relative to workspace root."),
        sort_by: z
          .enum(["path", "mtime"])
          .optional()
          .describe("Sort order for matched files: 'path' (lexicographical, default) or 'mtime' (newest modified first)."),
        max_results: z.number().int().positive().max(MAX_GLOB_RESULTS).optional().describe("Maximum returned paths (default 200)."),
      }),
      outputSchema: z.object({
        matches: z.array(z.string()),
        total: z.number().int().nonnegative(),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, pattern, dir, sort_by, max_results }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const baseDir = await workspaces.resolveWorkingDirectory(workspace, dir);
          const result = await globWorkspace({
            workspace,
            baseDir,
            pattern,
            sortBy: sort_by ?? "path",
            maxResults: max_results ?? DEFAULT_GLOB_MAX_RESULTS,
          });

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "glob",
              workspaceId: workspace_id,
              pattern,
              matches: result.matches.length,
              truncated: result.truncated,
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          const header = result.matches.length === 0
            ? `No files matched "${pattern}".`
            : `Matched ${result.total} file(s)${result.truncated ? ` (showing first ${result.matches.length})` : ""}:`;
          const text = result.matches.length === 0 ? header : `${header}\n${result.matches.join("\n")}`;

          return toolTextSuccess(text, { ...result }, config.outputBudgetBytes);
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "glob",
              workspaceId: workspace_id,
              pattern,
              success: false,
              error: error instanceof Error ? error.message : String(error),
              durationMs: Math.round(performance.now() - startedAt),
            });
          }
          return toolErrorResult(error);
        }
      }),
  );

  // --- grep ---
  server.registerTool(
    "grep",
    {
      title: "Search text in workspace",
      description:
        "Single grep query only; if running multiple grep/glob/read-only git lookups, combine them into one batch_search call instead. Search text or regex across workspace files using ripgrep (with automatic Node fallback).",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        pattern: z.string().min(1).describe("Regex pattern (or literal string when literal=true)."),
        path: z.string().optional().describe("Optional relative file or directory to scope the search."),
        glob: z.string().optional().describe("Optional filename glob filter (e.g. '*.ts', '**/*.md')."),
        literal: z.boolean().optional().describe("Treat pattern as a literal fixed string instead of regex."),
        output_mode: z
          .enum(["content", "files_with_matches", "count"])
          .optional()
          .describe("Output mode: 'content' (default, returns matching lines), 'files_with_matches' (matching file paths only), or 'count' (match count per file)."),
        context_lines: z.number().int().min(0).max(5).optional().describe("Number of before/after context lines (0-5, only used in content mode)."),
        max_matches: z.number().int().positive().max(MAX_GREP_MATCHES).optional().describe("Maximum matches (or files in files_with_matches/count mode) to return (default 80)."),
      }),
      outputSchema: z.object({
        output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
        matches: z.array(
          z.object({
            path: z.string(),
            line: z.number().int().positive(),
            text: z.string(),
            before: z.array(z.string()).optional(),
            after: z.array(z.string()).optional(),
          }),
        ),
        files: z.array(z.string()).optional(),
        counts: z
          .array(
            z.object({
              path: z.string(),
              count: z.number().int().nonnegative(),
            }),
          )
          .optional(),
        truncated: z.boolean(),
        engine: z.enum(["rg", "node"]),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, pattern, path, glob, literal, output_mode, context_lines, max_matches }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const searchRoot = path
            ? await workspaces.resolvePath(workspace, path)
            : workspace.canonicalRoot;

          const result = await grepWorkspace({
            pattern,
            searchRoot,
            workspaceRoot: workspace.canonicalRoot,
            glob,
            literal,
            outputMode: output_mode ?? "content",
            contextLines: context_lines ?? 0,
            maxMatches: max_matches ?? DEFAULT_GREP_MAX_MATCHES,
          });

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "grep",
              workspaceId: workspace_id,
              engine: result.engine,
              outputMode: result.output_mode ?? "content",
              matches: result.matches.length,
              files: result.files?.length ?? result.counts?.length,
              truncated: result.truncated,
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          const text = formatGrepMatches(result);
          return toolTextSuccess(text, { ...result }, config.outputBudgetBytes);
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "grep",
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

  // --- batch_search ---
  server.registerTool(
    "batch_search",
    {
      title: "Run batched searches",
      description:
        "Execute up to 15 concurrent read-only queries (grep, glob, and read-only git commands) in one call with per-query error isolation and shared output budget.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        queries: z
          .array(
            z.object({
              type: z.enum(["grep", "glob", "git"]).describe("Sub-query type: 'grep', 'glob', or read-only 'git'."),
              pattern: z
                .string()
                .min(1)
                .describe("Search pattern (regex/literal for grep, glob pattern for glob, or read-only git subcommand args such as 'status --short' or 'log -n 5 --oneline')."),
              path: z
                .string()
                .optional()
                .describe("Optional workspace-relative path to scope the sub-query (file or dir for grep; dir for glob/git)."),
              glob: z.string().optional().describe("Optional filename glob filter (grep only)."),
              literal: z.boolean().optional().describe("Treat pattern as a literal fixed string instead of regex (grep only)."),
              output_mode: z
                .enum(["content", "files_with_matches", "count"])
                .optional()
                .describe("Grep output mode (grep only; default 'content')."),
              context_lines: z
                .number()
                .int()
                .min(0)
                .max(5)
                .optional()
                .describe("Context lines around matches (grep content mode only)."),
              sort_by: z
                .enum(["path", "mtime"])
                .optional()
                .describe("Sort order for matched files (glob only; default 'path')."),
              max_results: z
                .number()
                .int()
                .positive()
                .max(MAX_GLOB_RESULTS)
                .optional()
                .describe("Maximum results for this sub-query (multi-query default 30 grep / 50 glob, max 200; single-query matches standalone glob/grep limits)."),
            }),
          )
          .min(1)
          .max(MAX_BATCH_SEARCH_QUERIES),
        max_output_bytes: z
          .number()
          .int()
          .min(1_024)
          .max(64 * 1024)
          .optional()
          .describe("Optional total UTF-8 output budget in bytes (clamped to server outputBudgetBytes)."),
      }),
      outputSchema: z.object({
        results: z.array(
          z.object({
            index: z.number().int().positive(),
            type: z.enum(["grep", "glob", "git"]),
            pattern: z.string(),
            ok: z.boolean(),
            truncated: z.boolean(),
            summary: z.string(),
            error: z.string().optional(),
          }),
        ),
        total_queries: z.number().int().positive(),
        succeeded: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        budget_truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, queries, max_output_bytes }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const totalBudget =
            max_output_bytes !== undefined
              ? Math.min(max_output_bytes, config.outputBudgetBytes)
              : config.outputBudgetBytes;

          interface RawBatchQueryOutcome {
            index: number;
            type: "grep" | "glob" | "git";
            pattern: string;
            ok: boolean;
            innerTruncated: boolean;
            rawText: string;
            error?: string;
          }

          const isSingleQuery = queries.length === 1;
          const rawOutcomes: RawBatchQueryOutcome[] = await Promise.all(
            queries.map(async (q, idx): Promise<RawBatchQueryOutcome> => {
              const index = idx + 1;
              try {
                let rawText = "";
                let innerTruncated = false;

                if (q.type === "glob") {
                  const baseDir = await workspaces.resolveWorkingDirectory(workspace, q.path);
                  const globCap = isSingleQuery ? MAX_GLOB_RESULTS : MAX_BATCH_SUBQUERY_RESULTS;
                  const defaultGlob = isSingleQuery ? DEFAULT_GLOB_MAX_RESULTS : DEFAULT_BATCH_GLOB_MAX;
                  const res = await globWorkspace({
                    workspace,
                    baseDir,
                    pattern: q.pattern,
                    sortBy: q.sort_by ?? "path",
                    maxResults: Math.min(q.max_results ?? defaultGlob, globCap),
                  });
                  innerTruncated = res.truncated;
                  rawText =
                    res.matches.length === 0
                      ? `No files matched "${q.pattern}".`
                      : `Matched ${res.total} file(s)${res.truncated ? ` (showing first ${res.matches.length})` : ""}:\n${res.matches.join("\n")}`;
                } else if (q.type === "grep") {
                  const searchRoot = q.path
                    ? await workspaces.resolvePath(workspace, q.path)
                    : workspace.canonicalRoot;
                  const grepCap = isSingleQuery ? MAX_GREP_MATCHES : MAX_BATCH_SUBQUERY_RESULTS;
                  const defaultGrep = isSingleQuery ? DEFAULT_GREP_MAX_MATCHES : DEFAULT_BATCH_GREP_MAX;
                  const res = await grepWorkspace({
                    pattern: q.pattern,
                    searchRoot,
                    workspaceRoot: workspace.canonicalRoot,
                    glob: q.glob,
                    literal: q.literal,
                    outputMode: q.output_mode ?? "content",
                    contextLines: q.context_lines ?? 0,
                    maxMatches: Math.min(q.max_results ?? defaultGrep, grepCap),
                  });
                  innerTruncated = res.truncated;
                  rawText = formatGrepMatches(res);
                } else {
                  const cwd = await workspaces.resolveWorkingDirectory(workspace, q.path);
                  const gitRes = await runReadonlyGitQuery(cwd, q.pattern);
                  rawText = gitRes;
                }

                return {
                  index,
                  type: q.type,
                  pattern: q.pattern,
                  ok: true,
                  innerTruncated,
                  rawText,
                };
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return {
                  index,
                  type: q.type,
                  pattern: q.pattern,
                  ok: false,
                  innerTruncated: false,
                  rawText: `ERROR: ${message}`,
                  error: message,
                };
              }
            }),
          );

          // Water-filling budget allocation: short/empty sub-queries consume only their actual
          // byte length so unused budget flows to larger sub-queries instead of being wasted.
          const rawByteSizes = rawOutcomes.map((o) => Buffer.byteLength(o.rawText, "utf8"));
          const budgets = allocateWaterFillingBudgets(rawByteSizes, totalBudget);

          const results = rawOutcomes.map((o, idx) => {
            if (!o.ok) {
              return {
                index: o.index,
                type: o.type,
                pattern: o.pattern,
                ok: false,
                truncated: false,
                summary: o.rawText,
                error: o.error,
              };
            }
            const bounded = applyOutputBudget(o.rawText, budgets[idx]!);
            return {
              index: o.index,
              type: o.type,
              pattern: o.pattern,
              ok: true,
              truncated: o.innerTruncated || bounded.truncated,
              summary: bounded.text,
            };
          });

          const succeeded = results.filter((r) => r.ok).length;
          const failed = results.length - succeeded;
          const budgetTruncated = results.some((r) => r.truncated);
          const allFailed = succeeded === 0 && failed > 0;
          const firstError = results.find((r) => !r.ok)?.error;
          const queryTypes = Array.from(new Set(queries.map((q) => q.type)));

          const sections = results.map((r) => {
            const scope = queries[r.index - 1]?.path ? ` (path: ${queries[r.index - 1]!.path})` : "";
            const statusTag = r.ok ? (r.truncated ? " [truncated]" : "") : " [failed]";
            return `=== [${r.index}/${results.length}] ${r.type}: ${r.pattern}${scope}${statusTag} ===\n${r.summary}`;
          });
          const textBody = sections.join("\n\n");

          const structured = {
            results,
            total_queries: results.length,
            succeeded,
            failed,
            budget_truncated: budgetTruncated,
          };

          const response = toolTextSuccess(textBody, structured, totalBudget + 1_024);

          if (config.logging.toolCalls) {
            logEvent(config.logging, failed > 0 ? "warn" : "info", "tool_call", {
              tool: "batch_search",
              workspaceId: workspace_id,
              queryCount: queries.length,
              queryTypes,
              succeeded,
              failed,
              budgetTruncated,
              responseBytes: Buffer.byteLength(response.content[0]?.text ?? "", "utf8"),
              ...(firstError ? { firstError: firstError.slice(0, 200) } : {}),
              success: !allFailed,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          return response;
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "batch_search",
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

export async function globWorkspace(options: {
  workspace: Workspace;
  baseDir: string;
  pattern: string;
  sortBy?: "path" | "mtime";
  maxResults: number;
}): Promise<GlobResult> {
  const matcher = compileGlobMatcher(options.pattern);
  const matchedEntries: Array<{ relPath: string; fullPath: string }> = [];
  let visitedEntries = 0;
  let walkTruncated = false;

  async function walk(dir: string): Promise<void> {
    if (walkTruncated) return;
    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      return;
    }

    const subdirs: string[] = [];
    for await (const entry of handle) {
      visitedEntries += 1;
      if (visitedEntries > MAX_GLOB_WALK_ENTRIES) {
        walkTruncated = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!DEFAULT_IGNORED_DIRS.has(entry.name)) {
          subdirs.push(fullPath);
        }
      } else if (entry.isFile()) {
        const relToBase = toPosix(relative(options.baseDir, fullPath));
        if (matcher(relToBase)) {
          matchedEntries.push({
            relPath: toPosix(relative(options.workspace.canonicalRoot, fullPath)),
            fullPath,
          });
        }
      }
    }

    if (walkTruncated) return;
    subdirs.sort((a, b) => a.localeCompare(b));
    for (const subdir of subdirs) {
      if (walkTruncated) break;
      await walk(subdir);
    }
  }

  await walk(options.baseDir);

  let allMatches: string[];
  if (options.sortBy === "mtime") {
    const withMtime = await Promise.all(
      matchedEntries.map(async (entry) => {
        try {
          const st = await stat(entry.fullPath);
          return { relPath: entry.relPath, mtimeMs: st.mtimeMs };
        } catch {
          return { relPath: entry.relPath, mtimeMs: 0 };
        }
      }),
    );
    withMtime.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.relPath.localeCompare(b.relPath));
    allMatches = withMtime.map((e) => e.relPath);
  } else {
    allMatches = matchedEntries.map((e) => e.relPath).sort((a, b) => a.localeCompare(b));
  }

  const truncated = walkTruncated || allMatches.length > options.maxResults;
  return {
    matches: allMatches.length > options.maxResults ? allMatches.slice(0, options.maxResults) : allMatches,
    total: allMatches.length,
    truncated,
  };
}

export async function grepWorkspace(options: GrepOptions): Promise<GrepResult> {
  if (!options.forceNodeFallback) {
    const rgResult = await tryRipgrep(options);
    if (rgResult !== undefined) {
      return rgResult;
    }
  }
  return nodeFallbackGrep(options);
}

async function tryRipgrep(options: GrepOptions): Promise<GrepResult | undefined> {
  const mode = options.outputMode ?? "content";
  if (mode === "files_with_matches" || mode === "count") {
    return tryRipgrepSummary(options, mode);
  }

  const args = [
    "--json",
    "--line-number",
    "--color", "never",
    "--no-heading",
  ];
  for (const ignoredDir of DEFAULT_IGNORED_DIRS) {
    args.push("--glob", `!${ignoredDir}/**`);
  }

  if (options.literal) args.push("--fixed-strings");
  if (options.glob) args.push("--glob", options.glob);
  if (options.contextLines && options.contextLines > 0) {
    args.push("-C", String(options.contextLines));
  }
  args.push("--", options.pattern, options.searchRoot);

  return new Promise((resolve, reject) => {
    const child = spawn("rg", args, {
      cwd: options.workspaceRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let spawnMissing = false;
    let stopped = false;
    let stderr = "";
    let stdoutBuf = "";
    let truncated = false;
    const matches: GrepMatch[] = [];
    const pendingBefore = new Map<string, string[]>();
    let lastMatchForFile: { path: string; match: GrepMatch; afterLimit: number } | undefined;
    const ctxLines = options.contextLines ?? 0;

    const timer = setTimeout(() => {
      stopped = true;
      truncated = true;
      child.stdout?.destroy();
      child.kill("SIGKILL");
    }, RG_TIMEOUT_MS);

    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ENOENT") {
        spawnMissing = true;
        resolve(undefined);
        return;
      }
      reject(error);
    });

    const processLine = (rawLine: string) => {
      if (stopped || !rawLine.trim()) return;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(rawLine) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = event.type;
      const data = event.data as Record<string, unknown> | undefined;
      if (!data) return;

      const rawPath = (data.path as { text?: string } | undefined)?.text;
      const relPath = rawPath ? normalizeMatchPath(rawPath, options.workspaceRoot) : undefined;
      const lineText = truncateLine(((data.lines as { text?: string } | undefined)?.text ?? "").replace(/\r?\n$/, ""));
      const lineNumber = typeof data.line_number === "number" ? data.line_number : undefined;

      if (type === "context" && relPath) {
        if (
          lastMatchForFile &&
          lastMatchForFile.path === relPath &&
          lastMatchForFile.afterLimit > 0
        ) {
          lastMatchForFile.match.after ??= [];
          lastMatchForFile.match.after.push(lineText);
          lastMatchForFile.afterLimit -= 1;
        }
        // Always maintain the sliding before-context window so adjacent matches share context accurately.
        if (ctxLines > 0) {
          const buf = pendingBefore.get(relPath) ?? [];
          buf.push(lineText);
          if (buf.length > ctxLines) buf.shift();
          pendingBefore.set(relPath, buf);
        }
        return;
      }

      if (type === "match" && relPath && lineNumber !== undefined) {
        if (matches.length >= options.maxMatches) {
          stopped = true;
          truncated = true;
          child.stdout?.destroy();
          child.kill("SIGTERM");
          return;
        }

        if (
          lastMatchForFile &&
          lastMatchForFile.path === relPath &&
          lastMatchForFile.afterLimit > 0
        ) {
          lastMatchForFile.match.after ??= [];
          lastMatchForFile.match.after.push(lineText);
          lastMatchForFile.afterLimit -= 1;
        }

        const before = pendingBefore.get(relPath);
        pendingBefore.delete(relPath);

        const match: GrepMatch = {
          path: relPath,
          line: lineNumber,
          text: lineText,
          ...(before && before.length > 0 ? { before: [...before] } : {}),
        };
        matches.push(match);
        // Also seed pendingBefore with the match line itself in case the next match is on the very next line.
        if (ctxLines > 0) {
          const nextBefore = before ? [...before, lineText] : [lineText];
          while (nextBefore.length > ctxLines) nextBefore.shift();
          pendingBefore.set(relPath, nextBefore);
          lastMatchForFile = { path: relPath, match, afterLimit: ctxLines };
        } else {
          lastMatchForFile = undefined;
        }
      } else if (type === "end") {
        lastMatchForFile = undefined;
        pendingBefore.clear();
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stopped) return;
      stdoutBuf += chunk;
      let newlineIdx = stdoutBuf.indexOf("\n");
      while (newlineIdx !== -1 && !stopped) {
        const line = stdoutBuf.slice(0, newlineIdx);
        stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 2048) stderr += chunk;
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      if (spawnMissing) return;
      if (stdoutBuf.trim()) processLine(stdoutBuf);

      // rg exit codes: 0 = matches found, 1 = no matches, 2 = error (e.g. invalid regex).
      if (code === 2 && !truncated) {
        reject(new Error(`ripgrep failed: ${stderr.trim() || "invalid search pattern"}`));
        return;
      }

      resolve({
        output_mode: "content",
        matches,
        truncated,
        engine: "rg",
      });
    });
  });
}

async function tryRipgrepSummary(
  options: GrepOptions,
  mode: "files_with_matches" | "count",
): Promise<GrepResult | undefined> {
  const args = [
    mode === "files_with_matches" ? "--files-with-matches" : "--count",
    "--with-filename",
    "--color", "never",
    "--no-heading",
  ];
  for (const ignoredDir of DEFAULT_IGNORED_DIRS) {
    args.push("--glob", `!${ignoredDir}/**`);
  }
  if (options.literal) args.push("--fixed-strings");
  if (options.glob) args.push("--glob", options.glob);
  args.push("--", options.pattern, options.searchRoot);

  return new Promise((resolve, reject) => {
    const child = spawn("rg", args, {
      cwd: options.workspaceRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let spawnMissing = false;
    let stopped = false;
    let stderr = "";
    let stdoutBuf = "";
    let truncated = false;
    const files: string[] = [];
    const counts: GrepCountEntry[] = [];

    const timer = setTimeout(() => {
      stopped = true;
      truncated = true;
      child.stdout?.destroy();
      child.kill("SIGKILL");
    }, RG_TIMEOUT_MS);

    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ENOENT") {
        spawnMissing = true;
        resolve(undefined);
        return;
      }
      reject(error);
    });

    const processLine = (rawLine: string) => {
      const line = rawLine.replace(/\r$/, "").trim();
      if (stopped || !line) return;

      if (mode === "files_with_matches") {
        if (files.length >= options.maxMatches) {
          truncated = true;
          stopped = true;
          child.stdout?.destroy();
          child.kill("SIGKILL");
          return;
        }
        files.push(normalizeMatchPath(line, options.workspaceRoot));
        return;
      }

      const sepIdx = line.lastIndexOf(":");
      if (sepIdx <= 0) return;
      const rawPath = line.slice(0, sepIdx);
      const count = Number.parseInt(line.slice(sepIdx + 1), 10);
      if (!Number.isFinite(count) || count <= 0) return;
      if (counts.length >= options.maxMatches) {
        truncated = true;
        stopped = true;
        child.stdout?.destroy();
        child.kill("SIGKILL");
        return;
      }
      counts.push({ path: normalizeMatchPath(rawPath, options.workspaceRoot), count });
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stopped) return;
      stdoutBuf += chunk;
      let newlineIdx = stdoutBuf.indexOf("\n");
      while (newlineIdx !== -1 && !stopped) {
        const line = stdoutBuf.slice(0, newlineIdx);
        stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 2048) stderr += chunk;
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      if (spawnMissing) return;
      if (!stopped && stdoutBuf.trim()) processLine(stdoutBuf);

      if (code === 2 && !truncated) {
        reject(new Error(`ripgrep failed: ${stderr.trim() || "invalid search pattern"}`));
        return;
      }

      if (mode === "files_with_matches") {
        files.sort((a, b) => a.localeCompare(b));
        resolve({ output_mode: mode, matches: [], files, truncated, engine: "rg" });
      } else {
        counts.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
        resolve({ output_mode: mode, matches: [], counts, truncated, engine: "rg" });
      }
    });
  });
}

async function nodeFallbackGrep(options: GrepOptions): Promise<GrepResult> {
  let regex: RegExp;
  try {
    regex = options.literal
      ? new RegExp(escapeRegex(options.pattern))
      : new RegExp(options.pattern);
  } catch (error) {
    throw new Error(`Invalid search regex: ${error instanceof Error ? error.message : String(error)}`);
  }
  const globMatcher = options.glob ? compileGlobMatcher(options.glob) : undefined;
  const ctxLines = options.contextLines ?? 0;
  const deadline = performance.now() + NODE_GREP_TIMEOUT_MS;

  const filesToScan: string[] = [];
  const scanLimit = { truncated: false, deadline };
  const rootStats = await stat(options.searchRoot);
  if (rootStats.isFile()) {
    filesToScan.push(options.searchRoot);
  } else if (rootStats.isDirectory()) {
    await collectFilesForScan(options.searchRoot, options.workspaceRoot, globMatcher, filesToScan, scanLimit);
  }

  filesToScan.sort((a, b) => a.localeCompare(b));

  const mode = options.outputMode ?? "content";
  const matches: GrepMatch[] = [];
  const files: string[] = [];
  const counts: GrepCountEntry[] = [];
  let truncated = scanLimit.truncated;

  const reachedLimit = () => {
    if (mode === "files_with_matches") return files.length >= options.maxMatches;
    if (mode === "count") return counts.length >= options.maxMatches;
    return matches.length >= options.maxMatches;
  };

  for (const filePath of filesToScan) {
    if (reachedLimit() || performance.now() > deadline) {
      truncated = true;
      break;
    }

    let fileStats;
    try {
      fileStats = await stat(filePath);
    } catch {
      continue;
    }
    if (!fileStats.isFile() || fileStats.size > MAX_NODE_SCAN_FILE_BYTES) continue;

    let rawBuf: Buffer;
    try {
      rawBuf = await readFile(filePath);
    } catch {
      continue;
    }
    if (hasNullByte(rawBuf)) continue;

    const lines = rawBuf.toString("utf8").split(/\r?\n/);
    const relPath = toPosix(relative(options.workspaceRoot, filePath));

    if (mode === "files_with_matches") {
      for (let i = 0; i < lines.length; i += 1) {
        if ((i & 0xff) === 0 && performance.now() > deadline) {
          truncated = true;
          break;
        }
        if (regex.test(lines[i]!)) {
          files.push(relPath);
          break;
        }
      }
      continue;
    }

    if (mode === "count") {
      let fileCount = 0;
      for (let i = 0; i < lines.length; i += 1) {
        if ((i & 0xff) === 0 && performance.now() > deadline) {
          truncated = true;
          break;
        }
        if (regex.test(lines[i]!)) {
          fileCount += 1;
        }
      }
      if (fileCount > 0) {
        counts.push({ path: relPath, count: fileCount });
      }
      continue;
    }

    for (let i = 0; i < lines.length; i += 1) {
      if ((i & 0xff) === 0 && performance.now() > deadline) {
        truncated = true;
        break;
      }
      const line = lines[i]!;
      if (!regex.test(line)) continue;

      if (matches.length >= options.maxMatches) {
        truncated = true;
        break;
      }

      const before = ctxLines > 0
        ? lines.slice(Math.max(0, i - ctxLines), i).map(truncateLine)
        : undefined;
      const after = ctxLines > 0
        ? lines.slice(i + 1, Math.min(lines.length, i + 1 + ctxLines)).map(truncateLine)
        : undefined;

      matches.push({
        path: relPath,
        line: i + 1,
        text: truncateLine(line),
        ...(before && before.length > 0 ? { before } : {}),
        ...(after && after.length > 0 ? { after } : {}),
      });
    }
  }

  if (mode === "files_with_matches") {
    return { output_mode: mode, matches: [], files, truncated, engine: "node" };
  }
  if (mode === "count") {
    counts.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
    return { output_mode: mode, matches: [], counts, truncated, engine: "node" };
  }
  return {
    output_mode: "content",
    matches,
    truncated,
    engine: "node",
  };
}

async function collectFilesForScan(
  dir: string,
  workspaceRoot: string,
  globMatcher: ((relPath: string) => boolean) | undefined,
  out: string[],
  limit: { truncated: boolean; deadline: number },
): Promise<void> {
  if (limit.truncated) return;
  if (performance.now() > limit.deadline) {
    limit.truncated = true;
    return;
  }

  let handle;
  try {
    handle = await opendir(dir);
  } catch {
    return;
  }

  for await (const entry of handle) {
    if (out.length >= MAX_NODE_SCAN_FILES || performance.now() > limit.deadline) {
      limit.truncated = true;
      break;
    }
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!DEFAULT_IGNORED_DIRS.has(entry.name)) {
        await collectFilesForScan(fullPath, workspaceRoot, globMatcher, out, limit);
      }
    } else if (entry.isFile()) {
      if (!globMatcher) {
        out.push(fullPath);
      } else {
        const rel = toPosix(relative(workspaceRoot, fullPath));
        if (globMatcher(rel) || globMatcher(entry.name)) {
          out.push(fullPath);
        }
      }
    }
  }
}

export function compileGlobMatcher(pattern: string): (relPath: string) => boolean {
  const branches = splitTopLevelAlternation(pattern)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const compiled = (branches.length > 0 ? branches : [pattern]).map((rawBranch) => {
    const normalized = rawBranch.replaceAll("\\", "/").replace(/^\.\//, "");
    const matchBasename = !normalized.includes("/");
    const regex = globToRegExp(normalized);
    return { regex, matchBasename };
  });

  return (relPath: string) => {
    const posixPath = relPath.replaceAll("\\", "/");
    const base = posixPath.slice(posixPath.lastIndexOf("/") + 1);
    for (const { regex, matchBasename } of compiled) {
      if (regex.test(posixPath)) return true;
      if (matchBasename && regex.test(base)) return true;
    }
    return false;
  };
}

function splitTopLevelAlternation(pattern: string): string[] {
  const parts: string[] = [];
  let braceDepth = 0;
  let current = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "{") {
      braceDepth += 1;
      current += ch;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
    } else if (ch === "|" && braceDepth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close !== -1) {
        const alts = glob
          .slice(i + 1, close)
          .split(",")
          .map(escapeRegex);
        out += `(?:${alts.join("|")})`;
        i = close + 1;
      } else {
        out += "\\{";
        i += 1;
      }
    } else {
      out += escapeRegex(ch);
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out);
}

function formatGrepMatches(result: GrepResult): string {
  const mode = result.output_mode ?? "content";
  if (mode === "files_with_matches") {
    const files = result.files ?? [];
    if (files.length === 0) {
      return `No matching files found (engine: ${result.engine}).`;
    }
    const header = `Matched ${files.length} file(s)${result.truncated ? " [truncated]" : ""} (engine: ${result.engine}):`;
    return `${header}\n${files.join("\n")}`;
  }
  if (mode === "count") {
    const counts = result.counts ?? [];
    if (counts.length === 0) {
      return `No matches found (engine: ${result.engine}).`;
    }
    const totalMatches = counts.reduce((sum, item) => sum + item.count, 0);
    const header = `Matched ${counts.length} file(s), ${totalMatches} total match(es)${result.truncated ? " [truncated]" : ""} (engine: ${result.engine}):`;
    return `${header}\n${counts.map((c) => `${c.path}: ${c.count}`).join("\n")}`;
  }

  if (result.matches.length === 0) {
    return `No matches found (engine: ${result.engine}).`;
  }
  const lines = result.matches.map((m) => {
    const parts: string[] = [];
    if (m.before) {
      for (const b of m.before) parts.push(`  ${m.path}: ${b}`);
    }
    parts.push(`${m.path}:${m.line}: ${m.text}`);
    if (m.after) {
      for (const a of m.after) parts.push(`  ${m.path}: ${a}`);
    }
    return parts.join("\n");
  });
  const header = `Found ${result.matches.length} match(es)${result.truncated ? " [truncated]" : ""} (engine: ${result.engine}):`;
  return `${header}\n${lines.join("\n")}`;
}

function normalizeMatchPath(rawPath: string, workspaceRoot: string): string {
  const rel = isPathInsideRoot(rawPath, workspaceRoot) ? relative(workspaceRoot, rawPath) : rawPath;
  return toPosix(rel);
}

function truncateLine(line: string): string {
  return line.length > MAX_GREP_LINE_CHARS
    ? `${line.slice(0, MAX_GREP_LINE_CHARS)}... [line truncated]`
    : line;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

function hasNullByte(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 4_096);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "blame",
  "describe",
  "tag",
  "remote",
  // NOTE: "shortlog" is intentionally excluded — without revision arguments
  // it reads stdin, and the execFile used here inherits the parent stdin, so a
  // query would hang until the batch timeout. Author summaries can be derived
  // from `log --format=...` instead.
]);

const FORBIDDEN_GIT_FLAGS = [
  "--output",
  "-o",
  "--ext-diff",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--upload-pack",
  // --no-index lets diff read arbitrary paths outside the workspace;
  // --contents feeds any local file into blame output; -O is diff's orderfile.
  "--no-index",
  "--contents",
  "-O",
];

const MUTATING_BRANCH_FLAGS = new Set([
  "-d",
  "-D",
  "--delete",
  "-m",
  "-M",
  "--move",
  "-c",
  "-C",
  "--copy",
  "-f",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
]);

const READONLY_BRANCH_FLAGS = new Set([
  "-l",
  "--list",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--show-current",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--format",
  "--sort",
  "--points-at",
]);

export function tokenizeCommandArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    throw new Error("Unterminated quote in git query.");
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

export function validateReadonlyGitArgs(pattern: string): string[] {
  const tokens = tokenizeCommandArgs(pattern.trim());
  if (tokens.length === 0) {
    throw new Error("Empty git query.");
  }
  const subcommand = tokens[0]!;
  if (subcommand.startsWith("-")) {
    throw new Error(`Global git flags are not allowed before subcommand: ${subcommand}`);
  }
  if (!READONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(
      `Disallowed git subcommand "${subcommand}". Allowed read-only subcommands: ${[...READONLY_GIT_SUBCOMMANDS].join(", ")}.`,
    );
  }

  const rest = tokens.slice(1);
  for (const arg of rest) {
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const forbidden = FORBIDDEN_GIT_FLAGS.find(
      (f) =>
        f.startsWith("--")
          ? flagName === f || (flagName.startsWith("--") && f.startsWith(flagName))
          : flagName === f,
    );
    if (forbidden !== undefined) {
      throw new Error(`Disallowed git flag: ${arg}`);
    }
  }

  if (subcommand === "branch") {
    for (const arg of rest) {
      const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (MUTATING_BRANCH_FLAGS.has(flagName)) {
        throw new Error(`Mutating git branch flag is not allowed: ${arg}`);
      }
      if (!arg.startsWith("-")) {
        throw new Error(`Positional arguments are not allowed for read-only git branch: ${arg}`);
      }
      if (!READONLY_BRANCH_FLAGS.has(flagName)) {
        throw new Error(`Unsupported git branch flag in read-only mode: ${arg}`);
      }
    }
  } else if (subcommand === "tag") {
    if (rest.length > 0 && !rest.some((a) => a === "-l" || a === "--list" || a.startsWith("--list="))) {
      throw new Error("Read-only git tag requires --list / -l when arguments are provided.");
    }
    for (const arg of rest) {
      const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (["-d", "--delete", "-f", "--force", "-a", "--annotate", "-s", "--sign", "-m", "--message"].includes(flagName)) {
        throw new Error(`Mutating git tag flag is not allowed: ${arg}`);
      }
    }
  } else if (subcommand === "remote") {
    // Only listing forms are safe: `remote` shows names, `remote -v` adds URLs.
    // Any positional or --verbose-followed subcommand (add/set-url/remove/
    // show/...) mutates .git/config or performs network I/O.
    const okRemote =
      rest.length === 0 || (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose"));
    if (!okRemote) {
      throw new Error(
        `Disallowed git remote action: only 'remote' or 'remote -v' are allowed in read-only mode.`,
      );
    }
  }

  if (subcommand === "diff" && !rest.includes("--no-ext-diff")) {
    return ["diff", "--no-ext-diff", ...rest];
  }

  return tokens;
}

async function runReadonlyGitQuery(cwd: string, pattern: string): Promise<string> {
  const validated = validateReadonlyGitArgs(pattern);
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      [...HARDENED_GIT_BASE_ARGS, "-c", "core.quotePath=false", ...validated],
      {
        cwd,
        timeout: BATCH_GIT_TIMEOUT_MS,
        maxBuffer: BATCH_GIT_MAX_BUFFER,
        windowsHide: true,
      },
    );
    const cleanOut = normalizeTerminalOutput(stdout).trimEnd();
    if (cleanOut.length > 0) return cleanOut;
    const cleanErr = normalizeTerminalOutput(stderr).trimEnd();
    return cleanErr.length > 0 ? cleanErr : "(no output)";
  } catch (error) {
    const err = error as { stderr?: string; stdout?: string; message?: string };
    const detail = normalizeTerminalOutput(err.stderr || err.stdout || err.message || String(error)).trim();
    throw new Error(`git ${validated[0]} failed: ${detail}`);
  }
}
