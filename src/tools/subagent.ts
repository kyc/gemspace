import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ServerConfig } from "../config.js";
import type { ToolActivityTracker } from "../http/mcp.js";
import { logEvent } from "../logger.js";
import {
  AgentdClientError,
  type AgentdClient,
  type AgentRecord,
  type AgentTurnEvent,
  type AgentWaitResult,
} from "../runtime/agentd-client.js";
import { discoverDevspaceTargets } from "../runtime/agentd-discovery.js";
import type { WorkspaceRegistry } from "../workspace/registry.js";
import { applyOutputBudget, toolErrorResult, toolTextSuccess } from "./budget.js";

export const MAX_SUBAGENT_WAIT_MS = 20_000;
export const DEFAULT_SUBAGENT_WAIT_MS = 15_000;
const DEFAULT_CONTROL_LIMIT = 50;
const MAX_RESPONSE_PREVIEW_BYTES = 16 * 1024;

export interface SubagentToolDeps {
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  agentd: AgentdClient;
  toolActivity: ToolActivityTracker;
}

const agentSummarySchema = z.object({
  agent_id: z.string(),
  status: z.enum(["starting", "running", "idle", "error", "stopped"]),
  provider: z.string(),
  profile: z.string(),
  driver: z.string(),
  write_mode: z.enum(["read_only", "allowed", "full_access"]),
  workspace_root: z.string(),
  worktree_path: z.string().optional(),
  branch: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  latest_turn_id: z.string().optional(),
  latest_response: z.string().optional(),
  error: z.string().optional(),
  error_code: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

const failureOutputSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  detail: z.string().optional(),
});

const waitEntryOutputSchema = z.object({
  agent_id: z.string(),
  status: z.enum(["running", "completed", "failed", "stopped"]),
  wait: z.literal("timeout").optional(),
  response: z.string().optional(),
  error: failureOutputSchema.optional(),
  turn_id: z.string().optional(),
  worktree: z.string().optional(),
  branch: z.string().optional(),
  latest_seq: z.number().int().nonnegative().optional(),
});

const turnEventOutputSchema = z.object({
  type: z.enum(["turn_started", "message", "tool_started", "tool_completed", "turn_completed"]),
  turn_id: z.string(),
  seq: z.number().int().nonnegative(),
  at: z.string(),
  text: z.string().optional(),
  tool: z.string().optional(),
  summary: z.string().optional(),
  status: z.enum(["completed", "failed", "stopped"]).optional(),
  error_code: z.string().optional(),
  dropped_events: z.number().int().nonnegative().optional(),
});

export function registerSubagentTools(server: McpServer, deps: SubagentToolDeps): void {
  const { config, workspaces, agentd, toolActivity } = deps;

  // --- subagent_start ---
  server.registerTool(
    "subagent_start",
    {
      title: "Start a local subagent",
      description:
        `Start a new local subagent via devspace-agentd Protocol v9, auto-prewarming agentd if idle and defaulting to configured agentd.defaultWriteMode (currently '${config.agentd.defaultWriteMode}'). Specify write_mode='read_only' for read-only analysis tasks.`,
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        target: z
          .string()
          .min(1)
          .describe("Provider ID (e.g. codex, claude, gemini) or profile name."),
        prompt: z.string().min(1).describe("Task prompt to send to the subagent."),
        worktree: z
          .boolean()
          .optional()
          .describe("Run the subagent in an isolated Git worktree (checkout workspaces only)."),
        worktree_branch: z
          .string()
          .min(1)
          .optional()
          .describe("Optional new Git branch name when worktree=true (omit for detached HEAD)."),
        write_mode: z
          .enum(["read_only", "allowed", "full_access"])
          .optional()
          .describe(`Write authority mode (defaults to configured agentd.defaultWriteMode: '${config.agentd.defaultWriteMode}').`),
        model: z.string().min(1).optional().describe("Optional model override."),
        effort: z.string().min(1).optional().describe("Optional reasoning effort override."),
      }),
      outputSchema: z.object({
        action: z.literal("started"),
        agent_id: z.string(),
        status: z.enum(["starting", "running", "idle", "error", "stopped"]),
        provider: z.string(),
        profile: z.string(),
        driver: z.string(),
        write_mode: z.enum(["read_only", "allowed", "full_access"]),
        workspace_root: z.string(),
        worktree_path: z.string().optional(),
        branch: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        latest_turn_id: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ workspace_id, target, prompt, worktree, worktree_branch, write_mode, model, effort }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          if (worktree === false && worktree_branch !== undefined) {
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              "worktree_branch cannot be provided when worktree is false.",
            );
          }

          const workspace = await workspaces.getWorkspace(workspace_id);
          const wantsWorktree = worktree === true || worktree_branch !== undefined;
          const worktreeSpec = wantsWorktree
            ? { ...(worktree_branch ? { branch: worktree_branch } : {}) }
            : undefined;

          if (worktreeSpec && workspace.mode === "worktree") {
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              "Workspace is already an isolated worktree; omit worktree and worktree_branch on subagent_start to avoid nested worktrees.",
            );
          }

          const record = await agentd.start({
            target,
            prompt,
            workspaceRoot: workspace.canonicalRoot,
            workspaceId: workspace.id,
            writeMode: write_mode ?? config.agentd.defaultWriteMode,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(worktreeSpec ? { worktree: worktreeSpec } : {}),
          });

          logSubagentOk(config, "subagent_start", workspace.id, startedAt, record.id, {
            provider: record.providerInstanceId,
            status: record.status,
          });

          const structured = formatAgentLifecyclePayload("started", record);
          const lines = [
            `Started subagent ${record.id} (${record.providerInstanceId} / ${record.driver}).`,
            `Status: ${record.status}, write_mode: ${record.writeMode}`,
            ...(record.worktreePath ? [`Worktree: ${record.worktreePath}${record.branch ? ` (${record.branch})` : ""}`] : []),
            "Call subagent_wait to wait for completion or subagent_events to inspect progress.",
          ];

          return toolTextSuccess(lines.join("\n"), structured, config.outputBudgetBytes);
        } catch (error) {
          logSubagentError(config, "subagent_start", workspace_id, startedAt, error);
          if (error instanceof AgentdClientError && error.code === "WORKSPACE_NOT_ALLOWED") {
            const ws = await workspaces.getWorkspace(workspace_id).catch(() => undefined);
            if (ws?.mode === "worktree") {
              return formatSubagentError(
                new AgentdClientError({
                  code: error.code,
                  retryable: false,
                  message: `${error.message} Managed worktree root (${config.worktreeRoot}) is outside devspace-agentd's allowedRoots. Either configure gemspace workspaces.worktreeRoot inside your allowedRoots, add ${config.worktreeRoot} to devspace allowedRoots, or pass worktree: true on a checkout workspace instead.`,
                }),
              );
            }
          }
          return formatSubagentError(error);
        }
      }),
  );

  // --- subagent_continue ---
  server.registerTool(
    "subagent_continue",
    {
      title: "Continue an existing subagent",
      description:
        "Send a follow-up prompt to an existing subagent session (agent.continue) within the active workspace.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        agent_id: z.string().min(1).describe("Existing subagent ID to continue."),
        prompt: z.string().min(1).describe("Follow-up task prompt to send to the subagent."),
        write_mode: z
          .enum(["read_only", "allowed", "full_access"])
          .optional()
          .describe("Optional write authority mode override."),
        model: z.string().min(1).optional().describe("Optional model override."),
        effort: z.string().min(1).optional().describe("Optional reasoning effort override."),
      }),
      outputSchema: z.object({
        action: z.literal("continued"),
        agent_id: z.string(),
        status: z.enum(["starting", "running", "idle", "error", "stopped"]),
        provider: z.string(),
        profile: z.string(),
        driver: z.string(),
        write_mode: z.enum(["read_only", "allowed", "full_access"]),
        workspace_root: z.string(),
        worktree_path: z.string().optional(),
        branch: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        latest_turn_id: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ workspace_id, agent_id, prompt, write_mode, model, effort }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const scope = { workspaceRoot: workspace.canonicalRoot, workspaceId: workspace.id };

          const record = await agentd.continue({
            id: agent_id,
            prompt,
            scope,
            overrides: {
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              ...(write_mode ? { writeMode: write_mode } : {}),
            },
          });

          logSubagentOk(config, "subagent_continue", workspace.id, startedAt, record.id, {
            provider: record.providerInstanceId,
            status: record.status,
          });

          const structured = formatAgentLifecyclePayload("continued", record);
          const lines = [
            `Continued subagent ${record.id} (${record.providerInstanceId} / ${record.driver}).`,
            `Status: ${record.status}, write_mode: ${record.writeMode}`,
            ...(record.worktreePath ? [`Worktree: ${record.worktreePath}${record.branch ? ` (${record.branch})` : ""}`] : []),
            "Call subagent_wait to wait for completion or subagent_events to inspect progress.",
          ];

          return toolTextSuccess(lines.join("\n"), structured, config.outputBudgetBytes);
        } catch (error) {
          logSubagentError(config, "subagent_continue", workspace_id, startedAt, error);
          return formatSubagentError(error);
        }
      }),
  );

  // --- subagent_wait ---
  server.registerTool(
    "subagent_wait",
    {
      title: "Wait for subagents",
      description:
        "Wait for one or more subagents in parallel up to timeout_ms (default 15000ms, max 20000ms for tunnel safety). Returns results for settled agents and latest progress seq for any still running.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        agent_ids: z.array(z.string().min(1)).min(1).max(16).describe("One or more subagent IDs to wait on."),
        timeout_ms: z
          .number()
          .int()
          .min(0)
          .max(MAX_SUBAGENT_WAIT_MS)
          .optional()
          .describe("Wait window in ms (default 15000, max 20000)."),
        include_progress_seq: z
          .boolean()
          .optional()
          .describe("When true (default), fetch latest event seq for still-running agents."),
      }),
      outputSchema: z.object({
        results: z.array(waitEntryOutputSchema),
        all_settled: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, agent_ids, timeout_ms, include_progress_seq }, ctx) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const scope = { workspaceRoot: workspace.canonicalRoot, workspaceId: workspace.id };
          const waitWindowMs = Math.min(timeout_ms ?? DEFAULT_SUBAGENT_WAIT_MS, MAX_SUBAGENT_WAIT_MS);
          const signal = ctx?.mcpReq?.signal;
          const rawResults = await agentd.wait(agent_ids, scope, waitWindowMs, signal);

          const wantProgress = include_progress_seq ?? true;
          const entries = await Promise.all(
            rawResults.map(async (item) => {
              let latestSeq: number | undefined;
              if (wantProgress && item.status === "running" && !signal?.aborted) {
                try {
                  const ev = await agentd.events(
                    item.id,
                    scope,
                    { ...(item.turnId ? { turnId: item.turnId } : {}) },
                    { signal, timeoutMs: 1_500 },
                  );
                  const last = ev.events.at(-1);
                  latestSeq = last ? last.seq : 0;
                } catch {
                  // Best-effort enrichment only.
                }
              }
              return toWaitOutput(item, latestSeq);
            }),
          );

          const allSettled = entries.every((entry) => entry.status !== "running");

          if (config.logging.toolCalls) {
            logEvent(config.logging, "info", "tool_call", {
              tool: "subagent_wait",
              workspaceId: workspace.id,
              agentCount: agent_ids.length,
              allSettled,
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
          }

          const lines = entries.map((entry) => {
            if (entry.status === "completed") {
              const preview = entry.response ? `\n${entry.response}` : " (empty response)";
              return `[${entry.agent_id}] completed${preview}`;
            }
            if (entry.status === "running") {
              const seqNote = entry.latest_seq !== undefined ? `, latest_seq=${entry.latest_seq}` : "";
              return `[${entry.agent_id}] running${entry.wait ? ` (${entry.wait})` : ""}${seqNote}`;
            }
            const errNote = entry.error ? `: [${entry.error.code}] ${entry.error.message}` : "";
            return `[${entry.agent_id}] ${entry.status}${errNote}`;
          });

          return toolTextSuccess(
            lines.join("\n\n"),
            { results: entries, all_settled: allSettled },
            config.outputBudgetBytes,
          );
        } catch (error) {
          logSubagentError(config, "subagent_wait", workspace_id, startedAt, error);
          return formatSubagentError(error);
        }
      }),
  );

  // --- subagent_status ---
  server.registerTool(
    "subagent_status",
    {
      title: "Inspect subagent status and available targets",
      description:
        "Read-only status check for devspace-agentd, available providers/profiles, and workspace subagents (or a single subagent when agent_id is supplied) without auto-spawning the daemon.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        agent_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional subagent ID to inspect a single subagent in detail; omit to inspect daemon status, providers/profiles, and workspace subagents."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Maximum workspace subagents to return when agent_id is omitted (default 50)."),
      }),
      outputSchema: z.object({
        daemon: z
          .object({
            state: z.enum(["ready", "stopping", "idle", "unavailable"]),
            protocol_version: z.number().int().optional(),
            pid: z.number().int().optional(),
            active_turns: z.number().int().optional(),
            runtime_count: z.number().int().optional(),
            client_connections: z.number().int().optional(),
            error: z.string().optional(),
          })
          .optional(),
        subagents_enabled: z.boolean().optional(),
        providers: z
          .array(
            z.object({
              id: z.string(),
              driver: z.string(),
              enabled: z.boolean(),
              model: z.string().optional(),
              effort: z.string().optional(),
            }),
          )
          .optional(),
        profiles: z
          .array(
            z.object({
              name: z.string(),
              description: z.string(),
              provider: z.string(),
              model: z.string().optional(),
              effort: z.string().optional(),
              source: z.enum(["global", "workspace"]),
            }),
          )
          .optional(),
        agents: z.array(agentSummarySchema).optional(),
        agent: agentSummarySchema.optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, agent_id, limit }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const scope = { workspaceRoot: workspace.canonicalRoot, workspaceId: workspace.id };

          if (agent_id) {
            const record = await agentd.get(agent_id, scope);
            const summary = toAgentSummary(record);
            const text = [
              `Subagent ${summary.agent_id} [${summary.status}] (${summary.provider} / ${summary.driver})`,
              ...(summary.latest_response ? [`\nLatest response:\n${summary.latest_response}`] : []),
              ...(summary.error ? [`\nError (${summary.error_code ?? "unknown"}): ${summary.error}`] : []),
            ].join("\n");

            logSubagentOk(config, "subagent_status", workspace.id, startedAt, agent_id);
            return toolTextSuccess(text, { agent: summary }, config.outputBudgetBytes);
          }

          const cap = limit ?? DEFAULT_CONTROL_LIMIT;
          let daemonInfo: {
            state: "ready" | "stopping" | "idle" | "unavailable";
            protocol_version?: number;
            pid?: number;
            active_turns?: number;
            runtime_count?: number;
            client_connections?: number;
            error?: string;
          };
          try {
            const live = await agentd.daemonStatus();
            daemonInfo = {
              state: live.state,
              protocol_version: live.protocolVersion,
              pid: live.pid,
              active_turns: live.activeTurns,
              runtime_count: live.runtimeCount,
              client_connections: live.clientConnections,
            };
          } catch (error) {
            if (error instanceof AgentdClientError && error.code === "DAEMON_UNAVAILABLE") {
              daemonInfo = { state: "idle", error: error.message };
            } else {
              daemonInfo = {
                state: "unavailable",
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }

          const [catalog, records] = await Promise.all([
            discoverDevspaceTargets({
              configDir: config.agentd.configDir,
              workspaceRoot: workspace.canonicalRoot,
            }),
            daemonInfo.state === "ready"
              ? agentd.list(scope).catch(() => [] as AgentRecord[])
              : Promise.resolve([] as AgentRecord[]),
          ]);

          const agents = records.slice(0, cap).map(toAgentSummary);
          const enabledProviders = catalog.providers.filter((p) => p.enabled);
          const lines = [
            `Daemon: ${daemonInfo.state}${
              daemonInfo.pid !== undefined
                ? ` (pid=${daemonInfo.pid}, protocol=v${daemonInfo.protocol_version}, activeTurns=${daemonInfo.active_turns}, runtimes=${daemonInfo.runtime_count})`
                : daemonInfo.error
                  ? ` (${daemonInfo.error})`
                  : ""
            }`,
            `Providers (${enabledProviders.length} enabled / ${catalog.providers.length} total): ${
              enabledProviders.length > 0
                ? enabledProviders
                    .map((p) => `${p.id} [${p.driver}${p.model ? `/${p.model}` : ""}]`)
                    .join(", ")
                : "(none discovered)"
            }`,
            `Profiles (${catalog.profiles.length}): ${
              catalog.profiles.length > 0
                ? catalog.profiles
                    .map((p) => `${p.name} -> ${p.provider} (${p.source})`)
                    .join(", ")
                : "(none discovered)"
            }`,
            `Workspace subagents (${agents.length}): ${
              agents.length > 0
                ? agents.map((a) => `${a.agent_id} [${a.status}] ${a.provider}`).join(", ")
                : "(none)"
            }`,
          ];

          logSubagentOk(config, "subagent_status", workspace.id, startedAt);
          return toolTextSuccess(
            lines.join("\n"),
            {
              daemon: daemonInfo,
              ...(catalog.subagentsEnabled !== undefined
                ? { subagents_enabled: catalog.subagentsEnabled }
                : {}),
              providers: catalog.providers,
              profiles: catalog.profiles,
              agents,
            },
            config.outputBudgetBytes,
          );
        } catch (error) {
          logSubagentError(config, "subagent_status", workspace_id, startedAt, error);
          return formatSubagentError(error);
        }
      }),
  );

  // --- subagent_events ---
  server.registerTool(
    "subagent_events",
    {
      title: "Read subagent turn events",
      description:
        "Fetch incremental turn events (messages, tool calls, completion status) for a subagent using an optional after_seq cursor.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        agent_id: z.string().min(1).describe("Subagent ID whose turn events to inspect."),
        turn_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional turn ID (defaults to the subagent's latest turn)."),
        after_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional sequence cursor; returns events with seq greater than after_seq."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Maximum events to return (default 50)."),
      }),
      outputSchema: z.object({
        agent_id: z.string(),
        turn_id: z.string(),
        status: z.enum(["running", "completed", "failed", "stopped"]),
        events: z.array(turnEventOutputSchema),
        last_seq: z.number().int().nonnegative(),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, agent_id, turn_id, after_seq, limit }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const scope = { workspaceRoot: workspace.canonicalRoot, workspaceId: workspace.id };
          const cap = limit ?? DEFAULT_CONTROL_LIMIT;

          const turnEvents = await agentd.events(agent_id, scope, {
            ...(turn_id ? { turnId: turn_id } : {}),
            ...(after_seq !== undefined ? { afterSeq: after_seq } : {}),
          });
          const truncated = turnEvents.events.length > cap;
          const visibleEvents = truncated ? turnEvents.events.slice(-cap) : turnEvents.events;
          const mappedEvents = visibleEvents.map(toEventOutput);
          const lastSeq = mappedEvents.at(-1)?.seq ?? after_seq ?? 0;

          const textLines = [
            `Events for ${turnEvents.agentId} (turn=${turnEvents.turnId}, status=${turnEvents.status}, count=${mappedEvents.length}${truncated ? ", truncated" : ""}):`,
            ...mappedEvents.map(formatEventLine),
          ];

          logSubagentOk(config, "subagent_events", workspace.id, startedAt, agent_id);
          return toolTextSuccess(
            textLines.join("\n"),
            {
              agent_id: turnEvents.agentId,
              turn_id: turnEvents.turnId,
              status: turnEvents.status,
              events: mappedEvents,
              last_seq: lastSeq,
              truncated,
            },
            config.outputBudgetBytes,
          );
        } catch (error) {
          logSubagentError(config, "subagent_events", workspace_id, startedAt, error);
          return formatSubagentError(error);
        }
      }),
  );

  // --- subagent_stop ---
  server.registerTool(
    "subagent_stop",
    {
      title: "Stop a running subagent",
      description:
        "Terminate an active subagent turn in the workspace via devspace-agentd.",
      inputSchema: z.object({
        workspace_id: z.string().min(1).describe("Workspace identifier returned by open_workspace."),
        agent_id: z.string().min(1).describe("Subagent ID to terminate."),
      }),
      outputSchema: agentSummarySchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspace_id, agent_id }) =>
      toolActivity.track(async () => {
        const startedAt = performance.now();
        try {
          const workspace = await workspaces.getWorkspace(workspace_id);
          const scope = { workspaceRoot: workspace.canonicalRoot, workspaceId: workspace.id };
          const record = await agentd.stop(agent_id, scope);
          const summary = toAgentSummary(record);

          logSubagentOk(config, "subagent_stop", workspace.id, startedAt, agent_id);
          return toolTextSuccess(
            `Stopped subagent ${summary.agent_id} (status: ${summary.status}).`,
            summary,
            config.outputBudgetBytes,
          );
        } catch (error) {
          logSubagentError(config, "subagent_stop", workspace_id, startedAt, error);
          return formatSubagentError(error);
        }
      }),
  );
}

function formatAgentLifecyclePayload<TAction extends "started" | "continued">(
  action: TAction,
  record: AgentRecord,
) {
  return {
    action,
    agent_id: record.id,
    status: record.status,
    provider: record.providerInstanceId,
    profile: record.profileName,
    driver: record.driver,
    write_mode: record.writeMode,
    workspace_root: record.workspaceRoot,
    ...(record.worktreePath ? { worktree_path: record.worktreePath } : {}),
    ...(record.branch ? { branch: record.branch } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(record.effort ? { effort: record.effort } : {}),
    ...(record.latestTurnId ? { latest_turn_id: record.latestTurnId } : {}),
  };
}

function toAgentSummary(record: AgentRecord) {
  const latestResponse = record.latestResponse !== undefined
    ? applyOutputBudget(record.latestResponse, MAX_RESPONSE_PREVIEW_BYTES).text
    : undefined;

  return {
    agent_id: record.id,
    status: record.status,
    provider: record.providerInstanceId,
    profile: record.profileName,
    driver: record.driver,
    write_mode: record.writeMode,
    workspace_root: record.workspaceRoot,
    ...(record.worktreePath ? { worktree_path: record.worktreePath } : {}),
    ...(record.branch ? { branch: record.branch } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(record.effort ? { effort: record.effort } : {}),
    ...(record.latestTurnId ? { latest_turn_id: record.latestTurnId } : {}),
    ...(latestResponse !== undefined ? { latest_response: latestResponse } : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(record.errorCode ? { error_code: record.errorCode } : {}),
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function toWaitOutput(item: AgentWaitResult, latestSeq?: number) {
  const common = {
    agent_id: item.id,
    status: item.status,
    ...(item.turnId ? { turn_id: item.turnId } : {}),
    ...(item.worktree ? { worktree: item.worktree } : {}),
    ...(item.branch ? { branch: item.branch } : {}),
    ...(latestSeq !== undefined ? { latest_seq: latestSeq } : {}),
  };

  if (item.status === "running") {
    return {
      ...common,
      status: "running" as const,
      ...(item.wait ? { wait: item.wait } : {}),
    };
  }
  if (item.status === "completed") {
    const response = item.response !== undefined
      ? applyOutputBudget(item.response, MAX_RESPONSE_PREVIEW_BYTES).text
      : undefined;
    return {
      ...common,
      status: "completed" as const,
      ...(response !== undefined ? { response } : {}),
    };
  }
  if (item.status === "failed") {
    return {
      ...common,
      status: "failed" as const,
      error: item.error,
    };
  }
  return {
    ...common,
    status: "stopped" as const,
    ...(item.error ? { error: item.error } : {}),
  };
}

type TurnEventOutput = z.output<typeof turnEventOutputSchema>;

function toEventOutput(event: AgentTurnEvent): TurnEventOutput {
  const base = {
    turn_id: event.turnId,
    seq: event.seq,
    at: event.at,
  };

  switch (event.type) {
    case "turn_started":
      return { type: "turn_started", ...base };
    case "message":
      return { type: "message", ...base, text: event.text };
    case "tool_started":
      return { type: "tool_started", ...base, tool: event.tool, ...(event.summary ? { summary: event.summary } : {}) };
    case "tool_completed":
      return {
        type: "tool_completed",
        ...base,
        tool: event.tool,
        status: event.status,
        ...(event.summary ? { summary: event.summary } : {}),
      };
    case "turn_completed":
      return {
        type: "turn_completed",
        ...base,
        status: event.status,
        ...(event.errorCode ? { error_code: event.errorCode } : {}),
        ...(event.droppedEvents !== undefined ? { dropped_events: event.droppedEvents } : {}),
      };
  }
}

function formatEventLine(event: TurnEventOutput): string {
  switch (event.type) {
    case "turn_started":
      return `#${event.seq} [turn_started] ${event.at}`;
    case "message":
      return `#${event.seq} [message] ${event.text ?? ""}`;
    case "tool_started":
      return `#${event.seq} [tool_started] ${event.tool}${event.summary ? `: ${event.summary}` : ""}`;
    case "tool_completed":
      return `#${event.seq} [tool_completed:${event.status}] ${event.tool}${event.summary ? `: ${event.summary}` : ""}`;
    case "turn_completed":
      return `#${event.seq} [turn_completed:${event.status}]${event.error_code ? ` (${event.error_code})` : ""}`;
  }
}

function formatSubagentError(error: unknown) {
  if (error instanceof AgentdClientError) {
    const retryNote = error.retryable ? " (retryable)" : "";
    return {
      isError: true as const,
      content: [{ type: "text" as const, text: `[${error.code}]${retryNote} ${error.message}` }],
    };
  }
  return toolErrorResult(error);
}

function logSubagentOk(
  config: ServerConfig,
  tool: string,
  workspaceId: string,
  startedAt: number,
  agentId?: string,
  extra?: Record<string, unknown>,
): void {
  if (!config.logging.toolCalls) return;
  logEvent(config.logging, "info", "tool_call", {
    tool,
    workspaceId,
    ...(agentId ? { agentId } : {}),
    ...(extra ?? {}),
    success: true,
    durationMs: Math.round(performance.now() - startedAt),
  });
}

function logSubagentError(
  config: ServerConfig,
  tool: string,
  workspaceId: string,
  startedAt: number,
  error: unknown,
): void {
  if (!config.logging.toolCalls) return;
  logEvent(config.logging, "warn", "tool_call", {
    tool,
    workspaceId,
    success: false,
    ...(error instanceof AgentdClientError ? { errorCode: error.code } : {}),
    error: error instanceof Error ? error.message : String(error),
    durationMs: Math.round(performance.now() - startedAt),
  });
}
