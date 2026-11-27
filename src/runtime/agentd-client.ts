import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const AGENTD_PROTOCOL_VERSION = 9 as const;
export const AGENTD_MAX_REQUEST_BYTES = 512 * 1024;
export const AGENTD_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_AGENTD_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_AGENTD_STARTUP_TIMEOUT_MS = 25_000;
export const DEFAULT_AGENTD_REQUEST_TIMEOUT_MS = 30_000;
export const AGENTD_WAIT_TIMEOUT_BUFFER_MS = 5_000;
export const DEFAULT_AGENTD_RETRY_DELAY_MS = 40;

const SECRET_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export type AgentWriteMode = "read_only" | "allowed" | "full_access";
export type AgentStatus = "starting" | "running" | "idle" | "error" | "stopped";
export type AgentTurnStatus = "running" | "completed" | "failed" | "stopped";

export interface AgentWorkspaceScope {
  workspaceRoot: string;
  workspaceId?: string;
}

export interface AgentStartInput {
  agentId?: string;
  target: string;
  prompt: string;
  workspaceRoot: string;
  workspaceId?: string;
  model?: string;
  effort?: string;
  writeMode?: AgentWriteMode;
  worktree?: { branch?: string };
}

export interface AgentContinueOverrides {
  model?: string;
  effort?: string;
  writeMode?: AgentWriteMode;
}

export interface AgentContinueInput {
  id: string;
  prompt: string;
  scope: AgentWorkspaceScope;
  overrides?: AgentContinueOverrides;
}

export interface AgentTurnEventsQuery {
  turnId?: string;
  afterSeq?: number;
}

export interface AgentRecord {
  id: string;
  workspaceId?: string;
  workspaceRoot: string;
  worktreePath?: string;
  branch?: string;
  profileName: string;
  providerInstanceId: string;
  driver: string;
  model?: string;
  effort?: string;
  writeMode: AgentWriteMode;
  providerSessionId?: string;
  status: AgentStatus;
  latestResponse?: string;
  error?: string;
  errorCode?: string;
  errorRetryable?: boolean;
  errorDetail?: string;
  latestTurnId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentFailure {
  code: string;
  message: string;
  retryable: boolean;
  detail?: string;
}

export type AgentWaitResult = {
  turnId?: string;
  worktree?: string;
  branch?: string;
} & (
  | { id: string; status: "running"; wait?: "timeout" }
  | { id: string; status: "completed"; response?: string }
  | { id: string; status: "failed"; error: AgentFailure }
  | { id: string; status: "stopped"; error?: AgentFailure }
);

export type AgentTurnEvent = {
  turnId: string;
  seq: number;
  at: string;
} & (
  | { type: "turn_started" }
  | { type: "message"; text: string }
  | { type: "tool_started"; tool: string; summary?: string }
  | { type: "tool_completed"; tool: string; status: "completed" | "failed"; summary?: string }
  | {
      type: "turn_completed";
      status: "completed" | "failed" | "stopped";
      errorCode?: string;
      droppedEvents?: number;
    }
);

export interface AgentTurnEvents {
  agentId: string;
  turnId: string;
  status: AgentTurnStatus;
  events: AgentTurnEvent[];
}

export interface AgentdDaemonStatus {
  state: "ready" | "stopping";
  protocolVersion: number;
  pid: number;
  endpoint: string;
  startedAt: string;
  activeTurns: number;
  activeWorkflows?: number;
  runtimeCount: number;
  clientConnections: number;
}

export interface AgentdErrorPayload {
  code: string;
  message: string;
  retryable?: boolean;
  provider?: string;
  agentId?: string;
  workspaceId?: string;
  operation?: string;
  target?: string;
}

export class AgentdClientError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly provider?: string;
  readonly agentId?: string;
  readonly workspaceId?: string;
  readonly operation?: string;
  readonly target?: string;
  readonly protocolVersion?: number;

  constructor(options: {
    code: string;
    message: string;
    retryable?: boolean;
    provider?: string;
    agentId?: string;
    workspaceId?: string;
    operation?: string;
    target?: string;
    protocolVersion?: number;
    cause?: unknown;
  }) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgentdClientError";
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.provider = options.provider;
    this.agentId = options.agentId;
    this.workspaceId = options.workspaceId;
    this.operation = options.operation;
    this.target = options.target;
    this.protocolVersion = options.protocolVersion;
  }
}

export interface AgentdPaths {
  stateDir: string;
  socketPath: string;
  secretPath: string;
  endpoint: string;
}

export function resolveAgentdPaths(
  stateDir: string,
  platform: NodeJS.Platform = process.platform,
): AgentdPaths {
  const resolvedStateDir = resolve(stateDir);
  const socketPath = join(resolvedStateDir, "agentd.sock");
  const secretPath = join(resolvedStateDir, "agentd.secret");
  const endpoint = platform === "win32"
    ? `\\\\.\\pipe\\devspace-agentd-${createHash("sha256").update(resolvedStateDir).digest("hex").slice(0, 24)}`
    : socketPath;
  return { stateDir: resolvedStateDir, socketPath, secretPath, endpoint };
}

export function ensureAgentdSecret(paths: AgentdPaths): string {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(paths.stateDir, 0o700);
  } catch {
    // Best-effort on platforms without POSIX chmod.
  }

  const existing = readAgentdSecret(paths);
  if (existing) return existing;

  const secret = randomBytes(32).toString("hex");
  try {
    const fd = openSync(paths.secretPath, "wx", 0o600);
    try {
      writeSync(fd, `${secret}\n`);
      chmodSync(paths.secretPath, 0o600);
      return secret;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    const raced = readAgentdSecret(paths);
    if (!raced) {
      throw new AgentdClientError({
        code: "DAEMON_UNAUTHORIZED",
        message: `Invalid daemon secret file at ${paths.secretPath}.`,
      });
    }
    return raced;
  }
}

export function readAgentdSecret(paths: AgentdPaths): string | undefined {
  try {
    const value = readFileSync(paths.secretPath, "utf8").trim();
    return SECRET_HEX_PATTERN.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export interface AgentdClientOptions {
  stateDir: string;
  configDir?: string;
  command?: string;
  endpoint?: string;
  idleTimeoutMs?: number;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  retryDelayMs?: number;
  autoSpawn?: boolean;
  spawnDaemon?: () => void;
}

interface DaemonRequestEnvelope {
  requestId: string;
  protocolVersion: number;
  authToken: string;
  method: string;
  params: Record<string, unknown>;
}

interface DaemonResponseEnvelope {
  requestId: string;
  protocolVersion: number;
  ok: boolean;
  result?: unknown;
  error?: AgentdErrorPayload;
}

export interface AgentdCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class AgentdClient {
  readonly paths: AgentdPaths;
  private readonly endpoint: string;
  private readonly configDir?: string;
  private readonly command?: string;
  private readonly idleTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly autoSpawn: boolean;
  private readonly spawnDaemonFn: (onError?: (error: Error) => void) => void;
  private startupPromise?: Promise<AgentdDaemonStatus>;
  private cachedAuthToken?: string;

  constructor(options: AgentdClientOptions) {
    this.paths = resolveAgentdPaths(options.stateDir);
    this.endpoint = options.endpoint ?? this.paths.endpoint;
    this.configDir = options.configDir;
    this.command = options.command;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_AGENTD_IDLE_TIMEOUT_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_AGENTD_STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_AGENTD_REQUEST_TIMEOUT_MS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_AGENTD_RETRY_DELAY_MS;
    this.autoSpawn = options.autoSpawn ?? true;
    this.spawnDaemonFn = options.spawnDaemon ?? ((onError) => this.defaultSpawnDaemon(onError));
  }

  /** Direct probe without triggering daemon auto-spawn. Uses daemon.status to avoid hello/configRevision drift. */
  async daemonStatus(options?: AgentdCallOptions): Promise<AgentdDaemonStatus> {
    const authToken = readAgentdSecret(this.paths);
    if (!authToken) {
      throw new AgentdClientError({
        code: "DAEMON_UNAVAILABLE",
        operation: "daemon.status",
        retryable: true,
        message: `Local agent daemon is not running (missing secret at ${this.paths.secretPath}).`,
      });
    }
    const raw = await this.sendRpc(
      "daemon.status",
      {},
      authToken,
      options?.timeoutMs ?? this.requestTimeoutMs,
      options?.signal,
    );
    this.cachedAuthToken = authToken;
    return decodeDaemonStatus(raw);
  }

  async ensureReady(): Promise<AgentdDaemonStatus> {
    if (this.startupPromise) return this.startupPromise;
    this.startupPromise = this.ensureReadyInternal().finally(() => {
      this.startupPromise = undefined;
    });
    return this.startupPromise;
  }

  async start(input: AgentStartInput): Promise<AgentRecord> {
    const raw = await this.request("agent.start", {
      ...(input.agentId ? { agentId: input.agentId } : {}),
      target: input.target,
      prompt: input.prompt,
      workspaceRoot: input.workspaceRoot,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.writeMode ? { writeMode: input.writeMode } : {}),
      ...(input.worktree ? { worktree: input.worktree } : {}),
    });
    return decodeAgentRecord(raw);
  }

  async continue(input: AgentContinueInput): Promise<AgentRecord> {
    const hasOverrides = input.overrides && Object.values(input.overrides).some((v) => v !== undefined);
    const raw = await this.request("agent.continue", {
      id: input.id,
      prompt: input.prompt,
      scope: encodeScope(input.scope),
      ...(hasOverrides ? { overrides: input.overrides } : {}),
    });
    return decodeAgentRecord(raw);
  }

  async get(id: string, scope: AgentWorkspaceScope): Promise<AgentRecord> {
    const raw = await this.request("agent.get", { id, scope: encodeScope(scope) });
    return decodeAgentRecord(raw);
  }

  async list(scope: AgentWorkspaceScope, options?: AgentdCallOptions): Promise<AgentRecord[]> {
    const raw = await this.request(
      "agent.list",
      encodeScope(scope),
      options?.timeoutMs ?? this.requestTimeoutMs,
      false,
      options?.signal,
    );
    if (!Array.isArray(raw)) {
      throw new AgentdClientError({
        code: "DAEMON_INVALID_RESPONSE",
        operation: "agent.list",
        message: "Daemon returned a non-array agent list.",
      });
    }
    return raw.map(decodeAgentRecord);
  }

  async wait(
    ids: readonly string[],
    scope: AgentWorkspaceScope,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<AgentWaitResult[]> {
    if (ids.length === 0) {
      throw new AgentdClientError({
        code: "DAEMON_INVALID_REQUEST",
        operation: "agent.wait",
        message: "At least one subagent id is required for wait.",
      });
    }

    // Protocol v9 client timeout rule: transport timeout must exceed wait timeoutMs,
    // capped at a short grace buffer so a stalled daemon does not hang for a full requestTimeoutMs.
    const transportBufferMs = Math.min(this.requestTimeoutMs, AGENTD_WAIT_TIMEOUT_BUFFER_MS);
    const transportTimeoutMs = timeoutMs === undefined
      ? undefined
      : Math.min(2_147_483_647, timeoutMs + transportBufferMs);

    const raw = await this.request(
      "agent.wait",
      {
        ids: [...ids],
        scope: encodeScope(scope),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      transportTimeoutMs,
      timeoutMs === undefined,
      signal,
    );

    if (!Array.isArray(raw)) {
      throw new AgentdClientError({
        code: "DAEMON_INVALID_RESPONSE",
        operation: "agent.wait",
        message: "Daemon returned invalid agent wait results.",
      });
    }
    return raw.map(decodeAgentWaitResult);
  }

  async stop(id: string, scope: AgentWorkspaceScope): Promise<AgentRecord> {
    const raw = await this.request("agent.stop", { id, scope: encodeScope(scope) });
    return decodeAgentRecord(raw);
  }

  async events(
    id: string,
    scope: AgentWorkspaceScope,
    query: AgentTurnEventsQuery = {},
    options?: AgentdCallOptions,
  ): Promise<AgentTurnEvents> {
    const raw = await this.request(
      "agent.events",
      {
        id,
        scope: encodeScope(scope),
        ...(query.turnId ? { turnId: query.turnId } : {}),
        ...(query.afterSeq !== undefined ? { afterSeq: query.afterSeq } : {}),
      },
      options?.timeoutMs ?? this.requestTimeoutMs,
      false,
      options?.signal,
    );
    return decodeTurnEvents(raw);
  }

  private async ensureReadyInternal(): Promise<AgentdDaemonStatus> {
    const authToken = ensureAgentdSecret(this.paths);
    const existing = await this.tryProbeStatus(authToken);
    if (existing) {
      this.cachedAuthToken = authToken;
      return existing;
    }

    if (!this.autoSpawn) {
      throw new AgentdClientError({
        code: "DAEMON_UNAVAILABLE",
        operation: "startup",
        retryable: true,
        message: `Local agent daemon is not running at ${this.endpoint} and auto-spawn is disabled.`,
      });
    }

    const spawnState: { error?: Error } = {};
    const throwIfSpawnFailed = () => {
      const err = spawnState.error;
      if (err) {
        throw new AgentdClientError({
          code: "DAEMON_STARTUP_FAILURE",
          operation: "startup",
          retryable: false,
          cause: err,
          message: `Failed to spawn local agent daemon for ${this.paths.stateDir}: ${err.message}`,
        });
      }
    };

    try {
      this.spawnDaemonFn((err) => {
        spawnState.error = err;
      });
    } catch (cause) {
      throw new AgentdClientError({
        code: "DAEMON_STARTUP_FAILURE",
        operation: "startup",
        retryable: true,
        cause,
        message: `Failed to spawn local agent daemon for ${this.paths.stateDir}: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }

    const deadline = Date.now() + this.startupTimeoutMs;
    let lastError: AgentdClientError | undefined;

    while (Date.now() < deadline) {
      throwIfSpawnFailed();
      await delay(this.retryDelayMs);
      throwIfSpawnFailed();
      try {
        const status = await this.tryProbeStatus(authToken);
        if (status) {
          this.cachedAuthToken = authToken;
          return status;
        }
      } catch (error) {
        if (error instanceof AgentdClientError) {
          lastError = error;
          if (
            error.code === "DAEMON_PROTOCOL_MISMATCH" ||
            error.code === "DAEMON_UNAUTHORIZED" ||
            error.code === "DAEMON_INVALID_RESPONSE"
          ) {
            throw error;
          }
        } else {
          throw error;
        }
      }
    }

    throw new AgentdClientError({
      code: "DAEMON_STARTUP_FAILURE",
      operation: "startup",
      retryable: true,
      cause: lastError,
      message: `Timed out waiting ${this.startupTimeoutMs}ms for local agent daemon at ${this.endpoint}.`,
    });
  }

  private async tryProbeStatus(authToken: string): Promise<AgentdDaemonStatus | undefined> {
    try {
      const raw = await this.sendRpc(
        "daemon.status",
        {},
        authToken,
        Math.min(this.requestTimeoutMs, 2_000),
      );
      const status = decodeDaemonStatus(raw);
      return status.state === "ready" ? status : undefined;
    } catch (error) {
      if (
        error instanceof AgentdClientError &&
        (error.code === "DAEMON_UNAVAILABLE" || error.code === "DAEMON_TIMEOUT")
      ) {
        return undefined;
      }
      throw error;
    }
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | undefined = this.requestTimeoutMs,
    disableTimeout = false,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new AgentdClientError({
        code: "DAEMON_CANCELLED",
        operation: method,
        retryable: false,
        message: `Daemon request ${method} was cancelled.`,
      });
    }
    const effectiveTimeout = disableTimeout ? undefined : timeoutMs;
    if (this.cachedAuthToken !== undefined) {
      const cached = this.cachedAuthToken;
      try {
        return await this.sendRpc(method, params, cached, effectiveTimeout, signal);
      } catch (error) {
        if (
          error instanceof AgentdClientError &&
          (error.code === "DAEMON_UNAVAILABLE" || error.code === "DAEMON_UNAUTHORIZED")
        ) {
          this.cachedAuthToken = undefined;
          // Fall through to ensureReady() to re-read secret or auto-spawn an idle daemon.
        } else {
          throw error;
        }
      }
    }

    await this.ensureReady();
    const authToken = this.cachedAuthToken ?? ensureAgentdSecret(this.paths);
    this.cachedAuthToken = authToken;
    return this.sendRpc(method, params, authToken, effectiveTimeout, signal);
  }

  private async sendRpc(
    method: string,
    params: Record<string, unknown>,
    authToken: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const request: DaemonRequestEnvelope = {
      requestId: randomUUID(),
      protocolVersion: AGENTD_PROTOCOL_VERSION,
      authToken,
      method,
      params,
    };

    const encoded = `${JSON.stringify(request)}\n`;
    if (Buffer.byteLength(encoded, "utf8") > AGENTD_MAX_REQUEST_BYTES) {
      throw new AgentdClientError({
        code: "DAEMON_INVALID_REQUEST",
        operation: method,
        retryable: false,
        message: `Daemon request exceeds ${AGENTD_MAX_REQUEST_BYTES} byte limit.`,
      });
    }

    const response = await sendSingleLineSocketRequest(
      this.endpoint,
      encoded,
      request.requestId,
      method,
      timeoutMs,
      signal,
    );

    if (!response.ok) {
      const err = response.error;
      throw new AgentdClientError({
        code: err?.code ?? "DAEMON_INTERNAL_ERROR",
        message: err?.message ?? "Local agent daemon returned an error.",
        retryable: err?.retryable ?? false,
        provider: err?.provider,
        agentId: err?.agentId,
        workspaceId: err?.workspaceId,
        operation: err?.operation ?? method,
        target: err?.target,
        protocolVersion: response.protocolVersion,
      });
    }

    return response.result;
  }

  private defaultSpawnDaemon(onError?: (error: Error) => void): void {
    const launch = resolveDaemonLaunchCommand(this.command);
    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        DEVSPACE_AGENTD_IDLE_TIMEOUT_MS: String(this.idleTimeoutMs),
        ...(this.configDir ? { DEVSPACE_CONFIG_DIR: this.configDir } : {}),
      },
    });
    // Always attach an error listener so missing executables (ENOENT) never crash the server process.
    child.once("error", (error) => {
      onError?.(error);
    });
    child.unref();
  }
}

function resolveDaemonLaunchCommand(explicitCommand?: string): { command: string; args: string[] } {
  if (explicitCommand) {
    return { command: explicitCommand, args: [] };
  }

  const localBin = join(homedir(), ".local", "bin", "devspace-agentd");
  if (existsSync(localBin)) {
    return { command: localBin, args: [] };
  }

  return { command: "devspace-agentd", args: [] };
}

function sendSingleLineSocketRequest(
  endpoint: string,
  encodedLine: string,
  expectedRequestId: string,
  method: string,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<DaemonResponseEnvelope> {
  if (signal?.aborted) {
    return Promise.reject(
      new AgentdClientError({
        code: "DAEMON_CANCELLED",
        operation: method,
        retryable: false,
        message: `Daemon request ${method} was cancelled.`,
      }),
    );
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection(endpoint);
    let buffer = "";
    let receivedBytes = 0;
    let settled = false;

    const cleanupListeners = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const succeed = (value: DaemonResponseEnvelope) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      socket.end();
      resolvePromise(value);
    };

    const fail = (error: AgentdClientError, destroy = false) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (destroy) socket.destroy();
      rejectPromise(error);
    };

    const onAbort = () => {
      fail(
        new AgentdClientError({
          code: "DAEMON_CANCELLED",
          operation: method,
          retryable: false,
          message: `Daemon request ${method} was cancelled.`,
        }),
        true,
      );
    };

    const timer = timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          fail(
            new AgentdClientError({
              code: "DAEMON_TIMEOUT",
              operation: method,
              retryable: true,
              message: `Timed out waiting for local agent daemon (${method}).`,
            }),
            true,
          );
        }, timeoutMs);

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string | Buffer) => {
      if (settled) return;
      const text = chunk.toString();
      receivedBytes += Buffer.byteLength(text, "utf8");
      if (receivedBytes > AGENTD_MAX_RESPONSE_BYTES) {
        fail(
          new AgentdClientError({
            code: "DAEMON_INVALID_RESPONSE",
            operation: method,
            retryable: false,
            message: `Local agent daemon response exceeded ${AGENTD_MAX_RESPONSE_BYTES} byte limit.`,
          }),
          true,
        );
        return;
      }

      buffer += text;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;

      const line = buffer.slice(0, newline);
      try {
        const parsed = JSON.parse(line) as unknown;
        const envelope = decodeResponseEnvelope(parsed, method);
        if (envelope.requestId !== "" && envelope.requestId !== expectedRequestId) {
          throw new AgentdClientError({
            code: "DAEMON_INVALID_RESPONSE",
            operation: method,
            message: "Daemon response requestId did not match.",
          });
        }
        succeed(envelope);
      } catch (cause) {
        if (cause instanceof AgentdClientError) {
          fail(cause, true);
        } else {
          fail(
            new AgentdClientError({
              code: "DAEMON_INVALID_RESPONSE",
              operation: method,
              cause,
              message: "Local agent daemon returned invalid JSON.",
            }),
            true,
          );
        }
      }
    });

    socket.once("error", (cause) => {
      fail(
        new AgentdClientError({
          code: "DAEMON_UNAVAILABLE",
          operation: method,
          retryable: true,
          cause,
          message: `Local agent daemon is unavailable at ${endpoint}.`,
        }),
      );
    });

    socket.once("close", () => {
      if (!settled) {
        fail(
          new AgentdClientError({
            code: "DAEMON_UNAVAILABLE",
            operation: method,
            retryable: true,
            message: "Local agent daemon closed the connection before responding.",
          }),
        );
      }
    });

    socket.once("connect", () => {
      socket.write(encodedLine);
    });
  });
}

function encodeScope(scope: AgentWorkspaceScope): Record<string, unknown> {
  return {
    workspaceRoot: scope.workspaceRoot,
    ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
  };
}

function decodeResponseEnvelope(value: unknown, operation: string): DaemonResponseEnvelope {
  const record = asRecord(value);
  if (!record || typeof record.requestId !== "string" || typeof record.protocolVersion !== "number") {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      operation,
      message: "Daemon response missing requestId or protocolVersion.",
    });
  }

  if (record.ok === true) {
    return {
      requestId: record.requestId,
      protocolVersion: record.protocolVersion,
      ok: true,
      result: record.result,
    };
  }

  if (record.ok === false) {
    const err = asRecord(record.error);
    if (!err || typeof err.code !== "string" || typeof err.message !== "string") {
      throw new AgentdClientError({
        code: "DAEMON_INVALID_RESPONSE",
        operation,
        message: "Daemon error payload missing code or message.",
      });
    }
    return {
      requestId: record.requestId,
      protocolVersion: record.protocolVersion,
      ok: false,
      error: {
        code: err.code,
        message: err.message,
        retryable: typeof err.retryable === "boolean" ? err.retryable : undefined,
        provider: optionalString(err.provider),
        agentId: optionalString(err.agentId),
        workspaceId: optionalString(err.workspaceId),
        operation: optionalString(err.operation),
        target: optionalString(err.target),
      },
    };
  }

  throw new AgentdClientError({
    code: "DAEMON_INVALID_RESPONSE",
    operation,
    message: "Daemon response missing boolean ok field.",
  });
}

function decodeDaemonStatus(value: unknown): AgentdDaemonStatus {
  const r = asRecord(value);
  if (!r || (r.state !== "ready" && r.state !== "stopping")) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      operation: "daemon.status",
      message: "Daemon returned invalid status payload.",
    });
  }
  return {
    state: r.state,
    protocolVersion: reqInt(r.protocolVersion, "protocolVersion"),
    pid: reqInt(r.pid, "pid"),
    endpoint: reqStr(r.endpoint, "endpoint"),
    startedAt: reqStr(r.startedAt, "startedAt"),
    activeTurns: reqInt(r.activeTurns, "activeTurns"),
    ...(typeof r.activeWorkflows === "number" ? { activeWorkflows: r.activeWorkflows } : {}),
    runtimeCount: reqInt(r.runtimeCount, "runtimeCount"),
    clientConnections: reqInt(r.clientConnections, "clientConnections"),
  };
}

function decodeAgentRecord(value: unknown): AgentRecord {
  const r = asRecord(value);
  if (!r) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      message: "Invalid agent record.",
    });
  }
  const status = reqStr(r.status, "status");
  if (
    status !== "starting" &&
    status !== "running" &&
    status !== "idle" &&
    status !== "error" &&
    status !== "stopped"
  ) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      message: `Invalid agent status: ${status}`,
    });
  }

  const writeMode = r.writeMode === "read_only" || r.writeMode === "allowed" || r.writeMode === "full_access"
    ? r.writeMode
    : "allowed";

  return {
    id: reqStr(r.id, "id"),
    workspaceId: optionalString(r.workspaceId),
    workspaceRoot: reqStr(r.workspaceRoot, "workspaceRoot"),
    worktreePath: optionalString(r.worktreePath),
    branch: optionalString(r.branch),
    profileName: reqStr(r.profileName, "profileName"),
    providerInstanceId: reqStr(r.providerInstanceId, "providerInstanceId"),
    driver: reqStr(r.driver, "driver"),
    model: optionalString(r.model),
    effort: optionalString(r.effort),
    writeMode,
    providerSessionId: optionalString(r.providerSessionId),
    status,
    latestResponse: typeof r.latestResponse === "string" ? r.latestResponse : undefined,
    error: optionalContent(r.error),
    errorCode: optionalString(r.errorCode),
    errorRetryable: typeof r.errorRetryable === "boolean" ? r.errorRetryable : undefined,
    errorDetail: optionalContent(r.errorDetail),
    latestTurnId: optionalString(r.latestTurnId),
    createdAt: reqStr(r.createdAt, "createdAt"),
    updatedAt: reqStr(r.updatedAt, "updatedAt"),
  };
}

function decodeAgentWaitResult(value: unknown): AgentWaitResult {
  const r = asRecord(value);
  if (!r) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      operation: "agent.wait",
      message: "Invalid wait result entry.",
    });
  }

  const id = reqStr(r.id, "id");
  const status = reqStr(r.status, "status");
  const common = {
    ...(optionalString(r.turnId) ? { turnId: optionalString(r.turnId) } : {}),
    ...(optionalString(r.worktree) ? { worktree: optionalString(r.worktree) } : {}),
    ...(optionalString(r.branch) ? { branch: optionalString(r.branch) } : {}),
  };

  switch (status) {
    case "running": {
      const wait = optionalString(r.wait);
      if (wait !== undefined && wait !== "timeout") {
        throw new AgentdClientError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: "agent.wait",
          message: `Invalid wait state: ${wait}`,
        });
      }
      return { id, status, ...(wait ? { wait } : {}), ...common };
    }
    case "completed":
      return {
        id,
        status,
        ...(typeof r.response === "string" ? { response: r.response } : {}),
        ...common,
      };
    case "failed":
      return {
        id,
        status,
        error: decodeFailure(r.error),
        ...common,
      };
    case "stopped":
      return {
        id,
        status,
        ...(r.error !== undefined ? { error: decodeFailure(r.error) } : {}),
        ...common,
      };
    default:
      throw new AgentdClientError({
        code: "DAEMON_INVALID_RESPONSE",
        operation: "agent.wait",
        message: `Invalid agent wait status: ${status}`,
      });
  }
}

function decodeFailure(value: unknown): AgentFailure {
  const r = asRecord(value);
  if (!r) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      message: "Invalid agent failure payload.",
    });
  }
  return {
    code: reqStr(r.code, "error.code"),
    message: typeof r.message === "string" ? r.message : reqStr(r.message, "error.message"),
    retryable: typeof r.retryable === "boolean" ? r.retryable : false,
    ...(optionalContent(r.detail) ? { detail: optionalContent(r.detail) } : {}),
  };
}

function decodeTurnEvents(value: unknown): AgentTurnEvents {
  const r = asRecord(value);
  if (!r || !Array.isArray(r.events)) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      operation: "agent.events",
      message: "Invalid turn events response.",
    });
  }
  const status = reqStr(r.status, "status");
  if (status !== "running" && status !== "completed" && status !== "failed" && status !== "stopped") {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      operation: "agent.events",
      message: `Invalid turn status: ${status}`,
    });
  }
  return {
    agentId: reqStr(r.agentId, "agentId"),
    turnId: reqStr(r.turnId, "turnId"),
    status,
    events: r.events.map(decodeTurnEvent),
  };
}

function decodeTurnEvent(value: unknown): AgentTurnEvent {
  const r = asRecord(value);
  if (!r) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      operation: "agent.events",
      message: "Invalid turn event item.",
    });
  }

  const base = {
    turnId: reqStr(r.turnId, "event.turnId"),
    seq: reqInt(r.seq, "event.seq"),
    at: reqStr(r.at, "event.at"),
  };

  const type = reqStr(r.type, "event.type");
  const summary = optionalContent(r.summary);

  switch (type) {
    case "turn_started":
      return { type, ...base };
    case "message":
      return {
        type,
        text: typeof r.text === "string" ? r.text : reqStr(r.text, "event.text"),
        ...base,
      };
    case "tool_started":
      return {
        type,
        tool: reqStr(r.tool, "event.tool"),
        ...(summary ? { summary } : {}),
        ...base,
      };
    case "tool_completed": {
      const status = reqStr(r.status, "event.status");
      if (status !== "completed" && status !== "failed") {
        throw new AgentdClientError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: "agent.events",
          message: `Invalid tool_completed status: ${status}`,
        });
      }
      return {
        type,
        tool: reqStr(r.tool, "event.tool"),
        status,
        ...(summary ? { summary } : {}),
        ...base,
      };
    }
    case "turn_completed": {
      const status = reqStr(r.status, "event.status");
      if (status !== "completed" && status !== "failed" && status !== "stopped") {
        throw new AgentdClientError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: "agent.events",
          message: `Invalid turn_completed status: ${status}`,
        });
      }
      return {
        type,
        status,
        ...(optionalString(r.errorCode) ? { errorCode: optionalString(r.errorCode) } : {}),
        ...(typeof r.droppedEvents === "number" ? { droppedEvents: r.droppedEvents } : {}),
        ...base,
      };
    }
    default:
      throw new AgentdClientError({
        code: "DAEMON_INVALID_RESPONSE",
        operation: "agent.events",
        message: `Unknown turn event type: ${type}`,
      });
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalContent(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value;
}

function reqStr(value: unknown, field: string): string {
  const s = optionalString(value);
  if (!s) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      message: `Missing required string field: ${field}`,
    });
  }
  return s;
}

function reqInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new AgentdClientError({
      code: "DAEMON_INVALID_RESPONSE",
      message: `Invalid integer field: ${field}`,
    });
  }
  return value;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
