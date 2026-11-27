import express from "express";
import type { NextFunction, Request, Response, Router } from "express";
import type { ServerConfig } from "../config.js";
import type {
  ActivityCategory,
  ActivityEventRecord,
  GemspaceDatabase,
  WorkspaceStatus,
} from "../db.js";
import type { ActivityLog } from "../runtime/activity-log.js";
import { AgentdClientError, type AgentdClient } from "../runtime/agentd-client.js";
import { discoverDevspaceTargets } from "../runtime/agentd-discovery.js";
import type { MaintenanceScheduler } from "../runtime/maintenance.js";
import type { ProcessSessionManager } from "../runtime/process-sessions.js";
import { DASHBOARD_CLIENT_ASSETS } from "./dashboard/index.js";
import { GEMSPACE_VERSION } from "./mcp.js";

export interface DashboardDeps {
  config: ServerConfig;
  db: GemspaceDatabase;
  processSessions: ProcessSessionManager;
  maintenance: MaintenanceScheduler;
  activityLog: ActivityLog;
  agentd?: AgentdClient;
}

export interface DashboardController {
  router: Router;
  close(): void;
}

const VALID_CATEGORIES = new Set<ActivityCategory>([
  "tool",
  "auth",
  "maintenance",
  "http",
  "system",
]);

const VALID_LEVELS = new Set(["error", "warn", "info", "debug"]);
const MAX_SSE_CLIENTS = 32;
const DASHBOARD_AGENTD_TIMEOUT_MS = 2_000;

const DASHBOARD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export function isDirectLoopbackRequest(req: Request): boolean {
  const remote = req.socket?.remoteAddress;
  const isLoopbackPeer =
    remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!isLoopbackPeer) return false;

  // Reject any request that appears to have traversed a reverse proxy or public tunnel.
  if (
    req.headers["x-forwarded-for"] !== undefined ||
    req.headers["forwarded"] !== undefined ||
    req.headers["cf-connecting-ip"] !== undefined ||
    req.headers["cf-ray"] !== undefined ||
    req.headers["x-real-ip"] !== undefined ||
    req.headers["via"] !== undefined
  ) {
    return false;
  }

  return true;
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;
  let hostname = trimmed;
  if (hostname.startsWith("[")) {
    const closeIdx = hostname.indexOf("]");
    if (closeIdx === -1) return false;
    hostname = hostname.slice(0, closeIdx + 1);
  } else {
    const colonIdx = hostname.indexOf(":");
    if (colonIdx !== -1) {
      hostname = hostname.slice(0, colonIdx);
    }
  }
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

export function createDashboardRouter(deps: DashboardDeps): DashboardController {
  const router = express.Router();
  const sseClients = new Set<{ res: Response; cleanup: () => void }>();
  let closed = false;

  // Enforce strict read-only + local loopback-only access across all /ui routes.
  router.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");

    if (!isDirectLoopbackRequest(req) || !isLoopbackHostHeader(req.headers.host)) {
      res.status(403).json({
        error: "forbidden",
        error_description: "GemSpace local dashboard is restricted to direct loopback access only.",
      });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      res.status(405).json({
        error: "method_not_allowed",
        error_description: "GemSpace dashboard is strictly read-only.",
      });
      return;
    }

    next();
  });

  router.get("/", (_req: Request, res: Response) => {
    res.setHeader("Content-Security-Policy", DASHBOARD_CSP);
    res.type("text/html; charset=utf-8").send(DASHBOARD_CLIENT_ASSETS.html);
  });

  router.get("/app.css", (_req: Request, res: Response) => {
    res.type("text/css; charset=utf-8").send(DASHBOARD_CLIENT_ASSETS.css);
  });

  router.get("/app.js", (_req: Request, res: Response) => {
    res.type("application/javascript; charset=utf-8").send(DASHBOARD_CLIENT_ASSETS.js);
  });

  router.get("/favicon.svg", (_req: Request, res: Response) => {
    res.type("image/svg+xml; charset=utf-8").send(DASHBOARD_CLIENT_ASSETS.faviconSvg);
  });

  router.get("/api/overview", async (_req: Request, res: Response) => {
    const stats = deps.db.getStats();
    const activeWorkspaces = deps.db.listWorkspaceSessions({ status: "active", limit: 100 });
    const processSessions = deps.processSessions.listSessions();
    const oauthClients = deps.db.listOAuthClients();
    const agentdStatus = await buildReadOnlyAgentdOverview(deps, activeWorkspaces);

    res.json({
      server: {
        name: "gemspace",
        version: GEMSPACE_VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        now: new Date().toISOString(),
        bind: `${deps.config.host}:${deps.config.port}`,
        publicBaseUrl: deps.config.publicBaseUrl,
        allowedRoots: deps.config.allowedRoots,
        stateDir: deps.config.stateDir,
        agentdEnabled: deps.config.agentd.enabled,
        toolProfile: deps.config.toolProfile,
        outputBudgetBytes: deps.config.outputBudgetBytes,
      },
      stats,
      maintenance: {
        lastSweep: deps.maintenance.getLastSweep() ?? null,
      },
      workspaces: activeWorkspaces,
      processSessions,
      oauth: {
        registered: stats.oauthClients,
        max: stats.maxRegisteredClients,
        activeAccessTokens: stats.activeAccessTokens,
        activeRefreshTokens: stats.activeRefreshTokens,
        clients: oauthClients,
      },
      agentd: agentdStatus,
    });
  });

  router.get("/api/history", (req: Request, res: Response) => {
    const rawCategory = singleQueryString(req.query.category);
    const category =
      rawCategory && VALID_CATEGORIES.has(rawCategory as ActivityCategory)
        ? (rawCategory as ActivityCategory)
        : undefined;

    const rawLevel = singleQueryString(req.query.level);
    const level = rawLevel && VALID_LEVELS.has(rawLevel) ? rawLevel : undefined;

    const workspaceId = singleQueryString(req.query.workspaceId) || undefined;
    const tool = singleQueryString(req.query.tool) || undefined;
    const search = singleQueryString(req.query.search) || undefined;

    const rawBeforeId = singleQueryString(req.query.beforeId);
    const parsedBeforeId = rawBeforeId ? Number.parseInt(rawBeforeId, 10) : undefined;
    const beforeId =
      parsedBeforeId !== undefined && Number.isInteger(parsedBeforeId) && parsedBeforeId > 0
        ? parsedBeforeId
        : undefined;

    const rawLimit = singleQueryString(req.query.limit);
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
    const limit = Number.isInteger(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 200)) : 50;

    const events = deps.db.listActivityEvents({
      category,
      level,
      workspaceId,
      tool,
      search,
      beforeId,
      limit,
    });

    const includeWorkspaces = singleQueryString(req.query.includeWorkspaces) === "1";
    const rawWsStatus = singleQueryString(req.query.workspaceStatus);
    const wsStatus: WorkspaceStatus | undefined =
      rawWsStatus === "active" || rawWsStatus === "closed" ? rawWsStatus : undefined;

    res.json({
      events,
      ...(includeWorkspaces
        ? {
            workspaces: deps.db.listWorkspaceSessions({ status: wsStatus, limit: 100 }),
          }
        : {}),
    });
  });

  router.get("/api/events", (req: Request, res: Response) => {
    if (closed) {
      res.status(503).end();
      return;
    }
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      res.status(503).json({
        error: "service_unavailable",
        error_description: "Maximum number of concurrent dashboard SSE streams reached.",
      });
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const writeEvent = (eventName: string, data: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const recent = deps.activityLog.getRecent(50);
    writeEvent("snapshot", { items: recent });

    const unsubscribe = deps.activityLog.subscribe((item: ActivityEventRecord) => {
      writeEvent("activity", item);
    });

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(": heartbeat\n\n");
    }, 20_000);
    heartbeat.unref?.();

    let cleaned = false;
    const entry = {
      res,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        unsubscribe();
        sseClients.delete(entry);
      },
    };

    sseClients.add(entry);
    req.on("close", entry.cleanup);
    res.on("close", entry.cleanup);
  });

  return {
    router,
    close(): void {
      if (closed) return;
      closed = true;
      for (const client of [...sseClients]) {
        client.cleanup();
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.end();
        }
      }
      sseClients.clear();
    },
  };
}

async function buildReadOnlyAgentdOverview(
  deps: DashboardDeps,
  activeWorkspaces: Array<{ id: string; canonicalRoot: string }>,
): Promise<{
  enabled: boolean;
  daemon: {
    state: "disabled" | "ready" | "stopping" | "idle" | "unavailable";
    protocolVersion?: number;
    pid?: number;
    activeTurns?: number;
    runtimeCount?: number;
    clientConnections?: number;
    error?: string;
  };
  subagentsEnabled?: boolean;
  providers: Array<{ id: string; driver: string; enabled: boolean; model?: string; effort?: string }>;
  profiles: Array<{
    name: string;
    description: string;
    provider: string;
    model?: string;
    effort?: string;
    source: "global" | "workspace";
  }>;
  agents: Array<{
    agentId: string;
    workspaceId?: string;
    workspaceRoot: string;
    status: string;
    provider: string;
    profile: string;
    driver: string;
    writeMode: string;
    branch?: string;
    updatedAt: string;
  }>;
}> {
  if (!deps.config.agentd.enabled || !deps.agentd) {
    return {
      enabled: false,
      daemon: { state: "disabled" },
      providers: [],
      profiles: [],
      agents: [],
    };
  }

  let daemon: {
    state: "ready" | "stopping" | "idle" | "unavailable";
    protocolVersion?: number;
    pid?: number;
    activeTurns?: number;
    runtimeCount?: number;
    clientConnections?: number;
    error?: string;
  };

  try {
    // daemonStatus() probes socket liveness without spawning agentd.
    const live = await deps.agentd.daemonStatus({ timeoutMs: DASHBOARD_AGENTD_TIMEOUT_MS });
    daemon = {
      state: live.state,
      protocolVersion: live.protocolVersion,
      pid: live.pid,
      activeTurns: live.activeTurns,
      runtimeCount: live.runtimeCount,
      clientConnections: live.clientConnections,
    };
  } catch (error) {
    if (error instanceof AgentdClientError && error.code === "DAEMON_UNAVAILABLE") {
      daemon = { state: "idle", error: error.message };
    } else {
      daemon = {
        state: "unavailable",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const discoveryRoot = activeWorkspaces[0]?.canonicalRoot ?? deps.config.allowedRoots[0] ?? process.cwd();
  const catalog = await discoverDevspaceTargets({
    configDir: deps.config.agentd.configDir,
    workspaceRoot: discoveryRoot,
  });

  const agents: Array<{
    agentId: string;
    workspaceId?: string;
    workspaceRoot: string;
    status: string;
    provider: string;
    profile: string;
    driver: string;
    writeMode: string;
    branch?: string;
    updatedAt: string;
  }> = [];

  // Only list subagents when daemon is already live; never cold-start agentd from the dashboard.
  if (daemon.state === "ready" && activeWorkspaces.length > 0) {
    const seen = new Set<string>();
    const targetWorkspaces = activeWorkspaces.slice(0, 10);
    const settled = await Promise.allSettled(
      targetWorkspaces.map((ws) =>
        deps.agentd!
          .list(
            { workspaceRoot: ws.canonicalRoot, workspaceId: ws.id },
            { timeoutMs: DASHBOARD_AGENTD_TIMEOUT_MS },
          )
          .then((records) => ({ ws, records })),
      ),
    );
    for (const outcome of settled) {
      if (outcome.status !== "fulfilled") continue;
      const { ws, records } = outcome.value;
      for (const record of records) {
        if (seen.has(record.id)) continue;
        seen.add(record.id);
        agents.push({
          agentId: record.id,
          workspaceId: record.workspaceId ?? ws.id,
          workspaceRoot: record.workspaceRoot,
          status: record.status,
          provider: record.providerInstanceId,
          profile: record.profileName,
          driver: record.driver,
          writeMode: record.writeMode,
          ...(record.branch ? { branch: record.branch } : {}),
          updatedAt: record.updatedAt,
        });
      }
    }
  }

  return {
    enabled: true,
    daemon,
    ...(catalog.subagentsEnabled !== undefined ? { subagentsEnabled: catalog.subagentsEnabled } : {}),
    providers: catalog.providers,
    profiles: catalog.profiles,
    agents,
  };
}

function singleQueryString(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && typeof value[0] === "string") return value[0].trim();
  return undefined;
}
