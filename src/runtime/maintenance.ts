import type { ServerConfig } from "../config.js";
import type { GemspaceDatabase, WorkspaceSessionRecord } from "../db.js";
import { logEvent } from "../logger.js";
import type { WorkspaceRegistry } from "../workspace/registry.js";
import type { AgentdClient } from "./agentd-client.js";
import type { ProcessSessionManager } from "./process-sessions.js";

export interface MaintenanceDeps {
  config: ServerConfig;
  db: GemspaceDatabase;
  workspaces: WorkspaceRegistry;
  processSessions?: Pick<ProcessSessionManager, "hasRunningSessions">;
  agentd?: Pick<AgentdClient, "daemonStatus" | "list">;
}

export interface MaintenanceSweepOptions {
  includeTokens?: boolean;
  includeWorktrees?: boolean;
  includeStaleWorktrees?: boolean;
  staleWorktreeTtlHours?: number;
  /** Overrides maintenance.dirtyStalePolicy for this sweep ("skip" keeps dirty stale worktrees). */
  dirtyStalePolicy?: "skip" | "force";
  dryRun?: boolean;
  nowMs?: number;
}

export interface MaintenanceSweepResult {
  dryRun: boolean;
  accessTokensRemoved: number;
  refreshTokensRemoved: number;
  staleWorktreesClosed: string[];
  skippedBusyWorktrees: string[];
  skippedDirtyWorktrees: string[];
  orphanedWorktreesPruned: string[];
  skippedForeignWorktrees: string[];
  activityEventsRemoved: number;
  errors: string[];
  durationMs: number;
}

export interface MaintenanceSweepSummary {
  completedAt: string;
  dryRun: boolean;
  accessTokensRemoved: number;
  refreshTokensRemoved: number;
  staleWorktreesClosed: number;
  skippedBusyWorktrees: number;
  skippedDirtyWorktrees: number;
  orphanedWorktreesPruned: number;
  skippedForeignWorktrees: number;
  activityEventsRemoved: number;
  errorCount: number;
  durationMs: number;
}

export async function runMaintenanceSweep(
  deps: MaintenanceDeps,
  options: MaintenanceSweepOptions = {},
): Promise<MaintenanceSweepResult> {
  const startedAt = performance.now();
  const dryRun = options.dryRun ?? false;
  const includeTokens = options.includeTokens ?? true;
  const includeWorktrees = options.includeWorktrees ?? true;
  const includeStaleWorktrees = options.includeStaleWorktrees ?? true;
  const nowMs = options.nowMs ?? Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const staleHours = options.staleWorktreeTtlHours ?? deps.config.maintenance.staleWorktreeTtlHours;

  let accessTokensRemoved = 0;
  let refreshTokensRemoved = 0;
  let staleWorktreesClosed: string[] = [];
  let skippedBusyWorktrees: string[] = [];
  let skippedDirtyWorktrees: string[] = [];
  let orphanedWorktreesPruned: string[] = [];
  let skippedForeignWorktrees: string[] = [];
  let activityEventsRemoved = 0;
  const errors: string[] = [];

  if (includeTokens) {
    try {
      const tokenRes = dryRun
        ? deps.db.countExpiredTokens(nowSeconds)
        : deps.db.pruneExpiredTokens(nowSeconds, true);
      accessTokensRemoved = tokenRes.accessTokensRemoved;
      refreshTokensRemoved = tokenRes.refreshTokensRemoved;
    } catch (error) {
      errors.push(
        `Expired token cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (includeWorktrees) {
    if (includeStaleWorktrees && staleHours > 0) {
      try {
        let agentdReady = false;
        if (deps.agentd) {
          try {
            const status = await deps.agentd.daemonStatus({ timeoutMs: 1_500 });
            agentdReady = status.state === "ready";
          } catch {
            agentdReady = false;
          }
        }

        const isBusy =
          deps.processSessions || agentdReady
            ? async (workspaceId: string, session: WorkspaceSessionRecord): Promise<boolean> => {
                if (deps.processSessions?.hasRunningSessions(workspaceId)) {
                  return true;
                }
                if (agentdReady && deps.agentd) {
                  try {
                    const records = await deps.agentd.list(
                      { workspaceRoot: session.canonicalRoot, workspaceId },
                      { timeoutMs: 2_000 },
                    );
                    if (records.some((r) => r.status === "starting" || r.status === "running")) {
                      return true;
                    }
                  } catch {
                    // Best-effort check; fail open only if daemon stops responding.
                  }
                }
                return false;
              }
            : undefined;

        const staleRes = await deps.workspaces.pruneStaleWorktrees({
          maxIdleMs: staleHours * 60 * 60 * 1000,
          dirtyPolicy: options.dirtyStalePolicy ?? deps.config.maintenance.dirtyStalePolicy,
          dryRun,
          nowMs,
          ...(isBusy ? { isBusy } : {}),
        });
        staleWorktreesClosed = staleRes.closed;
        skippedBusyWorktrees = staleRes.skippedBusy;
        skippedDirtyWorktrees = staleRes.skippedDirty;
        errors.push(...staleRes.errors);
      } catch (error) {
        errors.push(
          `Stale worktree cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    try {
      const pruneRes = await deps.workspaces.pruneOrphanedWorktrees({ dryRun });
      orphanedWorktreesPruned = pruneRes.pruned;
      skippedForeignWorktrees = pruneRes.skippedForeign;
    } catch (error) {
      errors.push(
        `Orphaned worktree cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  try {
    const olderThanIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    activityEventsRemoved = dryRun
      ? deps.db.countPrunableActivityEvents({ maxRows: 5_000, olderThanIso })
      : deps.db.pruneActivityEvents({ maxRows: 5_000, olderThanIso });
  } catch (error) {
    errors.push(
      `Activity history cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const durationMs = Math.round(performance.now() - startedAt);
  const totalCleaned =
    accessTokensRemoved +
    refreshTokensRemoved +
    staleWorktreesClosed.length +
    orphanedWorktreesPruned.length +
    activityEventsRemoved;

  const logLevel = errors.length > 0 ? "warn" : totalCleaned > 0 ? "info" : "debug";
  logEvent(deps.config.logging, logLevel, "maintenance_sweep", {
    dryRun,
    accessTokensRemoved,
    refreshTokensRemoved,
    staleWorktreesClosed: staleWorktreesClosed.length,
    skippedBusyWorktrees: skippedBusyWorktrees.length,
    skippedDirtyWorktrees: skippedDirtyWorktrees.length,
    orphanedWorktreesPruned: orphanedWorktreesPruned.length,
    skippedForeignWorktrees: skippedForeignWorktrees.length,
    activityEventsRemoved,
    errorCount: errors.length,
    durationMs,
  });

  return {
    dryRun,
    accessTokensRemoved,
    refreshTokensRemoved,
    staleWorktreesClosed,
    skippedBusyWorktrees,
    skippedDirtyWorktrees,
    orphanedWorktreesPruned,
    skippedForeignWorktrees,
    activityEventsRemoved,
    errors,
    durationMs,
  };
}

export class MaintenanceScheduler {
  private intervalTimer?: NodeJS.Timeout;
  private startupTimer?: NodeJS.Timeout;
  private inFlight?: { options: MaintenanceSweepOptions; promise: Promise<MaintenanceSweepResult> };
  private lastSweep?: MaintenanceSweepSummary;
  private stopped = false;

  constructor(private readonly deps: MaintenanceDeps) {}

  getLastSweep(): MaintenanceSweepSummary | undefined {
    return this.lastSweep ? { ...this.lastSweep } : undefined;
  }

  start(): void {
    const { enabled, cleanupIntervalSeconds, pruneOnStartup } = this.deps.config.maintenance;
    if (!enabled || this.stopped || this.intervalTimer) return;

    const intervalMs = cleanupIntervalSeconds * 1000;
    this.intervalTimer = setInterval(() => {
      void this.runNow().catch(() => undefined);
    }, intervalMs);
    this.intervalTimer.unref();

    if (pruneOnStartup) {
      // Run initial sweep shortly after startup without blocking server boot.
      this.startupTimer = setTimeout(() => {
        this.startupTimer = undefined;
        if (!this.stopped) {
          void this.runNow().catch(() => undefined);
        }
      }, 2_000);
      this.startupTimer.unref();
    }
  }

  runNow(options: MaintenanceSweepOptions = {}): Promise<MaintenanceSweepResult> {
    const inFlight = this.inFlight;
    if (!inFlight) {
      const sweep = this.executeSweep(options);
      this.inFlight = { options, promise: sweep };
      return sweep;
    }
    // Identical options (e.g. two default timer sweeps) deduplicate onto the
    // in-flight sweep; different options (a dashboard dry-run during a real
    // sweep) must never silently receive the wrong options' result, so chain
    // after the in-flight sweep instead of running concurrently.
    if (sameSweepOptions(inFlight.options, options)) {
      return inFlight.promise;
    }
    return inFlight.promise.catch(() => undefined).then(() => this.runNow(options));
  }

  private executeSweep(options: MaintenanceSweepOptions): Promise<MaintenanceSweepResult> {
    const sweep = runMaintenanceSweep(this.deps, options)
      .then((result) => {
        this.lastSweep = {
          completedAt: new Date().toISOString(),
          dryRun: result.dryRun,
          accessTokensRemoved: result.accessTokensRemoved,
          refreshTokensRemoved: result.refreshTokensRemoved,
          staleWorktreesClosed: result.staleWorktreesClosed.length,
          skippedBusyWorktrees: result.skippedBusyWorktrees.length,
          skippedDirtyWorktrees: result.skippedDirtyWorktrees.length,
          orphanedWorktreesPruned: result.orphanedWorktreesPruned.length,
          skippedForeignWorktrees: result.skippedForeignWorktrees.length,
          activityEventsRemoved: result.activityEventsRemoved,
          errorCount: result.errors.length,
          durationMs: result.durationMs,
        };
        return result;
      })
      .finally(() => {
        if (this.inFlight?.promise === sweep) {
          this.inFlight = undefined;
        }
      });
    return sweep;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
    if (this.inFlight) {
      await this.inFlight.promise.catch(() => undefined);
    }
  }
}

function sameSweepOptions(a: MaintenanceSweepOptions, b: MaintenanceSweepOptions): boolean {
  const keys: Array<keyof MaintenanceSweepOptions> = [
    "includeTokens",
    "includeWorktrees",
    "includeStaleWorktrees",
    "staleWorktreeTtlHours",
    "dirtyStalePolicy",
    "dryRun",
    "nowMs",
  ];
  return keys.every((key) => a[key] === b[key]);
}
