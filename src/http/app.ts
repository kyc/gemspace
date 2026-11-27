import { randomUUID } from "node:crypto";
import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import { validateHostHeader } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../config.js";
import { GemspaceDatabase } from "../db.js";
import { logEvent, requestIp, requestPath, runWithRequestContext } from "../logger.js";
import { ActivityLog } from "../runtime/activity-log.js";
import { AgentdClient } from "../runtime/agentd-client.js";
import { MaintenanceScheduler } from "../runtime/maintenance.js";
import { ProcessSessionManager } from "../runtime/process-sessions.js";
import { createCoreToolsRegistrar } from "../tools/index.js";
import { WorkspaceRegistry } from "../workspace/registry.js";
import { createDashboardRouter, isDirectLoopbackRequest } from "./dashboard.js";
import {
  buildGemspaceInstructions,
  createGemspaceMcpHandler,
  GEMSPACE_VERSION,
  ToolActivityTracker,
  type McpServerRegistrar,
} from "./mcp.js";
import { createGemspaceOAuth, type GemspaceOAuth } from "./oauth.js";

export interface CreateAppOptions {
  config: ServerConfig;
  db?: GemspaceDatabase;
  workspaces?: WorkspaceRegistry;
  processSessions?: ProcessSessionManager;
  agentd?: AgentdClient;
  registerTools?: McpServerRegistrar;
  instructions?: string;
  onClose?: () => Promise<void> | void;
}

export interface GemspaceApp {
  app: Express;
  config: ServerConfig;
  db: GemspaceDatabase;
  oauth: GemspaceOAuth;
  workspaces: WorkspaceRegistry;
  processSessions: ProcessSessionManager;
  agentd?: AgentdClient;
  maintenance: MaintenanceScheduler;
  activityLog: ActivityLog;
  toolActivity: ToolActivityTracker;
  close(): Promise<void>;
}

export function createApp(options: CreateAppOptions): GemspaceApp {
  const { config, instructions, onClose } = options;
  const ownsDb = options.db === undefined;
  const db = options.db ?? new GemspaceDatabase(
    config.stateDir,
    config.oauth.refreshTokenGraceSeconds,
    config.oauth.maxRegisteredClients,
  );

  const oauth = createGemspaceOAuth(config, db);
  const activityLog = new ActivityLog({ loggingConfig: config.logging, db });
  const toolActivity = new ToolActivityTracker();
  const workspaces = options.workspaces ?? new WorkspaceRegistry(config, db);
  const ownsProcessSessions = options.processSessions === undefined;
  const processSessions = options.processSessions ?? new ProcessSessionManager();
  const agentd = options.agentd ?? (config.agentd.enabled
    ? new AgentdClient({
        stateDir: config.agentd.stateDir,
        configDir: config.agentd.configDir,
        command: config.agentd.command,
        idleTimeoutMs: config.agentd.idleTimeoutMs,
        startupTimeoutMs: config.agentd.startupTimeoutMs,
        requestTimeoutMs: config.agentd.requestTimeoutMs,
      })
    : undefined);

  const maintenance = new MaintenanceScheduler({ config, db, workspaces, processSessions, agentd });
  maintenance.start();

  const dashboard = createDashboardRouter({
    config,
    db,
    processSessions,
    maintenance,
    activityLog,
    agentd,
  });

  const registerTools = options.registerTools ?? createCoreToolsRegistrar({
    config,
    workspaces,
    processSessions,
    toolActivity,
    agentd,
  });

  const mcp = createGemspaceMcpHandler({
    config,
    registerTools,
    instructions: instructions ?? buildGemspaceInstructions({
      subagentEnabled: Boolean(agentd),
      toolProfile: config.toolProfile,
    }),
  });

  const app = express();
  app.disable("x-powered-by");

  if (config.trustProxy !== false) {
    app.set("trust proxy", config.trustProxy);
  }

  // DNS rebinding & Host allowlist validation (supports bracketed IPv6 like "[::1]").
  if (!config.allowedHosts.includes("*")) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const check = validateHostHeader(req.headers.host, config.allowedHosts);
      if (check.ok) {
        next();
        return;
      }
      logEvent(config.logging, "warn", "host_header_rejected", {
        ip: requestIp(req, config.trustProxy),
        host: req.headers.host,
        path: requestPath(req),
      });
      sendJsonRpcError(res, 403, -32000, check.message);
    });
  }

  // Structured HTTP request logging with requestId propagation and body/handler timing split.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    const path = requestPath(req);
    let finished = false;
    let resBytes = 0;
    res.locals.requestId = requestId;

    if (config.logging.requests) {
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      res.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
        resBytes += chunkByteLength(chunk, encoding);
        return (origWrite as (...args: unknown[]) => boolean)(chunk, encoding, cb);
      }) as typeof res.write;
      res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
        if (chunk !== undefined && typeof chunk !== "function") {
          resBytes += chunkByteLength(chunk, encoding);
        }
        return (origEnd as (...args: unknown[]) => Response)(chunk, encoding, cb);
      }) as typeof res.end;

      logEvent(config.logging, "debug", "http_request_start", {
        requestId,
        method: req.method,
        path,
        ip: requestIp(req, config.trustProxy),
        host: req.header("host"),
        userAgent: req.header("user-agent"),
      });

      res.on("finish", () => {
        finished = true;
        const finishedAt = performance.now();
        const rpc = rpcLogFields(path, req.body);
        const handlerStartedAt =
          typeof res.locals.mcpHandlerStartedAt === "number"
            ? res.locals.mcpHandlerStartedAt
            : undefined;
        const isRoutineProbe =
          (path === "/healthz" && res.statusCode === 200) ||
          (path === "/mcp" && req.method === "GET" && res.statusCode === 405) ||
          (path === "/mcp" && rpc.rpcMethod === "notifications/initialized" && res.statusCode === 202);

        logEvent(config.logging, isRoutineProbe ? "debug" : "info", "http_request", {
          requestId,
          method: req.method,
          path,
          status: res.statusCode,
          durationMs: Math.round(finishedAt - startedAt),
          ...(handlerStartedAt !== undefined
            ? {
                bodyMs: Math.round(handlerStartedAt - startedAt),
                handlerMs: Math.round(finishedAt - handlerStartedAt),
              }
            : {}),
          resBytes,
          ip: requestIp(req, config.trustProxy),
          ...rpc,
        });
      });

      res.on("close", () => {
        if (finished) return;
        logEvent(config.logging, "warn", "http_request_aborted", {
          requestId,
          method: req.method,
          path,
          headersSent: res.headersSent,
          ...(res.headersSent ? { status: res.statusCode } : {}),
          durationMs: Math.round(performance.now() - startedAt),
          ip: requestIp(req, config.trustProxy),
        });
      });
    }

    runWithRequestContext(requestId, () => next());
  });

  // OAuth 2.1 discovery, DCR, authorization, token & revocation routes.
  app.use(oauth.router);

  // Local loopback-only read-only observation console.
  app.use("/ui", dashboard.router);

  app.get("/favicon.ico", (_req: Request, res: Response) => {
    res.status(204).end();
  });

  app.get("/healthz", (req: Request, res: Response) => {
    const wantsDetails = req.query.details === "1" || req.query.details === "true";
    if (wantsDetails && isDirectLoopbackRequest(req)) {
      const stats = db.getStats();
      res.json({
        ok: true,
        name: "gemspace",
        version: GEMSPACE_VERSION,
        diagnostics: {
          uptimeSeconds: Math.floor(process.uptime()),
          activeWorkspaces: stats.activeWorkspaces,
          activeWorktrees: stats.activeWorktrees,
          activeProcesses: processSessions.activeSessionCount(),
          oauthClients: {
            registered: stats.oauthClients,
            max: stats.maxRegisteredClients,
          },
          activeTokens: {
            access: stats.activeAccessTokens,
            refresh: stats.activeRefreshTokens,
          },
          lastMaintenanceSweep: maintenance.getLastSweep() ?? null,
        },
      });
      return;
    }

    res.json({ ok: true, name: "gemspace", version: GEMSPACE_VERSION });
  });

  // MCP Streamable HTTP endpoint: explicit body limit + standard bearer auth middleware chain.
  const mcpJsonParser = express.json({ limit: config.maxBodyBytes });

  app.all(
    "/mcp",
    oauth.requireBearerAuth,
    mcpJsonParser,
    async (req: Request, res: Response) => {
      const requestId = typeof res.locals.requestId === "string" ? res.locals.requestId : undefined;
      logEvent(config.logging, "debug", "mcp_request", {
        requestId,
        method: req.method,
        clientId: req.auth?.clientId,
        protocolVersion: req.header("mcp-protocol-version"),
        ...rpcLogFields("/mcp", req.body),
      });

      try {
        res.locals.mcpHandlerStartedAt = performance.now();
        await mcp.nodeHandler(req, res, req.body);
      } catch (error) {
        logEvent(config.logging, "error", "mcp_request_error", {
          requestId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (!res.headersSent) {
          sendJsonRpcError(res, 500, -32603, "Internal server error", extractRpcId(req.body));
        }
      }
    },
  );

  // 4-argument Express error fallback: guarantees JSON-RPC 2.0 responses on /mcp (never HTML).
  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const path = requestPath(req);
    const httpError = asExpressHttpError(error);
    const isMcp = path === "/mcp";

    if (httpError?.type === "entity.too.large" || httpError?.status === 413) {
      const message = `Request payload exceeds the ${config.maxBodyBytes} byte limit.`;
      if (isMcp) {
        sendJsonRpcError(res, 413, -32600, message);
      } else {
        res.status(413).json({ error: "payload_too_large", error_description: message });
      }
      return;
    }

    if (
      httpError?.type === "entity.parse.failed" ||
      (error instanceof SyntaxError && httpError?.status === 400)
    ) {
      const message = "Request body is not valid JSON.";
      if (isMcp) {
        sendJsonRpcError(res, 400, -32700, message);
      } else {
        res.status(400).json({ error: "invalid_request", error_description: message });
      }
      return;
    }

    logEvent(config.logging, "error", "http_unhandled_error", {
      requestId: res.locals.requestId,
      path,
      error: error instanceof Error ? error.message : String(error),
    });

    if (isMcp) {
      sendJsonRpcError(res, 500, -32603, "Internal server error");
    } else {
      res.status(500).json({ error: "server_error", error_description: "Internal server error." });
    }
  });

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      try {
        await mcp.close();
      } catch (error) {
        logEvent(config.logging, "warn", "mcp_handler_close_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await toolActivity.waitForIdle();
      dashboard.close();
      await maintenance.stop();
      if (ownsProcessSessions) await processSessions.shutdown();
      activityLog.close();
      await onClose?.();
      if (ownsDb) db.close();
    })();
    return closePromise;
  };

  return {
    app,
    config,
    db,
    oauth,
    workspaces,
    processSessions,
    agentd,
    maintenance,
    activityLog,
    toolActivity,
    close,
  };
}

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id,
  });
}

function extractRpcId(body: unknown): string | number | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const id = (body as Record<string, unknown>).id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

function rpcLogFields(path: string, body: unknown): Record<string, unknown> {
  if (path !== "/mcp" || !body || typeof body !== "object" || Array.isArray(body)) return {};
  const record = body as Record<string, unknown>;
  const rpcMethod = typeof record.method === "string" ? record.method : undefined;
  let toolName: string | undefined;
  if (
    rpcMethod === "tools/call" &&
    record.params &&
    typeof record.params === "object" &&
    !Array.isArray(record.params)
  ) {
    const rawName = (record.params as Record<string, unknown>).name;
    if (typeof rawName === "string" && rawName.length > 0) {
      toolName = rawName;
    }
  }
  return {
    ...(record.id !== undefined ? { rpcId: record.id } : {}),
    ...(rpcMethod ? { rpcMethod } : {}),
    ...(toolName ? { toolName } : {}),
  };
}

function chunkByteLength(chunk: unknown, encoding?: unknown): number {
  if (Buffer.isBuffer(chunk)) return chunk.length;
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  if (typeof chunk === "string") {
    const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8";
    return Buffer.byteLength(chunk, enc);
  }
  return 0;
}

interface ExpressHttpError {
  status?: number;
  type?: string;
}

function asExpressHttpError(error: unknown): ExpressHttpError | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  return {
    status: typeof record.status === "number" ? record.status : undefined,
    type: typeof record.type === "string" ? record.type : undefined,
  };
}
