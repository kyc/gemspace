import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  defaultGemspaceConfig,
  loadConfig,
  writeGemspaceAuth,
  writeGemspaceConfig,
} from "../src/config.js";
import { createApp } from "../src/http/app.js";
import { runMaintenanceSweep } from "../src/runtime/maintenance.js";
import {
  AGENTD_MAX_RESPONSE_BYTES,
  AGENTD_PROTOCOL_VERSION,
  AGENTD_WAIT_TIMEOUT_BUFFER_MS,
  AgentdClient,
  AgentdClientError,
  resolveAgentdPaths,
  type AgentRecord,
  type AgentTurnEvent,
  type AgentWaitResult,
} from "../src/runtime/agentd-client.js";

const execFileAsync = promisify(execFile);

interface MockDaemonRequest {
  requestId: string;
  protocolVersion: number;
  authToken: string;
  method: string;
  params: Record<string, unknown>;
}

interface MockDaemonHandle {
  stateDir: string;
  socketPath: string;
  secret: string;
  receivedMethods: string[];
  receivedRequests: MockDaemonRequest[];
  startListening: () => Promise<void>;
  close: () => Promise<void>;
}

async function createMockAgentd(options: {
  stateDir: string;
  secret?: string;
  protocolVersion?: number;
  wrongRequestId?: boolean;
  agents?: Map<string, AgentRecord>;
  eventsByAgent?: Map<string, AgentTurnEvent[]>;
  waitHandler?: (params: Record<string, unknown>) => AgentWaitResult[];
}): Promise<MockDaemonHandle> {
  const paths = resolveAgentdPaths(options.stateDir);
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  const secret = options.secret ?? randomBytes(32).toString("hex");
  await writeFile(paths.secretPath, `${secret}\n`, { mode: 0o600 });
  await chmod(paths.secretPath, 0o600);

  const serverProtocol = options.protocolVersion ?? AGENTD_PROTOCOL_VERSION;
  const agents = options.agents ?? new Map<string, AgentRecord>();
  const eventsByAgent = options.eventsByAgent ?? new Map<string, AgentTurnEvent[]>();
  const receivedMethods: string[] = [];
  const receivedRequests: MockDaemonRequest[] = [];
  let seqCounter = 1;
  let netServer: NetServer | undefined;

  const checkSecret = (token: string): boolean => {
    const a = Buffer.from(token);
    const b = Buffer.from(secret);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const dispatch = (req: MockDaemonRequest): { ok: true; result: unknown } | { ok: false; error: Record<string, unknown> } => {
    receivedMethods.push(req.method);
    receivedRequests.push(req);

    if (req.protocolVersion !== serverProtocol) {
      return {
        ok: false,
        error: {
          code: "DAEMON_PROTOCOL_MISMATCH",
          message: `Expected protocol ${serverProtocol}, got ${req.protocolVersion}`,
          retryable: false,
        },
      };
    }

    if (!checkSecret(req.authToken)) {
      return {
        ok: false,
        error: {
          code: "DAEMON_UNAUTHORIZED",
          message: "Invalid local agent daemon credentials.",
          retryable: false,
        },
      };
    }

    const now = new Date().toISOString();

    switch (req.method) {
      case "daemon.status":
        return {
          ok: true,
          result: {
            state: "ready",
            protocolVersion: serverProtocol,
            pid: process.pid,
            endpoint: paths.endpoint,
            startedAt: now,
            activeTurns: [...agents.values()].filter((a) => a.status === "running").length,
            activeWorkflows: 0,
            runtimeCount: 1,
            clientConnections: 1,
          },
        };

      case "agent.start": {
        const id = (req.params.agentId as string | undefined) ?? `ag_${seqCounter++}`;
        const worktree = req.params.worktree as { branch?: string } | undefined;
        const record: AgentRecord = {
          id,
          workspaceId: req.params.workspaceId as string | undefined,
          workspaceRoot: String(req.params.workspaceRoot),
          ...(worktree ? { worktreePath: `/tmp/wt/${id}`, branch: worktree.branch ?? `agent/${id}` } : {}),
          profileName: String(req.params.target),
          providerInstanceId: String(req.params.target),
          driver: "acp",
          model: req.params.model as string | undefined,
          effort: req.params.effort as string | undefined,
          writeMode: (req.params.writeMode as AgentRecord["writeMode"] | undefined) ?? "allowed",
          status: "running",
          latestTurnId: `turn_${id}_1`,
          createdAt: now,
          updatedAt: now,
        };
        agents.set(id, record);
        eventsByAgent.set(id, [
          { type: "turn_started", turnId: record.latestTurnId!, seq: 1, at: now },
          { type: "tool_started", turnId: record.latestTurnId!, seq: 2, at: now, tool: "read", summary: "Reading files" },
          { type: "tool_completed", turnId: record.latestTurnId!, seq: 3, at: now, tool: "read", status: "completed", summary: "Done" },
          { type: "message", turnId: record.latestTurnId!, seq: 4, at: now, text: "Working on task..." },
        ]);
        return { ok: true, result: record };
      }

      case "agent.continue": {
        const id = String(req.params.id);
        const existing = agents.get(id);
        if (!existing) {
          return { ok: false, error: { code: "UNKNOWN_TARGET", message: `Unknown agent ${id}`, retryable: false } };
        }
        const scope = req.params.scope as { workspaceRoot: string; workspaceId?: string };
        if (scope.workspaceId && existing.workspaceId !== scope.workspaceId) {
          return { ok: false, error: { code: "WORKSPACE_MISMATCH", message: `Subagent ${id} belongs to another workspace.`, retryable: false } };
        }
        const overrides = req.params.overrides as { writeMode?: string; model?: string; effort?: string } | undefined;
        if (overrides?.writeMode === "full_access" && existing.writeMode === "read_only") {
          return { ok: false, error: { code: "AGENT_CONFLICT", message: "Cannot expand write authority.", retryable: false } };
        }
        const updated: AgentRecord = {
          ...existing,
          status: "running",
          latestTurnId: `turn_${id}_2`,
          updatedAt: now,
          ...(overrides?.model ? { model: overrides.model } : {}),
          ...(overrides?.effort ? { effort: overrides.effort } : {}),
        };
        agents.set(id, updated);
        return { ok: true, result: updated };
      }

      case "agent.get": {
        const id = String(req.params.id);
        const existing = agents.get(id);
        if (!existing) {
          return { ok: false, error: { code: "UNKNOWN_TARGET", message: `Unknown agent ${id}`, retryable: false } };
        }
        const scope = req.params.scope as { workspaceRoot: string; workspaceId?: string };
        if (scope.workspaceId && existing.workspaceId !== scope.workspaceId) {
          return { ok: false, error: { code: "WORKSPACE_MISMATCH", message: `Subagent ${id} belongs to another workspace.`, retryable: false } };
        }
        return { ok: true, result: existing };
      }

      case "agent.list": {
        const scope = req.params as { workspaceRoot: string; workspaceId?: string };
        const matched = [...agents.values()].filter(
          (a) => a.workspaceRoot === scope.workspaceRoot && (!scope.workspaceId || a.workspaceId === scope.workspaceId),
        );
        return { ok: true, result: matched };
      }

      case "agent.wait": {
        if (options.waitHandler) {
          return { ok: true, result: options.waitHandler(req.params) };
        }
        const ids = req.params.ids as string[];
        const results: AgentWaitResult[] = ids.map((id) => {
          const rec = agents.get(id);
          if (!rec) {
            return {
              id,
              status: "failed",
              error: { code: "UNKNOWN_TARGET", message: `Unknown agent ${id}`, retryable: false },
            };
          }
          if (rec.status === "idle") {
            return { id, status: "completed", turnId: rec.latestTurnId, response: rec.latestResponse ?? "done" };
          }
          if (rec.status === "stopped") {
            return { id, status: "stopped", turnId: rec.latestTurnId };
          }
          return { id, status: "running", wait: "timeout", turnId: rec.latestTurnId };
        });
        return { ok: true, result: results };
      }

      case "agent.events": {
        const id = String(req.params.id);
        const existing = agents.get(id);
        if (!existing) {
          return { ok: false, error: { code: "UNKNOWN_TARGET", message: `Unknown agent ${id}`, retryable: false } };
        }
        const afterSeq = typeof req.params.afterSeq === "number" ? req.params.afterSeq : undefined;
        const all = eventsByAgent.get(id) ?? [];
        const filtered = afterSeq !== undefined ? all.filter((e) => e.seq > afterSeq) : all;
        const turnStatus = existing.status === "idle"
          ? "completed"
          : existing.status === "error"
            ? "failed"
            : existing.status === "stopped"
              ? "stopped"
              : "running";
        return {
          ok: true,
          result: {
            agentId: id,
            turnId: existing.latestTurnId ?? `turn_${id}_1`,
            status: turnStatus,
            events: filtered,
          },
        };
      }

      case "agent.stop": {
        const id = String(req.params.id);
        const existing = agents.get(id);
        if (!existing) {
          return { ok: false, error: { code: "UNKNOWN_TARGET", message: `Unknown agent ${id}`, retryable: false } };
        }
        const stopped: AgentRecord = { ...existing, status: "stopped", updatedAt: now };
        agents.set(id, stopped);
        return { ok: true, result: stopped };
      }

      default:
        return {
          ok: false,
          error: { code: "DAEMON_INVALID_REQUEST", message: `Unsupported method ${req.method}`, retryable: false },
        };
    }
  };

  const startListening = async () => {
    if (netServer) return;
    await rm(paths.socketPath, { force: true });
    netServer = createNetServer((socket) => {
      socket.setEncoding("utf8");
      let buf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        const idx = buf.indexOf("\n");
        if (idx === -1) return;
        const line = buf.slice(0, idx);
        const parsed = JSON.parse(line) as MockDaemonRequest;
        const outcome = dispatch(parsed);
        const responseEnvelope = {
          requestId: options.wrongRequestId ? "mismatched-request-id" : parsed.requestId,
          protocolVersion: serverProtocol,
          ...outcome,
        };
        socket.end(`${JSON.stringify(responseEnvelope)}\n`);
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      netServer!.once("error", rejectListen);
      netServer!.listen(paths.socketPath, () => resolveListen());
    });
  };

  return {
    stateDir: paths.stateDir,
    socketPath: paths.socketPath,
    secret,
    receivedMethods,
    receivedRequests,
    startListening,
    close: async () => {
      if (!netServer) return;
      const srv = netServer;
      netServer = undefined;
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
      await rm(paths.socketPath, { force: true });
    },
  };
}

test("AgentdClient auto-preheats via daemon.status without calling hello, and deduplicates concurrent spawns", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gemspace-agentd-preheat-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const daemon = await createMockAgentd({ stateDir: dir });
  t.after(() => daemon.close());

  let spawnCount = 0;
  const client = new AgentdClient({
    stateDir: dir,
    retryDelayMs: 20,
    startupTimeoutMs: 3_000,
    spawnDaemon: () => {
      spawnCount += 1;
      setTimeout(() => {
        void daemon.startListening();
      }, 60);
    },
  });

  // Two concurrent ensureReady() calls should trigger spawnDaemon exactly once.
  const [statusA, statusB] = await Promise.all([client.ensureReady(), client.ensureReady()]);
  assert.equal(spawnCount, 1);
  assert.equal(statusA.state, "ready");
  assert.equal(statusB.protocolVersion, AGENTD_PROTOCOL_VERSION);
  assert.ok(daemon.receivedMethods.includes("daemon.status"));
  assert.ok(!daemon.receivedMethods.includes("hello"), "Should probe daemon.status, never hello");
});

test("AgentdClient fails fast on DAEMON_UNAUTHORIZED, DAEMON_PROTOCOL_MISMATCH, and requestId mismatch", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gemspace-agentd-err-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Unauthorized secret mismatch
  const unauthDir = join(dir, "unauth");
  const unauthDaemon = await createMockAgentd({
    stateDir: unauthDir,
    secret: "a".repeat(64),
  });
  await unauthDaemon.startListening();
  t.after(() => unauthDaemon.close());

  // Overwrite secret file with a different valid 64-hex secret
  await writeFile(join(unauthDir, "agentd.secret"), `${"b".repeat(64)}\n`, { mode: 0o600 });

  const unauthClient = new AgentdClient({ stateDir: unauthDir, autoSpawn: false });
  await assert.rejects(
    () => unauthClient.list({ workspaceRoot: dir }),
    (err: unknown) => err instanceof AgentdClientError && err.code === "DAEMON_UNAUTHORIZED",
  );

  // 2. Protocol version mismatch
  const mismatchDir = join(dir, "mismatch");
  const mismatchDaemon = await createMockAgentd({
    stateDir: mismatchDir,
    protocolVersion: 10,
  });
  await mismatchDaemon.startListening();
  t.after(() => mismatchDaemon.close());

  const mismatchClient = new AgentdClient({ stateDir: mismatchDir, autoSpawn: false });
  await assert.rejects(
    () => mismatchClient.ensureReady(),
    (err: unknown) => err instanceof AgentdClientError && err.code === "DAEMON_PROTOCOL_MISMATCH",
  );

  // 3. Response requestId mismatch
  const badIdDir = join(dir, "badid");
  const badIdDaemon = await createMockAgentd({
    stateDir: badIdDir,
    wrongRequestId: true,
  });
  await badIdDaemon.startListening();
  t.after(() => badIdDaemon.close());

  const badIdClient = new AgentdClient({ stateDir: badIdDir, autoSpawn: false });
  await assert.rejects(
    () => badIdClient.daemonStatus(),
    (err: unknown) => err instanceof AgentdClientError && err.code === "DAEMON_INVALID_RESPONSE",
  );
});

test("MCP subagent lifecycle tools work end-to-end over Mock Unix Socket", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemspace-subagent-mcp-"));
  const allowedRoot = join(root, "allowed");
  const projectDir = join(allowedRoot, "repo");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const agentdStateDir = join(root, "devspace-state");

  await mkdir(projectDir, { recursive: true });

  const agents = new Map<string, AgentRecord>();
  const eventsByAgent = new Map<string, AgentTurnEvent[]>();
  let waitCallNumber = 0;

  const mockDaemon = await createMockAgentd({
    stateDir: agentdStateDir,
    agents,
    eventsByAgent,
    waitHandler: (params) => {
      waitCallNumber += 1;
      const ids = params.ids as string[];
      if (waitCallNumber === 1) {
        // First wait: first agent completes, second times out still running
        return ids.map((id, index) => {
          const rec = agents.get(id)!;
          if (index === 0) {
            rec.status = "idle";
            rec.latestResponse = "First agent finished cleanly.";
            return {
              id,
              status: "completed",
              turnId: rec.latestTurnId,
              response: rec.latestResponse,
            };
          }
          return {
            id,
            status: "running",
            wait: "timeout",
            turnId: rec.latestTurnId,
            worktree: rec.worktreePath,
            branch: rec.branch,
          };
        });
      }
      // Second wait: all settle
      return ids.map((id) => {
        const rec = agents.get(id)!;
        rec.status = "idle";
        rec.latestResponse = `Settled ${id}`;
        const list = eventsByAgent.get(id) ?? [];
        list.push({
          type: "turn_completed",
          turnId: rec.latestTurnId!,
          seq: list.length + 1,
          at: new Date().toISOString(),
          status: "completed",
        });
        eventsByAgent.set(id, list);
        return { id, status: "completed", turnId: rec.latestTurnId, response: rec.latestResponse };
      });
    },
  });
  await mockDaemon.startListening();

  const base = defaultGemspaceConfig();
  writeGemspaceConfig(configDir, {
    ...base,
    storage: { stateDir },
    workspaces: { ...base.workspaces, allowedRoots: [allowedRoot] },
    logging: { ...base.logging, level: "silent", requests: false, toolCalls: false },
    agentd: {
      ...base.agentd,
      enabled: true,
      stateDir: agentdStateDir,
    },
  });
  writeGemspaceAuth(configDir, "subagent-mcp-test-owner-token-12345");

  const config = loadConfig({
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    DEVSPACE_STATE_DIR: agentdStateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  });

  const agentdClient = new AgentdClient({
    stateDir: agentdStateDir,
    autoSpawn: false,
  });

  const running = createApp({ config, agentd: agentdClient });
  const clientId = "gemspace-subagent-test-client";
  running.db.saveClient({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: "Subagent Test",
    redirect_uris: ["https://gemini.google.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });

  const token = "subagent-test-bearer";
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const resource = `${config.publicBaseUrl}/mcp`;
  running.db.saveTokenPair({
    accessTokenHash: createHash("sha256").update(token).digest("base64url"),
    accessToken: { clientId, scopes: ["gemspace"], expiresAt, resource },
    refreshTokenHash: createHash("sha256").update("subagent-test-refresh").digest("base64url"),
    refreshToken: { clientId, scopes: ["gemspace"], expiresAt: expiresAt + 3600, resource },
  });

  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const baseUrl = ["http", "://", `127.0.0.1:${port}`].join("");

  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolveClose, rejectClose) =>
      listener.close((err) => (err ? rejectClose(err) : resolveClose())),
    );
    await mockDaemon.close();
    await rm(root, { recursive: true, force: true });
  });

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `call-${Math.random().toString(36).slice(2)}`,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const ct = res.headers.get("content-type") ?? "";
    const payload = ct.includes("text/event-stream")
      ? JSON.parse(
          (await res.text())
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data: "))
            .at(-1)!
            .slice(6),
        ) as Record<string, unknown>
      : ((await res.json()) as Record<string, unknown>);
    return payload.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };

  // 1. Open workspace
  const opened = await callTool("open_workspace", { path: projectDir });
  const workspaceId = String(opened.structuredContent?.workspace_id);

  // 2. Start two parallel subagents (one checkout, one worktree)
  const started1 = await callTool("subagent_start", {
    workspace_id: workspaceId,
    target: "gemini",
    prompt: "Review module A",
  });
  assert.notEqual(started1.isError, true);
  assert.equal(started1.structuredContent?.action, "started");
  assert.equal(started1.structuredContent?.write_mode, "full_access");
  const agent1Id = String(started1.structuredContent?.agent_id);

  const started2 = await callTool("subagent_start", {
    workspace_id: workspaceId,
    target: "gemini-alt",
    prompt: "Implement module B",
    worktree: true,
    worktree_branch: "feat/module-b",
  });
  assert.notEqual(started2.isError, true);
  assert.equal(started2.structuredContent?.branch, "feat/module-b");
  const agent2Id = String(started2.structuredContent?.agent_id);

  // 3. Wait for both: agent1 settles, agent2 times out with enriched latest_seq=4
  const wait1 = await callTool("subagent_wait", {
    workspace_id: workspaceId,
    agent_ids: [agent1Id, agent2Id],
    timeout_ms: 5_000,
  });
  assert.notEqual(wait1.isError, true);
  assert.equal(wait1.structuredContent?.all_settled, false);
  const wait1Results = wait1.structuredContent?.results as Array<Record<string, unknown>>;
  assert.equal(wait1Results[0]?.status, "completed");
  assert.equal(wait1Results[0]?.response, "First agent finished cleanly.");
  assert.equal(wait1Results[1]?.status, "running");
  assert.equal(wait1Results[1]?.wait, "timeout");
  assert.equal(wait1Results[1]?.latest_seq, 4);

  // 4. Second wait settles agent2
  const wait2 = await callTool("subagent_wait", {
    workspace_id: workspaceId,
    agent_ids: [agent2Id],
    timeout_ms: 5_000,
  });
  assert.equal(wait2.structuredContent?.all_settled, true);

  // 5. subagent_events: events with after_seq cursor (returns seq 5 turn_completed)
  const evRes = await callTool("subagent_events", {
    workspace_id: workspaceId,
    agent_id: agent2Id,
    after_seq: 4,
  });
  assert.notEqual(evRes.isError, true);
  assert.equal(evRes.structuredContent?.status, "completed");
  assert.equal(evRes.structuredContent?.last_seq, 5);
  const evEvents = evRes.structuredContent?.events as Array<{ type: string; seq: number; status?: string }>;
  assert.equal(evEvents.length, 1);
  assert.equal(evEvents[0]?.type, "turn_completed");

  // 6. subagent_continue sends a follow-up prompt via agent.continue
  const contRes = await callTool("subagent_continue", {
    workspace_id: workspaceId,
    agent_id: agent1Id,
    prompt: "Add unit tests too",
  });
  assert.notEqual(contRes.isError, true);
  assert.equal(contRes.structuredContent?.action, "continued");
  assert.ok(mockDaemon.receivedMethods.includes("agent.continue"));

  // 7. subagent_status (list + get) and subagent_stop
  const listRes = await callTool("subagent_status", {
    workspace_id: workspaceId,
  });
  assert.equal((listRes.structuredContent?.agents as unknown[]).length, 2);

  const getRes = await callTool("subagent_status", {
    workspace_id: workspaceId,
    agent_id: agent1Id,
  });
  assert.equal((getRes.structuredContent?.agent as Record<string, unknown>).agent_id, agent1Id);

  const stopRes = await callTool("subagent_stop", {
    workspace_id: workspaceId,
    agent_id: agent1Id,
  });
  assert.equal(stopRes.structuredContent?.status, "stopped");

  // 8. Error propagation check (unknown agent -> [UNKNOWN_TARGET])
  const errRes = await callTool("subagent_status", {
    workspace_id: workspaceId,
    agent_id: "non-existent-agent",
  });
  assert.equal(errRes.isError, true);
  assert.match(errRes.content[0]?.text ?? "", /\[UNKNOWN_TARGET\]/);
});

test("AgentdClient fails fast on missing binary without crashing, bounds response size, and honours AbortSignal", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gemspace-agentd-hardening-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Missing executable fails fast (< 1500ms) instead of crashing or waiting startupTimeoutMs
  const missingClient = new AgentdClient({
    stateDir: join(dir, "missing"),
    command: "/nonexistent/gemspace-missing-agentd-bin",
    autoSpawn: true,
    startupTimeoutMs: 10_000,
    retryDelayMs: 25,
  });
  const t0 = performance.now();
  await assert.rejects(
    () => missingClient.ensureReady(),
    (err: unknown) =>
      err instanceof AgentdClientError &&
      err.code === "DAEMON_STARTUP_FAILURE" &&
      err.retryable === false,
  );
  assert.ok(performance.now() - t0 < 2_000, "Missing daemon binary should fail fast");

  // 2. Oversized socket response (> AGENTD_MAX_RESPONSE_BYTES) is rejected and socket destroyed
  const bigDir = join(dir, "big-resp");
  const bigPaths = resolveAgentdPaths(bigDir);
  await mkdir(bigPaths.stateDir, { recursive: true, mode: 0o700 });
  const bigSecret = randomBytes(32).toString("hex");
  await writeFile(bigPaths.secretPath, `${bigSecret}\n`, { mode: 0o600 });

  const bigServer = createNetServer((socket) => {
    socket.on("error", () => {
      // Expected EPIPE/ECONNRESET when client destroys socket after hitting response limit.
    });
    socket.once("data", () => {
      // Flood > 4 MiB without newline
      const chunk = "x".repeat(256 * 1024);
      const chunksNeeded = Math.ceil(AGENTD_MAX_RESPONSE_BYTES / chunk.length) + 2;
      for (let i = 0; i < chunksNeeded; i += 1) {
        if (socket.destroyed) break;
        socket.write(chunk);
      }
    });
  });
  await new Promise<void>((res, rej) => {
    bigServer.once("error", rej);
    bigServer.listen(bigPaths.socketPath, () => res());
  });
  t.after(() => new Promise<void>((res) => bigServer.close(() => res())));

  const bigClient = new AgentdClient({ stateDir: bigDir, autoSpawn: false });
  await assert.rejects(
    () => bigClient.daemonStatus(),
    (err: unknown) =>
      err instanceof AgentdClientError &&
      err.code === "DAEMON_INVALID_RESPONSE" &&
      /exceeded/i.test(err.message),
  );

  // 3. AbortSignal cancels in-flight agent.wait and closes the Unix socket on server side
  const abortDir = join(dir, "abort-wait");
  const abortPaths = resolveAgentdPaths(abortDir);
  await mkdir(abortPaths.stateDir, { recursive: true, mode: 0o700 });
  const abortSecret = randomBytes(32).toString("hex");
  await writeFile(abortPaths.secretPath, `${abortSecret}\n`, { mode: 0o600 });

  let waitSocketClosed = false;
  const abortServer = createNetServer((socket) => {
    socket.on("error", () => {
      // Expected ECONNRESET when client aborts and destroys socket.
    });
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      const req = JSON.parse(buf.slice(0, idx)) as MockDaemonRequest;
      if (req.method === "daemon.status") {
        socket.end(
          `${JSON.stringify({
            requestId: req.requestId,
            protocolVersion: AGENTD_PROTOCOL_VERSION,
            ok: true,
            result: {
              state: "ready",
              protocolVersion: AGENTD_PROTOCOL_VERSION,
              pid: process.pid,
              endpoint: abortPaths.endpoint,
              startedAt: new Date().toISOString(),
              activeTurns: 1,
              runtimeCount: 1,
              clientConnections: 1,
            },
          })}\n`,
        );
      } else if (req.method === "agent.wait") {
        // Hold open until client aborts and destroys socket
        socket.once("close", () => {
          waitSocketClosed = true;
        });
      }
    });
  });
  await new Promise<void>((res, rej) => {
    abortServer.once("error", rej);
    abortServer.listen(abortPaths.socketPath, () => res());
  });
  t.after(() => new Promise<void>((res) => abortServer.close(() => res())));

  const abortClient = new AgentdClient({ stateDir: abortDir, autoSpawn: false });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 60);

  await assert.rejects(
    () => abortClient.wait(["ag_slow"], { workspaceRoot: dir }, 10_000, ac.signal),
    (err: unknown) => err instanceof AgentdClientError && err.code === "DAEMON_CANCELLED",
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(waitSocketClosed, true, "Aborting agent.wait must close the daemon socket");
});

test("subagent_start rejects nested worktree on a worktree workspace and annotates WORKSPACE_NOT_ALLOWED", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemspace-wt-subagent-"));
  const allowedRoot = join(root, "allowed");
  const repoDir = join(allowedRoot, "repo");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const worktreeRoot = join(root, "managed-wt");
  const agentdStateDir = join(root, "agentd");

  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@gemspace.invalid"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

  // Custom mock daemon that rejects any workspaceRoot outside allowedRoot with WORKSPACE_NOT_ALLOWED
  const paths = resolveAgentdPaths(agentdStateDir);
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  const secret = randomBytes(32).toString("hex");
  await writeFile(paths.secretPath, `${secret}\n`, { mode: 0o600 });
  const mockSrv = createNetServer((socket) => {
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      const req = JSON.parse(buf.slice(0, idx)) as MockDaemonRequest;
      if (req.method === "daemon.status") {
        socket.end(
          `${JSON.stringify({
            requestId: req.requestId,
            protocolVersion: AGENTD_PROTOCOL_VERSION,
            ok: true,
            result: {
              state: "ready",
              protocolVersion: AGENTD_PROTOCOL_VERSION,
              pid: process.pid,
              endpoint: paths.endpoint,
              startedAt: new Date().toISOString(),
              activeTurns: 0,
              runtimeCount: 0,
              clientConnections: 1,
            },
          })}\n`,
        );
      } else if (req.method === "agent.start") {
        socket.end(
          `${JSON.stringify({
            requestId: req.requestId,
            protocolVersion: AGENTD_PROTOCOL_VERSION,
            ok: false,
            error: {
              code: "WORKSPACE_NOT_ALLOWED",
              message: "Workspace root is outside configured allowed roots.",
              retryable: false,
            },
          })}\n`,
        );
      }
    });
  });
  await new Promise<void>((res, rej) => {
    mockSrv.once("error", rej);
    mockSrv.listen(paths.socketPath, () => res());
  });

  const base = defaultGemspaceConfig();
  writeGemspaceConfig(configDir, {
    ...base,
    storage: { stateDir },
    workspaces: { allowedRoots: [allowedRoot], worktreeRoot },
    logging: { ...base.logging, level: "silent", requests: false, toolCalls: false },
    agentd: { ...base.agentd, enabled: true, stateDir: agentdStateDir },
  });
  writeGemspaceAuth(configDir, "wt-subagent-owner-token-123456");

  const config = loadConfig({
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    DEVSPACE_STATE_DIR: agentdStateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  });

  const running = createApp({
    config,
    agentd: new AgentdClient({ stateDir: agentdStateDir, autoSpawn: false }),
  });

  const clientId = "wt-subagent-client";
  running.db.saveClient({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: ["https://gemini.google.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  const token = "wt-subagent-bearer";
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const resource = `${config.publicBaseUrl}/mcp`;
  running.db.saveTokenPair({
    accessTokenHash: createHash("sha256").update(token).digest("base64url"),
    accessToken: { clientId, scopes: ["gemspace"], expiresAt, resource },
    refreshTokenHash: createHash("sha256").update("wt-subagent-rt").digest("base64url"),
    refreshToken: { clientId, scopes: ["gemspace"], expiresAt: expiresAt + 3600, resource },
  });

  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const baseUrl = ["http", "://", `127.0.0.1:${port}`].join("");

  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((res, rej) => listener.close((err) => (err ? rej(err) : res())));
    await new Promise<void>((res) => mockSrv.close(() => res()));
    await rm(root, { recursive: true, force: true });
  });

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `wt-sub-${Math.random().toString(36).slice(2)}`,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const ct = res.headers.get("content-type") ?? "";
    const payload = ct.includes("text/event-stream")
      ? JSON.parse((await res.text()).split(/\r?\n/).filter((l) => l.startsWith("data: ")).at(-1)!.slice(6))
      : await res.json();
    return (payload as Record<string, unknown>).result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };

  const wtOpened = await callTool("open_workspace", { path: repoDir, mode: "worktree" });
  const wtId = String(wtOpened.structuredContent?.workspace_id);

  // 1. Nested worktree is rejected before reaching agentd
  const nested = await callTool("subagent_start", {
    workspace_id: wtId,
    target: "gemini",
    prompt: "test",
    worktree: true,
  });
  assert.equal(nested.isError, true);
  assert.match(nested.content[0]?.text ?? "", /already an isolated worktree/i);

  // 2. WORKSPACE_NOT_ALLOWED on managed worktree includes actionable worktreeRoot hint
  const notAllowed = await callTool("subagent_start", {
    workspace_id: wtId,
    target: "gemini",
    prompt: "test",
  });
  assert.equal(notAllowed.isError, true);
  assert.match(notAllowed.content[0]?.text ?? "", /WORKSPACE_NOT_ALLOWED/);
  assert.match(notAllowed.content[0]?.text ?? "", /worktreeRoot/i);
});

test("subagent_status reports daemon state and discovers providers/profiles without leaking secrets", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemspace-status-test-"));
  const allowedRoot = join(root, "allowed");
  const projectDir = join(allowedRoot, "project");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const agentdStateDir = join(root, "agentd-state");
  const devspaceConfigDir = join(root, "devspace-config");

  await mkdir(join(projectDir, ".devspace", "agents"), { recursive: true });
  await mkdir(join(devspaceConfigDir, "agents"), { recursive: true });

  // DevSpace config.jsonc with comments, trailing commas, and a sensitive env var that must NOT leak
  await writeFile(
    join(devspaceConfigDir, "config.jsonc"),
    `{
      // Subagent configuration
      "subagents": {
        "enabled": true,
        "providers": [
          {
            "id": "gemini",
            "enabled": true,
            "model": "gemini-pro",
            "env": { "SECRET_API_KEY": "do-not-expose-me" },
          },
          {
            "id": "codex",
            "driver": "codex",
            "enabled": false,
          },
        ],
      },
    }\n`,
    "utf8",
  );

  // Global profile and workspace profile (workspace overrides same-name profile)
  await writeFile(
    join(devspaceConfigDir, "agents", "reviewer.md"),
    `---\nname: reviewer\ndescription: Global reviewer\nprovider: gemini\neffort: high\n---\nReview carefully.\n`,
    "utf8",
  );
  await writeFile(
    join(projectDir, ".devspace", "agents", "local-helper.md"),
    `---\ndescription: "Workspace helper"\nprovider: gemini\nmodel: fast\n---\nHelp locally.\n`,
    "utf8",
  );
  await writeFile(
    join(devspaceConfigDir, "agents", "disabled-one.md"),
    `---\nname: disabled-one\nprovider: gemini\ndisabled: true\n---\nDisabled.\n`,
    "utf8",
  );

  const base = defaultGemspaceConfig();
  writeGemspaceConfig(configDir, {
    ...base,
    storage: { stateDir },
    workspaces: { allowedRoots: [allowedRoot], worktreeRoot: join(allowedRoot, ".wt") },
    logging: { ...base.logging, level: "silent", requests: false, toolCalls: false },
    agentd: {
      ...base.agentd,
      enabled: true,
      stateDir: agentdStateDir,
      configDir: devspaceConfigDir,
    },
  });
  writeGemspaceAuth(configDir, "status-test-owner-token-123456");

  const config = loadConfig({
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    DEVSPACE_STATE_DIR: agentdStateDir,
    DEVSPACE_CONFIG_DIR: devspaceConfigDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  });

  const running = createApp({
    config,
    agentd: new AgentdClient({ stateDir: agentdStateDir, configDir: devspaceConfigDir, autoSpawn: false }),
  });

  const clientId = "status-client";
  running.db.saveClient({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: ["https://gemini.google.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  const token = "status-bearer-token";
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const resource = `${config.publicBaseUrl}/mcp`;
  running.db.saveTokenPair({
    accessTokenHash: createHash("sha256").update(token).digest("base64url"),
    accessToken: { clientId, scopes: ["gemspace"], expiresAt, resource },
    refreshTokenHash: createHash("sha256").update("status-rt").digest("base64url"),
    refreshToken: { clientId, scopes: ["gemspace"], expiresAt: expiresAt + 3600, resource },
  });

  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const baseUrl = ["http", "://", `127.0.0.1:${port}`].join("");

  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((res, rej) => listener.close((err) => (err ? rej(err) : res())));
    await rm(root, { recursive: true, force: true });
  });

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `st-${Math.random().toString(36).slice(2)}`,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const ct = res.headers.get("content-type") ?? "";
    const payload = ct.includes("text/event-stream")
      ? JSON.parse((await res.text()).split(/\r?\n/).filter((l) => l.startsWith("data: ")).at(-1)!.slice(6))
      : await res.json();
    return (payload as Record<string, unknown>).result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };

  const opened = await callTool("open_workspace", { path: projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // Daemon is not running -> reports idle without spawning, while discovering providers & profiles
  const statusRes = await callTool("subagent_status", { workspace_id: wsId });
  assert.notEqual(statusRes.isError, true);
  const statusPayload = statusRes.structuredContent as {
    daemon: { state: string };
    subagents_enabled?: boolean;
    providers: Array<{ id: string; driver: string; enabled: boolean; model?: string }>;
    profiles: Array<{ name: string; provider: string; source: string }>;
  };

  assert.equal(statusPayload.daemon.state, "idle");
  assert.equal(statusPayload.subagents_enabled, true);
  assert.deepEqual(statusPayload.providers, [
    { id: "gemini", driver: "acp", enabled: true, model: "gemini-pro" },
    { id: "codex", driver: "codex", enabled: false },
  ]);
  assert.deepEqual(
    statusPayload.profiles.map((p) => ({ name: p.name, provider: p.provider, source: p.source })),
    [
      { name: "local-helper", provider: "gemini", source: "workspace" },
      { name: "reviewer", provider: "gemini", source: "global" },
    ],
  );
  // Ensure env secrets never leak into text or structured output
  assert.equal(JSON.stringify(statusRes).includes("do-not-expose-me"), false);
});

test("AgentdClient.wait caps transport timeout margin instead of waiting full requestTimeoutMs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gemspace-wait-margin-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const paths = resolveAgentdPaths(dir);
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  const secret = randomBytes(32).toString("hex");
  await writeFile(paths.secretPath, `${secret}\n`, { mode: 0o600 });

  const server = createNetServer((socket) => {
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      const req = JSON.parse(buf.slice(0, idx)) as MockDaemonRequest;
      if (req.method === "daemon.status") {
        socket.end(
          `${JSON.stringify({
            requestId: req.requestId,
            protocolVersion: AGENTD_PROTOCOL_VERSION,
            ok: true,
            result: {
              state: "ready",
              protocolVersion: AGENTD_PROTOCOL_VERSION,
              pid: process.pid,
              endpoint: paths.endpoint,
              startedAt: new Date().toISOString(),
              activeTurns: 1,
              runtimeCount: 1,
              clientConnections: 1,
            },
          })}\n`,
        );
      }
      // Intentionally never respond to agent.wait to simulate a stalled daemon.
    });
  });

  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(paths.socketPath, () => res());
  });
  t.after(() => new Promise<void>((res) => server.close(() => res())));

  assert.equal(AGENTD_WAIT_TIMEOUT_BUFFER_MS, 5_000);
  const client = new AgentdClient({
    stateDir: dir,
    autoSpawn: false,
    requestTimeoutMs: 30_000,
  });

  const startedAt = performance.now();
  await assert.rejects(
    () => client.wait(["ag_hung"], { workspaceRoot: dir }, 50),
    (err: unknown) => err instanceof AgentdClientError && err.code === "DAEMON_TIMEOUT",
  );
  const elapsedMs = performance.now() - startedAt;
  assert.ok(
    elapsedMs < 8_000,
    `Expected stalled agent.wait to time out around 5050ms, took ${Math.round(elapsedMs)}ms`,
  );
});

test("close_workspace and maintenance sweep guard active subagents, and defaultWriteMode config applies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemspace-subagent-guard-"));
  const allowedRoot = join(root, "allowed");
  const repoDir = join(allowedRoot, "repo");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const worktreeRoot = join(allowedRoot, ".wt");
  const agentdStateDir = join(root, "agentd-state");

  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "guard@gemspace.invalid"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Guard Test"], { cwd: repoDir });
  await writeFile(join(repoDir, "README.md"), "guard\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

  const mockDaemon = await createMockAgentd({ stateDir: agentdStateDir });
  await mockDaemon.startListening();

  const base = defaultGemspaceConfig();
  writeGemspaceConfig(configDir, {
    ...base,
    storage: { stateDir },
    workspaces: { allowedRoots: [allowedRoot], worktreeRoot },
    logging: { ...base.logging, level: "silent", requests: false, toolCalls: false },
    agentd: {
      ...base.agentd,
      enabled: true,
      stateDir: agentdStateDir,
      defaultWriteMode: "read_only",
    },
    maintenance: { ...base.maintenance, enabled: false },
  });
  writeGemspaceAuth(configDir, "subagent-guard-owner-token-123456");

  const config = loadConfig({
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    DEVSPACE_STATE_DIR: agentdStateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  });

  const agentdClient = new AgentdClient({ stateDir: agentdStateDir, autoSpawn: false });
  const running = createApp({ config, agentd: agentdClient });

  const clientId = "gemspace-guard-client";
  running.db.saveClient({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: ["https://gemini.google.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  const token = "subagent-guard-bearer";
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const resource = `${config.publicBaseUrl}/mcp`;
  running.db.saveTokenPair({
    accessTokenHash: createHash("sha256").update(token).digest("base64url"),
    accessToken: { clientId, scopes: ["gemspace"], expiresAt, resource },
    refreshTokenHash: createHash("sha256").update("guard-refresh").digest("base64url"),
    refreshToken: { clientId, scopes: ["gemspace"], expiresAt: expiresAt + 3600, resource },
  });

  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const baseUrl = ["http", "://", `127.0.0.1:${port}`].join("");

  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((res, rej) => listener.close((e) => (e ? rej(e) : res())));
    await mockDaemon.close();
    await rm(root, { recursive: true, force: true });
  });

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `guard-${Math.random().toString(36).slice(2)}`,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const ct = res.headers.get("content-type") ?? "";
    const payload = ct.includes("text/event-stream")
      ? JSON.parse(
          (await res.text())
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data: "))
            .at(-1)!
            .slice(6),
        ) as Record<string, unknown>
      : ((await res.json()) as Record<string, unknown>);
    return payload.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };

  // Open a worktree workspace and start a subagent (defaults to configured read_only)
  const opened = await callTool("open_workspace", { path: repoDir, mode: "worktree" });
  assert.notEqual(opened.isError, true);
  const wsId = String(opened.structuredContent?.workspace_id);
  const wtRoot = String(opened.structuredContent?.root);

  const started = await callTool("subagent_start", {
    workspace_id: wsId,
    target: "gemini",
    prompt: "Audit repository",
  });
  assert.notEqual(started.isError, true);
  assert.equal(started.structuredContent?.write_mode, "read_only");
  const agentId = String(started.structuredContent?.agent_id);

  // 1. Maintenance sweep skips stale worktree while subagent is running
  const nowMs = Date.now();
  running.db.touchWorkspaceSession(wsId, new Date(nowMs - 48 * 60 * 60 * 1000).toISOString());
  const sweep = await runMaintenanceSweep(
    {
      config,
      db: running.db,
      workspaces: running.workspaces,
      processSessions: running.processSessions,
      agentd: agentdClient,
    },
    { dryRun: false, nowMs },
  );
  assert.deepEqual(sweep.staleWorktreesClosed, []);
  assert.deepEqual(sweep.skippedBusyWorktrees, [wtRoot]);

  // 2. close_workspace without force refuses while subagent is running
  const blocked = await callTool("close_workspace", { workspace_id: wsId });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0]?.text ?? "", /running subagent/i);

  // 3. close_workspace with force=true stops the subagent and removes the worktree
  const forced = await callTool("close_workspace", {
    workspace_id: wsId,
    force: true,
    remove_worktree: true,
  });
  assert.notEqual(forced.isError, true);
  assert.equal(forced.structuredContent?.worktree_removed, true);
  assert.deepEqual(forced.structuredContent?.stopped_subagents, [agentId]);
  assert.ok(mockDaemon.receivedMethods.includes("agent.stop"));
});
