import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ServerConfig } from "../config.js";
import type { ToolActivityTracker } from "../http/mcp.js";
import { commandPreview, logEvent } from "../logger.js";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  MAX_BATCH_COMMANDS,
  MAX_EXEC_YIELD_MS,
  MAX_OUTPUT_BYTES_LIMIT,
  type BatchStepSnapshot,
  type ProcessSessionManager,
  type ProcessSnapshot,
} from "../runtime/process-sessions.js";
import type { WorkspaceRegistry } from "../workspace/registry.js";
import {
  allocateWaterFillingBudgets,
  applyOutputBudget,
  normalizeTerminalOutput,
  toolErrorResult,
  toolTextSuccess,
} from "./budget.js";

const STATUS_LINE_RESERVE_BYTES = 512;

export interface ExecToolDeps {
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  processSessions: ProcessSessionManager;
  toolActivity: ToolActivityTracker;
}

const batchStepOutputSchema = z.object({
  index: z.number().int().positive(),
  command: z.string(),
  status: z.enum(["ok", "failed", "running", "skipped"]),
  exit_code: z.number().int().optional(),
  output: z.string().optional(),
  output_truncated: z.boolean().optional(),
});

const processSnapshotOutputSchema = z.object({
  session_id: z.number().int().positive(),
  running: z.boolean(),
  exit_code: z.number().int().optional(),
  signal: z.string().optional(),
  abnormal_exit: z.boolean().optional(),
  output: z.string(),
  output_truncated: z.boolean(),
  wall_time_ms: z.number().nonnegative(),
  collapsed: z.boolean().optional(),
  original_output_lines: z.number().int().nonnegative().optional(),
  original_output_bytes: z.number().int().nonnegative().optional(),
  replayed: z.boolean().optional(),
  total_output_bytes: z.number().int().nonnegative().optional(),
  output_offset_bytes: z.number().int().nonnegative().optional(),
  output_end_bytes: z.number().int().nonnegative().optional(),
  dropped_prefix_bytes: z.number().int().nonnegative().optional(),
  steps: z.array(batchStepOutputSchema).optional(),
});

export function registerExecTools(server: McpServer, deps: ExecToolDeps): void {
  const { config, workspaces, processSessions, toolActivity } = deps;

  // --- exec_run ---
  server.registerTool(
    "exec_run",
    {
      title: "Run shell command",
      description:
        "Execute a shell command (command) or up to 20 sequential commands in one shell session (cmds, preserving cwd/env without short-circuiting on non-zero exits; Unix shells only). Prefer batch_search / read_files over read-only shell commands. Returns once completed within yield_ms or yields running=true with session_id for exec_poll / exec_kill. Set compact=true to collapse exit-0 output into a single summary line while preserving failure output.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        command: z.string().min(1).optional().describe("Single shell command to execute (mutually exclusive with cmds)."),
        cmds: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_BATCH_COMMANDS)
          .optional()
          .describe("Sequential commands to run in one shell session with per-step exit codes (mutually exclusive with command; Unix only)."),
        cwd: z.string().optional().describe("Optional working directory relative to workspace root."),
        yield_ms: z
          .number()
          .int()
          .min(0)
          .max(MAX_EXEC_YIELD_MS)
          .optional()
          .describe("Milliseconds to wait before yielding a running session (default 40000, max 55000)."),
        max_output_bytes: z
          .number()
          .int()
          .min(1024)
          .max(MAX_OUTPUT_BYTES_LIMIT)
          .optional()
          .describe("Maximum output bytes returned for this snapshot (default 24576)."),
        compact: z
          .boolean()
          .optional()
          .describe("When true and exit code is 0, collapse output into a single summary line; non-zero exits preserve bounded failure output."),
      }),
      outputSchema: processSnapshotOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ workspace_id, command, cmds, cwd, yield_ms, max_output_bytes, compact }, ctx) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        const previewSource = command ?? (cmds ? cmds.join(" ; ") : "");
        try {
          const hasCommand = command !== undefined;
          const hasCmds = cmds !== undefined && cmds.length > 0;
          if (hasCommand === hasCmds) {
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              "Specify exactly one of 'command' or 'cmds'.",
            );
          }

          const workspace = await workspaces.getWorkspace(workspace_id);
          const resolvedCwd = await workspaces.resolveWorkingDirectory(workspace, cwd);
          const snapshot = await processSessions.start({
            workspaceId: workspace.id,
            workspaceRoot: workspace.canonicalRoot,
            ...(hasCommand ? { command } : { cmds }),
            cwd: resolvedCwd,
            yieldMs: yield_ms,
            maxOutputBytes: max_output_bytes,
            signal: ctx?.mcpReq?.signal,
          });

          const response = formatProcessToolResponse(snapshot, config.outputBudgetBytes, {
            compact: compact ?? false,
          });
          const structuredOut = response.structuredContent as Record<string, unknown>;

          if (config.logging.toolCalls) {
            logEvent(config.logging, snapshot.abnormalExit ? "warn" : "info", "tool_call", {
              tool: "exec_run",
              workspaceId: workspace_id,
              sessionId: snapshot.sessionId,
              running: snapshot.running,
              ...(hasCmds ? { batchCmdCount: cmds!.length } : {}),
              ...(compact !== undefined ? { compact } : {}),
              ...(structuredOut.collapsed !== undefined ? { collapsed: Boolean(structuredOut.collapsed) } : {}),
              outputTruncated: Boolean(structuredOut.output_truncated),
              responseBytes: Buffer.byteLength(response.content[0]?.text ?? "", "utf8"),
              ...(snapshot.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
              ...(snapshot.signal !== undefined ? { signal: snapshot.signal } : {}),
              ...(snapshot.abnormalExit ? { abnormalExit: true } : {}),
              ...(config.logging.shellCommands ? { commandPreview: commandPreview(previewSource) } : {}),
              success: snapshot.running || snapshot.exitCode === 0,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          return response;
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "exec_run",
              workspaceId: workspace_id,
              ...(config.logging.shellCommands ? { commandPreview: commandPreview(previewSource) } : {}),
              success: false,
              error: error instanceof Error ? error.message : String(error),
              durationMs: Math.round(performance.now() - startedAt),
            });
          }
          return toolErrorResult(error);
        }
      }),
  );

  // --- exec_poll ---
  server.registerTool(
    "exec_poll",
    {
      title: "Poll or replay command output",
      description:
        "Poll incremental output from a running session, write stdin ('\\u0003' sends SIGINT), or read retained normalized output from an exited session without re-running it by passing offset_bytes or tail_bytes. Long builds/tests can pass yield_ms=55000 to reduce polling calls.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier used to start the session."),
        session_id: z.number().int().positive().describe("Session identifier returned by exec_run or apply_edits(verify)."),
        stdin: z.string().optional().describe("Optional text to write to stdin (mutually exclusive with offset_bytes/tail_bytes). Pass '\\u0003' for SIGINT."),
        yield_ms: z
          .number()
          .int()
          .min(0)
          .max(MAX_EXEC_YIELD_MS)
          .optional()
          .describe("Milliseconds to wait for new output or completion (default 40000, max 55000)."),
        max_output_bytes: z
          .number()
          .int()
          .min(1024)
          .max(MAX_OUTPUT_BYTES_LIMIT)
          .optional()
          .describe("Maximum output bytes returned for this snapshot."),
        offset_bytes: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Read-only replay for an exited session starting at this UTF-8 byte offset (mutually exclusive with tail_bytes/stdin)."),
        tail_bytes: z
          .number()
          .int()
          .positive()
          .max(MAX_OUTPUT_BYTES_LIMIT)
          .optional()
          .describe("Read-only replay of the last N bytes from an exited session (mutually exclusive with offset_bytes/stdin)."),
        compact: z
          .boolean()
          .optional()
          .describe("When true and the polled process has exited with code 0, collapse output into a single summary line (ignored for replay)."),
      }),
      outputSchema: processSnapshotOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ workspace_id, session_id, stdin, yield_ms, max_output_bytes, offset_bytes, tail_bytes, compact }, ctx) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const wantsReplay = offset_bytes !== undefined || tail_bytes !== undefined;
          if (wantsReplay && stdin !== undefined && stdin.length > 0) {
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              "Cannot combine stdin with offset_bytes or tail_bytes replay.",
            );
          }
          if (offset_bytes !== undefined && tail_bytes !== undefined) {
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              "Specify at most one of offset_bytes or tail_bytes.",
            );
          }

          await workspaces.getWorkspace(workspace_id);
          const effectiveMaxOutputBytes = wantsReplay
            ? Math.max(
                1_024,
                Math.min(
                  max_output_bytes ?? DEFAULT_MAX_OUTPUT_BYTES,
                  Math.max(1_024, config.outputBudgetBytes - STATUS_LINE_RESERVE_BYTES),
                ),
              )
            : max_output_bytes;
          const snapshot = await processSessions.poll({
            workspaceId: workspace_id,
            sessionId: session_id,
            stdin,
            yieldMs: yield_ms,
            maxOutputBytes: effectiveMaxOutputBytes,
            offsetBytes: offset_bytes,
            tailBytes: tail_bytes,
            signal: ctx?.mcpReq?.signal,
          });

          const response = formatProcessToolResponse(snapshot, config.outputBudgetBytes, {
            compact: compact ?? false,
          });
          const structuredOut = response.structuredContent as Record<string, unknown>;

          if (config.logging.toolCalls) {
            logEvent(config.logging, snapshot.abnormalExit ? "warn" : "info", "tool_call", {
              tool: "exec_poll",
              workspaceId: workspace_id,
              sessionId: session_id,
              running: snapshot.running,
              ...(snapshot.replayed ? { replayed: true } : {}),
              ...(compact !== undefined ? { compact } : {}),
              ...(structuredOut.collapsed !== undefined ? { collapsed: Boolean(structuredOut.collapsed) } : {}),
              outputTruncated: Boolean(structuredOut.output_truncated),
              responseBytes: Buffer.byteLength(response.content[0]?.text ?? "", "utf8"),
              ...(snapshot.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
              ...(snapshot.signal !== undefined ? { signal: snapshot.signal } : {}),
              ...(snapshot.abnormalExit ? { abnormalExit: true } : {}),
              success: snapshot.running || snapshot.exitCode === 0,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          return response;
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "exec_poll",
              workspaceId: workspace_id,
              sessionId: session_id,
              success: false,
              error: error instanceof Error ? error.message : String(error),
              durationMs: Math.round(performance.now() - startedAt),
            });
          }
          return toolErrorResult(error);
        }
      }),
  );

  // --- exec_kill ---
  server.registerTool(
    "exec_kill",
    {
      title: "Kill running command",
      description:
        "Terminate a running process session and its entire process group (sends requested signal, then escalates to SIGKILL if needed).",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier used to start the session."),
        session_id: z.number().int().positive().describe("Session identifier returned by exec_run."),
        signal: z.enum(["SIGTERM", "SIGINT", "SIGKILL"]).optional().describe("Initial signal to send (default SIGTERM)."),
      }),
      outputSchema: z.object({
        session_id: z.number().int().positive(),
        terminated: z.boolean(),
        already_exited: z.boolean(),
        unconfirmed_descendants: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, session_id, signal }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          await workspaces.getWorkspace(workspace_id);
          const result = await processSessions.kill(workspace_id, session_id, signal ?? "SIGTERM");

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "exec_kill",
              workspaceId: workspace_id,
              sessionId: session_id,
              terminated: result.terminated,
              alreadyExited: result.alreadyExited,
              success: result.terminated,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          const structured = {
            session_id: result.sessionId,
            terminated: result.terminated,
            already_exited: result.alreadyExited,
            unconfirmed_descendants: result.unconfirmedDescendants,
          };

          const text = result.alreadyExited
            ? `Session ${session_id} had already exited.`
            : result.terminated
              ? `Terminated session ${session_id}.`
              : `Kill requested for session ${session_id}, but descendants may still be running.`;

          return toolTextSuccess(text, structured, config.outputBudgetBytes);
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "exec_kill",
              workspaceId: workspace_id,
              sessionId: session_id,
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

export function formatProcessToolResponse(
  snapshot: ProcessSnapshot,
  budgetBytes: number,
  options: { compact?: boolean } = {},
) {
  const outputBudget = Math.max(1_024, budgetBytes - STATUS_LINE_RESERVE_BYTES);

  // 1. Read-only replay of an exited session archive.
  if (snapshot.replayed) {
    const boundedOutput = applyOutputBudget(snapshot.output, outputBudget);
    const totalBytes = snapshot.totalOutputBytes ?? Buffer.byteLength(snapshot.output, "utf8");
    const offset = snapshot.outputOffsetBytes ?? 0;
    const end = snapshot.outputEndBytes ?? totalBytes;
    const exitNote = snapshot.abnormalExit
      ? "abnormal exit"
      : snapshot.signal
        ? `signal ${snapshot.signal}`
        : `exit ${snapshot.exitCode ?? "unknown"}`;
    const droppedNote = snapshot.droppedPrefixBytes
      ? `, ${snapshot.droppedPrefixBytes} earlier bytes evicted`
      : "";
    const moreNote =
      end < totalBytes
        ? `; more output available via exec_poll(offset_bytes=${end})`
        : offset > 0
          ? `; earlier bytes 0-${offset} available via exec_poll(offset_bytes=0)`
          : "";
    const statusLine = `Replayed session ${snapshot.sessionId} bytes ${offset}-${end}/${totalBytes} (${exitNote}${droppedNote}${moreNote}).`;
    const body = boundedOutput.text
      ? `${boundedOutput.text.replace(/\n$/, "")}\n${statusLine}`
      : statusLine;
    const textBudget = Math.max(budgetBytes, outputBudget + Buffer.byteLength(statusLine, "utf8") + 16);

    return toolTextSuccess(
      body,
      {
        session_id: snapshot.sessionId,
        running: false,
        ...(snapshot.exitCode !== undefined ? { exit_code: snapshot.exitCode } : {}),
        ...(snapshot.signal !== undefined ? { signal: snapshot.signal } : {}),
        ...(snapshot.abnormalExit ? { abnormal_exit: true } : {}),
        output: boundedOutput.text,
        output_truncated: snapshot.outputTruncated || boundedOutput.truncated,
        wall_time_ms: snapshot.wallTimeMs,
        replayed: true,
        total_output_bytes: totalBytes,
        output_offset_bytes: offset,
        output_end_bytes: end,
        ...(snapshot.droppedPrefixBytes !== undefined
          ? { dropped_prefix_bytes: snapshot.droppedPrefixBytes }
          : {}),
      },
      textBudget,
    );
  }

  // 2. Batch command mode (exec_run with cmds[]).
  if (snapshot.steps && snapshot.steps.length > 0) {
    return formatBatchProcessToolResponse(snapshot, snapshot.steps, budgetBytes, options);
  }

  const cleanedOutput = normalizeTerminalOutput(snapshot.output);

  if (options.compact && !snapshot.running && snapshot.exitCode === 0 && !snapshot.signal) {
    const originalBytes = Buffer.byteLength(cleanedOutput, "utf8");
    const originalLines =
      cleanedOutput.length === 0 ? 0 : cleanedOutput.replace(/\n$/, "").split("\n").length;
    const detail =
      originalLines === 0
        ? "no output"
        : `collapsed ${originalLines} lines / ${originalBytes} bytes`;
    const summaryLine = `PASS (exit 0, ${snapshot.wallTimeMs}ms, ${detail}, session_id: ${snapshot.sessionId})`;

    return toolTextSuccess(
      summaryLine,
      {
        session_id: snapshot.sessionId,
        running: false,
        exit_code: 0,
        output: "",
        output_truncated: snapshot.outputTruncated,
        wall_time_ms: snapshot.wallTimeMs,
        collapsed: true,
        original_output_lines: originalLines,
        original_output_bytes: originalBytes,
        ...(snapshot.totalOutputBytes !== undefined
          ? { total_output_bytes: snapshot.totalOutputBytes }
          : {}),
      },
      budgetBytes,
    );
  }

  const boundedOutput = applyOutputBudget(cleanedOutput, outputBudget);
  const effectiveTruncated = snapshot.outputTruncated || boundedOutput.truncated;
  const replayHint =
    !snapshot.running && effectiveTruncated && snapshot.totalOutputBytes !== undefined
      ? ` Output truncated (${snapshot.totalOutputBytes} bytes archived); call exec_poll(session_id=${snapshot.sessionId}, offset_bytes=...) or tail_bytes=... to inspect.`
      : "";
  const statusLine = snapshot.running
    ? `Process still running (session_id: ${snapshot.sessionId}, wall_time_ms: ${snapshot.wallTimeMs}). Call exec_poll or exec_kill.`
    : snapshot.abnormalExit
      ? `Process exited WITHOUT a status code (spawn or kill anomaly; session_id: ${snapshot.sessionId}, wall_time_ms: ${snapshot.wallTimeMs}). Check the cwd exists, the shell is healthy, and retry once; if it recurs, investigate with exec_kill and manual inspection.`
      : snapshot.signal
        ? `Process terminated by signal ${snapshot.signal} (session_id: ${snapshot.sessionId}, wall_time_ms: ${snapshot.wallTimeMs}).${replayHint}`
        : `Process exited with code ${snapshot.exitCode ?? "unknown"} (session_id: ${snapshot.sessionId}, wall_time_ms: ${snapshot.wallTimeMs}).${replayHint}`;

  const body = boundedOutput.text
    ? `${boundedOutput.text.replace(/\n$/, "")}\n${statusLine}`
    : statusLine;
  const textBudget = Math.max(budgetBytes, outputBudget + Buffer.byteLength(statusLine, "utf8") + 16);

  return toolTextSuccess(
    body,
    {
      session_id: snapshot.sessionId,
      running: snapshot.running,
      ...(snapshot.exitCode !== undefined ? { exit_code: snapshot.exitCode } : {}),
      ...(snapshot.signal !== undefined ? { signal: snapshot.signal } : {}),
      ...(snapshot.abnormalExit ? { abnormal_exit: true } : {}),
      output: boundedOutput.text,
      output_truncated: effectiveTruncated,
      wall_time_ms: snapshot.wallTimeMs,
      ...(options.compact ? { collapsed: false } : {}),
      ...(snapshot.totalOutputBytes !== undefined
        ? { total_output_bytes: snapshot.totalOutputBytes }
        : {}),
      ...(snapshot.droppedPrefixBytes !== undefined
        ? { dropped_prefix_bytes: snapshot.droppedPrefixBytes }
        : {}),
    },
    textBudget,
  );
}

function formatBatchProcessToolResponse(
  snapshot: ProcessSnapshot,
  steps: readonly BatchStepSnapshot[],
  budgetBytes: number,
  options: { compact?: boolean },
) {
  const normalizedSteps = steps.map((step) => ({
    ...step,
    cleanOutput: normalizeTerminalOutput(step.output ?? ""),
  }));

  if (snapshot.running) {
    const cleanedIncremental = normalizeTerminalOutput(snapshot.output);
    const runningBudget = Math.max(1_024, budgetBytes - STATUS_LINE_RESERVE_BYTES);
    const boundedOutput = applyOutputBudget(cleanedIncremental, runningBudget);
    const completedCount = normalizedSteps.filter((s) => s.status === "ok" || s.status === "failed").length;
    const runningStep = normalizedSteps.find((s) => s.status === "running");
    const stepNote = runningStep
      ? `step ${runningStep.index}/${normalizedSteps.length} running`
      : `${completedCount}/${normalizedSteps.length} done`;
    const statusLine = `Batch still running (${stepNote}, session_id: ${snapshot.sessionId}, wall_time_ms: ${snapshot.wallTimeMs}). Call exec_poll or exec_kill.`;
    const body = boundedOutput.text
      ? `${boundedOutput.text.replace(/\n$/, "")}\n${statusLine}`
      : statusLine;
    const textBudget = Math.max(budgetBytes, runningBudget + Buffer.byteLength(statusLine, "utf8") + 16);

    const structuredSteps = normalizedSteps.map((s) => ({
      index: s.index,
      command: s.command,
      status: s.status,
      ...(s.exitCode !== undefined ? { exit_code: s.exitCode } : {}),
      ...(s.outputTruncated ? { output_truncated: true } : {}),
    }));

    return toolTextSuccess(
      body,
      {
        session_id: snapshot.sessionId,
        running: true,
        output: boundedOutput.text,
        output_truncated: snapshot.outputTruncated || boundedOutput.truncated,
        wall_time_ms: snapshot.wallTimeMs,
        ...(options.compact ? { collapsed: false } : {}),
        steps: structuredSteps,
      },
      textBudget,
    );
  }

  const allOk =
    snapshot.exitCode === 0 &&
    !snapshot.signal &&
    !snapshot.abnormalExit &&
    normalizedSteps.every((s) => s.status === "ok");

  if (options.compact && allOk) {
    const combinedClean = normalizedSteps
      .map((s) => s.cleanOutput)
      .filter((text) => text.length > 0)
      .join("\n");
    const originalBytes = Buffer.byteLength(combinedClean, "utf8");
    const originalLines =
      combinedClean.length === 0 ? 0 : combinedClean.replace(/\n$/, "").split("\n").length;
    const detail =
      originalLines === 0
        ? "no output"
        : `collapsed ${originalLines} lines / ${originalBytes} bytes`;
    const summaryLine = `PASS (${normalizedSteps.length}/${normalizedSteps.length} cmds exit 0, ${snapshot.wallTimeMs}ms, ${detail}, session_id: ${snapshot.sessionId})`;

    return toolTextSuccess(
      summaryLine,
      {
        session_id: snapshot.sessionId,
        running: false,
        exit_code: 0,
        output: "",
        output_truncated: snapshot.outputTruncated,
        wall_time_ms: snapshot.wallTimeMs,
        collapsed: true,
        original_output_lines: originalLines,
        original_output_bytes: originalBytes,
        ...(snapshot.totalOutputBytes !== undefined
          ? { total_output_bytes: snapshot.totalOutputBytes }
          : {}),
        steps: normalizedSteps.map((s) => ({
          index: s.index,
          command: s.command,
          status: s.status,
          ...(s.exitCode !== undefined ? { exit_code: s.exitCode } : {}),
        })),
      },
      budgetBytes,
    );
  }

  // Non-compact or at least one non-passing step: allocate water-filling budget across steps needing output.
  const wantStepOutput = normalizedSteps.map((s) => {
    if (s.cleanOutput.length === 0) return false;
    if (options.compact && s.status === "ok") return false;
    return true;
  });
  const rawStepSizes = normalizedSteps.map((s, idx) =>
    wantStepOutput[idx] ? Buffer.byteLength(s.cleanOutput, "utf8") : 0,
  );
  const stepBudgetPool = Math.max(1_024, budgetBytes - 512);
  const stepBudgets = allocateWaterFillingBudgets(rawStepSizes, stepBudgetPool);

  interface FormattedBatchStep {
    index: number;
    command: string;
    status: "ok" | "failed" | "running" | "skipped";
    exit_code?: number;
    output?: string;
    output_truncated?: boolean;
  }

  let anyTruncated = snapshot.outputTruncated;
  const structuredSteps: FormattedBatchStep[] = normalizedSteps.map((s, idx) => {
    if (!wantStepOutput[idx]) {
      return {
        index: s.index,
        command: s.command,
        status: s.status,
        ...(s.exitCode !== undefined ? { exit_code: s.exitCode } : {}),
        ...(s.outputTruncated ? { output_truncated: true } : {}),
      };
    }
    const bounded = applyOutputBudget(s.cleanOutput, Math.max(256, stepBudgets[idx] ?? 256));
    const truncated = Boolean(s.outputTruncated) || bounded.truncated;
    if (truncated) anyTruncated = true;
    return {
      index: s.index,
      command: s.command,
      status: s.status,
      ...(s.exitCode !== undefined ? { exit_code: s.exitCode } : {}),
      output: bounded.text,
      ...(truncated ? { output_truncated: true } : {}),
    };
  });

  const sections = structuredSteps.map((s) => {
    const label =
      s.status === "ok"
        ? `PASS (exit ${s.exit_code ?? 0})`
        : s.status === "skipped"
          ? "SKIPPED"
          : `FAIL (exit ${s.exit_code ?? "unknown"})`;
    const header = `[${s.index}/${structuredSteps.length}] ${label}: ${commandPreview(s.command, 100)}`;
    if (s.output && s.output.length > 0) {
      return `${header}\n${s.output.replace(/\n$/, "")}`;
    }
    return header;
  });

  const okCount = structuredSteps.filter((s) => s.status === "ok").length;
  const failCount = structuredSteps.filter((s) => s.status === "failed").length;
  const skipCount = structuredSteps.filter((s) => s.status === "skipped").length;

  // Surface shell syntax/spawn errors or pre-step diagnostics that occurred outside any step.
  const rawPreamble = normalizeTerminalOutput(snapshot.preambleOutput ?? "").trim();
  const fallbackRaw =
    rawPreamble.length > 0
      ? rawPreamble
      : (snapshot.exitCode !== 0 || snapshot.signal || snapshot.abnormalExit) &&
          okCount === 0 &&
          failCount === 0
        ? normalizeTerminalOutput(snapshot.output).trim()
        : "";
  if (fallbackRaw.length > 0 && (snapshot.exitCode !== 0 || snapshot.signal || snapshot.abnormalExit || skipCount === structuredSteps.length)) {
    const boundedPreamble = applyOutputBudget(fallbackRaw, Math.max(1_024, Math.floor(budgetBytes / 2)));
    if (boundedPreamble.truncated) anyTruncated = true;
    sections.unshift(`[shell error / pre-step output]\n${boundedPreamble.text}`);
  }
  const replayHint =
    anyTruncated && snapshot.totalOutputBytes !== undefined
      ? ` Call exec_poll(session_id=${snapshot.sessionId}, offset_bytes=...) or tail_bytes=... to inspect archived output.`
      : "";
  const statusLine = snapshot.abnormalExit
    ? `Batch exited WITHOUT a status code (session_id: ${snapshot.sessionId}, wall_time_ms: ${snapshot.wallTimeMs}).`
    : snapshot.signal
      ? `Batch terminated by signal ${snapshot.signal} (${okCount} ok, ${failCount} failed, ${skipCount} skipped, session_id: ${snapshot.sessionId}, wall_time_ms: ${snapshot.wallTimeMs}).${replayHint}`
      : `Batch exited with code ${snapshot.exitCode ?? "unknown"} (${okCount} ok, ${failCount} failed${skipCount > 0 ? `, ${skipCount} skipped` : ""}, session_id: ${snapshot.sessionId}, wall_time_ms: ${snapshot.wallTimeMs}).${replayHint}`;

  const bodyText = `${sections.join("\n\n")}\n${statusLine}`;
  const boundedBody = applyOutputBudget(bodyText, budgetBytes);

  return toolTextSuccess(
    boundedBody.text,
    {
      session_id: snapshot.sessionId,
      running: false,
      ...(snapshot.exitCode !== undefined ? { exit_code: snapshot.exitCode } : {}),
      ...(snapshot.signal !== undefined ? { signal: snapshot.signal } : {}),
      ...(snapshot.abnormalExit ? { abnormal_exit: true } : {}),
      output: boundedBody.text,
      output_truncated: anyTruncated || boundedBody.truncated,
      wall_time_ms: snapshot.wallTimeMs,
      ...(options.compact ? { collapsed: false } : {}),
      ...(snapshot.totalOutputBytes !== undefined
        ? { total_output_bytes: snapshot.totalOutputBytes }
        : {}),
      ...(snapshot.droppedPrefixBytes !== undefined
        ? { dropped_prefix_bytes: snapshot.droppedPrefixBytes }
        : {}),
      steps: structuredSteps,
    },
    budgetBytes,
  );
}
