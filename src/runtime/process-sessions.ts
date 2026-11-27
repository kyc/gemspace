import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { commandPreview } from "../logger.js";
import { normalizeTerminalOutput, sliceUtf8End, sliceUtf8Start } from "../tools/budget.js";

export const MAX_EXEC_YIELD_MS = 55_000;
export const DEFAULT_EXEC_RUN_YIELD_MS = 40_000;
export const DEFAULT_EXEC_POLL_YIELD_MS = 40_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 24 * 1024;
export const MAX_OUTPUT_BYTES_LIMIT = 256 * 1024;
export const MAX_BATCH_COMMANDS = 20;
export const MAX_RETAINED_SESSION_BYTES = 256 * 1024;
export const MAX_RETAINED_COMPLETED_SESSIONS = 32;
export const MAX_TOTAL_RETAINED_BYTES = 8 * 1024 * 1024;

const MAX_ACTIVE_SESSIONS = 16;
const COMPLETED_SESSION_TTL_MS = 5 * 60 * 1_000;
const KILL_GRACE_MS = 1_500;
const MAX_PENDING_BUFFER_BYTES = 512 * 1024;
const MAX_BATCH_STEP_BYTES = 128 * 1024;
const MAX_BATCH_PREAMBLE_BYTES = 16 * 1024;
// 'close' only fires once every stdio pipe is closed; grandchildren that
// inherit them can hold 'close' off indefinitely after 'exit'.
const EXIT_STDIO_DRAIN_MS = 50;
const EXIT_STDIO_GRACE_MS = 2_000;
const KILL_POLL_INTERVAL_MS = 25;

export interface ProcessSessionManagerOptions {
  maxRetainedSessionBytes?: number;
  maxRetainedCompletedSessions?: number;
  maxTotalRetainedBytes?: number;
}

export interface BatchStepSnapshot {
  index: number;
  command: string;
  status: "ok" | "failed" | "running" | "skipped";
  exitCode?: number;
  output?: string;
  outputTruncated?: boolean;
}

export interface ProcessSnapshot {
  sessionId: number;
  running: boolean;
  exitCode?: number;
  signal?: string;
  /** True when the process exited without a status code or signal (spawn/kill anomaly). */
  abnormalExit?: boolean;
  output: string;
  outputTruncated: boolean;
  wallTimeMs: number;
  replayed?: boolean;
  totalOutputBytes?: number;
  outputOffsetBytes?: number;
  outputEndBytes?: number;
  droppedPrefixBytes?: number;
  steps?: BatchStepSnapshot[];
  /** Non-step output emitted before step 1 or on spawn/syntax failure in cmds[] mode. */
  preambleOutput?: string;
}

export interface ExecRunOptions {
  workspaceId: string;
  workspaceRoot: string;
  command?: string;
  cmds?: readonly string[];
  cwd: string;
  yieldMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ExecPollOptions {
  workspaceId: string;
  sessionId: number;
  stdin?: string;
  yieldMs?: number;
  maxOutputBytes?: number;
  offsetBytes?: number;
  tailBytes?: number;
  signal?: AbortSignal;
}

export interface ExecKillResult {
  sessionId: number;
  terminated: boolean;
  alreadyExited: boolean;
  unconfirmedDescendants: boolean;
}

export interface ProcessSessionSummary {
  sessionId: number;
  workspaceId: string;
  pid?: number;
  cwd: string;
  commandPreview: string;
  running: boolean;
  startedAt: string;
  exitedAt?: string;
  wallTimeMs: number;
  exitCode?: number;
  signal?: string;
  bufferedBytes: number;
}

interface BatchStepState {
  index: number;
  command: string;
  status: "pending" | "running" | "ok" | "failed" | "skipped";
  exitCode?: number;
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

interface BatchExecutionState {
  token: string;
  startPrefix: string;
  endPrefix: string;
  startRegex: RegExp;
  endRegex: RegExp;
  decoder: StringDecoder;
  pendingLine: string;
  currentStepIndex: number;
  steps: BatchStepState[];
  preambleChunks: Buffer[];
  preambleBytes: number;
  finalized: boolean;
}

interface ManagedSession {
  id: number;
  workspaceId: string;
  cwd: string;
  commandPreview: string;
  child: ChildProcess;
  startedAt: number;
  endedAt?: number;
  lastAccessedAt: number;
  startedAtIso: string;
  exitedAtIso?: string;
  running: boolean;
  exitCode?: number;
  signal?: string;
  chunks: Buffer[];
  bufferedBytes: number;
  droppedBeforeRead: boolean;
  archiveChunks: Buffer[];
  archiveRawBytes: number;
  archiveDroppedBytes: number;
  archivedOutput?: Buffer;
  batchState?: BatchExecutionState;
  exitedPromise: Promise<void>;
  closedPromise: Promise<void>;
  notifyWaiters: Set<() => void>;
  cleanupTimer?: NodeJS.Timeout;
  exitWatchdog?: NodeJS.Timeout;
  stdioClosed: boolean;
  /** Node reported exit(null, null): no status code, no signal — spawn/kill anomaly. */
  abnormalExit?: boolean;
}

export class ProcessSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProcessSessionError";
  }
}

export function composeCommandBatch(cmds: readonly string[], token: string): string {
  const lines: string[] = [
    "exec 2>&1",
    "__gs_first_rc=0",
  ];
  for (let i = 0; i < cmds.length; i += 1) {
    const idx = i + 1;
    const body = cmds[i]!.replace(/\r\n/g, "\n").trimEnd();
    lines.push(
      "set +e",
      `printf '\\n__GS_START_${token}_${idx}__\\n'`,
      body,
      "__gs_rc=$?",
      'if [ "$__gs_first_rc" -eq 0 ] && [ "$__gs_rc" -ne 0 ]; then __gs_first_rc=$__gs_rc; fi',
      `printf '\\n__GS_END_${token}_${idx}_RC=%d__\\n' "$__gs_rc"`,
    );
  }
  lines.push('exit "$__gs_first_rc"');
  return `${lines.join("\n")}\n`;
}

export class ProcessSessionManager {
  private readonly sessions = new Map<number, ManagedSession>();
  private readonly maxRetainedSessionBytes: number;
  private readonly maxRetainedCompletedSessions: number;
  private readonly maxTotalRetainedBytes: number;
  private nextId = 1;
  private closed = false;

  constructor(options: ProcessSessionManagerOptions = {}) {
    this.maxRetainedSessionBytes = Math.max(
      4 * 1024,
      options.maxRetainedSessionBytes ?? MAX_RETAINED_SESSION_BYTES,
    );
    this.maxRetainedCompletedSessions = Math.max(
      1,
      options.maxRetainedCompletedSessions ?? MAX_RETAINED_COMPLETED_SESSIONS,
    );
    this.maxTotalRetainedBytes = Math.max(
      this.maxRetainedSessionBytes,
      options.maxTotalRetainedBytes ?? MAX_TOTAL_RETAINED_BYTES,
    );
  }

  async start(options: ExecRunOptions): Promise<ProcessSnapshot> {
    if (this.closed) {
      throw new ProcessSessionError("Server is shutting down; new commands cannot be started.");
    }

    const hasCommand = options.command !== undefined && options.command.length > 0;
    const hasCmds = options.cmds !== undefined && options.cmds.length > 0;
    if (hasCommand === hasCmds) {
      throw new ProcessSessionError("Specify exactly one of 'command' or 'cmds'.");
    }

    if (hasCmds) {
      if (options.cmds!.length > MAX_BATCH_COMMANDS) {
        throw new ProcessSessionError(`Maximum of ${MAX_BATCH_COMMANDS} commands per batch exceeded.`);
      }
      if (process.platform === "win32") {
        throw new ProcessSessionError("exec_run cmds batch mode is not supported on Windows; use command instead.");
      }
    }

    const activeCount = [...this.sessions.values()].filter((s) => s.running).length;
    if (activeCount >= MAX_ACTIVE_SESSIONS) {
      throw new ProcessSessionError(
        `Maximum of ${MAX_ACTIVE_SESSIONS} concurrent running processes reached. Poll or kill an existing session first.`,
      );
    }

    const id = this.nextId++;
    const shell = resolveShell();
    const detached = process.platform !== "win32";

    let batchState: BatchExecutionState | undefined;
    let shellScript: string;
    let previewSource: string;

    if (hasCmds) {
      const token = randomBytes(12).toString("hex");
      const startPrefix = `__GS_START_${token}_`;
      const endPrefix = `__GS_END_${token}_`;
      batchState = {
        token,
        startPrefix,
        endPrefix,
        startRegex: new RegExp(`^__GS_START_${token}_(\\d+)__$`),
        endRegex: new RegExp(`^__GS_END_${token}_(\\d+)_RC=(-?\\d+)__$`),
        decoder: new StringDecoder("utf8"),
        pendingLine: "",
        currentStepIndex: -1,
        steps: options.cmds!.map((cmd, idx) => ({
          index: idx + 1,
          command: cmd,
          status: "pending",
          chunks: [],
          bytes: 0,
          truncated: false,
        })),
        preambleChunks: [],
        preambleBytes: 0,
        finalized: false,
      };
      shellScript = composeCommandBatch(options.cmds!, token);
      previewSource = options.cmds!.join(" ; ");
    } else {
      shellScript = options.command!;
      previewSource = options.command!;
    }

    const child = spawn(shell.command, [...shell.args, shellScript], {
      cwd: options.cwd,
      detached,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        ...(options.env ?? {}),
        GEMSPACE_WORKSPACE_ID: options.workspaceId,
        GEMSPACE_WORKSPACE_ROOT: options.workspaceRoot,
      },
    });

    let resolveExited!: () => void;
    const exitedPromise = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const now = performance.now();
    const session: ManagedSession = {
      id,
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      commandPreview: commandPreview(previewSource, 140),
      child,
      startedAt: now,
      lastAccessedAt: now,
      startedAtIso: new Date().toISOString(),
      running: true,
      chunks: [],
      bufferedBytes: 0,
      droppedBeforeRead: false,
      archiveChunks: [],
      archiveRawBytes: 0,
      archiveDroppedBytes: 0,
      ...(batchState ? { batchState } : {}),
      exitedPromise,
      closedPromise,
      notifyWaiters: new Set(),
      stdioClosed: false,
    };

    const wakeWaiters = () => {
      for (const fn of session.notifyWaiters) fn();
      session.notifyWaiters.clear();
    };

    const appendVisibleChunk = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (buf.length === 0) return;

      pushBoundedBuffer(
        session.chunks,
        buf,
        MAX_PENDING_BUFFER_BYTES,
        () => session.bufferedBytes,
        (next) => {
          session.bufferedBytes = next;
        },
        () => {
          session.droppedBeforeRead = true;
        },
      );

      if (session.archivedOutput === undefined) {
        pushBoundedBuffer(
          session.archiveChunks,
          buf,
          MAX_PENDING_BUFFER_BYTES,
          () => session.archiveRawBytes,
          (next) => {
            session.archiveRawBytes = next;
          },
          (droppedLen) => {
            session.archiveDroppedBytes += droppedLen;
          },
        );
      }

      wakeWaiters();
    };

    const stripSyntheticTrailingNewline = () => {
      stripOneTrailingNewlineFromChunks(
        session.chunks,
        () => session.bufferedBytes,
        (next) => {
          session.bufferedBytes = next;
        },
      );
      if (session.archivedOutput === undefined) {
        stripOneTrailingNewlineFromChunks(
          session.archiveChunks,
          () => session.archiveRawBytes,
          (next) => {
            session.archiveRawBytes = next;
          },
        );
      }
    };

    const appendRawChunk = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (buf.length === 0) return;

      if (session.batchState) {
        ingestBatchChunk(session.batchState, buf, appendVisibleChunk, stripSyntheticTrailingNewline);
      } else {
        appendVisibleChunk(buf);
      }
    };

    child.stdout?.on("data", appendRawChunk);
    child.stderr?.on("data", appendRawChunk);

    child.once("error", (error) => {
      const errMsg = `\n[spawn error] ${error.message}\n`;
      if (session.batchState) {
        appendBatchPreambleText(session.batchState, errMsg);
      }
      appendVisibleChunk(errMsg);
      session.running = false;
      session.endedAt ??= performance.now();
      session.lastAccessedAt = session.endedAt;
      session.exitedAtIso ??= new Date().toISOString();
      session.exitCode = 127;
      session.stdioClosed = true;
      if (session.batchState) {
        finalizeBatchState(session, appendVisibleChunk, stripSyntheticTrailingNewline);
      }
      this.ensureArchiveFrozen(session);
      wakeWaiters();
      resolveExited();
      resolveClosed();
      this.scheduleCleanup(session);
    });

    child.once("exit", (code, signal) => {
      // The process itself is gone even if 'close' is still pending on
      // stdio pipes inherited by grandchildren. Mark completion now so
      // exec_run/exec_poll stop reporting running=true.
      session.running = false;
      session.endedAt ??= performance.now();
      session.lastAccessedAt = session.endedAt;
      session.exitedAtIso ??= new Date().toISOString();
      if (code !== null) session.exitCode = code;
      if (signal !== null) session.signal = signal;
      if (code === null && signal === null && !session.abnormalExit) {
        // Node could neither observe a status code nor a terminating signal.
        // Surface this explicitly instead of an information-free "code unknown".
        session.abnormalExit = true;
        const anomalyMsg = "\n[process exited without a status code: spawn or kill anomaly]\n";
        if (session.batchState) {
          appendBatchPreambleText(session.batchState, anomalyMsg);
        }
        appendVisibleChunk(anomalyMsg);
      }
      wakeWaiters();
      resolveExited();
      this.scheduleCleanup(session);

      session.exitWatchdog = setTimeout(() => {
        if (!session.stdioClosed) {
          session.stdioClosed = true;
          session.child.stdout?.destroy();
          session.child.stderr?.destroy();
          session.child.stdin?.destroy();
          if (session.batchState) {
            finalizeBatchState(session, appendVisibleChunk, stripSyntheticTrailingNewline);
          }
          this.ensureArchiveFrozen(session);
          resolveClosed();
        }
      }, EXIT_STDIO_GRACE_MS);
      session.exitWatchdog.unref();
    });

    child.once("close", (code, signal) => {
      session.stdioClosed = true;
      if (session.exitWatchdog) {
        clearTimeout(session.exitWatchdog);
        session.exitWatchdog = undefined;
      }
      if (session.running) {
        session.running = false;
        session.endedAt ??= performance.now();
        session.lastAccessedAt = session.endedAt;
        session.exitedAtIso ??= new Date().toISOString();
        if (code !== null) session.exitCode = code;
        if (signal !== null) session.signal = signal;
        if (code === null && signal === null && !session.abnormalExit) {
          session.abnormalExit = true;
          const anomalyMsg = "\n[process exited without a status code: spawn or kill anomaly]\n";
          if (session.batchState) {
            appendBatchPreambleText(session.batchState, anomalyMsg);
          }
          appendVisibleChunk(anomalyMsg);
        }
        wakeWaiters();
        resolveExited();
      }
      if (session.batchState) {
        finalizeBatchState(session, appendVisibleChunk, stripSyntheticTrailingNewline);
      }
      this.ensureArchiveFrozen(session);
      resolveClosed();
      this.scheduleCleanup(session);
    });

    this.sessions.set(id, session);

    const yieldMs = clampYieldMs(options.yieldMs, DEFAULT_EXEC_RUN_YIELD_MS);
    await waitForCompletionOrTimeout(session, yieldMs, options.signal);

    return this.drainSnapshot(session, options.maxOutputBytes);
  }

  async poll(options: ExecPollOptions): Promise<ProcessSnapshot> {
    const session = this.getOwnedSession(options.workspaceId, options.sessionId);
    session.lastAccessedAt = performance.now();

    const wantsReplay = options.offsetBytes !== undefined || options.tailBytes !== undefined;
    if (wantsReplay) {
      if (options.stdin !== undefined && options.stdin.length > 0) {
        throw new ProcessSessionError("Cannot combine stdin with offset_bytes or tail_bytes replay.");
      }
      if (options.offsetBytes !== undefined && options.tailBytes !== undefined) {
        throw new ProcessSessionError("Specify at most one of offset_bytes or tail_bytes.");
      }
      if (session.running) {
        throw new ProcessSessionError(
          `Process session ${session.id} is still running; offset_bytes/tail_bytes replay is only available after exit.`,
        );
      }
      if (!session.stdioClosed) {
        await raceTimeout(session.closedPromise, EXIT_STDIO_DRAIN_MS);
      }
      return this.readReplaySnapshot(session, options);
    }

    if (options.stdin !== undefined && options.stdin.length > 0) {
      if (!session.running || !session.child.stdin || session.child.stdin.destroyed) {
        throw new ProcessSessionError(`Process session ${session.id} is not accepting stdin.`);
      }
      if (options.stdin === "\u0003") {
        // Ctrl-C: send SIGINT to the process group when running without a PTY.
        signalProcessGroup(session.child, "SIGINT");
      } else {
        await new Promise<void>((resolve, reject) => {
          session.child.stdin!.write(options.stdin!, "utf8", (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      }
    }

    const defaultYield = options.stdin && options.stdin.length > 0 ? 500 : DEFAULT_EXEC_POLL_YIELD_MS;
    const yieldMs = clampYieldMs(options.yieldMs, defaultYield);

    if (session.running && yieldMs > 0 && !options.signal?.aborted) {
      if (session.bufferedBytes === 0) {
        await waitForOutputOrExit(session, yieldMs, options.signal);
        if (!session.running && !session.stdioClosed) {
          await raceTimeout(session.closedPromise, EXIT_STDIO_DRAIN_MS);
        }
      } else {
        // Give a brief window for a finishing command to settle cleanly.
        await waitForCompletionOrTimeout(session, Math.min(yieldMs, 150), options.signal);
      }
    } else if (!session.running && !session.stdioClosed) {
      await raceTimeout(session.closedPromise, EXIT_STDIO_DRAIN_MS);
    }

    return this.drainSnapshot(session, options.maxOutputBytes);
  }

  async kill(
    workspaceId: string,
    sessionId: number,
    signal: NodeJS.Signals = "SIGTERM",
  ): Promise<ExecKillResult> {
    const session = this.getOwnedSession(workspaceId, sessionId);
    if (!session.running && !hasLiveProcessGroupMembers(session.child.pid)) {
      return {
        sessionId,
        terminated: true,
        alreadyExited: true,
        unconfirmedDescendants: false,
      };
    }

    const exitedCleanly = await terminateSession(session, signal);
    return {
      sessionId,
      terminated: !session.running && !hasLiveProcessGroupMembers(session.child.pid),
      alreadyExited: false,
      unconfirmedDescendants: !exitedCleanly,
    };
  }

  listRunningSessionIds(workspaceId?: string): number[] {
    const ids: number[] = [];
    for (const session of this.sessions.values()) {
      if (!session.running) continue;
      if (workspaceId !== undefined && session.workspaceId !== workspaceId) continue;
      ids.push(session.id);
    }
    return ids;
  }

  hasRunningSessions(workspaceId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.running && session.workspaceId === workspaceId) return true;
    }
    return false;
  }

  activeSessionCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.running) count += 1;
    }
    return count;
  }

  listSessions(): ProcessSessionSummary[] {
    const now = performance.now();
    return [...this.sessions.values()]
      .map((s) => ({
        sessionId: s.id,
        workspaceId: s.workspaceId,
        ...(s.child.pid !== undefined ? { pid: s.child.pid } : {}),
        cwd: s.cwd,
        commandPreview: s.commandPreview,
        running: s.running,
        startedAt: s.startedAtIso,
        ...(s.exitedAtIso ? { exitedAt: s.exitedAtIso } : {}),
        wallTimeMs: Math.round((s.endedAt ?? now) - s.startedAt),
        ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
        ...(s.signal !== undefined ? { signal: s.signal } : {}),
        bufferedBytes: s.bufferedBytes,
      }))
      .sort((a, b) => {
        if (a.running !== b.running) return a.running ? -1 : 1;
        return b.sessionId - a.sessionId;
      });
  }

  async terminateWorkspaceSessions(
    workspaceId: string,
    signal: NodeJS.Signals = "SIGTERM",
  ): Promise<{ terminatedIds: number[]; unconfirmedIds: number[] }> {
    const targets = [...this.sessions.values()].filter(
      (s) => s.running && s.workspaceId === workspaceId,
    );
    const terminatedIds: number[] = [];
    const unconfirmedIds: number[] = [];

    await Promise.all(
      targets.map(async (session) => {
        const clean = await terminateSession(session, signal);
        if (!session.running) {
          terminatedIds.push(session.id);
        }
        if (!clean) {
          unconfirmedIds.push(session.id);
        }
      }),
    );

    terminatedIds.sort((a, b) => a - b);
    unconfirmedIds.sort((a, b) => a - b);
    return { terminatedIds, unconfirmedIds };
  }

  clearWorkspaceCompletedSessions(workspaceId: string): number {
    let removed = 0;
    for (const [id, session] of this.sessions) {
      if (!session.running && session.workspaceId === workspaceId) {
        if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
        if (session.exitWatchdog) clearTimeout(session.exitWatchdog);
        this.sessions.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const all = [...this.sessions.values()];
    for (const session of all) {
      if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
      if (session.exitWatchdog) clearTimeout(session.exitWatchdog);
    }
    await Promise.allSettled(
      all
        .filter((s) => s.running || hasLiveProcessGroupMembers(s.child.pid))
        .map((s) => terminateSession(s, "SIGTERM")),
    );
    this.sessions.clear();
  }

  private getOwnedSession(workspaceId: string, sessionId: number): ManagedSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.workspaceId !== workspaceId) {
      throw new ProcessSessionError(
        `Process session ${sessionId} does not exist in workspace ${workspaceId}.`,
      );
    }
    return session;
  }

  private drainSnapshot(session: ManagedSession, requestedMaxBytes?: number): ProcessSnapshot {
    const maxBytes = Math.min(
      Math.max(1024, requestedMaxBytes ?? DEFAULT_MAX_OUTPUT_BYTES),
      MAX_OUTPUT_BYTES_LIMIT,
    );

    const combined = session.chunks.length > 0 ? Buffer.concat(session.chunks) : Buffer.alloc(0);
    session.chunks = [];
    session.bufferedBytes = 0;

    let outputTruncated = session.droppedBeforeRead;
    session.droppedBeforeRead = false;

    let output: string;
    if (combined.length > maxBytes) {
      outputTruncated = true;
      const headBytes = Math.floor(maxBytes * 0.4);
      const tailBytes = maxBytes - headBytes;
      const head = sliceUtf8Start(combined, headBytes);
      const tail = sliceUtf8End(combined, tailBytes);
      const omitted = Math.max(
        0,
        combined.length - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"),
      );
      output = `${head}\n... [${omitted} bytes omitted] ...\n${tail}`;
    } else {
      output = combined.toString("utf8");
    }

    let totalOutputBytes: number | undefined;
    let droppedPrefixBytes: number | undefined;
    if (!session.running && session.stdioClosed) {
      const archive = this.ensureArchiveFrozen(session);
      totalOutputBytes = archive.length;
      if (session.archiveDroppedBytes > 0) {
        droppedPrefixBytes = session.archiveDroppedBytes;
      }
    }

    const steps = session.batchState ? snapshotBatchSteps(session) : undefined;
    const preambleOutput =
      session.batchState && session.batchState.preambleChunks.length > 0
        ? Buffer.concat(session.batchState.preambleChunks).toString("utf8")
        : undefined;

    return {
      sessionId: session.id,
      running: session.running,
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
      ...(session.signal !== undefined ? { signal: session.signal } : {}),
      ...(session.abnormalExit ? { abnormalExit: true } : {}),
      output,
      outputTruncated,
      wallTimeMs: Math.round((session.endedAt ?? performance.now()) - session.startedAt),
      ...(totalOutputBytes !== undefined ? { totalOutputBytes } : {}),
      ...(droppedPrefixBytes !== undefined ? { droppedPrefixBytes } : {}),
      ...(steps ? { steps } : {}),
      ...(preambleOutput ? { preambleOutput } : {}),
    };
  }

  private readReplaySnapshot(session: ManagedSession, options: ExecPollOptions): ProcessSnapshot {
    const archive = session.stdioClosed
      ? this.ensureArchiveFrozen(session)
      : this.buildTransientNormalizedArchive(session);
    const totalBytes = archive.length;
    const maxBytes = Math.min(
      Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES),
      MAX_OUTPUT_BYTES_LIMIT,
    );

    let start = 0;
    let end = totalBytes;
    let sliceText = "";
    let outputTruncated = false;

    if (options.tailBytes !== undefined) {
      const requestedTail = Math.max(1, Math.trunc(options.tailBytes));
      const windowBytes = Math.min(requestedTail, maxBytes, totalBytes);
      start = Math.max(0, totalBytes - windowBytes);
      while (start < totalBytes && (archive[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      end = totalBytes;
      sliceText = archive.subarray(start, end).toString("utf8");
      outputTruncated = start > 0 || session.archiveDroppedBytes > 0;
    } else {
      const requestedOffset = Math.max(0, Math.trunc(options.offsetBytes ?? 0));
      if (requestedOffset >= totalBytes) {
        start = totalBytes;
        end = totalBytes;
        sliceText = "";
        outputTruncated = false;
      } else {
        start = requestedOffset;
        while (start < totalBytes && (archive[start]! & 0xc0) === 0x80) {
          start += 1;
        }
        end = Math.min(totalBytes, start + maxBytes);
        while (end > start && end < totalBytes && (archive[end]! & 0xc0) === 0x80) {
          end -= 1;
        }
        sliceText = archive.subarray(start, end).toString("utf8");
        outputTruncated = end < totalBytes;
      }
    }

    return {
      sessionId: session.id,
      running: false,
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
      ...(session.signal !== undefined ? { signal: session.signal } : {}),
      ...(session.abnormalExit ? { abnormalExit: true } : {}),
      output: sliceText,
      outputTruncated,
      wallTimeMs: Math.round((session.endedAt ?? performance.now()) - session.startedAt),
      replayed: true,
      totalOutputBytes: totalBytes,
      outputOffsetBytes: start,
      outputEndBytes: end,
      ...(session.archiveDroppedBytes > 0 ? { droppedPrefixBytes: session.archiveDroppedBytes } : {}),
    };
  }

  private buildTransientNormalizedArchive(session: ManagedSession): Buffer {
    if (session.archivedOutput !== undefined) {
      return session.archivedOutput;
    }
    const rawCombined =
      session.archiveChunks.length > 0 ? Buffer.concat(session.archiveChunks) : Buffer.alloc(0);
    const normalized = normalizeTerminalOutput(rawCombined.toString("utf8"));
    let archiveBuf = Buffer.from(normalized, "utf8");
    if (archiveBuf.length > this.maxRetainedSessionBytes) {
      let start = archiveBuf.length - this.maxRetainedSessionBytes;
      while (start < archiveBuf.length && (archiveBuf[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      archiveBuf = Buffer.from(archiveBuf.subarray(start));
    }
    return archiveBuf;
  }

  private ensureArchiveFrozen(session: ManagedSession): Buffer {
    if (session.archivedOutput !== undefined) {
      return session.archivedOutput;
    }
    const rawCombined =
      session.archiveChunks.length > 0 ? Buffer.concat(session.archiveChunks) : Buffer.alloc(0);
    session.archiveChunks = [];
    session.archiveRawBytes = 0;

    const normalized = normalizeTerminalOutput(rawCombined.toString("utf8"));
    let archiveBuf = Buffer.from(normalized, "utf8");
    if (archiveBuf.length > this.maxRetainedSessionBytes) {
      let start = archiveBuf.length - this.maxRetainedSessionBytes;
      while (start < archiveBuf.length && (archiveBuf[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      session.archiveDroppedBytes += start;
      archiveBuf = Buffer.from(archiveBuf.subarray(start));
    }
    session.archivedOutput = archiveBuf;
    this.enforceCompletedRetentionCaps(session.id);
    return archiveBuf;
  }

  private enforceCompletedRetentionCaps(protectedSessionId?: number): void {
    const completed = [...this.sessions.values()]
      .filter((s) => !s.running)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.id - b.id);

    let totalBytes = completed.reduce(
      (sum, s) => sum + (s.archivedOutput ? s.archivedOutput.length : s.archiveRawBytes),
      0,
    );
    let count = completed.length;

    for (const candidate of completed) {
      if (count <= this.maxRetainedCompletedSessions && totalBytes <= this.maxTotalRetainedBytes) {
        break;
      }
      if (candidate.id === protectedSessionId) {
        continue;
      }
      const bytes = candidate.archivedOutput ? candidate.archivedOutput.length : candidate.archiveRawBytes;
      if (candidate.cleanupTimer) clearTimeout(candidate.cleanupTimer);
      if (candidate.exitWatchdog) clearTimeout(candidate.exitWatchdog);
      this.sessions.delete(candidate.id);
      totalBytes -= bytes;
      count -= 1;
    }
  }

  private scheduleCleanup(session: ManagedSession): void {
    if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
    session.cleanupTimer = setTimeout(() => {
      if (!session.running) {
        this.sessions.delete(session.id);
      }
    }, COMPLETED_SESSION_TTL_MS);
    session.cleanupTimer.unref();
  }
}

function pushBoundedBuffer(
  chunks: Buffer[],
  buf: Buffer,
  limitBytes: number,
  getBytes: () => number,
  setBytes: (next: number) => void,
  onDrop: (droppedBytes: number) => void,
): void {
  chunks.push(buf);
  let total = getBytes() + buf.length;
  let shifted = false;

  while (total > limitBytes && chunks.length > 1) {
    const dropped = chunks.shift();
    if (dropped) {
      total -= dropped.length;
      onDrop(dropped.length);
      shifted = true;
    }
  }
  if (total > limitBytes && chunks[0]) {
    const first = chunks[0];
    let start = total - limitBytes;
    while (start < first.length && (first[start]! & 0xc0) === 0x80) {
      start += 1;
    }
    if (start >= first.length) {
      chunks.shift();
      total = 0;
      onDrop(first.length);
    } else {
      chunks[0] = Buffer.from(first.subarray(start));
      total = chunks[0].length;
      onDrop(start);
    }
  } else if (shifted) {
    // Align past any trailing UTF-8 continuation bytes across one or more tiny leading chunks.
    while (chunks.length > 0) {
      const first = chunks[0]!;
      let start = 0;
      while (start < first.length && (first[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      if (start === 0) break;
      if (start >= first.length) {
        chunks.shift();
        total -= first.length;
        onDrop(first.length);
      } else {
        chunks[0] = Buffer.from(first.subarray(start));
        total -= start;
        onDrop(start);
        break;
      }
    }
  }
  setBytes(total);
}

function couldBeMarkerPrefix(fragment: string, startPrefix: string, endPrefix: string): boolean {
  if (fragment.length === 0) return false;
  return (
    startPrefix.startsWith(fragment) ||
    fragment.startsWith(startPrefix) ||
    endPrefix.startsWith(fragment) ||
    fragment.startsWith(endPrefix)
  );
}

function appendBatchStepText(step: BatchStepState, text: string): void {
  if (text.length === 0) return;
  const buf = Buffer.from(text, "utf8");
  pushBoundedBuffer(
    step.chunks,
    buf,
    MAX_BATCH_STEP_BYTES,
    () => step.bytes,
    (next) => {
      step.bytes = next;
    },
    () => {
      step.truncated = true;
    },
  );
}

function appendBatchPreambleText(state: BatchExecutionState, text: string): void {
  if (text.length === 0) return;
  const buf = Buffer.from(text, "utf8");
  pushBoundedBuffer(
    state.preambleChunks,
    buf,
    MAX_BATCH_PREAMBLE_BYTES,
    () => state.preambleBytes,
    (next) => {
      state.preambleBytes = next;
    },
    () => {
      // Bounded preamble buffer; ignore drop accounting.
    },
  );
}

function stripOneTrailingNewlineFromChunks(
  chunks: Buffer[],
  getBytes: () => number,
  setBytes: (next: number) => void,
): void {
  while (chunks.length > 0) {
    const last = chunks[chunks.length - 1]!;
    if (last.length === 0) {
      chunks.pop();
      continue;
    }
    if (last[last.length - 1] === 0x0a) {
      if (last.length === 1) {
        chunks.pop();
      } else {
        chunks[chunks.length - 1] = last.subarray(0, last.length - 1);
      }
      setBytes(Math.max(0, getBytes() - 1));
    }
    return;
  }
}

function stripOneTrailingNewlineFromStep(step: BatchStepState): void {
  stripOneTrailingNewlineFromChunks(
    step.chunks,
    () => step.bytes,
    (next) => {
      step.bytes = next;
    },
  );
}

function ingestBatchChunk(
  state: BatchExecutionState,
  chunk: Buffer,
  emitVisible: (text: string) => void,
  onStripSyntheticNewline: () => void,
): void {
  state.pendingLine += state.decoder.write(chunk);

  let nlIdx = state.pendingLine.indexOf("\n");
  while (nlIdx !== -1) {
    const rawLine = state.pendingLine.slice(0, nlIdx);
    state.pendingLine = state.pendingLine.slice(nlIdx + 1);
    const trimmed = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    const startMatch = state.startRegex.exec(trimmed);
    if (startMatch) {
      const stepIdx = Number(startMatch[1]) - 1;
      const step = state.steps[stepIdx];
      if (step) {
        state.currentStepIndex = stepIdx;
        step.status = "running";
      }
      nlIdx = state.pendingLine.indexOf("\n");
      continue;
    }

    const endMatch = state.endRegex.exec(trimmed);
    if (endMatch) {
      const stepIdx = Number(endMatch[1]) - 1;
      const rc = Number(endMatch[2]);
      const step = state.steps[stepIdx];
      if (step) {
        stripOneTrailingNewlineFromStep(step);
        onStripSyntheticNewline();
        step.exitCode = rc;
        step.status = rc === 0 ? "ok" : "failed";
      }
      if (state.currentStepIndex === stepIdx) {
        state.currentStepIndex = -1;
      }
      nlIdx = state.pendingLine.indexOf("\n");
      continue;
    }

    if (state.currentStepIndex >= 0) {
      const step = state.steps[state.currentStepIndex];
      const lineWithNl = `${rawLine}\n`;
      if (step) appendBatchStepText(step, lineWithNl);
      emitVisible(lineWithNl);
    } else if (trimmed.length > 0) {
      const lineWithNl = `${rawLine}\n`;
      appendBatchPreambleText(state, lineWithNl);
      emitVisible(lineWithNl);
    }

    nlIdx = state.pendingLine.indexOf("\n");
  }

  if (
    state.pendingLine.length > 0 &&
    state.currentStepIndex >= 0 &&
    !couldBeMarkerPrefix(state.pendingLine, state.startPrefix, state.endPrefix)
  ) {
    const fragment = state.pendingLine;
    state.pendingLine = "";
    const step = state.steps[state.currentStepIndex];
    if (step) appendBatchStepText(step, fragment);
    emitVisible(fragment);
  }
}

function finalizeBatchState(
  session: ManagedSession,
  emitVisible: (text: string) => void,
  onStripSyntheticNewline: () => void,
): void {
  const state = session.batchState;
  if (!state || state.finalized) return;
  state.finalized = true;

  const tail = state.decoder.end();
  if (tail.length > 0) {
    ingestBatchChunk(state, Buffer.from(tail, "utf8"), emitVisible, onStripSyntheticNewline);
  }

  if (state.pendingLine.length > 0) {
    const trimmed = state.pendingLine.endsWith("\r")
      ? state.pendingLine.slice(0, -1)
      : state.pendingLine;
    const isMarker = state.startRegex.test(trimmed) || state.endRegex.test(trimmed);
    if (!isMarker) {
      if (state.currentStepIndex >= 0) {
        const step = state.steps[state.currentStepIndex];
        if (step) appendBatchStepText(step, state.pendingLine);
        emitVisible(state.pendingLine);
      } else if (trimmed.length > 0) {
        appendBatchPreambleText(state, state.pendingLine);
        emitVisible(state.pendingLine);
      }
    }
    state.pendingLine = "";
  }

  for (const step of state.steps) {
    if (step.status === "running") {
      if (session.exitCode !== undefined) {
        step.exitCode = session.exitCode;
      }
      step.status =
        session.exitCode === 0 && !session.signal && !session.abnormalExit ? "ok" : "failed";
    } else if (step.status === "pending") {
      step.status = "skipped";
    }
  }
}

function snapshotBatchSteps(session: ManagedSession): BatchStepSnapshot[] {
  const state = session.batchState!;
  const deriveExited = !session.running && !state.finalized;
  return state.steps.map((step) => {
    const rawOut = step.chunks.length > 0 ? Buffer.concat(step.chunks).toString("utf8") : "";
    let status: BatchStepSnapshot["status"];
    let exitCode = step.exitCode;
    if (step.status === "pending") {
      status = "skipped";
    } else if (deriveExited && step.status === "running") {
      if (exitCode === undefined && session.exitCode !== undefined) {
        exitCode = session.exitCode;
      }
      status = session.exitCode === 0 && !session.signal && !session.abnormalExit ? "ok" : "failed";
    } else {
      status = step.status;
    }
    return {
      index: step.index,
      command: step.command,
      status,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(rawOut.length > 0 ? { output: rawOut } : {}),
      ...(step.truncated ? { outputTruncated: true } : {}),
    };
  });
}

function clampYieldMs(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  return Math.max(0, Math.min(Math.trunc(value), MAX_EXEC_YIELD_MS));
}

function resolveShell(): { command: string; args: string[] } {
  if (process.platform === "win32") {
    return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c"] };
  }
  const preferred = process.env.SHELL?.trim();
  const command = preferred && (preferred.endsWith("/bash") || preferred.endsWith("/zsh") || preferred.endsWith("/sh"))
    ? preferred
    : "/bin/bash";
  return { command, args: ["-lc"] };
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;

  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to signaling the direct child PID.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if already exited.
  }
}

function hasLiveProcessGroupMembers(pid: number | undefined): boolean {
  if (!pid || process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }

  // On Linux containers/sandboxes without a reaping PID 1, killed grandchildren
  // remain as zombies (state 'Z') and keep kill(-pgid, 0) returning 0 even though
  // no live process remains in the group. Inspect /proc when available.
  if (process.platform === "linux") {
    try {
      const entries = readdirSync("/proc");
      let sawLiveMember = false;
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
          const closeParen = stat.lastIndexOf(")");
          if (closeParen === -1) continue;
          const fields = stat.slice(closeParen + 2).split(" ");
          const state = fields[0];
          const pgrp = Number(fields[2]);
          if (pgrp === pid && state !== "Z" && state !== "X") {
            sawLiveMember = true;
            break;
          }
        } catch {
          // Process exited while scanning /proc.
        }
      }
      return sawLiveMember;
    } catch {
      // Fall back to kill(-pgid, 0) result if /proc is unavailable.
    }
  }

  return true;
}

async function waitForProcessGroupExit(session: ManagedSession, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  const remainingInitial = Math.max(0, deadline - performance.now());
  if (session.running || !session.stdioClosed) {
    await raceTimeout(session.closedPromise, remainingInitial);
    if (session.running) return false;
  }

  while (hasLiveProcessGroupMembers(session.child.pid)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(KILL_POLL_INTERVAL_MS, remaining)));
  }
  return !session.running;
}

async function terminateSession(
  session: ManagedSession,
  signal: NodeJS.Signals,
): Promise<boolean> {
  if (!session.running && !hasLiveProcessGroupMembers(session.child.pid)) return true;

  signalProcessGroup(session.child, signal);
  const settledAfterFirst = await waitForProcessGroupExit(session, KILL_GRACE_MS);
  if (settledAfterFirst) return true;

  signalProcessGroup(session.child, "SIGKILL");
  const settledAfterKill = await waitForProcessGroupExit(session, KILL_GRACE_MS);
  if (!settledAfterKill) {
    session.child.stdout?.destroy();
    session.child.stderr?.destroy();
    session.child.stdin?.destroy();
    return false;
  }
  return true;
}

async function waitForCompletionOrTimeout(
  session: ManagedSession,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (session.running && timeoutMs > 0 && !signal?.aborted) {
    await raceTimeout(session.exitedPromise, timeoutMs, signal);
  }
  // Allow a brief window for stdio pipes to flush trailing stdout/stderr chunks
  // after 'exit' fires, without blocking on grandchildren that inherit them.
  if (!session.running && !session.stdioClosed) {
    await raceTimeout(session.closedPromise, EXIT_STDIO_DRAIN_MS);
  }
}

async function waitForOutputOrExit(
  session: ManagedSession,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!session.running || session.bufferedBytes > 0 || timeoutMs <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      session.notifyWaiters.delete(done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    session.notifyWaiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function raceTimeout(
  promise: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        if (signal) {
          onAbort = () => resolve(false);
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
