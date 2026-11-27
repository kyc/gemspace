import type {
  ActivityCategory,
  ActivityEventRecord,
  GemspaceDatabase,
  NewActivityEvent,
} from "../db.js";
import {
  registerLogObserver,
  type LoggingConfig,
  type LogRecord,
} from "../logger.js";

export type ActivityListener = (event: ActivityEventRecord) => void;

export interface ActivityLogOptions {
  loggingConfig: LoggingConfig;
  db: GemspaceDatabase;
  ringBufferSize?: number;
}

const DEFAULT_RING_BUFFER_SIZE = 200;

export class ActivityLog {
  private readonly db: GemspaceDatabase;
  private readonly maxBufferSize: number;
  private readonly buffer: ActivityEventRecord[] = [];
  private readonly listeners = new Set<ActivityListener>();
  private readonly unregisterObserver: () => void;
  private closed = false;

  constructor(options: ActivityLogOptions) {
    this.db = options.db;
    this.maxBufferSize = Math.max(10, Math.min(options.ringBufferSize ?? DEFAULT_RING_BUFFER_SIZE, 1000));

    try {
      const initial = this.db.listActivityEvents({ limit: Math.min(100, this.maxBufferSize) });
      // listActivityEvents returns newest-first; store oldest-first in ring buffer.
      for (let i = initial.items.length - 1; i >= 0; i -= 1) {
        this.buffer.push(initial.items[i]!);
      }
    } catch {
      // Ignore startup preload failures; live recording will still function.
    }

    this.unregisterObserver = registerLogObserver(options.loggingConfig, (record) => {
      this.handleLogRecord(record);
    });
  }

  getRecent(limit = 50): ActivityEventRecord[] {
    const cap = Math.max(1, Math.min(limit, this.maxBufferSize));
    if (this.buffer.length <= cap) return [...this.buffer];
    return this.buffer.slice(this.buffer.length - cap);
  }

  subscribe(listener: ActivityListener): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  record(input: NewActivityEvent): ActivityEventRecord | undefined {
    if (this.closed) return undefined;
    let saved: ActivityEventRecord;
    try {
      saved = this.db.insertActivityEvent(input);
    } catch {
      return undefined;
    }

    this.buffer.push(saved);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }

    for (const listener of this.listeners) {
      try {
        listener(saved);
      } catch {
        // Isolate subscriber failures.
      }
    }
    return saved;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unregisterObserver();
    this.listeners.clear();
  }

  private handleLogRecord(record: LogRecord): void {
    const mapped = mapLogRecordToActivity(record);
    if (!mapped) return;
    this.record(mapped);
  }
}

export function mapLogRecordToActivity(record: LogRecord): NewActivityEvent | undefined {
  const { at, level, event, fields } = record;

  // Skip noisy per-request start logs and self-traffic from /ui or /healthz.
  if (event === "http_request_start" || event === "mcp_request") {
    return undefined;
  }

  if (event === "http_request" || event === "http_request_aborted") {
    const path = typeof fields.path === "string" ? fields.path : "";
    if (path === "/ui" || path.startsWith("/ui/") || path === "/healthz" || path === "/favicon.ico") {
      return undefined;
    }
    // Routine 2xx /mcp HTTP wrapper logs duplicate tool_call entries; keep errors, aborts, or non-MCP HTTP events.
    // Also skip expected 405 Method Not Allowed on GET /mcp (Stateless Streamable HTTP SSE probe).
    const method = typeof fields.method === "string" ? fields.method.toUpperCase() : "";
    const status = typeof fields.status === "number" ? fields.status : undefined;
    if (event === "http_request" && path === "/mcp") {
      if ((status !== undefined && status < 400) || (method === "GET" && status === 405)) {
        return undefined;
      }
    }
  }

  const category = classifyCategory(event);
  if (category === "system" && level === "debug") {
    return undefined;
  }

  const workspaceId = typeof fields.workspaceId === "string" ? fields.workspaceId : undefined;
  const tool = typeof fields.tool === "string" ? fields.tool : undefined;
  const durationMs = typeof fields.durationMs === "number" ? Math.round(fields.durationMs) : undefined;
  const success = inferSuccess(event, level, fields);
  const summary = buildSummary(event, fields, { tool, workspaceId, durationMs, success });

  const details = pickDetails(fields);

  return {
    at,
    level,
    category,
    event,
    summary,
    ...(workspaceId ? { workspaceId } : {}),
    ...(tool ? { tool } : {}),
    ...(success !== undefined ? { success } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(details ? { details } : {}),
  };
}

function classifyCategory(event: string): ActivityCategory {
  if (event === "tool_call" || event.startsWith("tool_") || event.startsWith("workspace_")) {
    return "tool";
  }
  if (
    event.startsWith("oauth_") ||
    event.includes("auth") ||
    event === "host_header_rejected"
  ) {
    return "auth";
  }
  if (event === "maintenance_sweep" || event.startsWith("maintenance_")) {
    return "maintenance";
  }
  if (event.startsWith("http_") || event.startsWith("mcp_")) {
    return "http";
  }
  return "system";
}

function inferSuccess(
  event: string,
  level: string,
  fields: Record<string, unknown>,
): boolean | undefined {
  if (typeof fields.success === "boolean") {
    return fields.success;
  }
  if (event === "maintenance_sweep") {
    return typeof fields.errorCount === "number" ? fields.errorCount === 0 : true;
  }
  if (event === "http_request" && typeof fields.status === "number") {
    return fields.status < 400;
  }
  if (event === "http_request_aborted" || event === "http_unhandled_error" || event === "mcp_request_error" || event === "host_header_rejected") {
    return false;
  }
  if (level === "error") return false;
  return undefined;
}

function buildSummary(
  event: string,
  fields: Record<string, unknown>,
  meta: {
    tool?: string;
    workspaceId?: string;
    durationMs?: number;
    success?: boolean;
  },
): string {
  if (event === "tool_call" && meta.tool) {
    const statusText = meta.success === false ? "failed" : "ok";
    const actionPart = typeof fields.action === "string" ? `(${fields.action})` : "";
    const wsPart = meta.workspaceId ? ` [${meta.workspaceId}]` : "";
    const durPart = meta.durationMs !== undefined ? ` in ${meta.durationMs}ms` : "";
    const errPart =
      meta.success === false && typeof fields.error === "string"
        ? ` — ${truncate(fields.error, 120)}`
        : "";
    return `${meta.tool}${actionPart}${wsPart} ${statusText}${durPart}${errPart}`;
  }

  if (event === "maintenance_sweep") {
    const tokens =
      (typeof fields.accessTokensRemoved === "number" ? fields.accessTokensRemoved : 0) +
      (typeof fields.refreshTokensRemoved === "number" ? fields.refreshTokensRemoved : 0);
    const worktrees =
      (typeof fields.staleWorktreesClosed === "number" ? fields.staleWorktreesClosed : 0) +
      (typeof fields.orphanedWorktreesPruned === "number" ? fields.orphanedWorktreesPruned : 0);
    const eventsRemoved =
      typeof fields.activityEventsRemoved === "number" ? fields.activityEventsRemoved : 0;
    const errors = typeof fields.errorCount === "number" ? fields.errorCount : 0;
    return `Maintenance sweep: ${tokens} tokens, ${worktrees} worktrees, ${eventsRemoved} history pruned${errors > 0 ? `, ${errors} errors` : ""}`;
  }

  if (event === "http_request") {
    const method = typeof fields.method === "string" ? fields.method : "HTTP";
    const path = typeof fields.path === "string" ? fields.path : "/";
    const status = typeof fields.status === "number" ? fields.status : "";
    const dur = meta.durationMs !== undefined ? ` (${meta.durationMs}ms)` : "";
    return `${method} ${path} -> ${status}${dur}`;
  }

  if (event === "http_request_aborted") {
    const method = typeof fields.method === "string" ? fields.method : "HTTP";
    const path = typeof fields.path === "string" ? fields.path : "/";
    return `${method} ${path} aborted`;
  }

  if (event === "host_header_rejected") {
    const host = typeof fields.host === "string" ? fields.host : "(missing)";
    return `Rejected Host header: ${host}`;
  }

  const errorText = typeof fields.error === "string" ? `: ${truncate(fields.error, 140)}` : "";
  const clientPart = typeof fields.clientId === "string" ? ` (${fields.clientId})` : "";
  return `${event}${clientPart}${errorText}`;
}

function pickDetails(fields: Record<string, unknown>): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (
      key === "tool" ||
      key === "workspaceId" ||
      key === "success" ||
      key === "durationMs" ||
      value === undefined
    ) {
      continue;
    }
    details[key] = value;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function truncate(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}
