import { AsyncLocalStorage } from "node:async_hooks";
import type { Request } from "express";

const requestContextStorage = new AsyncLocalStorage<{ requestId: string }>();

export function runWithRequestContext<T>(requestId: string, fn: () => T): T {
  return requestContextStorage.run({ requestId }, fn);
}

export function getCurrentRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}

export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";
export type LogFormat = "json" | "pretty";
export type TrustProxyConfig = false | "loopback" | number;

export interface LoggingConfig {
  level: LogLevel;
  format: LogFormat;
  requests: boolean;
  toolCalls: boolean;
  shellCommands: boolean;
}

export interface LogRecord {
  at: string;
  level: Exclude<LogLevel, "silent">;
  event: string;
  fields: Record<string, unknown>;
}

export type LogObserver = (record: LogRecord) => void;

const logObservers = new WeakMap<Pick<LoggingConfig, "level" | "format">, Set<LogObserver>>();

export function registerLogObserver(
  config: Pick<LoggingConfig, "level" | "format">,
  observer: LogObserver,
): () => void {
  let set = logObservers.get(config);
  if (!set) {
    set = new Set();
    logObservers.set(config, set);
  }
  set.add(observer);
  return () => {
    const current = logObservers.get(config);
    if (!current) return;
    current.delete(observer);
    if (current.size === 0) {
      logObservers.delete(config);
    }
  };
}

const LOG_LEVEL_RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

const REDACTED = "[redacted]";
const MAX_STRING_LEN = 2_048;

const SECRET_KEY_PATTERN = /(token|secret|password|passwd|authorization|cookie|credential|api[_-]?key|private[_-]?key)/i;

const SECRET_VALUE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Authorization["']?\s*[:=]\s*["']?)(?:Bearer|Basic|Token|Digest)\s+[^\s"']+/gi, `$1${REDACTED}`],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g, `Bearer ${REDACTED}`],
  [/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|SECRET_?KEY|PRIVATE_?KEY|CREDENTIALS?)=)(?!\$)(?:"[^"]*"|'[^']*'|[^\s"'`;&|)]+)/g, `$1${REDACTED}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/?#]+:[^\s@/?#]+@/gi, `$1${REDACTED}@`],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
];

export function shouldLog(config: Pick<LoggingConfig, "level">, level: Exclude<LogLevel, "silent">): boolean {
  return LOG_LEVEL_RANK[config.level] >= LOG_LEVEL_RANK[level];
}

export function redactString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  if (out.length > MAX_STRING_LEN) {
    return `${out.slice(0, MAX_STRING_LEN)}... [truncated]`;
  }
  return out;
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 6) return "[nested]";
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (SECRET_KEY_PATTERN.test(key) && typeof item === "string" && item.length > 0) {
      out[key] = REDACTED;
    } else {
      out[key] = redactValue(item, depth + 1);
    }
  }
  return out;
}

export function commandPreview(command: string, maxLength = 120): string {
  const compact = redactString(command.replace(/\s+/g, " ").trim());
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 3)}...` : compact;
}

export function logEvent(
  config: Pick<LoggingConfig, "level" | "format">,
  level: Exclude<LogLevel, "silent">,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const observers = logObservers.get(config);
  const emitConsole = shouldLog(config, level);
  if (!emitConsole && (!observers || observers.size === 0)) return;

  const timestamp = new Date().toISOString();
  const activeRequestId = requestContextStorage.getStore()?.requestId;
  const mergedFields =
    activeRequestId !== undefined && fields.requestId === undefined
      ? { requestId: activeRequestId, ...fields }
      : fields;
  const safeFields = redactValue(mergedFields) as Record<string, unknown>;

  if (observers && observers.size > 0) {
    const entry: LogRecord = { at: timestamp, level, event, fields: safeFields };
    for (const observer of observers) {
      try {
        observer(entry);
      } catch {
        // Never allow an observer failure to break application logging or request handling.
      }
    }
  }

  if (!emitConsole) return;

  const record = { at: timestamp, level, event, ...safeFields };

  const line = config.format === "pretty"
    ? `${timestamp} [${level.toUpperCase()}] ${event}${Object.keys(safeFields).length > 0 ? ` ${JSON.stringify(safeFields)}` : ""}`
    : JSON.stringify(record);

  if (level === "error" || level === "warn") {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export function requestPath(req: Request): string {
  const raw = req.originalUrl || req.url || "/";
  const queryIndex = raw.indexOf("?");
  return queryIndex === -1 ? raw : raw.slice(0, queryIndex);
}

export function requestIp(req: Request, trustProxy: TrustProxyConfig): string {
  if (trustProxy !== false && req.ip) {
    return req.ip;
  }
  return req.socket.remoteAddress ?? "unknown";
}
