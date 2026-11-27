import { readFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import {
  createMcpHandler,
  McpServer,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { toNodeHandler, type NodeMcpRequestHandler } from "@modelcontextprotocol/node";
import type { ServerConfig, ToolProfile } from "../config.js";
import { logEvent } from "../logger.js";

function readPackageVersion(): string {
  try {
    const pkgUrl = new URL("../../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.length > 0
      ? parsed.version
      : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export const GEMSPACE_VERSION = readPackageVersion();

// Keep origin sockets alive longer than reverse-proxy pooled keep-alive windows,
// and ensure headersTimeout exceeds keepAliveTimeout per Node.js HTTP requirements.
export const GEMSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS = 5 * 60 * 1_000;
export const GEMSPACE_HTTP_HEADERS_TIMEOUT_MS = GEMSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS + 5_000;

const GEMSPACE_CORE_INSTRUCTIONS_FULL = [
  "Minimize total MCP tool calls per conversation: call open_workspace strictly once per project directory (it already returns a compact Git/project snapshot and AGENTS.md), reuse workspace_id for all subsequent calls without re-opening, and call close_workspace when finished with isolated worktree sessions.",
  "Batch read-only exploration aggressively: combine multiple grep, glob, and read-only git queries into a single batch_search call, and batch up to 16 target files into one read_files call (read regular files directly without pre-paginating; use mode='outline' for very large or truncated files).",
  "Never emit multiple edit_file calls in sequence when changes can be grouped: use apply_edits with its optional verify command to perform multi-hunk/multi-file edits and build/test verification in a single round trip; reserve write_file/edit_file for isolated single-file changes (edit_file supports start_line/end_line and replace_all). For standalone build/test runs, use exec_run with compact=true (and cmds[] for independent sequential checks without short-circuiting); if a command outlives the yield window or truncates output, continue or inspect retained output with exec_poll and terminate orphaned processes with exec_kill.",
].join(" ");

const GEMSPACE_CORE_INSTRUCTIONS_COMPACT = [
  "Minimize total MCP tool calls per conversation: call open_workspace strictly once per project directory (it already returns a compact Git/project snapshot and AGENTS.md), reuse workspace_id for all subsequent calls without re-opening, and call close_workspace when finished with isolated worktree sessions.",
  "Batch read-only exploration aggressively: combine multiple grep, glob, and read-only git queries into a single batch_search call, and batch up to 16 target files into one read_files call (read regular files directly without pre-paginating; use mode='outline' for very large or truncated files).",
  "Use apply_edits (with edits or create/overwrite and its optional verify command) to perform single- or multi-file changes plus build/test verification in one round trip. For standalone build/test runs, use exec_run with compact=true (and cmds[] for independent sequential checks without short-circuiting); if a command outlives the yield window or truncates output, continue or inspect retained output with exec_poll and terminate orphaned processes with exec_kill.",
].join(" ");

const GEMSPACE_SUBAGENT_INSTRUCTIONS =
  "Offload multi-step implementation, refactoring, or iterative edit-test-fix loops to local subagents when available to collapse dozens of tool calls into 2-3 calls: inspect providers/profiles via subagent_status, then delegate with subagent_start, subagent_continue, subagent_wait, subagent_events, and subagent_stop instead of running repetitive edit/test cycles or agent CLIs directly.";

export function buildGemspaceInstructions(options?: {
  subagentEnabled?: boolean;
  toolProfile?: ToolProfile;
}): string {
  const core = options?.toolProfile === "compact"
    ? GEMSPACE_CORE_INSTRUCTIONS_COMPACT
    : GEMSPACE_CORE_INSTRUCTIONS_FULL;
  return options?.subagentEnabled
    ? `${core} ${GEMSPACE_SUBAGENT_INSTRUCTIONS}`
    : core;
}

export const GEMSPACE_SERVER_INSTRUCTIONS = buildGemspaceInstructions({ subagentEnabled: false });

export type McpServerRegistrar = (server: McpServer, context: McpRequestContext) => void;

export interface ClosableHttpServer {
  close(callback: (error?: Error) => void): void;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

export function configureHttpServer(httpServer: HttpServer): void {
  httpServer.keepAliveTimeout = GEMSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS;
  httpServer.headersTimeout = GEMSPACE_HTTP_HEADERS_TIMEOUT_MS;
}

export async function shutdownHttpServer(
  httpServer: ClosableHttpServer,
  closeApplication: () => Promise<void>,
): Promise<void> {
  const httpClosed = new Promise<void>((resolve, reject) => {
    httpServer.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });

  httpServer.closeIdleConnections?.();
  await closeApplication();
  httpServer.closeIdleConnections?.();
  httpServer.closeAllConnections?.();
  await httpClosed;
}

export class ToolActivityTracker {
  private readonly active = new Set<Promise<unknown>>();

  readonly track = <T>(operation: () => Promise<T>): Promise<T> => {
    const promise = operation();
    this.active.add(promise);
    const cleanup = () => {
      this.active.delete(promise);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  };

  async waitForIdle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled(Array.from(this.active));
    }
  }
}

export interface GemspaceMcpHandlerOptions {
  config: ServerConfig;
  registerTools?: McpServerRegistrar;
  instructions?: string;
}

export interface GemspaceMcpRuntime {
  nodeHandler: NodeMcpRequestHandler;
  close(): Promise<void>;
}

export function createGemspaceMcpHandler(options: GemspaceMcpHandlerOptions): GemspaceMcpRuntime {
  const { config, registerTools, instructions = GEMSPACE_SERVER_INSTRUCTIONS } = options;

  const logMcpError = (error: Error): void => {
    const cause = error.cause;
    logEvent(config.logging, "error", "mcp_handler_error", {
      error: error.message,
      errorName: error.name,
      ...(cause !== undefined
        ? {
            cause: cause instanceof Error
              ? { name: cause.name, message: cause.message }
              : String(cause),
          }
        : {}),
    });
  };

  const handler = createMcpHandler(
    (context) => {
      const server = new McpServer(
        {
          name: "gemspace",
          title: "GemSpace",
          version: GEMSPACE_VERSION,
          description:
            "Lightweight local coding MCP server optimized for Gemini with structured exploration, batch reads, and async process sessions.",
        },
        { instructions },
      );

      registerTools?.(server, context);
      return server;
    },
    {
      legacy: "stateless",
      maxRequestBodySize: config.maxBodyBytes,
      onerror: logMcpError,
    },
  );

  const nodeHandler = toNodeHandler(
    {
      fetch: async (request, requestOptions) =>
        stripHopByHopHeaders(await handler.fetch(request, requestOptions)),
    },
    {
      maxRequestBodySize: config.maxBodyBytes,
      onerror: logMcpError,
    },
  );

  return {
    nodeHandler,
    close: () => handler.close(),
  };
}

function stripHopByHopHeaders(response: globalThis.Response): globalThis.Response {
  const headers = new Headers(response.headers);
  headers.delete("connection");
  headers.delete("keep-alive");
  headers.delete("transfer-encoding");
  headers.delete("te");
  headers.delete("trailer");
  headers.delete("upgrade");
  headers.delete("proxy-authenticate");
  headers.delete("proxy-authorization");

  return new globalThis.Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
