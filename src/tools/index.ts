import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ServerConfig } from "../config.js";
import type { McpServerRegistrar, ToolActivityTracker } from "../http/mcp.js";
import { logEvent } from "../logger.js";
import type { AgentdClient } from "../runtime/agentd-client.js";
import type { ProcessSessionManager } from "../runtime/process-sessions.js";
import type { WorkspaceRegistry } from "../workspace/registry.js";
import { applyOutputBudget, toolErrorResult, toolTextSuccess } from "./budget.js";
import { registerExecTools } from "./exec.js";
import { registerFsTools } from "./fs.js";
import { registerGitTools } from "./git.js";
import { registerSearchTools } from "./search.js";
import { registerSubagentTools } from "./subagent.js";

export interface CoreToolsContext {
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  processSessions: ProcessSessionManager;
  toolActivity: ToolActivityTracker;
  agentd?: AgentdClient;
}

export function createCoreToolsRegistrar(ctx: CoreToolsContext): McpServerRegistrar {
  return (server: McpServer) => {
    registerOpenWorkspaceTool(server, ctx);
    registerCloseWorkspaceTool(server, ctx);
    registerFsTools(server, {
      config: ctx.config,
      workspaces: ctx.workspaces,
      toolActivity: ctx.toolActivity,
      processSessions: ctx.processSessions,
    });
    registerSearchTools(server, ctx);
    if (ctx.config.toolProfile !== "compact") {
      registerGitTools(server, ctx);
    }
    registerExecTools(server, ctx);
    if (ctx.agentd) {
      registerSubagentTools(server, {
        config: ctx.config,
        workspaces: ctx.workspaces,
        agentd: ctx.agentd,
        toolActivity: ctx.toolActivity,
      });
    }
  };
}

function registerOpenWorkspaceTool(server: McpServer, ctx: CoreToolsContext): void {
  const { config, workspaces, toolActivity } = ctx;

  server.registerTool(
    "open_workspace",
    {
      title: "Open workspace",
      description:
        "Open a project directory or create an isolated Git worktree inside an allowed root, returning a reusable workspace_id, top-level directory listing, compact project/Git snapshot (<=1.5 KB), and project instruction files (AGENTS.md / CLAUDE.md). Call strictly once per project directory in a conversation and reuse workspace_id without re-opening; mode='worktree' creates a fresh managed Git worktree.",
      inputSchema: z.object({
        path: z
          .string()
          .min(1)
          .describe("Absolute path or leading-tilde path (e.g. ~/Work/project) inside an allowed root."),
        mode: z
          .enum(["checkout", "worktree"])
          .optional()
          .describe("Defaults to checkout. Pass 'worktree' to create an isolated managed Git worktree."),
        base_ref: z
          .string()
          .optional()
          .describe("Git ref to base a worktree on (only used with mode='worktree'; defaults to HEAD)."),
        branch: z
          .string()
          .min(1)
          .optional()
          .describe("Optional new Git branch name to create for the worktree (only used with mode='worktree'; omit for detached HEAD)."),
      }),
      outputSchema: z.object({
        workspace_id: z.string(),
        root: z.string(),
        mode: z.enum(["checkout", "worktree"]),
        reused: z.boolean(),
        source_root: z.string().optional(),
        worktree: z
          .object({
            path: z.string(),
            base_ref: z.string(),
            base_sha: z.string(),
            dirty_source: z.boolean(),
            detached: z.boolean(),
            branch: z.string().optional(),
            managed: z.boolean(),
          })
          .optional(),
        top_level_entries: z.array(
          z.object({
            name: z.string(),
            kind: z.enum(["dir", "file", "symlink", "other"]),
          }),
        ),
        agents_files: z.array(
          z.object({
            path: z.string(),
            content: z.string(),
          }),
        ),
        skipped_instruction_files: z.array(z.string()).optional(),
        available_agents_files: z.array(z.string()),
        snapshot: z
          .object({
            git: z
              .object({
                branch: z.string(),
                unborn: z.boolean().optional(),
                staged: z.number().int().nonnegative(),
                unstaged: z.number().int().nonnegative(),
                untracked: z.number().int().nonnegative(),
                recent_commits: z.array(z.string()),
              })
              .optional(),
            project: z
              .object({
                manifests: z.array(z.string()),
                package_manager: z.string().optional(),
                scripts: z.array(z.string()).optional(),
                details: z.array(z.string()).optional(),
              })
              .optional(),
            summary: z.string(),
            bytes: z.number().int().nonnegative(),
          })
          .optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path, mode, base_ref, branch }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const opened = await workspaces.openWorkspace({
            path,
            mode,
            baseRef: base_ref,
            branch,
          });

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "open_workspace",
              workspaceId: opened.workspace.id,
              root: opened.workspace.root,
              mode: opened.workspace.mode,
              reused: opened.reused,
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          const entriesSummary = opened.topLevelEntries
            .map((e) => (e.kind === "dir" ? `${e.name}/` : e.name))
            .join(", ");

          const wt = opened.workspace.worktree;
          const lines: string[] = [
            opened.reused
              ? `Reused open workspace ${opened.workspace.id}.`
              : opened.workspace.mode === "worktree"
                ? `Opened isolated worktree workspace ${opened.workspace.id}.`
                : `Opened workspace ${opened.workspace.id}.`,
            `Root: ${opened.workspace.root}`,
            `Mode: ${opened.workspace.mode}`,
            ...(opened.workspace.sourceRoot ? [`Source root: ${opened.workspace.sourceRoot}`] : []),
            ...(wt
              ? [
                  `Worktree base: ${wt.baseRef} (${wt.baseSha.slice(0, 12)})${wt.branch ? `, branch: ${wt.branch}` : " (detached)"}${wt.dirtySource ? " [source had uncommitted changes]" : ""}`,
                ]
              : []),
            entriesSummary ? `Top-level entries: ${entriesSummary}` : "Top-level entries: (empty)",
          ];

          if (opened.snapshot) {
            lines.push(`Snapshot:\n${opened.snapshot.summary}`);
          }

          const boundedAgentsFiles: Array<{ path: string; content: string }> = [];
          if (opened.agentsFiles.length > 0) {
            let remainingAgentsBudget = Math.max(4_096, config.outputBudgetBytes - 2_048);
            for (const file of opened.agentsFiles) {
              if (remainingAgentsBudget <= 256) break;
              const bounded = applyOutputBudget(file.content, remainingAgentsBudget);
              boundedAgentsFiles.push({ path: file.path, content: bounded.text });
              remainingAgentsBudget -= Buffer.byteLength(bounded.text, "utf8");
            }
          }

          if (boundedAgentsFiles.length > 0) {
            lines.push(
              `Loaded project instructions: ${boundedAgentsFiles.map((f) => f.path).join(", ")}`,
            );
            for (const file of boundedAgentsFiles) {
              lines.push(`\n--- ${file.path} ---\n${file.content}`);
            }
          }

          if (opened.skippedInstructionSymlinks.length > 0) {
            lines.push(
              `Skipped instruction files (symbolic links are not loaded for safety): ${opened.skippedInstructionSymlinks.join(", ")}`,
            );
          }

          if (opened.availableAgentsFiles.length > 0) {
            lines.push(
              `Available nested instructions: ${opened.availableAgentsFiles.join(", ")}`,
            );
          }

          return toolTextSuccess(
            lines.join("\n"),
            {
              workspace_id: opened.workspace.id,
              root: opened.workspace.root,
              mode: opened.workspace.mode,
              reused: opened.reused,
              ...(opened.workspace.sourceRoot ? { source_root: opened.workspace.sourceRoot } : {}),
              ...(wt
                ? {
                    worktree: {
                      path: wt.path,
                      base_ref: wt.baseRef,
                      base_sha: wt.baseSha,
                      dirty_source: wt.dirtySource,
                      detached: wt.detached,
                      ...(wt.branch ? { branch: wt.branch } : {}),
                      managed: wt.managed,
                    },
                  }
                : {}),
              top_level_entries: opened.topLevelEntries,
              agents_files: boundedAgentsFiles,
              ...(opened.skippedInstructionSymlinks.length > 0
                ? { skipped_instruction_files: opened.skippedInstructionSymlinks }
                : {}),
              available_agents_files: opened.availableAgentsFiles,
              ...(opened.snapshot ? { snapshot: opened.snapshot } : {}),
            },
            config.outputBudgetBytes,
          );
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "open_workspace",
              path,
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

function registerCloseWorkspaceTool(server: McpServer, ctx: CoreToolsContext): void {
  const { config, workspaces, processSessions, agentd, toolActivity } = ctx;

  server.registerTool(
    "close_workspace",
    {
      title: "Close workspace",
      description:
        "Close an active workspace session and optionally remove its managed Git worktree. Refuses to close if background exec sessions or running subagents are still active unless force=true (which terminates them first).",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        remove_worktree: z
          .boolean()
          .optional()
          .describe("When closing a mode='worktree' session, remove the managed Git worktree directory (default true). Ignored for checkout sessions."),
        force: z
          .boolean()
          .optional()
          .describe("Terminate running background processes and active subagents in this workspace, and force-remove dirty worktrees (default false)."),
      }),
      outputSchema: z.object({
        workspace_id: z.string(),
        root: z.string(),
        mode: z.enum(["checkout", "worktree"]),
        worktree_removed: z.boolean(),
        terminated_sessions: z.array(z.number().int().positive()),
        stopped_subagents: z.array(z.string()).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, remove_worktree, force }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const runningIds = processSessions.listRunningSessionIds(workspace.id);
          const forceClose = force ?? false;

          // Best-effort read-only check for active subagents without cold-starting agentd.
          const activeSubagentIds: string[] = [];
          if (agentd) {
            try {
              const status = await agentd.daemonStatus({ timeoutMs: 1_500 });
              if (status.state === "ready") {
                const records = await agentd.list(
                  { workspaceRoot: workspace.canonicalRoot, workspaceId: workspace.id },
                  { timeoutMs: 2_000 },
                );
                for (const rec of records) {
                  if (rec.status === "starting" || rec.status === "running") {
                    activeSubagentIds.push(rec.id);
                  }
                }
              }
            } catch {
              // Daemon is idle or unreachable; no live subagents to guard.
            }
          }

          if (runningIds.length > 0 && !forceClose) {
            throw new Error(
              `Workspace ${workspace.id} has ${runningIds.length} running process session(s) (${runningIds.join(", ")}). Kill them with exec_kill first or pass force=true.`,
            );
          }

          if (activeSubagentIds.length > 0 && !forceClose) {
            throw new Error(
              `Workspace ${workspace.id} has ${activeSubagentIds.length} running subagent(s) (${activeSubagentIds.join(", ")}). Stop them with subagent_stop first or pass force=true.`,
            );
          }

          let terminatedIds: number[] = [];
          if (runningIds.length > 0 && forceClose) {
            const term = await processSessions.terminateWorkspaceSessions(workspace.id, "SIGTERM");
            terminatedIds = term.terminatedIds;
          }

          const stoppedSubagents: string[] = [];
          if (activeSubagentIds.length > 0 && forceClose && agentd) {
            const scope = { workspaceRoot: workspace.canonicalRoot, workspaceId: workspace.id };
            await Promise.all(
              activeSubagentIds.map(async (agentId) => {
                await agentd.stop(agentId, scope);
                stoppedSubagents.push(agentId);
              }),
            );
            stoppedSubagents.sort();
          }

          const shouldRemoveWorktree = workspace.mode === "worktree" && (remove_worktree ?? true);
          await workspaces.closeWorkspace(workspace.id, {
            removeWorktree: remove_worktree ?? true,
            force: forceClose,
          });
          processSessions.clearWorkspaceCompletedSessions(workspace.id);

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "close_workspace",
              workspaceId: workspace.id,
              mode: workspace.mode,
              worktreeRemoved: shouldRemoveWorktree,
              terminatedSessions: terminatedIds.length,
              ...(stoppedSubagents.length > 0 ? { stoppedSubagents: stoppedSubagents.length } : {}),
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          const lines = [
            `Closed ${workspace.mode} workspace ${workspace.id} (${workspace.root}).`,
            ...(shouldRemoveWorktree ? ["Removed managed Git worktree."] : []),
            ...(terminatedIds.length > 0
              ? [`Terminated running process session(s): ${terminatedIds.join(", ")}.`]
              : []),
            ...(stoppedSubagents.length > 0
              ? [`Stopped running subagent(s): ${stoppedSubagents.join(", ")}.`]
              : []),
          ];

          return toolTextSuccess(
            lines.join("\n"),
            {
              workspace_id: workspace.id,
              root: workspace.root,
              mode: workspace.mode,
              worktree_removed: shouldRemoveWorktree,
              terminated_sessions: terminatedIds,
              ...(stoppedSubagents.length > 0 ? { stopped_subagents: stoppedSubagents } : {}),
            },
            config.outputBudgetBytes,
          );
        } catch (error) {
          if (config.logging.toolCalls) {
            logEvent(config.logging, "warn", "tool_call", {
              tool: "close_workspace",
              workspaceId: workspace_id,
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
