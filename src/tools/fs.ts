import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { createTwoFilesPatch } from "diff";
import * as z from "zod/v4";
import type { ServerConfig } from "../config.js";
import type { ToolActivityTracker } from "../http/mcp.js";
import { logEvent } from "../logger.js";
import {
  MAX_EXEC_YIELD_MS,
  type ProcessSessionManager,
} from "../runtime/process-sessions.js";
import type { WorkspaceRegistry } from "../workspace/registry.js";
import { isMissingPathError } from "../workspace/roots.js";
import {
  allocateWaterFillingBudgets,
  applyOutputBudget,
  normalizeTerminalOutput,
  sliceUtf8Start,
  toolErrorResult,
  toolTextSuccess,
} from "./budget.js";
import { extractFileOutline, formatOutlineSymbols, type OutlineSymbol } from "./outline.js";

const MAX_BATCH_READ_FILES = 16;
const MAX_BATCH_EDIT_FILES = 50;
export const DEFAULT_READ_LINES = 700;
const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_PREVIEW_BYTES = 12 * 1024;
const DEFAULT_VERIFY_YIELD_MS = 30_000;
const MAX_VERIFY_OUTPUT_BYTES = 8 * 1024;

export interface ToolRegistrationDeps {
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  toolActivity: ToolActivityTracker;
  processSessions?: ProcessSessionManager;
}

interface ReadFileEntry {
  path: string;
  mode?: "lines" | "outline";
  language?: string;
  symbols?: OutlineSymbol[];
  total_symbols?: number;
  content?: string;
  start_line?: number;
  end_line?: number;
  total_lines?: number;
  truncated: boolean;
  next_offset?: number;
  error?: string;
}

const outlineSymbolOutputSchema = z.object({
  name: z.string(),
  kind: z.string(),
  start_line: z.number().int().positive(),
  end_line: z.number().int().positive(),
  depth: z.number().int().nonnegative(),
  signature: z.string().optional(),
});

const readFileItemOutputSchema = z.object({
  path: z.string(),
  mode: z.enum(["lines", "outline"]).optional(),
  language: z.string().optional(),
  symbols: z.array(outlineSymbolOutputSchema).optional(),
  total_symbols: z.number().int().nonnegative().optional(),
  content: z.string().optional(),
  start_line: z.number().int().optional(),
  end_line: z.number().int().optional(),
  total_lines: z.number().int().optional(),
  truncated: z.boolean(),
  next_offset: z.number().int().positive().optional(),
  error: z.string().optional(),
});

const exactEditHunkSchema = z.object({
  old_text: z
    .string()
    .min(1)
    .describe("Exact text to replace; must match uniquely in the original file (or within start_line..end_line)."),
  new_text: z.string().describe("Replacement text."),
  start_line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional 1-indexed inclusive start line to narrow where old_text is searched."),
  end_line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional 1-indexed inclusive end line to narrow where old_text is searched."),
  replace_all: z
    .boolean()
    .optional()
    .describe("Replace all occurrences of old_text in the file (or start_line..end_line range) instead of requiring a unique match."),
});

export function registerFsTools(server: McpServer, deps: ToolRegistrationDeps): void {
  const { config, workspaces, toolActivity, processSessions } = deps;
  const compactProfile = config.toolProfile === "compact";

  // --- read_files ---
  server.registerTool(
    "read_files",
    {
      title: "Read files",
      description:
        "Read up to 16 workspace files in one batch with line numbers (mode='lines', default, up to 700 lines) or a compact symbol outline with [start, end] line ranges (mode='outline' for TS/JS, Go, Python, Rust, Markdown). Batch target files into one call and read regular files directly without pre-paginating; use mode='outline' for very large or truncated files.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        files: z
          .array(
            z.object({
              path: z.string().min(1).describe("Relative path inside the workspace."),
              mode: z
                .enum(["lines", "outline"])
                .optional()
                .describe("Read mode: 'lines' (default, numbered source lines) or 'outline' (compact symbol outline with [start, end] line ranges)."),
              offset: z
                .number()
                .int()
                .positive()
                .optional()
                .describe("1-indexed start line (lines mode) or 1-indexed start symbol index (outline mode)."),
              limit: z
                .number()
                .int()
                .positive()
                .max(2_000)
                .optional()
                .describe("Maximum lines (lines mode) or symbols (outline mode) to read (default 700)."),
            }),
          )
          .min(1)
          .max(MAX_BATCH_READ_FILES),
      }),
      outputSchema: z.object({
        files: z.array(readFileItemOutputSchema),
        budget_truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, files }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);

          type RawReadCandidate =
            | {
                kind: "ready";
                entry: ReadFileEntry;
                rawBytes: 0;
              }
            | {
                kind: "lines";
                path: string;
                startLine: number;
                totalLines: number;
                moreLinesRemain: boolean;
                numberedLines: string[];
                numberedText: string;
                rawBytes: number;
              }
            | {
                kind: "outline";
                path: string;
                language: string;
                requestedOffset: number;
                totalLines: number;
                totalSymbols: number;
                slicedSymbols: OutlineSymbol[];
                moreSymbolsRemain: boolean;
                formatted: string;
                rawBytes: number;
              };

          const candidates: RawReadCandidate[] = await Promise.all(
            files.map(async (item): Promise<RawReadCandidate> => {
              try {
                const absPath = await workspaces.resolvePath(workspace, item.path);
                const fileStats = await stat(absPath);
                if (!fileStats.isFile()) {
                  return {
                    kind: "ready",
                    rawBytes: 0,
                    entry: {
                      path: item.path,
                      truncated: false,
                      error: `Not a regular file: ${item.path}`,
                    },
                  };
                }
                if (fileStats.size > MAX_READ_FILE_BYTES) {
                  return {
                    kind: "ready",
                    rawBytes: 0,
                    entry: {
                      path: item.path,
                      truncated: false,
                      error: `File exceeds ${MAX_READ_FILE_BYTES} byte read limit (${fileStats.size} bytes).`,
                    },
                  };
                }

                const rawBuf = await readFile(absPath);
                if (isProbablyBinary(rawBuf)) {
                  return {
                    kind: "ready",
                    rawBytes: 0,
                    entry: {
                      path: item.path,
                      truncated: false,
                      error: `Binary file cannot be read as text (${rawBuf.length} bytes).`,
                    },
                  };
                }

                const text = rawBuf.toString("utf8");
                // Strip one trailing newline so a standard POSIX file with N lines reports total_lines = N.
                const withoutTrailingNewline = text.replace(/\r?\n$/, "");
                const allLines = text.length === 0 ? [] : withoutTrailingNewline.split(/\r?\n/);
                const totalLines = allLines.length;
                const requestedOffset = item.offset ?? 1;
                const limit = item.limit ?? DEFAULT_READ_LINES;
                const relPath = workspaces.toWorkspaceRelativePath(workspace, absPath);
                const mode = item.mode ?? "lines";

                if (mode === "outline") {
                  const outline = extractFileOutline(relPath, allLines);
                  const totalSymbols = outline.symbols.length;

                  if (totalLines === 0 || requestedOffset > totalSymbols) {
                    return {
                      kind: "ready",
                      rawBytes: 0,
                      entry: {
                        path: relPath,
                        mode: "outline",
                        language: outline.language,
                        symbols: [],
                        total_symbols: totalSymbols,
                        content: totalLines === 0 ? "" : formatOutlineSymbols([]),
                        total_lines: totalLines,
                        truncated: false,
                      },
                    };
                  }

                  const slicedSymbols = outline.symbols.slice(
                    requestedOffset - 1,
                    requestedOffset - 1 + limit,
                  );
                  const moreSymbolsRemain = requestedOffset - 1 + slicedSymbols.length < totalSymbols;
                  const formatted = formatOutlineSymbols(slicedSymbols);

                  return {
                    kind: "outline",
                    path: relPath,
                    language: outline.language,
                    requestedOffset,
                    totalLines,
                    totalSymbols,
                    slicedSymbols,
                    moreSymbolsRemain,
                    formatted,
                    rawBytes: Buffer.byteLength(formatted, "utf8"),
                  };
                }

                if (totalLines === 0 || requestedOffset > totalLines) {
                  return {
                    kind: "ready",
                    rawBytes: 0,
                    entry: {
                      path: relPath,
                      mode: "lines",
                      content: "",
                      start_line: totalLines === 0 ? 0 : requestedOffset,
                      end_line: 0,
                      total_lines: totalLines,
                      truncated: false,
                    },
                  };
                }

                const startLine = requestedOffset;
                const slice = allLines.slice(startLine - 1, startLine - 1 + limit);
                const endLine = slice.length === 0 ? 0 : startLine + slice.length - 1;
                const moreLinesRemain = endLine < totalLines;
                const numberedLines = slice.map((line, index) => `${startLine + index}: ${line}`);
                const numberedText = numberedLines.join("\n");

                return {
                  kind: "lines",
                  path: relPath,
                  startLine,
                  totalLines,
                  moreLinesRemain,
                  numberedLines,
                  numberedText,
                  rawBytes: Buffer.byteLength(numberedText, "utf8"),
                };
              } catch (error) {
                return {
                  kind: "ready",
                  rawBytes: 0,
                  entry: {
                    path: item.path,
                    truncated: false,
                    error: error instanceof Error ? error.message : String(error),
                  },
                };
              }
            }),
          );

          // Water-filling budget allocation: short/error items consume only their actual
          // byte length so remaining budget flows to larger files instead of static division.
          const budgets = allocateWaterFillingBudgets(
            candidates.map((c) => c.rawBytes),
            config.outputBudgetBytes,
          );

          let budgetTruncated = false;
          const finalResults: ReadFileEntry[] = candidates.map((candidate, idx) => {
            if (candidate.kind === "ready") {
              return candidate.entry;
            }

            const fileBudget = budgets[idx] ?? 0;
            if (fileBudget < 128 && candidate.rawBytes > fileBudget) {
              budgetTruncated = true;
              if (candidate.kind === "outline") {
                return {
                  path: candidate.path,
                  mode: "outline",
                  language: candidate.language,
                  total_symbols: candidate.totalSymbols,
                  total_lines: candidate.totalLines,
                  content: "",
                  truncated: true,
                  next_offset: candidate.requestedOffset,
                  error: "Omitted because the shared output budget for read_files was exhausted.",
                };
              }
              return {
                path: candidate.path,
                mode: "lines",
                start_line: candidate.startLine,
                end_line: 0,
                total_lines: candidate.totalLines,
                content: "",
                truncated: true,
                next_offset: candidate.startLine,
                error: "Omitted because the shared output budget for read_files was exhausted.",
              };
            }

            if (candidate.kind === "outline") {
              if (candidate.rawBytes <= fileBudget) {
                const nextOffset = candidate.moreSymbolsRemain
                  ? candidate.requestedOffset + candidate.slicedSymbols.length
                  : undefined;
                return {
                  path: candidate.path,
                  mode: "outline",
                  language: candidate.language,
                  symbols: candidate.slicedSymbols,
                  total_symbols: candidate.totalSymbols,
                  content: candidate.formatted,
                  total_lines: candidate.totalLines,
                  truncated: candidate.moreSymbolsRemain,
                  ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
                };
              }

              budgetTruncated = true;
              const keptLines: string[] = [];
              let used = 0;
              for (let i = 0; i < candidate.slicedSymbols.length; i += 1) {
                const line = formatOutlineSymbols([candidate.slicedSymbols[i]!]);
                const lineBytes = Buffer.byteLength(line, "utf8") + (keptLines.length > 0 ? 1 : 0);
                if (used + lineBytes > fileBudget) break;
                keptLines.push(line);
                used += lineBytes;
              }

              if (keptLines.length > 0) {
                const keptSymbols = candidate.slicedSymbols.slice(0, keptLines.length);
                const nextOffset =
                  candidate.requestedOffset + keptLines.length <= candidate.totalSymbols
                    ? candidate.requestedOffset + keptLines.length
                    : undefined;
                return {
                  path: candidate.path,
                  mode: "outline",
                  language: candidate.language,
                  symbols: keptSymbols,
                  total_symbols: candidate.totalSymbols,
                  content: keptLines.join("\n"),
                  total_lines: candidate.totalLines,
                  truncated: true,
                  ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
                };
              }

              const bounded = applyOutputBudget(candidate.formatted, fileBudget);
              const nextOffset =
                candidate.requestedOffset + 1 <= candidate.totalSymbols
                  ? candidate.requestedOffset + 1
                  : undefined;
              return {
                path: candidate.path,
                mode: "outline",
                language: candidate.language,
                symbols: candidate.slicedSymbols.slice(0, 1),
                total_symbols: candidate.totalSymbols,
                content: bounded.text,
                total_lines: candidate.totalLines,
                truncated: true,
                ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
              };
            }

            // mode === "lines": truncate cleanly at complete line boundaries so end_line and next_offset stay exact.
            if (candidate.rawBytes <= fileBudget) {
              const endLine =
                candidate.numberedLines.length === 0
                  ? 0
                  : candidate.startLine + candidate.numberedLines.length - 1;
              const nextOffset = candidate.moreLinesRemain ? endLine + 1 : undefined;
              return {
                path: candidate.path,
                mode: "lines",
                content: candidate.numberedText,
                start_line: candidate.numberedLines.length === 0 ? 0 : candidate.startLine,
                end_line: endLine,
                total_lines: candidate.totalLines,
                truncated: candidate.moreLinesRemain,
                ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
              };
            }

            budgetTruncated = true;
            const fitted = fitNumberedLinesToBudget(
              candidate.numberedLines,
              candidate.startLine,
              candidate.totalLines,
              fileBudget,
            );
            return {
              path: candidate.path,
              mode: "lines",
              content: fitted.content,
              start_line: candidate.startLine,
              end_line: fitted.endLine,
              total_lines: candidate.totalLines,
              truncated: true,
              ...(fitted.nextOffset !== undefined ? { next_offset: fitted.nextOffset } : {}),
            };
          });

          const textSections = finalResults.map((entry) => {
            if (entry.error) {
              return `=== ${entry.path} (ERROR) ===\n${entry.error}`;
            }
            if (entry.mode === "outline") {
              const header =
                entry.total_lines === 0
                  ? "outline, empty file"
                  : `outline, ${entry.language ?? "unknown"}, ${entry.symbols?.length ?? 0}/${entry.total_symbols ?? 0} symbols, ${entry.total_lines} lines${entry.truncated ? ` [truncated${entry.next_offset !== undefined ? `, next_offset=${entry.next_offset}` : ""}]` : ""}`;
              return `=== ${entry.path} (${header}) ===\n${entry.content ?? ""}`;
            }
            const range = entry.total_lines === 0
              ? "empty file"
              : `lines ${entry.start_line}-${entry.end_line} of ${entry.total_lines}${entry.truncated ? ` [truncated${entry.next_offset !== undefined ? `, next_offset=${entry.next_offset}` : ""}]` : ""}`;
            return `=== ${entry.path} (${range}) ===\n${entry.content ?? ""}`;
          });

          const response = toolTextSuccess(
            textSections.join("\n\n"),
            { files: finalResults, budget_truncated: budgetTruncated },
            config.outputBudgetBytes + 2048,
          );

          if (config.logging.toolCalls) {
            const errorCount = finalResults.filter((entry) => entry.error !== undefined).length;
            const truncatedCount = finalResults.filter((entry) => entry.truncated).length;
            const allFailed = errorCount === finalResults.length;
            const firstError = finalResults.find((entry) => entry.error !== undefined)?.error;
            const modes = Array.from(new Set(files.map((item) => item.mode ?? "lines")));
            logEvent(config.logging, errorCount > 0 ? "warn" : "info", "tool_call", {
              tool: "read_files",
              workspaceId: workspace_id,
              fileCount: files.length,
              modes,
              budgetTruncated,
              truncatedCount,
              errorCount,
              responseBytes: Buffer.byteLength(response.content[0]?.text ?? "", "utf8"),
              ...(firstError ? { firstError: firstError.slice(0, 200) } : {}),
              success: !allFailed,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          return response;
        } catch (error) {
          logToolError(config, "read_files", workspace_id, startedAt, error);
          return toolErrorResult(error);
        }
      }),
  );

  if (!compactProfile) {
  // --- write_file ---
  server.registerTool(
    "write_file",
    {
      title: "Write file",
      description:
        "Create or overwrite a single UTF-8 file inside the workspace, automatically creating missing parent directories inside the workspace root. If creating/editing multiple files or running a build/test check right after, use apply_edits(verify=...) instead to save tool calls.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        path: z.string().min(1).describe("Relative file path inside the workspace."),
        content: z.string().describe("Complete UTF-8 file content."),
      }),
      outputSchema: z.object({
        path: z.string(),
        bytes_written: z.number().int().nonnegative(),
        created: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, path, content }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const absPath = await workspaces.resolvePath(workspace, path);

          let existed = false;
          let existingMode: number | undefined;
          try {
            const existingStats = await stat(absPath);
            if (existingStats.isDirectory()) {
              throw new Error(`Cannot write to directory path: ${path}`);
            }
            existed = true;
            existingMode = existingStats.mode & 0o777;
          } catch (error) {
            if (!isMissingPathError(error)) throw error;
          }

          await mkdir(dirname(absPath), { recursive: true });
          // Re-verify canonical containment after mkdir in case of race or parent symlink.
          const finalPath = await workspaces.resolvePath(workspace, path);
          const payload = Buffer.from(content, "utf8");
          await writeFileAtomic(finalPath, payload, existingMode);

          const relPath = workspaces.toWorkspaceRelativePath(workspace, finalPath);
          const result = {
            path: relPath,
            bytes_written: payload.length,
            created: !existed,
          };

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "write_file",
              workspaceId: workspace_id,
              path: relPath,
              bytes: payload.length,
              created: result.created,
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          return toolTextSuccess(
            `${result.created ? "Created" : "Updated"} ${relPath} (${payload.length} bytes).`,
            result,
            config.outputBudgetBytes,
          );
        } catch (error) {
          logToolError(config, "write_file", workspace_id, startedAt, error, path);
          return toolErrorResult(error);
        }
      }),
  );

  // --- edit_file ---
  server.registerTool(
    "edit_file",
    {
      title: "Edit file",
      description:
        "Single-file edit only: if editing multiple files OR running a build/test check right after, use apply_edits(verify=...) instead to save tool calls. Atomically apply one or more exact non-overlapping text replacements to one workspace file, with optional dry_run preview.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        path: z.string().min(1).describe("Relative file path inside the workspace."),
        edits: z.array(exactEditHunkSchema).min(1),
        dry_run: z.boolean().optional().describe("Validate and return diff preview without modifying the file on disk."),
      }),
      outputSchema: z.object({
        path: z.string(),
        applied: z.boolean(),
        additions: z.number().int().nonnegative(),
        removals: z.number().int().nonnegative(),
        diff_preview: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, path, edits, dry_run }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const absPath = await workspaces.resolvePath(workspace, path);
          const fileStats = await stat(absPath);
          if (!fileStats.isFile()) {
            throw new Error(`Not a regular file: ${path}`);
          }
          if (fileStats.size > MAX_READ_FILE_BYTES) {
            throw new Error(`File exceeds ${MAX_READ_FILE_BYTES} byte edit limit (${fileStats.size} bytes).`);
          }
          const rawBuf = await readFile(absPath);
          if (isProbablyBinary(rawBuf)) {
            throw new Error(`Binary file cannot be edited as text (${rawBuf.length} bytes).`);
          }
          const original = rawBuf.toString("utf8");
          const useCrlf = detectPreferCrlf(original);
          const normalizedOriginal = original.replace(/\r\n/g, "\n");
          const normalizedUpdated = applyExactEdits(normalizedOriginal, edits);
          const updated = useCrlf ? normalizedUpdated.replace(/\n/g, "\r\n") : normalizedUpdated;
          const relPath = workspaces.toWorkspaceRelativePath(workspace, absPath);
          const rawPatch = createTwoFilesPatch(
            `a/${relPath}`,
            `b/${relPath}`,
            normalizedOriginal,
            normalizedUpdated,
            "",
            "",
            { context: 3 },
          );
          const { additions, removals } = countPatchStats(rawPatch);
          const diffPreview = applyOutputBudget(rawPatch, MAX_DIFF_PREVIEW_BYTES).text;

          const shouldApply = !dry_run;
          if (shouldApply) {
            await writeFileAtomic(absPath, Buffer.from(updated, "utf8"), fileStats.mode & 0o777);
          }

          const result = {
            path: relPath,
            applied: shouldApply,
            additions,
            removals,
            diff_preview: diffPreview,
          };

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "edit_file",
              workspaceId: workspace_id,
              path: relPath,
              dryRun: Boolean(dry_run),
              additions,
              removals,
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          const summary = shouldApply
            ? `Edited ${relPath} (+${additions} -${removals}).`
            : `Dry-run edit for ${relPath} (+${additions} -${removals}, not written).`;

          return toolTextSuccess(
            `${summary}\n\n${diffPreview}`,
            result,
            config.outputBudgetBytes,
          );
        } catch (error) {
          logToolError(config, "edit_file", workspace_id, startedAt, error, path);
          return toolErrorResult(error);
        }
      }),
  );

  }

  // --- apply_edits ---
  server.registerTool(
    "apply_edits",
    {
      title: "Apply multi-file edits",
      description:
        "Validate and apply exact edits or file creations across up to 50 workspace files in one batch. Atomic by default (0 files written if any fails), or set best_effort=true to commit valid files while returning drifted-line hints for failures. Optionally runs an inline verify command after writing.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        files: z
          .array(
            z.object({
              path: z.string().min(1).describe("Relative file path inside the workspace."),
              edits: z
                .array(exactEditHunkSchema)
                .min(1)
                .optional()
                .describe("Exact text replacements for an existing file (mutually exclusive with create)."),
              create: z
                .string()
                .optional()
                .describe("Complete UTF-8 content to create or overwrite a file (mutually exclusive with edits)."),
              overwrite: z
                .boolean()
                .optional()
                .describe("Allow create to overwrite an existing file (default false)."),
            }),
          )
          .min(1)
          .max(MAX_BATCH_EDIT_FILES),
        dry_run: z
          .boolean()
          .optional()
          .describe("Validate all files and return planned stats without writing to disk or running verify."),
        best_effort: z
          .boolean()
          .optional()
          .describe("When true, commit valid files atomically per file and report errors for failed files instead of aborting the whole batch (default false)."),
        verify: z
          .string()
          .min(1)
          .optional()
          .describe("Optional shell command (e.g. 'pnpm typecheck') to run once after writing files (skipped on dry_run or if 0 files were written)."),
        verify_cwd: z
          .string()
          .optional()
          .describe("Optional working directory relative to workspace root for the verify command."),
        verify_yield_ms: z
          .number()
          .int()
          .min(0)
          .max(MAX_EXEC_YIELD_MS)
          .optional()
          .describe("Milliseconds to wait for verify completion before yielding a session_id (default 30000, max 55000)."),
      }),
      outputSchema: z.object({
        dry_run: z.boolean(),
        best_effort: z.boolean(),
        applied_count: z.number().int().nonnegative(),
        failed_count: z.number().int().nonnegative(),
        total_additions: z.number().int().nonnegative(),
        total_removals: z.number().int().nonnegative(),
        files: z.array(
          z.object({
            path: z.string(),
            status: z.enum(["applied", "dry_run", "failed"]),
            action: z.enum(["edited", "created", "overwritten"]).optional(),
            additions: z.number().int().nonnegative().optional(),
            removals: z.number().int().nonnegative().optional(),
            error: z.string().optional(),
          }),
        ),
        verify: z
          .object({
            command: z.string(),
            session_id: z.number().int().positive(),
            running: z.boolean(),
            exit_code: z.number().int().optional(),
            signal: z.string().optional(),
            abnormal_exit: z.boolean().optional(),
            passed: z.boolean(),
            output: z.string(),
            output_truncated: z.boolean(),
            wall_time_ms: z.number().nonnegative(),
          })
          .optional(),
        verify_error: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, files, dry_run, best_effort, verify, verify_cwd, verify_yield_ms }, ctx) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        const isDryRun = Boolean(dry_run);
        const isBestEffort = Boolean(best_effort);

        interface PlannedBatchFile {
          requestedPath: string;
          relPath: string;
          absPath: string;
          action: "edited" | "created" | "overwritten";
          payload: Buffer;
          preserveMode?: number;
          additions: number;
          removals: number;
        }

        interface BatchFileOutcome {
          path: string;
          status: "applied" | "dry_run" | "failed";
          action?: "edited" | "created" | "overwritten";
          additions?: number;
          removals?: number;
          error?: string;
        }

        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const verifyResolvedCwd =
            verify && !isDryRun ? await workspaces.resolveWorkingDirectory(workspace, verify_cwd) : undefined;

          const seenCanonicalPaths = new Set<string>();
          const planned: Array<{ index: number; plan?: PlannedBatchFile; error?: string; displayPath: string }> = [];

          // Phase 1: Validate and compute all edits in memory before touching disk.
          for (let i = 0; i < files.length; i += 1) {
            const spec = files[i]!;
            let displayPath = spec.path;
            try {
              const hasEdits = spec.edits !== undefined && spec.edits.length > 0;
              const hasCreate = spec.create !== undefined;
              if (hasEdits === hasCreate) {
                throw new Error("Specify exactly one of 'edits' or 'create' for each file.");
              }

              const absPath = await workspaces.resolvePath(workspace, spec.path);
              const relPath = workspaces.toWorkspaceRelativePath(workspace, absPath);
              displayPath = relPath;

              if (seenCanonicalPaths.has(absPath)) {
                throw new Error(`Duplicate target path in batch: ${relPath}`);
              }
              seenCanonicalPaths.add(absPath);

              if (hasCreate) {
                let existed = false;
                let existingMode: number | undefined;
                let previousContent = "";
                try {
                  const existingStats = await stat(absPath);
                  if (existingStats.isDirectory()) {
                    throw new Error(`Cannot write to directory path: ${relPath}`);
                  }
                  if (!spec.overwrite) {
                    throw new Error(`File already exists: ${relPath} (set overwrite=true to replace).`);
                  }
                  existed = true;
                  existingMode = existingStats.mode & 0o777;
                  if (existingStats.size <= MAX_READ_FILE_BYTES) {
                    const prevBuf = await readFile(absPath);
                    if (!isProbablyBinary(prevBuf)) {
                      previousContent = prevBuf.toString("utf8").replace(/\r\n/g, "\n");
                    }
                  }
                } catch (err) {
                  if (!isMissingPathError(err)) throw err;
                }

                const newContent = spec.create!;
                const payload = Buffer.from(newContent, "utf8");
                let additions: number;
                let removals: number;
                if (existed) {
                  const rawPatch = createTwoFilesPatch(
                    `a/${relPath}`,
                    `b/${relPath}`,
                    previousContent,
                    newContent.replace(/\r\n/g, "\n"),
                    "",
                    "",
                    { context: 0 },
                  );
                  ({ additions, removals } = countPatchStats(rawPatch));
                } else {
                  const normalizedNew = newContent.replace(/\r\n/g, "\n").replace(/\n$/, "");
                  additions = newContent.length === 0 ? 0 : normalizedNew.split("\n").length;
                  removals = 0;
                }

                planned.push({
                  index: i,
                  displayPath: relPath,
                  plan: {
                    requestedPath: spec.path,
                    relPath,
                    absPath,
                    action: existed ? "overwritten" : "created",
                    payload,
                    preserveMode: existingMode,
                    additions,
                    removals,
                  },
                });
              } else {
                const fileStats = await stat(absPath);
                if (!fileStats.isFile()) {
                  throw new Error(`Not a regular file: ${relPath}`);
                }
                if (fileStats.size > MAX_READ_FILE_BYTES) {
                  throw new Error(`File exceeds ${MAX_READ_FILE_BYTES} byte edit limit (${fileStats.size} bytes).`);
                }
                const rawBuf = await readFile(absPath);
                if (isProbablyBinary(rawBuf)) {
                  throw new Error(`Binary file cannot be edited as text (${rawBuf.length} bytes).`);
                }
                const original = rawBuf.toString("utf8");
                const useCrlf = detectPreferCrlf(original);
                const normalizedOriginal = original.replace(/\r\n/g, "\n");
                const normalizedUpdated = applyExactEdits(normalizedOriginal, spec.edits!);
                const updated = useCrlf ? normalizedUpdated.replace(/\n/g, "\r\n") : normalizedUpdated;
                const rawPatch = createTwoFilesPatch(
                  `a/${relPath}`,
                  `b/${relPath}`,
                  normalizedOriginal,
                  normalizedUpdated,
                  "",
                  "",
                  { context: 0 },
                );
                const { additions, removals } = countPatchStats(rawPatch);

                planned.push({
                  index: i,
                  displayPath: relPath,
                  plan: {
                    requestedPath: spec.path,
                    relPath,
                    absPath,
                    action: "edited",
                    payload: Buffer.from(updated, "utf8"),
                    preserveMode: fileStats.mode & 0o777,
                    additions,
                    removals,
                  },
                });
              }
            } catch (error) {
              planned.push({
                index: i,
                displayPath,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }

          const planningFailures = planned.filter((item) => item.error !== undefined);

          // Atomic mode: abort with 0 files modified if any file failed validation.
          if (!isBestEffort && planningFailures.length > 0) {
            const detail = planningFailures
              .map((f) => `- ${f.displayPath}: ${f.error}`)
              .join("\n");
            throw new Error(
              `Atomic apply_edits aborted (0/${files.length} files modified; ${planningFailures.length} failed):\n${detail}`,
            );
          }

          // Phase 2: Commit valid files (or record dry_run outcomes).
          const outcomes: BatchFileOutcome[] = [];
          let appliedCount = 0;
          let failedCount = 0;
          let totalAdditions = 0;
          let totalRemovals = 0;

          for (const item of planned) {
            if (!item.plan) {
              failedCount += 1;
              outcomes.push({
                path: item.displayPath,
                status: "failed",
                error: item.error ?? "Unknown edit error.",
              });
              continue;
            }

            if (isDryRun) {
              appliedCount += 1;
              totalAdditions += item.plan.additions;
              totalRemovals += item.plan.removals;
              outcomes.push({
                path: item.plan.relPath,
                status: "dry_run",
                action: item.plan.action,
                additions: item.plan.additions,
                removals: item.plan.removals,
              });
              continue;
            }

            try {
              if (item.plan.action === "created" || item.plan.action === "overwritten") {
                await mkdir(dirname(item.plan.absPath), { recursive: true });
              }
              // Re-verify canonical containment right before writing.
              const finalPath = await workspaces.resolvePath(workspace, item.plan.requestedPath);
              await writeFileAtomic(finalPath, item.plan.payload, item.plan.preserveMode);
              appliedCount += 1;
              totalAdditions += item.plan.additions;
              totalRemovals += item.plan.removals;
              outcomes.push({
                path: item.plan.relPath,
                status: "applied",
                action: item.plan.action,
                additions: item.plan.additions,
                removals: item.plan.removals,
              });
            } catch (writeError) {
              failedCount += 1;
              outcomes.push({
                path: item.plan.relPath,
                status: "failed",
                error: writeError instanceof Error ? writeError.message : String(writeError),
              });
            }
          }

          if (appliedCount === 0 && failedCount > 0) {
            const detail = outcomes
              .filter((o) => o.status === "failed")
              .map((o) => `- ${o.path}: ${o.error}`)
              .join("\n");
            throw new Error(`apply_edits failed for all ${failedCount} file(s):\n${detail}`);
          }

          // Phase 3: Optional inline verify command (isolated so launch failure never hides committed edits).
          let verifyResult:
            | {
                command: string;
                session_id: number;
                running: boolean;
                exit_code?: number;
                signal?: string;
                abnormal_exit?: boolean;
                passed: boolean;
                output: string;
                output_truncated: boolean;
                wall_time_ms: number;
              }
            | undefined;
          let verifyError: string | undefined;

          if (verify && !isDryRun && appliedCount > 0 && verifyResolvedCwd) {
            try {
              if (!processSessions) {
                throw new Error("Inline verify is unavailable because ProcessSessionManager is not configured.");
              }
              const snap = await processSessions.start({
                workspaceId: workspace.id,
                workspaceRoot: workspace.canonicalRoot,
                command: verify,
                cwd: verifyResolvedCwd,
                yieldMs: verify_yield_ms ?? DEFAULT_VERIFY_YIELD_MS,
                maxOutputBytes: MAX_VERIFY_OUTPUT_BYTES,
                signal: ctx?.mcpReq?.signal,
              });
              const cleaned = normalizeTerminalOutput(snap.output);
              const bounded = applyOutputBudget(cleaned, MAX_VERIFY_OUTPUT_BYTES);
              const passed = !snap.running && snap.exitCode === 0 && !snap.signal;
              verifyResult = {
                command: verify,
                session_id: snap.sessionId,
                running: snap.running,
                ...(snap.exitCode !== undefined ? { exit_code: snap.exitCode } : {}),
                ...(snap.signal !== undefined ? { signal: snap.signal } : {}),
                ...(snap.abnormalExit ? { abnormal_exit: true } : {}),
                passed,
                output: bounded.text,
                output_truncated: snap.outputTruncated || bounded.truncated,
                wall_time_ms: snap.wallTimeMs,
              };
            } catch (err) {
              verifyError = err instanceof Error ? err.message : String(err);
            }
          }

          if (config.logging.toolCalls) {
            logEvent(config.logging, verifyError ? "warn" : "info", "tool_call", {
              tool: "apply_edits",
              workspaceId: workspace_id,
              fileCount: files.length,
              appliedCount,
              failedCount,
              dryRun: isDryRun,
              bestEffort: isBestEffort,
              verifyPassed: verifyResult?.passed,
              ...(verifyError ? { verifyError } : {}),
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          const header = isDryRun
            ? `Dry-run apply_edits: ${appliedCount}/${files.length} valid (+${totalAdditions} -${totalRemovals})${failedCount > 0 ? `, ${failedCount} failed` : ""}.`
            : `Applied edits to ${appliedCount}/${files.length} file(s) (+${totalAdditions} -${totalRemovals})${failedCount > 0 ? `, ${failedCount} failed` : ""}.`;

          const fileLines = outcomes.map((o) => {
            if (o.status === "failed") {
              return `✗ ${o.path}: ${o.error}`;
            }
            return `✓ ${o.path} (${o.action}, +${o.additions ?? 0} -${o.removals ?? 0})`;
          });

          const sections: string[] = [header, fileLines.join("\n")];

          if (verifyError) {
            sections.push(
              `Verify FAILED TO START (${verify}): ${verifyError} (Note: file edits above were already written to disk.)`,
            );
          } else if (verifyResult) {
            const verifyHeader = verifyResult.running
              ? `Verify STILL RUNNING (${verifyResult.command}, session_id: ${verifyResult.session_id}, ${verifyResult.wall_time_ms}ms) — call exec_poll or exec_kill:`
              : verifyResult.passed
                ? `Verify PASSED (${verifyResult.command}, ${verifyResult.wall_time_ms}ms).`
                : verifyResult.abnormal_exit
                  ? `Verify FAILED WITHOUT A STATUS CODE (${verifyResult.command}, session_id: ${verifyResult.session_id}, spawn or kill anomaly, ${verifyResult.wall_time_ms}ms). Check cwd/shell health and retry once:`
                  : `Verify FAILED (${verifyResult.command}, exit_code: ${verifyResult.exit_code ?? "unknown"}${verifyResult.signal ? `, signal: ${verifyResult.signal}` : ""}, session_id: ${verifyResult.session_id}, ${verifyResult.wall_time_ms}ms${verifyResult.output_truncated ? " — truncated; call exec_poll with offset_bytes/tail_bytes to read full output" : ""}):`;

            if (verifyResult.passed) {
              sections.push(verifyHeader);
            } else {
              sections.push(
                verifyResult.output ? `${verifyHeader}\n${verifyResult.output}` : verifyHeader,
              );
            }
          }

          const structured = {
            dry_run: isDryRun,
            best_effort: isBestEffort,
            applied_count: appliedCount,
            failed_count: failedCount,
            total_additions: totalAdditions,
            total_removals: totalRemovals,
            files: outcomes,
            ...(verifyResult ? { verify: verifyResult } : {}),
            ...(verifyError ? { verify_error: verifyError } : {}),
          };

          return toolTextSuccess(sections.join("\n\n"), structured, config.outputBudgetBytes);
        } catch (error) {
          logToolError(config, "apply_edits", workspace_id, startedAt, error);
          return toolErrorResult(error);
        }
      }),
  );
}

export interface ExactEditSpec {
  old_text: string;
  new_text: string;
  start_line?: number;
  end_line?: number;
  replace_all?: boolean;
}

export function applyExactEdits(
  original: string,
  edits: ReadonlyArray<ExactEditSpec>,
): string {
  interface LocatedEdit {
    index: number;
    start: number;
    end: number;
    newText: string;
  }

  const lineStarts = buildLineStartOffsets(original);
  const totalLines = lineStarts.length;
  const located: LocatedEdit[] = [];

  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i]!;
    const oldText = edit.old_text.replace(/\r\n/g, "\n");
    const newText = edit.new_text.replace(/\r\n/g, "\n");
    const hasRange = edit.start_line !== undefined || edit.end_line !== undefined;
    let windowStart = 0;
    let windowEnd = original.length;

    if (hasRange) {
      const startLine = edit.start_line ?? 1;
      const endLine = edit.end_line ?? totalLines;
      if (startLine > endLine) {
        throw new Error(
          `Edit #${i + 1} failed: start_line (${startLine}) must be <= end_line (${endLine}).`,
        );
      }
      if (startLine > totalLines) {
        throw new Error(
          `Edit #${i + 1} failed: start_line (${startLine}) exceeds file length (${totalLines} line(s)).`,
        );
      }
      const clampedEnd = Math.min(endLine, totalLines);
      windowStart = lineStarts[startLine - 1]!;
      windowEnd = clampedEnd < totalLines ? lineStarts[clampedEnd]! : original.length;
    }

    const searchSlice = hasRange ? original.slice(windowStart, windowEnd) : original;
    const matches: number[] = [];
    let searchFrom = 0;
    while (true) {
      const found = searchSlice.indexOf(oldText, searchFrom);
      if (found === -1) break;
      matches.push(windowStart + found);
      searchFrom = edit.replace_all ? found + oldText.length : found + 1;
    }

    if (matches.length === 0) {
      const scopeHint = hasRange
        ? ` in lines ${edit.start_line ?? 1}-${Math.min(edit.end_line ?? totalLines, totalLines)}`
        : "";
      const prefixCheck = detectCopiedLineNumberPrefix(oldText, searchSlice);
      const prefixHint = prefixCheck?.matchedInSlice
        ? " Hint: old_text appears to include copied line-number prefixes (e.g. '123: '); remove the line-number prefixes and retry with the raw file text."
        : "";
      const closestSnippet = findClosestRegionSnippet(
        original,
        prefixCheck ? prefixCheck.stripped : oldText,
        hasRange ? (edit.start_line ?? 1) : undefined,
        hasRange ? Math.min(edit.end_line ?? totalLines, totalLines) : undefined,
      );
      const hintBlock = closestSnippet ? `\n${closestSnippet}` : "";
      throw new Error(`Edit #${i + 1} failed: old_text was not found${scopeHint}.${prefixHint}${hintBlock}`);
    }

    if (!edit.replace_all && matches.length > 1) {
      const shownLines = matches
        .slice(0, 12)
        .map((pos) => offsetToLineNumber(lineStarts, pos));
      const suffix = matches.length > shownLines.length ? `, ... (+${matches.length - shownLines.length} more)` : "";
      const scopeHint = hasRange
        ? ` in lines ${edit.start_line ?? 1}-${Math.min(edit.end_line ?? totalLines, totalLines)}`
        : "";
      throw new Error(
        `Edit #${i + 1} failed: old_text matched ${matches.length} locations${scopeHint} (lines ${shownLines.join(", ")}${suffix}); include more surrounding context, specify start_line/end_line, or set replace_all=true.`,
      );
    }

    for (const matchStart of matches) {
      located.push({
        index: i,
        start: matchStart,
        end: matchStart + oldText.length,
        newText,
      });
    }
  }

  located.sort((a, b) => a.start - b.start);
  for (let i = 1; i < located.length; i += 1) {
    const prev = located[i - 1]!;
    const curr = located[i]!;
    if (curr.start < prev.end) {
      throw new Error(
        `Edit #${curr.index + 1} overlaps with edit #${prev.index + 1}.`,
      );
    }
  }

  let cursor = 0;
  let result = "";
  for (const edit of located) {
    result += original.slice(cursor, edit.start);
    result += edit.newText;
    cursor = edit.end;
  }
  result += original.slice(cursor);
  return result;
}

const COPIED_LINE_PREFIX_REGEX = /^\s*\d+[:|](?:\s|$)/;

function detectCopiedLineNumberPrefix(
  oldText: string,
  searchSlice: string,
): { stripped: string; matchedInSlice: boolean } | undefined {
  const lines = oldText.split("\n");
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return undefined;
  if (!nonEmpty.every((line) => COPIED_LINE_PREFIX_REGEX.test(line))) return undefined;

  const stripped = lines
    .map((line) => (COPIED_LINE_PREFIX_REGEX.test(line) ? line.replace(COPIED_LINE_PREFIX_REGEX, "") : line))
    .join("\n");
  if (stripped.length === 0) return undefined;
  return {
    stripped,
    matchedInSlice: searchSlice.includes(stripped),
  };
}

function fitNumberedLinesToBudget(
  numberedLines: readonly string[],
  startLine: number,
  totalLines: number,
  budgetBytes: number,
): { content: string; endLine: number; nextOffset?: number } {
  const kept: string[] = [];
  let used = 0;

  for (let i = 0; i < numberedLines.length; i += 1) {
    const line = numberedLines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (used + lineBytes > budgetBytes) break;
    kept.push(line);
    used += lineBytes;
  }

  if (kept.length > 0) {
    const endLine = startLine + kept.length - 1;
    return {
      content: kept.join("\n"),
      endLine,
      ...(endLine < totalLines ? { nextOffset: endLine + 1 } : {}),
    };
  }

  // First line alone exceeds budget (e.g. a minified single-line bundle): slice safely at UTF-8 boundary.
  const firstLine = numberedLines[0] ?? "";
  const suffix = "... [line truncated]";
  const maxPrefixBytes = Math.max(64, budgetBytes - Buffer.byteLength(suffix, "utf8"));
  const head = sliceUtf8Start(Buffer.from(firstLine, "utf8"), maxPrefixBytes);
  return {
    content: `${head}${suffix}`,
    endLine: startLine,
    ...(startLine < totalLines ? { nextOffset: startLine + 1 } : {}),
  };
}

function detectPreferCrlf(text: string): boolean {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  if (crlfCount === 0) return false;
  const lfOnlyCount = (text.replace(/\r\n/g, "").match(/\n/g) ?? []).length;
  return crlfCount >= lfOnlyCount;
}

function extractLineTokens(line: string): string[] {
  const matches = line.toLowerCase().match(/[a-z0-9_$-]{2,}/g);
  return matches ? [...new Set(matches)] : [];
}

function findClosestRegionSnippet(
  original: string,
  oldText: string,
  rangeStart?: number,
  rangeEnd?: number,
): string | undefined {
  const lines = original.split("\n");
  if (lines.length === 0) return undefined;

  const queryLines = oldText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (queryLines.length === 0) return undefined;

  const firstQueryLine = queryLines[0]!;
  const queryLineSet = new Set(queryLines);
  const queryTokens = new Set<string>();
  for (const ql of queryLines.slice(0, 6)) {
    for (const tok of extractLineTokens(ql)) {
      queryTokens.add(tok);
    }
  }

  let bestIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;

    let score = 0;
    if (queryLineSet.has(trimmed)) {
      score += 6;
    } else if (firstQueryLine.length >= 4 && trimmed.includes(firstQueryLine)) {
      score += 4;
    } else if (trimmed.length >= 4 && firstQueryLine.includes(trimmed)) {
      score += 2.5;
    }

    if (queryTokens.size > 0) {
      const lineTokens = extractLineTokens(trimmed);
      let hits = 0;
      for (const tok of lineTokens) {
        if (queryTokens.has(tok)) hits += 1;
      }
      if (hits > 0) {
        score += (hits / Math.max(queryTokens.size, lineTokens.length)) * 3;
      }
    }

    if (rangeStart !== undefined && rangeEnd !== undefined) {
      const lineNo = i + 1;
      if (lineNo >= rangeStart && lineNo <= rangeEnd) {
        score += 0.25;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx === -1 || bestScore < 0.75) {
    return undefined;
  }

  const bestLineNo = bestIdx + 1;
  const drifted =
    rangeStart !== undefined &&
    rangeEnd !== undefined &&
    (bestLineNo < rangeStart || bestLineNo > rangeEnd);

  const windowStart = Math.max(0, bestIdx - 4);
  const windowEnd = Math.min(lines.length, bestIdx + Math.max(8, Math.min(14, queryLines.length + 4)));
  const snippetLines: string[] = [];
  let charBudget = 1_200;

  for (let i = windowStart; i < windowEnd; i += 1) {
    const raw = lines[i]!;
    const clipped = raw.length > 180 ? `${raw.slice(0, 180)}...` : raw;
    const formatted = `${String(i + 1).padStart(4, " ")}: ${clipped}`;
    if (charBudget - formatted.length < 0 && snippetLines.length > 0) {
      snippetLines.push("  ...");
      break;
    }
    snippetLines.push(formatted);
    charBudget -= formatted.length + 1;
  }

  const header = drifted
    ? `Closest match drifted outside requested range (around line ${bestLineNo}):`
    : `Closest region in file (around line ${bestLineNo}):`;
  return `${header}\n${snippetLines.join("\n")}`;
}

function buildLineStartOffsets(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10 && i + 1 < text.length) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineNumber(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function countPatchStats(patch: string): { additions: number; removals: number } {
  let additions = 0;
  let removals = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removals += 1;
  }
  return { additions, removals };
}

async function writeFileAtomic(
  targetPath: string,
  payload: Buffer,
  preserveMode?: number,
): Promise<void> {
  const tempPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.gemspace-tmp-${randomUUID()}`,
  );
  try {
    await writeFile(tempPath, payload);
    if (preserveMode !== undefined) {
      try {
        await chmod(tempPath, preserveMode);
      } catch {
        // Best-effort permission preservation.
      }
    }
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function isProbablyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8_192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function logToolError(
  config: ServerConfig,
  tool: string,
  workspaceId: string,
  startedAt: number,
  error: unknown,
  path?: string,
): void {
  if (!config.logging.toolCalls) return;
  logEvent(config.logging, "warn", "tool_call", {
    tool,
    workspaceId,
    ...(path ? { path } : {}),
    success: false,
    error: error instanceof Error ? error.message : String(error),
    durationMs: Math.round(performance.now() - startedAt),
  });
}
