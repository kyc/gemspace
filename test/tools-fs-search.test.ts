import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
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
import { createApp, type GemspaceApp } from "../src/http/app.js";
import { type LogRecord, registerLogObserver } from "../src/logger.js";
import {
  composeCommandBatch,
  DEFAULT_EXEC_POLL_YIELD_MS,
  DEFAULT_EXEC_RUN_YIELD_MS,
  ProcessSessionManager,
  type ProcessSnapshot,
} from "../src/runtime/process-sessions.js";
import { buildGemspaceInstructions } from "../src/http/mcp.js";
import { applyOutputBudget, normalizeTerminalOutput, stripAnsi } from "../src/tools/budget.js";
import { applyExactEdits, DEFAULT_READ_LINES } from "../src/tools/fs.js";
import { HARDENED_GIT_BASE_ARGS } from "../src/tools/git.js";
import { extractFileOutline, formatOutlineSymbols } from "../src/tools/outline.js";
import {
  allocateWaterFillingBudgets,
  grepWorkspace,
  validateReadonlyGitArgs,
} from "../src/tools/search.js";
import { formatProcessToolResponse } from "../src/tools/exec.js";
import { collectWorkspaceSnapshot, DEFAULT_SNAPSHOT_MAX_BYTES } from "../src/workspace/snapshot.js";

const execFileAsync = promisify(execFile);
const OWNER_TOKEN = "tools-test-owner-password-99887766";

interface McpTestFixture {
  root: string;
  projectDir: string;
  outsideDir: string;
  baseUrl: string;
  token: string;
  running: GemspaceApp;
  callTool: (name: string, args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
  }>;
  sendRpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  listTools: () => Promise<
    Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      outputSchema?: Record<string, unknown>;
      annotations?: Record<string, unknown>;
    }>
  >;
  cleanup: () => Promise<void>;
}

async function createToolsFixture(
  outputBudgetBytes = 32 * 1024,
  options?: { toolProfile?: "full" | "compact"; agentdEnabled?: boolean; toolCalls?: boolean; requests?: boolean },
): Promise<McpTestFixture> {
  const root = await mkdtemp(join(tmpdir(), "gemspace-tools-test-"));
  const allowedRoot = join(root, "allowed");
  const projectDir = join(allowedRoot, "project");
  const outsideDir = join(root, "outside");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const worktreeRoot = join(root, "worktrees");

  await mkdir(projectDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, "secret.txt"), "TOP_SECRET_VALUE\n", "utf8");

  const base = defaultGemspaceConfig();
  writeGemspaceConfig(configDir, {
    ...base,
    server: {
      ...base.server,
      outputBudgetBytes,
      ...(options?.toolProfile ? { toolProfile: options.toolProfile } : {}),
    },
    ...(options?.agentdEnabled !== undefined
      ? {
          agentd: {
            ...base.agentd,
            enabled: options.agentdEnabled,
          },
        }
      : {}),
    storage: { stateDir },
    workspaces: {
      ...base.workspaces,
      allowedRoots: [allowedRoot],
      worktreeRoot,
    },
    logging: {
      ...base.logging,
      level: "silent",
      requests: options?.requests ?? false,
      toolCalls: options?.toolCalls ?? false,
    },
  });
  writeGemspaceAuth(configDir, OWNER_TOKEN);

  const config = loadConfig({
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  });

  const running = createApp({ config });
  const clientId = "gemspace-tools-client";
  running.db.saveClient({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: "Tools Test",
    redirect_uris: ["https://gemini.google.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });

  const token = "tools-test-bearer-token";
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const resource = `${config.publicBaseUrl}/mcp`;
  running.db.saveTokenPair({
    accessTokenHash: createHash("sha256").update(token).digest("base64url"),
    accessToken: { clientId, scopes: ["gemspace"], expiresAt, resource },
    refreshTokenHash: createHash("sha256").update("tools-test-refresh").digest("base64url"),
    refreshToken: { clientId, scopes: ["gemspace"], expiresAt: expiresAt + 3600, resource },
  });

  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const baseUrl = ["http", "://", `127.0.0.1:${port}`].join("");

  const sendRpc = async (method: string, params: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `rpc-${Math.random().toString(36).slice(2)}`,
        method,
        params,
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const text = await res.text();
      const dataLines = text
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data: "))
        .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
      return dataLines.at(-1) ?? {};
    }
    return (await res.json()) as Record<string, unknown>;
  };

  return {
    root,
    projectDir,
    outsideDir,
    baseUrl,
    token,
    running,
    sendRpc,
    listTools: async () => {
      const resp = await sendRpc("tools/list", {});
      const result = resp.result as {
        tools: Array<{
          name: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
          outputSchema?: Record<string, unknown>;
          annotations?: Record<string, unknown>;
        }>;
      };
      return result.tools;
    },
    callTool: async (name, args) => {
      const resp = await sendRpc("tools/call", { name, arguments: args });
      assert.ok(resp.result, `Expected tool result for ${name}, got: ${JSON.stringify(resp)}`);
      return resp.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
        structuredContent?: Record<string, unknown>;
      };
    },
    cleanup: async () => {
      await running.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((err) => (err ? reject(err) : resolve())),
      );
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("tools/list exposes all 19 core + subagent tools with accurate readOnlyHint and destructiveHint annotations", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  const tools = await fx.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const expectedAnnotations: Record<string, { readOnlyHint: boolean; destructiveHint: boolean }> = {
    open_workspace: { readOnlyHint: false, destructiveHint: false },
    close_workspace: { readOnlyHint: false, destructiveHint: true },
    glob: { readOnlyHint: true, destructiveHint: false },
    grep: { readOnlyHint: true, destructiveHint: false },
    batch_search: { readOnlyHint: true, destructiveHint: false },
    read_files: { readOnlyHint: true, destructiveHint: false },
    git_status: { readOnlyHint: true, destructiveHint: false },
    write_file: { readOnlyHint: false, destructiveHint: true },
    edit_file: { readOnlyHint: false, destructiveHint: true },
    apply_edits: { readOnlyHint: false, destructiveHint: true },
    exec_run: { readOnlyHint: false, destructiveHint: true },
    exec_poll: { readOnlyHint: false, destructiveHint: false },
    exec_kill: { readOnlyHint: false, destructiveHint: true },
    subagent_start: { readOnlyHint: false, destructiveHint: true },
    subagent_continue: { readOnlyHint: false, destructiveHint: true },
    subagent_wait: { readOnlyHint: true, destructiveHint: false },
    subagent_status: { readOnlyHint: true, destructiveHint: false },
    subagent_events: { readOnlyHint: true, destructiveHint: false },
    subagent_stop: { readOnlyHint: false, destructiveHint: true },
  };

  assert.equal(tools.length, 19);
  assert.equal(byName.has("subagent_control"), false);
  for (const [name, expected] of Object.entries(expectedAnnotations)) {
    const tool = byName.get(name);
    assert.ok(tool, `Missing tool ${name}`);
    assert.equal(tool.annotations?.readOnlyHint, expected.readOnlyHint, `Wrong readOnlyHint for ${name}`);
    assert.equal(tool.annotations?.destructiveHint, expected.destructiveHint, `Wrong destructiveHint for ${name}`);
  }
});

test("tools/list in compact toolProfile without agentd exposes only the 8 batched core tools", async (t) => {
  const fx = await createToolsFixture(32 * 1024, { toolProfile: "compact", agentdEnabled: false });
  t.after(() => fx.cleanup());

  const tools = await fx.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "apply_edits",
    "batch_search",
    "close_workspace",
    "exec_kill",
    "exec_poll",
    "exec_run",
    "open_workspace",
    "read_files",
  ]);
});

test("open_workspace enforces allowedRoots, reuses checkout sessions, and loads AGENTS.md", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  await writeFile(join(fx.projectDir, "AGENTS.md"), "# Project Rules\nFollow strict mode.\n", "utf8");
  await mkdir(join(fx.projectDir, "packages", "core"), { recursive: true });
  await writeFile(join(fx.projectDir, "packages", "core", "AGENTS.md"), "# Core Rules\n", "utf8");
  await mkdir(join(fx.projectDir, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(fx.projectDir, "node_modules", "pkg", "AGENTS.md"), "# Ignored\n", "utf8");

  // Out-of-root directory must be denied
  const denied = await fx.callTool("open_workspace", { path: fx.outsideDir });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]?.text ?? "", /outside allowed roots/i);

  // First open creates session & discovers root + nested AGENTS.md
  const first = await fx.callTool("open_workspace", { path: fx.projectDir });
  assert.notEqual(first.isError, true);
  const sc1 = first.structuredContent!;
  assert.equal(sc1.reused, false);
  assert.match(String(sc1.workspace_id), /^ws_[0-9a-f]{10}$/);
  const loadedAgents = sc1.agents_files as Array<{ path: string; content: string }>;
  assert.equal(loadedAgents.length, 1);
  assert.equal(loadedAgents[0]?.path, "AGENTS.md");
  assert.match(loadedAgents[0]?.content ?? "", /Follow strict mode/);
  assert.deepEqual(sc1.available_agents_files, ["packages/core/AGENTS.md"]);

  // Second open for same path reuses workspace_id
  const second = await fx.callTool("open_workspace", { path: fx.projectDir });
  assert.equal(second.structuredContent?.reused, true);
  assert.equal(second.structuredContent?.workspace_id, sc1.workspace_id);
});

test("write_file, edit_file, read_files block path/symlink escapes and enforce output budget", async (t) => {
  const fx = await createToolsFixture(4 * 1024);
  t.after(() => fx.cleanup());

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const workspaceId = String(opened.structuredContent?.workspace_id);

  // Create symlink pointing outside + dangling symlink pointing outside
  await symlink(join(fx.outsideDir, "secret.txt"), join(fx.projectDir, "escape-link.txt"));
  await symlink(join(fx.outsideDir, "new-outside.txt"), join(fx.projectDir, "dangling-link.txt"));

  // write_file creates nested directories inside workspace
  const written = await fx.callTool("write_file", {
    workspace_id: workspaceId,
    path: "src/app.ts",
    content: "line1\nconst greeting = 'hello';\nconst count = 1;\nline4\n",
  });
  assert.notEqual(written.isError, true);
  assert.equal(written.structuredContent?.created, true);

  // write_file through traversal or dangling symlink is denied
  const escapeWrite1 = await fx.callTool("write_file", {
    workspace_id: workspaceId,
    path: "../outside/pwn.txt",
    content: "nope",
  });
  assert.equal(escapeWrite1.isError, true);

  const escapeWrite2 = await fx.callTool("write_file", {
    workspace_id: workspaceId,
    path: "dangling-link.txt",
    content: "nope",
  });
  assert.equal(escapeWrite2.isError, true);

  // edit_file dry_run previews without mutating disk
  const dryRun = await fx.callTool("edit_file", {
    workspace_id: workspaceId,
    path: "src/app.ts",
    dry_run: true,
    edits: [{ old_text: "const count = 1;", new_text: "const count = 2;" }],
  });
  assert.equal(dryRun.structuredContent?.applied, false);
  assert.equal(dryRun.structuredContent?.additions, 1);
  assert.equal(dryRun.structuredContent?.removals, 1);
  assert.match(await readFile(join(fx.projectDir, "src/app.ts"), "utf8"), /count = 1/);

  // edit_file applies multiple non-overlapping edits atomically
  const applied = await fx.callTool("edit_file", {
    workspace_id: workspaceId,
    path: "src/app.ts",
    edits: [
      { old_text: "const greeting = 'hello';", new_text: "const greeting = 'hi';" },
      { old_text: "const count = 1;", new_text: "const count = 42;" },
    ],
  });
  assert.equal(applied.structuredContent?.applied, true);
  const diskText = await readFile(join(fx.projectDir, "src/app.ts"), "utf8");
  assert.match(diskText, /greeting = 'hi'/);
  assert.match(diskText, /count = 42/);

  // Batch read_files returns valid files AND isolates per-file errors (missing + symlink escape)
  await writeFile(join(fx.projectDir, "big.txt"), "Z".repeat(8_000), "utf8");
  const batch = await fx.callTool("read_files", {
    workspace_id: workspaceId,
    files: [
      { path: "src/app.ts", offset: 2, limit: 2 },
      { path: "escape-link.txt" },
      { path: "does-not-exist.ts" },
      { path: "big.txt" },
    ],
  });
  assert.notEqual(batch.isError, true);
  const items = batch.structuredContent?.files as Array<Record<string, unknown>>;
  assert.equal(items.length, 4);
  assert.match(String(items[0]?.content), /2: const greeting = 'hi';/);
  assert.match(String(items[0]?.content), /3: const count = 42;/);
  assert.match(String(items[1]?.error), /outside workspace root/i);
  assert.ok(items[2]?.error);
  assert.equal(items[3]?.truncated, true);

  // Direct UTF-8 budget truncation safety check (Chinese multi-byte characters)
  const boundedUtf8 = applyOutputBudget("你好世界".repeat(400), 1024);
  assert.equal(boundedUtf8.truncated, true);
  assert.ok(!boundedUtf8.text.includes("\uFFFD"), "UTF-8 truncation must not split characters");
});

test("glob and grep work across both ripgrep and Node fallback engines", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  await mkdir(join(fx.projectDir, "src", "sub"), { recursive: true });
  await mkdir(join(fx.projectDir, "node_modules", "ignored"), { recursive: true });
  await writeFile(join(fx.projectDir, "src", "a.ts"), "alpha\nconst needle = 123;\nomega\n", "utf8");
  await writeFile(join(fx.projectDir, "src", "sub", "b.ts"), "before\nexport const needle = 456;\nafter\n", "utf8");
  await writeFile(join(fx.projectDir, "src", "notes.md"), "needle in markdown\n", "utf8");
  await writeFile(join(fx.projectDir, "node_modules", "ignored", "x.ts"), "needle in ignored\n", "utf8");

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const workspaceId = String(opened.structuredContent?.workspace_id);

  // glob ignores node_modules and matches **/*.ts
  const globRes = await fx.callTool("glob", {
    workspace_id: workspaceId,
    pattern: "**/*.ts",
  });
  assert.deepEqual(globRes.structuredContent?.matches, ["src/a.ts", "src/sub/b.ts"]);
  assert.equal(globRes.structuredContent?.truncated, false);

  // grep via MCP tool (uses rg on this machine) with glob + context_lines
  const grepRes = await fx.callTool("grep", {
    workspace_id: workspaceId,
    pattern: "needle = \\d+",
    glob: "*.ts",
    context_lines: 1,
  });
  assert.notEqual(grepRes.isError, true);
  const rgMatches = grepRes.structuredContent?.matches as Array<{ path: string; line: number; before?: string[]; after?: string[] }>;
  assert.equal(rgMatches.length, 2);
  assert.deepEqual(rgMatches.map((m) => m.path).sort(), ["src/a.ts", "src/sub/b.ts"]);
  const bMatch = rgMatches.find((m) => m.path === "src/sub/b.ts");
  assert.deepEqual(bMatch?.before, ["before"]);
  assert.deepEqual(bMatch?.after, ["after"]);

  // Direct test of forced Node fallback engine for parity
  const nodeRes = await grepWorkspace({
    pattern: "needle = \\d+",
    searchRoot: fx.projectDir,
    workspaceRoot: fx.projectDir,
    glob: "*.ts",
    contextLines: 1,
    maxMatches: 20,
    forceNodeFallback: true,
  });
  assert.equal(nodeRes.engine, "node");
  assert.equal(nodeRes.matches.length, 2);
  assert.deepEqual(nodeRes.matches.map((m) => m.path), ["src/a.ts", "src/sub/b.ts"]);
  assert.deepEqual(nodeRes.matches[1]?.before, ["before"]);
  assert.deepEqual(nodeRes.matches[1]?.after, ["after"]);
});

test("git_status reports branch, staged/unstaged/untracked files, and bounded diff", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const workspaceId = String(opened.structuredContent?.workspace_id);

  // Before git init -> is_git_repo: false
  const nonGit = await fx.callTool("git_status", { workspace_id: workspaceId });
  assert.equal(nonGit.structuredContent?.is_git_repo, false);

  // Initialize a repo with one commit, then create unstaged + staged + untracked changes
  await execFileAsync("git", ["init", "-b", "main"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.email", "test@gemspace.invalid"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.name", "GemSpace Test"], { cwd: fx.projectDir });
  await writeFile(join(fx.projectDir, "tracked.txt"), "v1\n", "utf8");
  await writeFile(join(fx.projectDir, "staged.txt"), "base\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: fx.projectDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: fx.projectDir });

  await writeFile(join(fx.projectDir, "tracked.txt"), "v2\n", "utf8");
  await writeFile(join(fx.projectDir, "staged.txt"), "staged-v2\n", "utf8");
  await execFileAsync("git", ["add", "staged.txt"], { cwd: fx.projectDir });
  await writeFile(join(fx.projectDir, "untracked.txt"), "new\n", "utf8");

  const statusRes = await fx.callTool("git_status", { workspace_id: workspaceId });
  assert.notEqual(statusRes.isError, true);
  assert.equal(statusRes.structuredContent?.is_git_repo, true);
  assert.equal(statusRes.structuredContent?.branch, "main");
  assert.deepEqual(statusRes.structuredContent?.staged, ["M staged.txt"]);
  assert.deepEqual(statusRes.structuredContent?.unstaged, ["M tracked.txt"]);
  assert.deepEqual(statusRes.structuredContent?.untracked, ["untracked.txt"]);
  assert.match(String(statusRes.structuredContent?.diff), /\+v2/);

  // stat_only omits diff body
  const statOnly = await fx.callTool("git_status", {
    workspace_id: workspaceId,
    stat_only: true,
  });
  assert.equal(statOnly.structuredContent?.diff, undefined);
  assert.match(String(statOnly.structuredContent?.diff_stat), /tracked\.txt/);
});

test("exec_run, exec_poll, and exec_kill manage short, long-running, interactive, and terminated processes", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const workspaceId = String(opened.structuredContent?.workspace_id);

  // 1. Short command finishes within yield window
  const quick = await fx.callTool("exec_run", {
    workspace_id: workspaceId,
    command: "printf 'hello-gemspace'",
    yield_ms: 5_000,
  });
  assert.notEqual(quick.isError, true);
  assert.equal(quick.structuredContent?.running, false);
  assert.equal(quick.structuredContent?.exit_code, 0);
  assert.equal(quick.structuredContent?.output, "hello-gemspace");

  // 2. Yielding long command transitions to running session and streams incremental output via exec_poll
  const longRun = await fx.callTool("exec_run", {
    workspace_id: workspaceId,
    command: "printf 'step1\\n'; sleep 0.4; printf 'step2\\n'",
    yield_ms: 100,
  });
  assert.equal(longRun.structuredContent?.running, true);
  const sessionId = Number(longRun.structuredContent?.session_id);
  assert.ok(sessionId > 0);

  let combined = String(longRun.structuredContent?.output ?? "");
  let running = true;
  for (let i = 0; i < 6 && running; i += 1) {
    const polled = await fx.callTool("exec_poll", {
      workspace_id: workspaceId,
      session_id: sessionId,
      yield_ms: 1_000,
    });
    combined += String(polled.structuredContent?.output ?? "");
    running = Boolean(polled.structuredContent?.running);
  }
  assert.equal(running, false);
  assert.match(combined, /step1/);
  assert.match(combined, /step2/);

  // 3. Interactive stdin + exec_kill cleanly terminates background process group
  const sleeper = await fx.callTool("exec_run", {
    workspace_id: workspaceId,
    command: "node -e \"process.stdin.on('data', d => process.stdout.write('GOT:' + d)); setInterval(() => {}, 1000)\"",
    yield_ms: 150,
  });
  assert.equal(sleeper.structuredContent?.running, true);
  const sleeperId = Number(sleeper.structuredContent?.session_id);

  const echoed = await fx.callTool("exec_poll", {
    workspace_id: workspaceId,
    session_id: sleeperId,
    stdin: "ping\n",
    yield_ms: 1_500,
  });
  assert.match(String(echoed.structuredContent?.output), /GOT:ping/);

  const killed = await fx.callTool("exec_kill", {
    workspace_id: workspaceId,
    session_id: sleeperId,
  });
  assert.equal(killed.structuredContent?.terminated, true);
  assert.equal(killed.structuredContent?.already_exited, false);
});

test("exec_run and exec_poll tool_call logs record the terminating signal and success=false", async (t) => {
  const fx = await createToolsFixture(undefined, { toolCalls: true });
  t.after(() => fx.cleanup());

  const records: LogRecord[] = [];
  const unregister = registerLogObserver(fx.running.config.logging, (record) => {
    if (record.event === "tool_call") records.push(record);
  });
  t.after(unregister);

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const workspaceId = String(opened.structuredContent?.workspace_id);

  // 1. exec_run: the shell terminates itself with SIGTERM inside the yield window
  const selfKilled = await fx.callTool("exec_run", {
    workspace_id: workspaceId,
    command: "kill -TERM $$",
    yield_ms: 5_000,
  });
  assert.equal(selfKilled.structuredContent?.running, false);
  assert.equal(selfKilled.structuredContent?.signal, "SIGTERM");

  const runLog = records.find((r) => r.fields.tool === "exec_run");
  assert.ok(runLog, "expected an exec_run tool_call log record");
  assert.equal(runLog.level, "info");
  assert.equal(runLog.fields.signal, "SIGTERM");
  assert.equal(runLog.fields.exitCode, undefined);
  assert.equal(runLog.fields.success, false);

  // 2. exec_poll: the process is still running after exec_run, then terminates by signal while polling
  const delayed = await fx.callTool("exec_run", {
    workspace_id: workspaceId,
    command: "sleep 0.3; kill -TERM $$",
    yield_ms: 50,
  });
  assert.equal(delayed.structuredContent?.running, true);
  const sessionId = Number(delayed.structuredContent?.session_id);

  let running = true;
  for (let i = 0; i < 6 && running; i += 1) {
    const polled = await fx.callTool("exec_poll", {
      workspace_id: workspaceId,
      session_id: sessionId,
      yield_ms: 1_000,
    });
    running = Boolean(polled.structuredContent?.running);
  }
  assert.equal(running, false);

  const pollLogs = records.filter((r) => r.fields.tool === "exec_poll" && r.fields.sessionId === sessionId);
  const finalPoll = pollLogs.at(-1);
  assert.ok(finalPoll, "expected an exec_poll tool_call log record");
  assert.equal(finalPoll.fields.running, false);
  assert.equal(finalPoll.fields.signal, "SIGTERM");
  assert.equal(finalPoll.fields.success, false);
  // Polls that observed the process still running stay successful and carry no signal.
  for (const earlier of pollLogs.slice(0, -1)) {
    assert.equal(earlier.fields.running, true);
    assert.equal(earlier.fields.success, true);
    assert.equal(earlier.fields.signal, undefined);
  }
});

test("exec_run reports completion on exit even when a grandchild keeps stdio pipes open", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const workspaceId = String(opened.structuredContent?.workspace_id);

  // The shell exits immediately while the backgrounded sleep inherits the
  // stdout/stderr pipes, delaying the child's 'close' event. The session
  // must still be reported as finished via 'exit'.
  const orphaned = await fx.callTool("exec_run", {
    workspace_id: workspaceId,
    command: "sleep 10 &",
    yield_ms: 500,
  });
  assert.notEqual(orphaned.isError, true);
  assert.equal(orphaned.structuredContent?.running, false);
  assert.equal(orphaned.structuredContent?.exit_code, 0);
  const sessionId = Number(orphaned.structuredContent?.session_id);

  const polled = await fx.callTool("exec_poll", {
    workspace_id: workspaceId,
    session_id: sessionId,
    yield_ms: 100,
  });
  assert.equal(polled.structuredContent?.running, false);
});

test("Review regressions: read_files offset/trailing newline, edit_file binary & mode preservation, UTF-8 process truncation, grep context parity, and git_status unborn/CJK/rename", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const workspaceId = String(opened.structuredContent?.workspace_id);

  // 1. read_files: trailing newline line count (3, not 4) and out-of-range offset returns empty without clamping
  await writeFile(join(fx.projectDir, "three.txt"), "one\ntwo\nthree\n", "utf8");
  const readExact = await fx.callTool("read_files", {
    workspace_id: workspaceId,
    files: [
      { path: "three.txt" },
      { path: "three.txt", offset: 10, limit: 5 },
      { path: "three.txt", offset: 1, limit: 2 },
    ],
  });
  const readItems = readExact.structuredContent?.files as Array<Record<string, unknown>>;
  assert.equal(readItems[0]?.total_lines, 3);
  assert.equal(readItems[0]?.end_line, 3);
  assert.equal(readItems[0]?.truncated, false);
  assert.equal(readItems[1]?.content, "");
  assert.equal(readItems[1]?.end_line, 0);
  assert.equal(readItems[1]?.truncated, false);
  assert.equal(readItems[2]?.truncated, true);
  assert.equal(readItems[2]?.end_line, 2);
  assert.equal(readItems[2]?.next_offset, 3);

  // 2. edit_file rejects binary files and preserves POSIX file mode via atomic write
  await writeFile(join(fx.projectDir, "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x47, 0x41]));
  const binEdit = await fx.callTool("edit_file", {
    workspace_id: workspaceId,
    path: "bin.dat",
    edits: [{ old_text: "GA", new_text: "GB" }],
  });
  assert.equal(binEdit.isError, true);
  assert.match(binEdit.content[0]?.text ?? "", /Binary file/i);

  const scriptPath = join(fx.projectDir, "run.sh");
  await writeFile(scriptPath, "#!/bin/sh\necho old\n", "utf8");
  await chmod(scriptPath, 0o755);
  const editedScript = await fx.callTool("edit_file", {
    workspace_id: workspaceId,
    path: "run.sh",
    edits: [{ old_text: "echo old", new_text: "echo new" }],
  });
  assert.notEqual(editedScript.isError, true);
  assert.equal((await stat(scriptPath)).mode & 0o777, 0o755);

  // 3. ProcessSessionManager truncates multi-byte UTF-8 output cleanly without U+FFFD replacement chars
  const utf8Run = await fx.callTool("exec_run", {
    workspace_id: workspaceId,
    command: "node -e \"process.stdout.write('中文日志测试🔥'.repeat(400))\"",
    yield_ms: 5_000,
    max_output_bytes: 1024,
  });
  assert.notEqual(utf8Run.isError, true);
  assert.equal(utf8Run.structuredContent?.output_truncated, true);
  const utf8Output = String(utf8Run.structuredContent?.output ?? "");
  assert.ok(!utf8Output.includes("\uFFFD"), "Truncated process output must not contain broken UTF-8 chars");

  // 4. grep: adjacent matches share context consistently between rg and Node fallback, and both ignore coverage/
  await mkdir(join(fx.projectDir, "coverage"), { recursive: true });
  await writeFile(join(fx.projectDir, "coverage", "ignored.ts"), "MATCH_TOKEN\n", "utf8");
  await writeFile(
    join(fx.projectDir, "adjacent.ts"),
    ["L1", "MATCH_TOKEN first", "L3_between", "MATCH_TOKEN second", "L5"].join("\n") + "\n",
    "utf8",
  );

  const rgGrep = await grepWorkspace({
    pattern: "MATCH_TOKEN",
    searchRoot: fx.projectDir,
    workspaceRoot: fx.projectDir,
    contextLines: 1,
    maxMatches: 10,
  });
  const nodeGrep = await grepWorkspace({
    pattern: "MATCH_TOKEN",
    searchRoot: fx.projectDir,
    workspaceRoot: fx.projectDir,
    contextLines: 1,
    maxMatches: 10,
    forceNodeFallback: true,
  });
  assert.equal(rgGrep.matches.length, 2);
  assert.equal(nodeGrep.matches.length, 2);
  assert.deepEqual(rgGrep.matches, nodeGrep.matches, "rg and Node fallback must match on adjacent context & ignored dirs");

  // 5. git_status: unborn HEAD includes staged diff & unquoted CJK paths, plus rename display
  await execFileAsync("git", ["init", "-b", "main"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.email", "cjk@gemspace.invalid"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.name", "CJK Test"], { cwd: fx.projectDir });
  await writeFile(join(fx.projectDir, "中文文件.txt"), "第一行\n", "utf8");
  await execFileAsync("git", ["add", "中文文件.txt"], { cwd: fx.projectDir });

  const unbornStatus = await fx.callTool("git_status", { workspace_id: workspaceId });
  assert.equal(unbornStatus.structuredContent?.is_git_repo, true);
  assert.deepEqual(unbornStatus.structuredContent?.staged, ["A 中文文件.txt"]);
  assert.match(String(unbornStatus.structuredContent?.diff), /\+第一行/);
  assert.match(String(unbornStatus.structuredContent?.diff_stat), /中文文件\.txt/);

  // Commit then rename and verify "orig -> new" formatting
  await execFileAsync("git", ["commit", "-m", "initial cjk"], { cwd: fx.projectDir });
  await execFileAsync("git", ["mv", "中文文件.txt", "重命名文件.txt"], { cwd: fx.projectDir });
  const renameStatus = await fx.callTool("git_status", { workspace_id: workspaceId, stat_only: true });
  assert.deepEqual(renameStatus.structuredContent?.staged, ["R 中文文件.txt -> 重命名文件.txt"]);
});

test("close_workspace guards active processes, terminates on force=true, and removes managed worktrees", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  await execFileAsync("git", ["init", "-b", "main"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.email", "close@gemspace.invalid"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.name", "Close Test"], { cwd: fx.projectDir });
  await writeFile(join(fx.projectDir, "README.md"), "init\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: fx.projectDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: fx.projectDir });

  // Open an isolated worktree workspace
  const opened = await fx.callTool("open_workspace", { path: fx.projectDir, mode: "worktree" });
  assert.notEqual(opened.isError, true);
  const wsId = String(opened.structuredContent?.workspace_id);
  const wtRoot = String(opened.structuredContent?.root);

  // Start a long-running background process inside the worktree
  const running = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "sleep 30",
    yield_ms: 150,
  });
  assert.equal(running.structuredContent?.running, true);
  const sessionId = Number(running.structuredContent?.session_id);

  // Closing without force must refuse while process is active
  const blocked = await fx.callTool("close_workspace", { workspace_id: wsId });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0]?.text ?? "", /running process session/i);

  // Force-close terminates the process group, closes the session, and removes the worktree
  const closed = await fx.callTool("close_workspace", {
    workspace_id: wsId,
    force: true,
    remove_worktree: true,
  });
  assert.notEqual(closed.isError, true);
  assert.equal(closed.structuredContent?.workspace_id, wsId);
  assert.equal(closed.structuredContent?.mode, "worktree");
  assert.equal(closed.structuredContent?.worktree_removed, true);
  assert.deepEqual(closed.structuredContent?.terminated_sessions, [sessionId]);

  // Directory is gone and subsequent tool calls on closed workspace fail
  await assert.rejects(() => stat(wtRoot));
  const afterClose = await fx.callTool("glob", { workspace_id: wsId, pattern: "*" });
  assert.equal(afterClose.isError, true);
});

test("edit_file reports matching line numbers on ambiguity and supports start_line/end_line scoping", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  await writeFile(
    join(fx.projectDir, "repeated.ts"),
    [
      "function a() {",
      "  return 1;",
      "}",
      "function b() {",
      "  return 1;",
      "}",
      "function c() {",
      "  return 1;",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // 1. Ambiguous edit reports exact matching line numbers
  const ambiguous = await fx.callTool("edit_file", {
    workspace_id: wsId,
    path: "repeated.ts",
    edits: [{ old_text: "return 1;", new_text: "return 2;" }],
  });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0]?.text ?? "", /matched 3 locations.*lines 2, 5, 8/i);

  // 2. Invalid line range fails cleanly
  const badRange = await fx.callTool("edit_file", {
    workspace_id: wsId,
    path: "repeated.ts",
    edits: [{ old_text: "return 1;", new_text: "return 2;", start_line: 6, end_line: 4 }],
  });
  assert.equal(badRange.isError, true);
  assert.match(badRange.content[0]?.text ?? "", /start_line \(6\) must be <= end_line \(4\)/);

  // 3. Disambiguated via start_line / end_line updates only the targeted block
  const scoped = await fx.callTool("edit_file", {
    workspace_id: wsId,
    path: "repeated.ts",
    edits: [{ old_text: "return 1;", new_text: "return 42;", start_line: 4, end_line: 6 }],
  });
  assert.notEqual(scoped.isError, true);
  assert.equal(scoped.structuredContent?.applied, true);
  assert.equal(scoped.structuredContent?.additions, 1);
  assert.equal(scoped.structuredContent?.removals, 1);

  const updated = await readFile(join(fx.projectDir, "repeated.ts"), "utf8");
  assert.equal(
    updated,
    [
      "function a() {",
      "  return 1;",
      "}",
      "function b() {",
      "  return 42;",
      "}",
      "function c() {",
      "  return 1;",
      "}",
    ].join("\n") + "\n",
  );
});

test("Review fixes: read_files preserves exact line-boundary next_offset on budget truncation, exec wall_time_ms freezes on exit, and exec_kill escalates SIGKILL for stubborn grandchildren", async (t) => {
  const fx = await createToolsFixture(4 * 1024);
  t.after(() => fx.cleanup());

  // 1. read_files truncates at clean line boundaries under shared budget and preserves exact end_line + next_offset
  const line = "x".repeat(45);
  const bigContent = Array.from({ length: 120 }, (_, i) => `L${i + 1}_${line}`).join("\n") + "\n";
  await writeFile(join(fx.projectDir, "f1.txt"), bigContent, "utf8");
  await writeFile(join(fx.projectDir, "f2.txt"), bigContent, "utf8");
  await writeFile(join(fx.projectDir, "f3.txt"), bigContent, "utf8");
  await writeFile(join(fx.projectDir, "f4.txt"), bigContent, "utf8");

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  const batch = await fx.callTool("read_files", {
    workspace_id: wsId,
    files: [
      { path: "f1.txt", limit: 35 },
      { path: "f2.txt", limit: 35 },
      { path: "f3.txt", limit: 35 },
      { path: "f4.txt", limit: 35 },
    ],
  });
  assert.notEqual(batch.isError, true);
  assert.equal(batch.structuredContent?.budget_truncated, true);
  const items = batch.structuredContent?.files as Array<{
    path: string;
    content?: string;
    end_line?: number;
    truncated: boolean;
    next_offset?: number;
    error?: string;
  }>;
  const f4 = items.find((item) => item.path === "f4.txt");
  assert.ok(f4);
  assert.equal(f4.truncated, true);
  assert.ok(typeof f4.end_line === "number" && f4.end_line > 0 && f4.end_line < 35);
  assert.equal(f4.next_offset, f4.end_line + 1);
  assert.ok(!(f4.content ?? "").includes("truncated"), "line-boundary truncation must not inject middle-drop markers");

  // 2. Exited process wall_time_ms freezes at exit time and does not keep growing
  const shortRun = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "printf 'done-output\\n'",
    yield_ms: 5_000,
  });
  assert.equal(shortRun.structuredContent?.running, false);
  assert.equal(shortRun.structuredContent?.exit_code, 0);
  assert.match(String(shortRun.structuredContent?.output), /done-output/);
  const frozenWallTime = Number(shortRun.structuredContent?.wall_time_ms);
  const shortSessionId = Number(shortRun.structuredContent?.session_id);

  await new Promise((r) => setTimeout(r, 80));
  const laterPoll = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: shortSessionId,
    yield_ms: 0,
  });
  assert.equal(Number(laterPoll.structuredContent?.wall_time_ms), frozenWallTime);

  // 3. exec_kill escalates to SIGKILL when a grandchild traps SIGTERM after parent exits
  if (process.platform !== "win32") {
    const pidFile = join(fx.projectDir, "stubborn.pid");
    const runStubborn = await fx.callTool("exec_run", {
      workspace_id: wsId,
      command: `node -e 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);' & sleep 30`,
      yield_ms: 300,
    });
    assert.equal(runStubborn.structuredContent?.running, true);
    const stubbornSessionId = Number(runStubborn.structuredContent?.session_id);

    // Wait briefly until grandchild writes its PID
    let grandchildPid = 0;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        grandchildPid = Number((await readFile(pidFile, "utf8")).trim());
        if (grandchildPid > 0) break;
      } catch {
        // Not written yet
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(grandchildPid > 0, "Expected grandchild process to record its PID");

    const killed = await fx.callTool("exec_kill", {
      workspace_id: wsId,
      session_id: stubbornSessionId,
      signal: "SIGTERM",
    });
    assert.equal(killed.structuredContent?.terminated, true);
    assert.equal(killed.structuredContent?.unconfirmed_descendants, false);

    // Verify grandchild is dead (reaped or zombie in container environments without a reaping PID 1)
    let alive = false;
    try {
      process.kill(grandchildPid, 0);
      if (process.platform === "linux") {
        const procStat = await readFile(`/proc/${grandchildPid}/stat`, "utf8").catch(() => "");
        const closeParen = procStat.lastIndexOf(")");
        const state = closeParen !== -1 ? procStat.slice(closeParen + 2).split(" ")[0] : "";
        alive = Boolean(state && state !== "Z" && state !== "X");
      } else {
        alive = true;
      }
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "Grandchild process must be killed by SIGKILL escalation");
  }
});

test("P0-1: edit_file supports CRLF preservation, replace_all, and closest/drifted region hints on miss", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // 1. CRLF file edited using LF input preserves CRLF on disk
  const crlfFile = join(fx.projectDir, "win.txt");
  await writeFile(crlfFile, "alpha = 1\r\nbeta = 2\r\ngamma = 3\r\n", "utf8");
  const crlfEdit = await fx.callTool("edit_file", {
    workspace_id: wsId,
    path: "win.txt",
    edits: [{ old_text: "alpha = 1\nbeta = 2", new_text: "alpha = 10\nbeta = 20" }],
  });
  assert.notEqual(crlfEdit.isError, true);
  assert.equal(await readFile(crlfFile, "utf8"), "alpha = 10\r\nbeta = 20\r\ngamma = 3\r\n");

  // 2. replace_all replaces all matches cleanly
  const multiFile = join(fx.projectDir, "multi.ts");
  await writeFile(multiFile, "const a = foo;\nconst b = foo;\nconst c = foo;\n", "utf8");
  const replaceAllRes = await fx.callTool("edit_file", {
    workspace_id: wsId,
    path: "multi.ts",
    edits: [{ old_text: "foo", new_text: "bar", replace_all: true }],
  });
  assert.notEqual(replaceAllRes.isError, true);
  assert.equal(await readFile(multiFile, "utf8"), "const a = bar;\nconst b = bar;\nconst c = bar;\n");

  // 3. Missed match returns closest/drifted region snippet with line numbers
  const driftFile = join(fx.projectDir, "drift.ts");
  await writeFile(
    driftFile,
    [
      "// header",
      "export function alpha() {",
      "  return 1;",
      "}",
      "",
      "export function computeTotal(items: number[]) {",
      "  return items.reduce((a, b) => a + b, 0);",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  const driftedMiss = await fx.callTool("edit_file", {
    workspace_id: wsId,
    path: "drift.ts",
    edits: [
      {
        old_text: "export function computeTotal(items: number[]) {\n  return 0;\n}",
        new_text: "export function computeTotal(items: number[]) {\n  return 42;\n}",
        start_line: 1,
        end_line: 3,
      },
    ],
  });
  assert.equal(driftedMiss.isError, true);
  const errText = driftedMiss.content[0]?.text ?? "";
  assert.match(errText, /Closest match drifted outside requested range/i);
  assert.match(errText, /6:\s+export function computeTotal/);
});

test("P0-2 & P0-3: terminal output strips ANSI/CR progress frames and git_status uses hardened base args", async (t) => {
  assert.equal(stripAnsi("\x1b[32mPASS\x1b[0m ok"), "PASS ok");
  assert.equal(
    normalizeTerminalOutput("\x1b[33mLoading 10%\rLoading 50%\r\x1b[32mDone!\x1b[0m\r\nLine 2"),
    "Done!\nLine 2",
  );

  assert.ok(HARDENED_GIT_BASE_ARGS.includes("--no-optional-locks"));
  assert.ok(HARDENED_GIT_BASE_ARGS.includes("core.fsmonitor=false"));
  assert.ok(HARDENED_GIT_BASE_ARGS.includes("gpg.program=false"));
  assert.ok(HARDENED_GIT_BASE_ARGS.includes("--no-pager"));

  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());
  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  const runRes = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "printf '\\033[31m10%%\\r50%%\\r\\033[32m100%% done\\033[0m\\n'",
    yield_ms: 5_000,
  });
  assert.notEqual(runRes.isError, true);
  assert.equal(String(runRes.structuredContent?.output).trim(), "100% done");
});

test("P0-4: grep supports files_with_matches/count modes and glob supports sort_by=mtime and pipe alternation", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  await mkdir(join(fx.projectDir, "src"), { recursive: true });
  const oldFile = join(fx.projectDir, "src", "older.ts");
  const newFile = join(fx.projectDir, "src", "newer.ts");
  const docFile = join(fx.projectDir, "README.md");

  await writeFile(oldFile, "needle\nother\nneedle\nneedle\n", "utf8");
  await writeFile(newFile, "needle\n", "utf8");
  await writeFile(docFile, "no match here\n", "utf8");

  const tOld = new Date("2025-01-01T00:00:00Z");
  const tNew = new Date("2026-01-01T00:00:00Z");
  await utimes(oldFile, tOld, tOld);
  await utimes(newFile, tNew, tNew);

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // glob sort_by=mtime puts newer.ts before older.ts
  const mtimeGlob = await fx.callTool("glob", {
    workspace_id: wsId,
    pattern: "src/*.ts",
    sort_by: "mtime",
  });
  assert.notEqual(mtimeGlob.isError, true);
  assert.deepEqual(mtimeGlob.structuredContent?.matches, ["src/newer.ts", "src/older.ts"]);

  // glob pipe alternation tolerance (*.ts|*.md)
  const pipeGlob = await fx.callTool("glob", {
    workspace_id: wsId,
    pattern: "*.ts|*.md",
  });
  assert.notEqual(pipeGlob.isError, true);
  assert.deepEqual(pipeGlob.structuredContent?.matches, ["README.md", "src/newer.ts", "src/older.ts"]);

  // grep files_with_matches via MCP tool
  const filesMode = await fx.callTool("grep", {
    workspace_id: wsId,
    pattern: "needle",
    output_mode: "files_with_matches",
  });
  assert.notEqual(filesMode.isError, true);
  assert.equal(filesMode.structuredContent?.output_mode, "files_with_matches");
  assert.deepEqual(filesMode.structuredContent?.files, ["src/newer.ts", "src/older.ts"]);

  // grep count mode via MCP tool
  const countMode = await fx.callTool("grep", {
    workspace_id: wsId,
    pattern: "needle",
    output_mode: "count",
  });
  assert.notEqual(countMode.isError, true);
  assert.equal(countMode.structuredContent?.output_mode, "count");
  assert.deepEqual(countMode.structuredContent?.counts, [
    { path: "src/older.ts", count: 3 },
    { path: "src/newer.ts", count: 1 },
  ]);

  // Verify Node fallback parity for both modes
  const nodeFiles = await grepWorkspace({
    pattern: "needle",
    searchRoot: fx.projectDir,
    workspaceRoot: fx.projectDir,
    outputMode: "files_with_matches",
    maxMatches: 20,
    forceNodeFallback: true,
  });
  assert.equal(nodeFiles.engine, "node");
  assert.deepEqual(nodeFiles.files, ["src/newer.ts", "src/older.ts"]);

  const nodeCounts = await grepWorkspace({
    pattern: "needle",
    searchRoot: fx.projectDir,
    workspaceRoot: fx.projectDir,
    outputMode: "count",
    maxMatches: 20,
    forceNodeFallback: true,
  });
  assert.equal(nodeCounts.engine, "node");
  assert.deepEqual(nodeCounts.counts, [
    { path: "src/older.ts", count: 3 },
    { path: "src/newer.ts", count: 1 },
  ]);
});

test("P1-3: open_workspace injects compact <=1.5KB Git and manifest snapshot and fails open on empty dirs", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  // 1. Empty non-git directory yields no snapshot (fail-open)
  const emptyOpen = await fx.callTool("open_workspace", { path: fx.projectDir });
  assert.notEqual(emptyOpen.isError, true);
  assert.equal(emptyOpen.structuredContent?.snapshot, undefined);

  // 2. Populate Git repo + package.json + pnpm-lock.yaml + go.mod
  await execFileAsync("git", ["init", "-b", "main"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: fx.projectDir });

  await writeFile(
    join(fx.projectDir, "package.json"),
    JSON.stringify({
      name: "demo-app",
      scripts: {
        dev: "tsx watch src/index.ts",
        build: "tsc",
        test: "tsx --test",
        typecheck: "tsc --noEmit",
      },
    }),
    "utf8",
  );
  await writeFile(join(fx.projectDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
  await writeFile(join(fx.projectDir, "go.mod"), "module example.com/demo\n\ngo 1.24\n", "utf8");
  await execFileAsync("git", ["add", "package.json", "pnpm-lock.yaml", "go.mod"], { cwd: fx.projectDir });
  await execFileAsync("git", ["commit", "-m", "feat: initial project setup"], { cwd: fx.projectDir });

  // Add 1 staged, 1 unstaged, 1 untracked
  await writeFile(join(fx.projectDir, "staged.txt"), "staged\n", "utf8");
  await execFileAsync("git", ["add", "staged.txt"], { cwd: fx.projectDir });
  await writeFile(join(fx.projectDir, "go.mod"), "module example.com/demo\n\ngo 1.24.1\n", "utf8");
  await writeFile(join(fx.projectDir, "untracked.txt"), "new\n", "utf8");

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  assert.notEqual(opened.isError, true);
  const snapshot = opened.structuredContent?.snapshot as {
    git?: { branch: string; staged: number; unstaged: number; untracked: number; recent_commits: string[] };
    project?: { manifests: string[]; package_manager?: string; scripts?: string[]; details?: string[] };
    summary: string;
    bytes: number;
  };
  assert.ok(snapshot, "Expected snapshot in open_workspace structuredContent");
  assert.ok(snapshot.bytes <= DEFAULT_SNAPSHOT_MAX_BYTES);
  assert.equal(snapshot.git?.branch, "main");
  assert.equal(snapshot.git?.staged, 1);
  assert.equal(snapshot.git?.unstaged, 1);
  assert.equal(snapshot.git?.untracked, 1);
  assert.equal(snapshot.git?.recent_commits.length, 1);
  assert.match(snapshot.git?.recent_commits[0] ?? "", /feat: initial project setup/);
  assert.equal(snapshot.project?.package_manager, "pnpm");
  assert.deepEqual(snapshot.project?.manifests, ["package.json", "go.mod"]);
  assert.deepEqual(snapshot.project?.scripts, ["dev", "build", "test", "typecheck"]);
  assert.match(opened.content[0]?.text ?? "", /Snapshot:/);
  assert.match(opened.content[0]?.text ?? "", /Git: main \[1 staged, 1 unstaged, 1 untracked\]/);

  // 3. Tight maxBytes cap enforces UTF-8 byte ceiling
  const capped = await collectWorkspaceSnapshot(fx.projectDir, { maxBytes: 120 });
  assert.ok(capped);
  assert.ok(Buffer.byteLength(capped.summary, "utf8") <= 120);
  assert.match(capped.summary, /\[snapshot truncated\]/);
});

test("P1-1: apply_edits supports atomic multi-file edits, best_effort partial commit, dry_run, and inline verify", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  await mkdir(join(fx.projectDir, "src"), { recursive: true });
  const fileA = join(fx.projectDir, "src", "a.ts");
  const fileB = join(fx.projectDir, "src", "b.ts");
  await writeFile(fileA, "export const a = 1;\n", "utf8");
  await writeFile(fileB, "export const b = 2;\n", "utf8");

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // 1. Atomic mode (default): one bad file aborts all writes (0 files modified)
  const atomicAbort = await fx.callTool("apply_edits", {
    workspace_id: wsId,
    files: [
      { path: "src/a.ts", edits: [{ old_text: "a = 1", new_text: "a = 10" }] },
      { path: "src/b.ts", edits: [{ old_text: "export const b = 999;", new_text: "export const b = 20;" }] },
    ],
  });
  assert.equal(atomicAbort.isError, true);
  assert.match(atomicAbort.content[0]?.text ?? "", /0\/2 files modified/);
  assert.match(atomicAbort.content[0]?.text ?? "", /Closest region in file/);
  assert.equal(await readFile(fileA, "utf8"), "export const a = 1;\n");
  assert.equal(await readFile(fileB, "utf8"), "export const b = 2;\n");

  // 2. dry_run validates without modifying disk or running verify
  const dryRun = await fx.callTool("apply_edits", {
    workspace_id: wsId,
    dry_run: true,
    verify: "exit 1",
    files: [
      { path: "src/a.ts", edits: [{ old_text: "a = 1", new_text: "a = 10" }] },
      { path: "src/c.ts", create: "export const c = 3;\n" },
    ],
  });
  assert.notEqual(dryRun.isError, true);
  assert.equal(dryRun.structuredContent?.dry_run, true);
  assert.equal(dryRun.structuredContent?.applied_count, 2);
  assert.equal(dryRun.structuredContent?.verify, undefined);
  assert.equal(await readFile(fileA, "utf8"), "export const a = 1;\n");

  // 3. Atomic multi-file commit (edit + create) with passing inline verify
  const atomicOk = await fx.callTool("apply_edits", {
    workspace_id: wsId,
    files: [
      { path: "src/a.ts", edits: [{ old_text: "a = 1", new_text: "a = 10" }] },
      { path: "src/c.ts", create: "export const c = 3;\n" },
    ],
    verify: "node -e 'process.exit(0)'",
  });
  assert.notEqual(atomicOk.isError, true);
  assert.equal(atomicOk.structuredContent?.applied_count, 2);
  assert.equal(atomicOk.structuredContent?.failed_count, 0);
  const okVerify = atomicOk.structuredContent?.verify as { passed: boolean; exit_code: number };
  assert.equal(okVerify.passed, true);
  assert.equal(okVerify.exit_code, 0);
  assert.equal(await readFile(fileA, "utf8"), "export const a = 10;\n");
  assert.equal(await readFile(join(fx.projectDir, "src", "c.ts"), "utf8"), "export const c = 3;\n");

  // 4. best_effort commits valid files, reports failure with hint, and runs failing verify with ANSI stripped
  const bestEffort = await fx.callTool("apply_edits", {
    workspace_id: wsId,
    best_effort: true,
    files: [
      { path: "src/b.ts", edits: [{ old_text: "b = 2", new_text: "b = 20" }] },
      { path: "src/a.ts", edits: [{ old_text: "nonexistent_symbol", new_text: "x" }] },
      { path: "src/c.ts", create: "export const c = 30;\n", overwrite: true },
    ],
    verify: "printf '\\033[31mTypeError: bad call\\033[0m\\n' >&2; exit 2",
  });
  assert.notEqual(bestEffort.isError, true);
  assert.equal(bestEffort.structuredContent?.applied_count, 2);
  assert.equal(bestEffort.structuredContent?.failed_count, 1);
  assert.equal(await readFile(fileB, "utf8"), "export const b = 20;\n");
  assert.equal(await readFile(join(fx.projectDir, "src", "c.ts"), "utf8"), "export const c = 30;\n");
  const failVerify = bestEffort.structuredContent?.verify as {
    passed: boolean;
    exit_code: number;
    output: string;
  };
  assert.equal(failVerify.passed, false);
  assert.equal(failVerify.exit_code, 2);
  assert.equal(failVerify.output.trim(), "TypeError: bad call");

  // 5. Duplicate paths & path escape are rejected
  const dupRes = await fx.callTool("apply_edits", {
    workspace_id: wsId,
    files: [
      { path: "src/a.ts", edits: [{ old_text: "a = 10", new_text: "a = 11" }] },
      { path: "./src/a.ts", edits: [{ old_text: "a = 10", new_text: "a = 12" }] },
    ],
  });
  assert.equal(dupRes.isError, true);
  assert.match(dupRes.content[0]?.text ?? "", /Duplicate target path/i);

  const escapeRes = await fx.callTool("apply_edits", {
    workspace_id: wsId,
    files: [{ path: "../outside/pwn.txt", create: "nope\n" }],
  });
  assert.equal(escapeRes.isError, true);
});

test("P1-2: batch_search runs concurrent grep/glob/git queries with per-query error isolation, read-only git guard, and shared budget", async (t) => {
  // 1. validateReadonlyGitArgs security guard unit tests
  assert.deepEqual(validateReadonlyGitArgs("status --short"), ["status", "--short"]);
  assert.deepEqual(validateReadonlyGitArgs("diff --stat"), ["diff", "--no-ext-diff", "--stat"]);
  assert.deepEqual(validateReadonlyGitArgs("log -n 3 --format='%h %s'"), ["log", "-n", "3", "--format=%h %s"]);
  assert.throws(() => validateReadonlyGitArgs("-c core.pager=sh status"), /Global git flags/i);
  assert.throws(() => validateReadonlyGitArgs("checkout main"), /Disallowed git subcommand/i);
  assert.throws(() => validateReadonlyGitArgs("branch -D feature"), /Mutating git branch/i);
  assert.throws(() => validateReadonlyGitArgs("branch new-branch"), /Positional arguments/i);
  assert.throws(() => validateReadonlyGitArgs("tag v1.0.0"), /requires --list/i);
  assert.throws(() => validateReadonlyGitArgs("remote add origin https://example.com"), /Disallowed git remote/i);
  assert.throws(() => validateReadonlyGitArgs("diff --output=/tmp/x"), /Disallowed git flag/i);
  // P2/H4 residual hardening: no-index / --contents / -O escape the workspace,
  // remote must be listing-only, and shortlog (stdin reader) is not whitelisted.
  assert.throws(() => validateReadonlyGitArgs("diff --no-index /etc/passwd /dev/null"), /Disallowed git flag/i);
  assert.throws(() => validateReadonlyGitArgs("diff --out=/tmp/x HEAD"), /Disallowed git flag/i);
  assert.throws(() => validateReadonlyGitArgs("blame --contents /etc/passwd src/app.ts"), /Disallowed git flag/i);
  assert.throws(() => validateReadonlyGitArgs("diff -O /tmp/revs HEAD"), /Disallowed git flag/i);
  assert.throws(() => validateReadonlyGitArgs("remote -v add foo https://evil.example"), /Disallowed git remote/i);
  assert.throws(() => validateReadonlyGitArgs("remote show origin"), /Disallowed git remote/i);
  assert.throws(() => validateReadonlyGitArgs("shortlog"), /Disallowed git subcommand/i);
  assert.throws(() => validateReadonlyGitArgs("shortlog HEAD"), /Disallowed git subcommand/i);
  assert.deepEqual(validateReadonlyGitArgs("remote"), ["remote"]);
  assert.deepEqual(validateReadonlyGitArgs("remote -v"), ["remote", "-v"]);

  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  await execFileAsync("git", ["init", "-b", "main"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: fx.projectDir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: fx.projectDir });

  await mkdir(join(fx.projectDir, "src"), { recursive: true });
  await writeFile(join(fx.projectDir, "src", "alpha.ts"), "export function findMe() { return 1; }\n", "utf8");
  await writeFile(join(fx.projectDir, "src", "beta.ts"), "export const other = 2;\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: fx.projectDir });
  await execFileAsync("git", ["commit", "-m", "feat: add alpha and beta"], { cwd: fx.projectDir });
  await writeFile(join(fx.projectDir, "src", "beta.ts"), "export const other = 3;\n// findMe\n", "utf8");

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // 2. Mixed batch with 3 valid queries + 2 invalid queries (isolated per-query errors)
  const batch = await fx.callTool("batch_search", {
    workspace_id: wsId,
    queries: [
      { type: "grep", pattern: "findMe", output_mode: "files_with_matches" },
      { type: "glob", pattern: "src/*.ts" },
      { type: "git", pattern: "log -n 1 --oneline" },
      { type: "git", pattern: "reset --hard HEAD" },
      { type: "grep", pattern: "TOP_SECRET", path: "../outside" },
    ],
  });
  assert.notEqual(batch.isError, true);
  assert.equal(batch.structuredContent?.total_queries, 5);
  assert.equal(batch.structuredContent?.succeeded, 3);
  assert.equal(batch.structuredContent?.failed, 2);

  const results = batch.structuredContent?.results as Array<{
    index: number;
    type: string;
    ok: boolean;
    summary: string;
    error?: string;
  }>;
  assert.equal(results.length, 5);
  assert.equal(results[0]?.ok, true);
  assert.match(results[0]?.summary ?? "", /src\/alpha\.ts/);
  assert.match(results[0]?.summary ?? "", /src\/beta\.ts/);

  assert.equal(results[1]?.ok, true);
  assert.match(results[1]?.summary ?? "", /Matched 2 file\(s\)/);

  assert.equal(results[2]?.ok, true);
  assert.match(results[2]?.summary ?? "", /feat: add alpha and beta/);

  assert.equal(results[3]?.ok, false);
  assert.match(results[3]?.error ?? "", /Disallowed git subcommand/i);

  assert.equal(results[4]?.ok, false);
  assert.match(results[4]?.error ?? "", /escapes|outside|access/i);

  // 3. Shared budget caps oversized sub-query output
  const bigLines = Array.from({ length: 120 }, (_, i) => `match_line_${i}_${"z".repeat(40)}`).join("\n") + "\n";
  await writeFile(join(fx.projectDir, "src", "big.txt"), bigLines, "utf8");
  const budgeted = await fx.callTool("batch_search", {
    workspace_id: wsId,
    max_output_bytes: 2_048,
    queries: [
      { type: "grep", pattern: "match_line_", max_results: 120 },
      { type: "git", pattern: "status --short" },
    ],
  });
  assert.notEqual(budgeted.isError, true);
  assert.equal(budgeted.structuredContent?.budget_truncated, true);
  const bResults = budgeted.structuredContent?.results as Array<{ ok: boolean; truncated: boolean; summary: string }>;
  assert.equal(bResults[0]?.truncated, true);
  assert.equal(bResults[1]?.ok, true);
  assert.match(bResults[1]?.summary ?? "", /big\.txt/);
});

test("P2-1: extractFileOutline supports TS/JS, Go, Python, Rust, Markdown and integrates with read_files mode='outline'", async (t) => {
  // 1. TypeScript outline (classes, methods, functions, interfaces, types, enums, comments/strings ignored)
  const tsLines = [
    "/* class FakeInComment { foo() {} } */",
    "export interface Config {",
    "  port: number;",
    "}",
    "export type Mode = 'a' | 'b';",
    "export enum Kind {",
    "  Alpha = 1,",
    "  Beta = 2,",
    "}",
    "export const DEFAULT_PORT = 7677;",
    "export class Server {",
    "  constructor(private readonly cfg: Config) {}",
    "  async start(): Promise<void> {",
    "    const fake = `function notReal() { }`;",
    "    if (fake.length > 0) {",
    "      return;",
    "    }",
    "  }",
    "}",
    "export async function createServer(cfg: Config): Promise<Server> {",
    "  return new Server(cfg);",
    "}",
    "const helper = (x: number) => {",
    "  return x + 1;",
    "};",
  ];
  const tsOutline = extractFileOutline("src/server.ts", tsLines);
  assert.equal(tsOutline.language, "typescript");
  assert.deepEqual(
    tsOutline.symbols.map((s) => [s.kind, s.name, s.start_line, s.end_line, s.depth]),
    [
      ["interface", "Config", 2, 4, 0],
      ["type", "Mode", 5, 5, 0],
      ["enum", "Kind", 6, 9, 0],
      ["const", "DEFAULT_PORT", 10, 10, 0],
      ["class", "Server", 11, 19, 0],
      ["constructor", "constructor", 12, 12, 1],
      ["method", "start", 13, 18, 1],
      ["function", "createServer", 20, 22, 0],
      ["function", "helper", 23, 25, 0],
    ],
  );

  // 2. Go outline (structs, interfaces, functions, receiver methods, raw strings ignored)
  const goLines = [
    "package main",
    "",
    "type Store interface {",
    "  Get(id string) string",
    "}",
    "type Server struct {",
    "  addr string",
    "}",
    "func (s *Server) Start() error {",
    "  raw := `func Fake() {`",
    "  _ = raw",
    "  return nil",
    "}",
    "func NewServer(addr string) *Server {",
    "  return &Server{addr: addr}",
    "}",
  ];
  const goOutline = extractFileOutline("cmd/main.go", goLines);
  assert.equal(goOutline.language, "go");
  assert.deepEqual(
    goOutline.symbols.map((s) => [s.kind, s.name, s.start_line, s.end_line]),
    [
      ["interface", "Store", 3, 5],
      ["struct", "Server", 6, 8],
      ["method", "Server.Start", 9, 13],
      ["function", "NewServer", 14, 16],
    ],
  );

  // 3. Python outline (indentation-based, docstrings & comments ignored)
  const pyLines = [
    "class Worker:",
    '    """',
    "    def fake_in_docstring():",
    "        pass",
    '    """',
    "    def __init__(self, name):",
    "        self.name = name",
    "",
    "    async def run(self):",
    "        # comment inside run",
    "        return self.name",
    "",
    "def top_level(x):",
    "    def nested(y):",
    "        return y * 2",
    "    return nested(x)",
  ];
  const pyOutline = extractFileOutline("worker.py", pyLines);
  assert.equal(pyOutline.language, "python");
  assert.deepEqual(
    pyOutline.symbols.map((s) => [s.kind, s.name, s.start_line, s.end_line, s.depth]),
    [
      ["class", "Worker", 1, 11, 0],
      ["method", "__init__", 6, 7, 1],
      ["method", "run", 9, 11, 1],
      ["function", "top_level", 13, 16, 0],
      ["function", "nested", 14, 15, 1],
    ],
  );

  // 4. Rust outline (lifetimes, nested block comments, impl/trait methods, macro_rules!)
  const rsLines = [
    "/* outer /* nested fn fake() {} */ end */",
    "pub struct Cache<'a> {",
    "    data: &'a str,",
    "}",
    "pub trait Store {",
    "    fn get(&self) -> &str;",
    "}",
    "impl<'a> Store for Cache<'a> {",
    "    fn get(&self) -> &str {",
    "        self.data",
    "    }",
    "}",
    "pub async fn boot() {",
    "    let ch = '{';",
    "    let _ = ch;",
    "}",
    "macro_rules! make_id {",
    "    ($x:expr) => { $x };",
    "}",
  ];
  const rsOutline = extractFileOutline("src/cache.rs", rsLines);
  assert.equal(rsOutline.language, "rust");
  assert.deepEqual(
    rsOutline.symbols.map((s) => [s.kind, s.name, s.start_line, s.end_line, s.depth]),
    [
      ["struct", "Cache", 2, 4, 0],
      ["trait", "Store", 5, 7, 0],
      ["method", "get", 6, 6, 1],
      ["impl", "Store for Cache<'a>", 8, 12, 0],
      ["method", "get", 9, 11, 1],
      ["function", "boot", 13, 16, 0],
      ["macro", "make_id", 17, 19, 0],
    ],
  );

  // 5. Markdown outline (headings & section end_line, ignoring fenced code blocks)
  const mdLines = [
    "# Title",
    "Intro paragraph.",
    "",
    "## Section A",
    "```bash",
    "# not a heading",
    "```",
    "### Sub A1",
    "Details.",
    "",
    "## Section B",
    "Final line.",
  ];
  const mdOutline = extractFileOutline("README.md", mdLines);
  assert.equal(mdOutline.language, "markdown");
  assert.deepEqual(
    mdOutline.symbols.map((s) => [s.kind, s.name, s.start_line, s.end_line, s.depth]),
    [
      ["h1", "Title", 1, 12, 0],
      ["h2", "Section A", 4, 9, 1],
      ["h3", "Sub A1", 8, 9, 2],
      ["h2", "Section B", 11, 12, 1],
    ],
  );
  assert.match(formatOutlineSymbols(mdOutline.symbols), /\[L1-L12\] h1 Title/);
  assert.match(formatOutlineSymbols(mdOutline.symbols), /  \[L4-L9\] h2 Section A/);

  // 6. MCP read_files integration: mixed modes + pagination + unknown/empty handling
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  await writeFile(join(fx.projectDir, "server.ts"), tsLines.join("\n") + "\n", "utf8");
  await writeFile(join(fx.projectDir, "notes.txt"), "plain text only\n", "utf8");
  await writeFile(join(fx.projectDir, "empty.ts"), "", "utf8");

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  const res = await fx.callTool("read_files", {
    workspace_id: wsId,
    files: [
      { path: "server.ts", mode: "outline", offset: 1, limit: 4 },
      { path: "server.ts", mode: "lines", offset: 20, limit: 3 },
      { path: "notes.txt", mode: "outline" },
      { path: "empty.ts", mode: "outline" },
    ],
  });
  assert.notEqual(res.isError, true);

  const items = res.structuredContent?.files as Array<{
    path: string;
    mode?: string;
    language?: string;
    symbols?: Array<{ name: string; kind: string; start_line: number; end_line: number }>;
    total_symbols?: number;
    total_lines?: number;
    truncated: boolean;
    next_offset?: number;
    content?: string;
  }>;
  assert.equal(items.length, 4);

  // Paginated outline
  assert.equal(items[0]?.mode, "outline");
  assert.equal(items[0]?.language, "typescript");
  assert.equal(items[0]?.total_symbols, 9);
  assert.equal(items[0]?.symbols?.length, 4);
  assert.equal(items[0]?.truncated, true);
  assert.equal(items[0]?.next_offset, 5);
  assert.match(items[0]?.content ?? "", /\[L2-L4\] interface Config/);

  // Targeted lines mode alongside outline mode
  assert.equal(items[1]?.mode, "lines");
  assert.match(items[1]?.content ?? "", /20: export async function createServer/);

  // Unknown language gracefully returns 0 symbols
  assert.equal(items[2]?.mode, "outline");
  assert.equal(items[2]?.language, "unknown");
  assert.equal(items[2]?.total_symbols, 0);
  assert.deepEqual(items[2]?.symbols, []);

  // Empty file gracefully returns 0 lines and 0 symbols
  assert.equal(items[3]?.mode, "outline");
  assert.equal(items[3]?.total_lines, 0);
  assert.equal(items[3]?.total_symbols, 0);
});

test("P2-2: exec_run and exec_poll compact mode collapses passing output and preserves failure traces", async (t) => {
  const fx = await createToolsFixture();
  t.after(() => fx.cleanup());

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // 1. Verbose passing command collapses to a single PASS summary line
  const passVerbose = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "printf 'line1\\nline2\\nline3\\n'",
    compact: true,
  });
  assert.notEqual(passVerbose.isError, true);
  assert.equal(passVerbose.structuredContent?.exit_code, 0);
  assert.equal(passVerbose.structuredContent?.collapsed, true);
  assert.equal(passVerbose.structuredContent?.output, "");
  assert.equal(passVerbose.structuredContent?.original_output_lines, 3);
  assert.equal(passVerbose.structuredContent?.original_output_bytes, 18);
  const passText = passVerbose.content[0]?.text ?? "";
  assert.match(passText, /^PASS \(exit 0, \d+ms, collapsed 3 lines \/ 18 bytes, session_id: \d+\)$/);
  assert.equal(passText.includes("\n"), false);

  // 2. Silent passing command reports no output
  const passSilent = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "true",
    compact: true,
  });
  assert.equal(passSilent.structuredContent?.collapsed, true);
  assert.equal(passSilent.structuredContent?.original_output_lines, 0);
  assert.equal(passSilent.structuredContent?.original_output_bytes, 0);
  assert.match(passSilent.content[0]?.text ?? "", /^PASS \(exit 0, \d+ms, no output, session_id: \d+\)$/);

  // 3. Failing command does NOT collapse and preserves full error output
  const failRes = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "echo 'Error: type mismatch at foo.ts:42' >&2; exit 2",
    compact: true,
  });
  assert.notEqual(failRes.isError, true);
  assert.equal(failRes.structuredContent?.exit_code, 2);
  assert.equal(failRes.structuredContent?.collapsed, false);
  assert.match(String(failRes.structuredContent?.output ?? ""), /Error: type mismatch at foo\.ts:42/);
  assert.match(failRes.content[0]?.text ?? "", /Error: type mismatch at foo\.ts:42/);

  // 4. Async running command is not collapsed while running, then collapses on exec_poll(compact=true)
  const started = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "sleep 0.2 && printf 'done-a\\ndone-b\\n'",
    yield_ms: 30,
    compact: true,
  });
  assert.equal(started.structuredContent?.running, true);
  assert.equal(started.structuredContent?.collapsed, false);
  const sessionId = Number(started.structuredContent?.session_id);

  let polled = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: sessionId,
    yield_ms: 5_000,
    compact: true,
  });
  for (let i = 0; i < 5 && polled.structuredContent?.running; i += 1) {
    polled = await fx.callTool("exec_poll", {
      workspace_id: wsId,
      session_id: sessionId,
      yield_ms: 5_000,
      compact: true,
    });
  }
  assert.equal(polled.structuredContent?.running, false);
  assert.equal(polled.structuredContent?.exit_code, 0);
  assert.equal(polled.structuredContent?.collapsed, true);
  assert.equal(polled.structuredContent?.output, "");
  assert.match(polled.content[0]?.text ?? "", /^PASS \(exit 0, \d+ms, .*, session_id: \d+\)$/);
});

test("P2-1 regression: TS/JS outline skips regex literal braces and parameter-list object braces", async () => {
  const tsEdgeLines = [
    "function withMultilineParamBraces(",
    "  input: string,",
    "  options: { strict?: boolean; count?: number } = {},",
    "): { ok: boolean } {",
    "  const ratio = 10 / 2;",
    "  const re =",
    "    /^(?:impl)\\s+(.+?)(?:\\s*\\{|$)/.exec(input);",
    "  const quantifier = /#{1,6}/.test(input);",
    "  return { ok: Boolean(re && quantifier && ratio > 0 && options) };",
    "}",
    "",
    "function afterRegexAndParams() {",
    "  return 42;",
    "}",
  ];

  const edgeOutline = extractFileOutline("src/edge.ts", tsEdgeLines);
  assert.deepEqual(
    edgeOutline.symbols.map((s) => [s.kind, s.name, s.start_line, s.end_line]),
    [
      ["function", "withMultilineParamBraces", 1, 10],
      ["function", "afterRegexAndParams", 12, 14],
    ],
  );

  // Dogfood: extractFileOutline on src/tools/outline.ts itself must find all top-level functions accurately
  const outlineSrc = await readFile(join(process.cwd(), "src", "tools", "outline.ts"), "utf8");
  const selfOutline = extractFileOutline(
    "src/tools/outline.ts",
    outlineSrc.replace(/\r?\n$/, "").split(/\r?\n/),
  );
  const byName = new Map(selfOutline.symbols.map((s) => [s.name, s]));
  const findBlockSym = byName.get("findBraceBlockEnd");
  assert.ok(findBlockSym, "findBraceBlockEnd should be present");
  assert.ok(
    findBlockSym.end_line - findBlockSym.start_line > 30,
    `findBraceBlockEnd range too short: L${findBlockSym.start_line}-L${findBlockSym.end_line}`,
  );
  assert.ok(byName.has("measureIndent"), "measureIndent should not be swallowed by extractRustOutline");
  assert.ok(byName.has("computePythonTripleQuoteMask"), "computePythonTripleQuoteMask should be present");
  assert.ok(byName.has("extractPythonOutline"), "extractPythonOutline should be present");
  assert.ok(byName.has("extractMarkdownOutline"), "extractMarkdownOutline should be present");
});

test("remote MCP optimizations: water-filling batch budgets and AbortSignal early yield on ProcessSessionManager", async (t) => {
  // 1. Water-filling gives unused budget from empty/short queries to large queries
  const budgets = allocateWaterFillingBudgets([20, 30, 20, 15_000], 10_000);
  assert.equal(budgets[0], 20);
  assert.equal(budgets[1], 30);
  assert.equal(budgets[2], 20);
  assert.equal(budgets[3], 9_930);

  // 2. AbortSignal ends exec wait window immediately without killing the background process
  const mgr = new ProcessSessionManager();
  t.after(() => mgr.shutdown());

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);
  const startedAt = performance.now();
  const snap = await mgr.start({
    workspaceId: "ws_abort",
    workspaceRoot: process.cwd(),
    command: "sleep 3",
    cwd: process.cwd(),
    yieldMs: 5_000,
    signal: ac.signal,
  });
  const elapsed = performance.now() - startedAt;
  assert.equal(snap.running, true);
  assert.ok(elapsed < 1_500, `expected early yield on abort, took ${elapsed}ms`);

  const killed = await mgr.kill("ws_abort", snap.sessionId);
  assert.equal(killed.terminated, true);
});

test("P1-1: formatProcessToolResponse reports spawn/kill anomalies instead of 'code unknown'", async () => {
  const snap: ProcessSnapshot = {
    sessionId: 42,
    running: false,
    output: "",
    outputTruncated: false,
    wallTimeMs: 70,
    abnormalExit: true,
  };

  const res = formatProcessToolResponse(snap, 32 * 1024);
  const text = res.content[0]!.text;
  assert.match(text, /WITHOUT a status code/);
  assert.match(text, /retry once/);
  // Conditional spreads in the tool response do not surface in TS's inferred
  // literal type, so widen to a record for the optional-field assertions.
  const structured = res.structuredContent as Record<string, unknown>;
  assert.equal(structured.abnormal_exit, true);
  assert.equal(structured.exit_code, undefined);
  assert.equal(structured.signal, undefined);
});

test("P3: tools/list and instructions stay within serialized byte budgets for compact and full core profiles", async (t) => {
  const compactFx = await createToolsFixture(32 * 1024, { toolProfile: "compact", agentdEnabled: false });
  t.after(() => compactFx.cleanup());
  const fullFx = await createToolsFixture(32 * 1024, { toolProfile: "full", agentdEnabled: false });
  t.after(() => fullFx.cleanup());

  const measure = async (fx: McpTestFixture, toolProfile: "compact" | "full") => {
    const resp = await fx.sendRpc("tools/list", {});
    const result = resp.result as {
      tools: Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
        outputSchema?: Record<string, unknown>;
      }>;
    };
    const tools = result.tools;
    return {
      count: tools.length,
      totalBytes: Buffer.byteLength(JSON.stringify(result), "utf8"),
      inputSchemaBytes: tools.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item.inputSchema ?? {}), "utf8"), 0),
      outputSchemaBytes: tools.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item.outputSchema ?? {}), "utf8"), 0),
      descriptionBytes: tools.reduce((sum, item) => sum + Buffer.byteLength(item.description ?? "", "utf8"), 0),
      maxSingleDescriptionBytes: Math.max(...tools.map((item) => Buffer.byteLength(item.description ?? "", "utf8"))),
      instructionsBytes: Buffer.byteLength(buildGemspaceInstructions({ toolProfile, subagentEnabled: false }), "utf8"),
    };
  };

  const compact = await measure(compactFx, "compact");
  const full = await measure(fullFx, "full");

  assert.equal(compact.count, 8);
  assert.equal(full.count, 13);

  // Guard core compact surface (with ~15% headroom above measured baseline)
  assert.ok(compact.totalBytes <= 27_500, `compact totalBytes=${compact.totalBytes} exceeded 27500`);
  assert.ok(compact.inputSchemaBytes <= 11_000, `compact inputSchemaBytes=${compact.inputSchemaBytes} exceeded 11000`);
  assert.ok(compact.outputSchemaBytes <= 12_000, `compact outputSchemaBytes=${compact.outputSchemaBytes} exceeded 12000`);
  assert.ok(compact.descriptionBytes <= 2_700, `compact descriptionBytes=${compact.descriptionBytes} exceeded 2700`);
  assert.ok(compact.instructionsBytes <= 1_300, `compact instructionsBytes=${compact.instructionsBytes} exceeded 1300`);
  assert.ok(compact.maxSingleDescriptionBytes <= 600, `single tool description exceeded 600 bytes: ${compact.maxSingleDescriptionBytes}`);

  // Guard core full surface
  assert.ok(full.totalBytes <= 38_000, `full totalBytes=${full.totalBytes} exceeded 38000`);
  assert.ok(full.inputSchemaBytes <= 16_000, `full inputSchemaBytes=${full.inputSchemaBytes} exceeded 16000`);
  assert.ok(full.outputSchemaBytes <= 15_000, `full outputSchemaBytes=${full.outputSchemaBytes} exceeded 15000`);
  assert.ok(full.descriptionBytes <= 4_200, `full descriptionBytes=${full.descriptionBytes} exceeded 4200`);
  assert.ok(full.instructionsBytes <= 1_500, `full instructionsBytes=${full.instructionsBytes} exceeded 1500`);

  // Compact profile must remain materially smaller than full
  assert.ok(compact.totalBytes < full.totalBytes);
  assert.ok(compact.instructionsBytes < full.instructionsBytes);
});

test("P1: batch_search relaxes max_results for single-query lookups to match standalone glob/grep limits", async (t) => {
  const fx = await createToolsFixture(64 * 1024, { toolProfile: "compact", agentdEnabled: false });
  t.after(() => fx.cleanup());

  await mkdir(join(fx.projectDir, "many"), { recursive: true });
  await Promise.all(
    Array.from({ length: 240 }, (_, i) =>
      writeFile(join(fx.projectDir, "many", `file-${String(i).padStart(3, "0")}.txt`), `marker_${i}\n`, "utf8"),
    ),
  );

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // Single glob query can request > 200 matches (up to 1000)
  const singleGlob = await fx.callTool("batch_search", {
    workspace_id: wsId,
    queries: [{ type: "glob", pattern: "many/*.txt", max_results: 300 }],
  });
  assert.notEqual(singleGlob.isError, true);
  const singleRes = (singleGlob.structuredContent?.results as Array<{ summary: string; truncated: boolean }>)[0]!;
  assert.equal(singleRes.truncated, false);
  assert.match(singleRes.summary, /Matched 240 file\(s\)/);

  // Multi-query batch clamps sub-queries at 200
  const multiGlob = await fx.callTool("batch_search", {
    workspace_id: wsId,
    queries: [
      { type: "glob", pattern: "many/*.txt", max_results: 300 },
      { type: "glob", pattern: "nonexistent/*.md" },
    ],
  });
  assert.notEqual(multiGlob.isError, true);
  const multiRes = (multiGlob.structuredContent?.results as Array<{ summary: string; truncated: boolean }>)[0]!;
  assert.equal(multiRes.truncated, true);
  assert.match(multiRes.summary, /showing first 200/);
});

test("R2 & R4: read_files water-filling + line-boundary pagination + 700-line default, and high-confidence copied line-number edit hint", async (t) => {
  assert.equal(DEFAULT_READ_LINES, 700);
  const fx = await createToolsFixture(16 * 1024, { toolProfile: "compact", agentdEnabled: false });
  t.after(() => fx.cleanup());

  // 1. Water-filling: 3 tiny files + 1 medium 500-line file under 16 KiB -> full medium file fits cleanly without static-division truncation
  await writeFile(join(fx.projectDir, "a.ts"), "export const a = 1;\n", "utf8");
  await writeFile(join(fx.projectDir, "b.ts"), "export const b = 2;\n", "utf8");
  await writeFile(join(fx.projectDir, "c.ts"), "export const c = 3;\n", "utf8");
  const mediumLines = Array.from({ length: 500 }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n") + "\n";
  await writeFile(join(fx.projectDir, "medium.ts"), mediumLines, "utf8");

  // 650-line file fits within DEFAULT_READ_LINES (700) in a single read
  const largeLines = Array.from({ length: 650 }, (_, i) => `x${i + 1}`).join("\n") + "\n";
  await writeFile(join(fx.projectDir, "sixfifty.txt"), largeLines, "utf8");

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  const waterFill = await fx.callTool("read_files", {
    workspace_id: wsId,
    files: [
      { path: "a.ts" },
      { path: "b.ts" },
      { path: "c.ts" },
      { path: "medium.ts" },
    ],
  });
  assert.notEqual(waterFill.isError, true);
  assert.equal(waterFill.structuredContent?.budget_truncated, false);
  const wfFiles = waterFill.structuredContent?.files as Array<{ path: string; end_line?: number; truncated: boolean }>;
  const med = wfFiles.find((f) => f.path === "medium.ts");
  assert.equal(med?.truncated, false);
  assert.equal(med?.end_line, 500);

  // Single read of 650 lines completes in one pass with default limit
  const singlePass = await fx.callTool("read_files", {
    workspace_id: wsId,
    files: [{ path: "sixfifty.txt" }],
  });
  const sf = (singlePass.structuredContent?.files as Array<{ end_line?: number; truncated: boolean; next_offset?: number }>)[0]!;
  assert.equal(sf.truncated, false);
  assert.equal(sf.end_line, 650);
  assert.equal(sf.next_offset, undefined);

  // 2. Line-boundary truncation resumes seamlessly from next_offset with zero skipped/duplicated lines
  const wideFile = Array.from({ length: 400 }, (_, i) => `row_${String(i + 1).padStart(3, "0")}_${"z".repeat(70)}`).join("\n") + "\n";
  await writeFile(join(fx.projectDir, "wide.txt"), wideFile, "utf8");
  const page1 = await fx.callTool("read_files", {
    workspace_id: wsId,
    files: [{ path: "wide.txt" }],
  });
  const p1 = (page1.structuredContent?.files as Array<{ content: string; end_line: number; next_offset?: number; truncated: boolean }>)[0]!;
  assert.equal(p1.truncated, true);
  assert.equal(p1.next_offset, p1.end_line + 1);
  assert.ok(!p1.content.includes("truncated"));

  const page2 = await fx.callTool("read_files", {
    workspace_id: wsId,
    files: [{ path: "wide.txt", offset: p1.next_offset, limit: 10 }],
  });
  const p2 = (page2.structuredContent?.files as Array<{ content: string; start_line: number }>)[0]!;
  assert.equal(p2.start_line, p1.end_line + 1);
  assert.match(p2.content, new RegExp(`^${p1.end_line + 1}: row_${String(p1.end_line + 1).padStart(3, "0")}_`));

  // 3. R4: Copied line-number prefix hint (single-line + multi-line), never silent rewrite, no false positive
  const source = "alpha();\nconst answer = 42;\nreturn answer;\n";
  assert.throws(
    () =>
      applyExactEdits(source, [
        { old_text: "2: const answer = 42;\n3: return answer;", new_text: "const answer = 99;\nreturn answer;" },
      ]),
    /copied line-number prefixes/i,
  );
  assert.throws(
    () =>
      applyExactEdits(source, [
        { old_text: "   2: const answer = 42;", new_text: "const answer = 99;" },
      ]),
    /copied line-number prefixes/i,
  );

  // Fixture that legitimately contains numeric keys "1: foo" should NOT trigger false-positive hint on a typo
  const yamlLike = "1: alpha\n2: beta\n";
  assert.throws(
    () => applyExactEdits(yamlLike, [{ old_text: "1: gamma", new_text: "1: delta" }]),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.doesNotMatch(err.message, /copied line-number prefixes/i);
      return true;
    },
  );
});

test("R3: exec_poll replays exited session archives with offset_bytes/tail_bytes, enforces global caps, and links apply_edits(verify) session_id", async (t) => {
  const fx = await createToolsFixture(8 * 1024, { toolProfile: "compact", agentdEnabled: false });
  t.after(() => fx.cleanup());

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // 1. Run a command whose ANSI-colored output exceeds max_output_bytes (2048), then replay without re-running
  const run = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: `node -e 'for (let i = 1; i <= 180; i++) console.log("\\x1b[32mLINE_" + String(i).padStart(3, "0") + "_中文_" + "x".repeat(30) + "\\x1b[0m")'`,
    max_output_bytes: 2048,
  });
  assert.notEqual(run.isError, true);
  assert.equal(run.structuredContent?.running, false);
  assert.equal(run.structuredContent?.output_truncated, true);
  const sid = Number(run.structuredContent?.session_id);
  const totalArchived = Number(run.structuredContent?.total_output_bytes);
  assert.ok(totalArchived > 5_000, `expected >5000 archived bytes, got ${totalArchived}`);

  // Read middle section via offset_bytes (UTF-8 safe, ANSI stripped, non-destructive)
  const mid1 = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: sid,
    offset_bytes: 2500,
    max_output_bytes: 1500,
  });
  assert.notEqual(mid1.isError, true);
  assert.equal(mid1.structuredContent?.replayed, true);
  assert.equal(mid1.structuredContent?.total_output_bytes, totalArchived);
  assert.ok(!String(mid1.structuredContent?.output).includes("\uFFFD"));
  assert.ok(!String(mid1.structuredContent?.output).includes("\x1b["));
  assert.match(String(mid1.structuredContent?.output), /LINE_0/);

  // Re-reading same offset is idempotent (side-effect free)
  const mid2 = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: sid,
    offset_bytes: 2500,
    max_output_bytes: 1500,
  });
  assert.equal(mid2.structuredContent?.output, mid1.structuredContent?.output);

  // tail_bytes reads the very end of the archive
  const tail = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: sid,
    tail_bytes: 1024,
  });
  assert.equal(tail.structuredContent?.replayed, true);
  assert.match(String(tail.structuredContent?.output), /LINE_180_中文_/);
  assert.equal(tail.structuredContent?.output_end_bytes, totalArchived);

  // Negative validation: stdin + offset_bytes and offset_bytes + tail_bytes are rejected with -32602
  const badMix1 = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: sid,
    stdin: "hi",
    offset_bytes: 0,
  });
  assert.equal(badMix1.isError, true);
  assert.match(badMix1.content[0]?.text ?? "", /Cannot combine stdin/i);
  const badMix2 = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: sid,
    offset_bytes: 0,
    tail_bytes: 1024,
  });
  assert.equal(badMix2.isError, true);
  assert.match(badMix2.content[0]?.text ?? "", /at most one of offset_bytes or tail_bytes/i);

  // 2. apply_edits(verify) failure surfaces session_id on truncated failure so exec_poll can replay it
  const editVerify = await fx.callTool("apply_edits", {
    workspace_id: wsId,
    files: [{ path: "target.txt", create: "hello\n" }],
    verify: `node -e 'for (let i = 1; i <= 300; i++) console.log("VERIFY_ERR_" + String(i).padStart(3, "0") + "_" + "y".repeat(40)); process.exit(1)'`,
  });
  assert.notEqual(editVerify.isError, true);
  const verifyMeta = editVerify.structuredContent?.verify as { session_id: number; output_truncated: boolean };
  assert.equal(verifyMeta.output_truncated, true);
  assert.match(editVerify.content[0]?.text ?? "", new RegExp(`session_id: ${verifyMeta.session_id}`));

  const verifyReplay = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: verifyMeta.session_id,
    offset_bytes: 4000,
    max_output_bytes: 2048,
  });
  assert.notEqual(verifyReplay.isError, true);
  assert.equal(verifyReplay.structuredContent?.replayed, true);
  assert.match(String(verifyReplay.structuredContent?.output), /VERIFY_ERR_/);

  // 3. Global completed-session retention cap evicts oldest completed sessions via LRU
  const cappedMgr = new ProcessSessionManager({
    maxRetainedCompletedSessions: 2,
    maxRetainedSessionBytes: 8 * 1024,
    maxTotalRetainedBytes: 16 * 1024,
  });
  t.after(() => cappedMgr.shutdown());
  const s1 = await cappedMgr.start({ workspaceId: "ws_cap", workspaceRoot: process.cwd(), command: "echo one", cwd: process.cwd() });
  const s2 = await cappedMgr.start({ workspaceId: "ws_cap", workspaceRoot: process.cwd(), command: "echo two", cwd: process.cwd() });
  // Touch s1 so s2 becomes LRU
  await cappedMgr.poll({ workspaceId: "ws_cap", sessionId: s1.sessionId, offsetBytes: 0 });
  const s3 = await cappedMgr.start({ workspaceId: "ws_cap", workspaceRoot: process.cwd(), command: "echo three", cwd: process.cwd() });
  await assert.rejects(
    () => cappedMgr.poll({ workspaceId: "ws_cap", sessionId: s2.sessionId, offsetBytes: 0 }),
    /does not exist/,
  );
  const s1Replay = await cappedMgr.poll({ workspaceId: "ws_cap", sessionId: s1.sessionId, offsetBytes: 0 });
  assert.match(s1Replay.output, /one/);
  const s3Replay = await cappedMgr.poll({ workspaceId: "ws_cap", sessionId: s3.sessionId, offsetBytes: 0 });
  assert.match(s3Replay.output, /three/);

  // 4. close_workspace clears retained completed sessions for that workspace
  await fx.callTool("close_workspace", { workspace_id: wsId });
  const afterClose = await fx.callTool("exec_poll", { workspace_id: wsId, session_id: sid, offset_bytes: 0 });
  assert.equal(afterClose.isError, true);
});

test("R1: exec_run cmds runs sequential commands in one shell without short-circuiting, preserves state, handles early exit & async poll", async (t) => {
  if (process.platform === "win32") return;

  // Wrapper sanity check
  const script = composeCommandBatch(["echo hi # comment", "false"], "deadbeef");
  assert.match(script, /^exec 2>&1\n/);
  assert.match(script, /__GS_START_deadbeef_1__/);
  assert.match(script, /__GS_END_deadbeef_2_RC=%d__/);

  const fx = await createToolsFixture(16 * 1024, { toolProfile: "compact", agentdEnabled: false });
  t.after(() => fx.cleanup());
  await mkdir(join(fx.projectDir, "sub"), { recursive: true });

  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  // 1. Mutual exclusion validation (-32602)
  const both = await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "true",
    cmds: ["true"],
  });
  assert.equal(both.isError, true);
  assert.match(both.content[0]?.text ?? "", /exactly one of 'command' or 'cmds'/i);
  const neither = await fx.callTool("exec_run", {
    workspace_id: wsId,
  });
  assert.equal(neither.isError, true);
  assert.match(neither.content[0]?.text ?? "", /exactly one of 'command' or 'cmds'/i);

  // 2. Preserves cwd + env across steps, does NOT short-circuit on failure, reports first non-zero exit code,
  //    handles trailing comments, no-newline printf, and stderr without leaking internal markers
  const batch = await fx.callTool("exec_run", {
    workspace_id: wsId,
    cmds: [
      "cd sub && export GS_VAR=hello # trailing comment",
      "echo 'boom on stderr' >&2; (exit 3)",
      "printf 'dir=%s val=%s' \"$(basename \"$PWD\")\" \"$GS_VAR\"",
      "(exit 7)",
    ],
    compact: true,
  });
  assert.notEqual(batch.isError, true);
  assert.equal(batch.structuredContent?.running, false);
  assert.equal(batch.structuredContent?.exit_code, 3);
  assert.equal(batch.structuredContent?.collapsed, false);
  const text = batch.content[0]?.text ?? "";
  assert.ok(!text.includes("__GS_START_"), "internal start markers must never leak");
  assert.ok(!text.includes("__GS_END_"), "internal end markers must never leak");
  assert.match(text, /boom on stderr/);
  const steps = batch.structuredContent?.steps as Array<{
    index: number;
    status: string;
    exit_code?: number;
    output?: string;
  }>;
  assert.equal(steps.length, 4);
  assert.equal(steps[0]?.status, "ok");
  assert.equal(steps[0]?.exit_code, 0);
  assert.equal(steps[1]?.status, "failed");
  assert.equal(steps[1]?.exit_code, 3);
  assert.match(steps[1]?.output ?? "", /boom on stderr/);
  assert.equal(steps[2]?.status, "ok");
  assert.equal(steps[2]?.exit_code, 0);
  // In compact mode, passing steps omit verbose output
  assert.equal(steps[2]?.output, undefined);
  assert.equal(steps[3]?.status, "failed");
  assert.equal(steps[3]?.exit_code, 7);

  // Non-compact preserves exact no-newline step output
  const exactBatch = await fx.callTool("exec_run", {
    workspace_id: wsId,
    cmds: [
      "cd sub && export GS_VAR=world",
      "printf 'dir=%s val=%s' \"$(basename \"$PWD\")\" \"$GS_VAR\"",
    ],
  });
  const exactSteps = exactBatch.structuredContent?.steps as Array<{ output?: string; status: string }>;
  assert.equal(exactSteps[1]?.output, "dir=sub val=world");

  // 3. compact=true collapses all-passing batch into a single PASS line
  const allPass = await fx.callTool("exec_run", {
    workspace_id: wsId,
    cmds: ["echo ok1", "echo ok2"],
    compact: true,
  });
  assert.equal(allPass.structuredContent?.exit_code, 0);
  assert.equal(allPass.structuredContent?.collapsed, true);
  assert.match(allPass.content[0]?.text ?? "", /^PASS \(2\/2 cmds exit 0, \d+ms, collapsed .*, session_id: \d+\)$/);

  // 4. Early shell termination (`exit 5`) marks subsequent steps as skipped
  const earlyExit = await fx.callTool("exec_run", {
    workspace_id: wsId,
    cmds: ["echo before-exit; exit 5", "echo never-runs"],
  });
  assert.equal(earlyExit.structuredContent?.exit_code, 5);
  const earlySteps = earlyExit.structuredContent?.steps as Array<{ status: string; exit_code?: number }>;
  assert.equal(earlySteps[0]?.status, "failed");
  assert.equal(earlySteps[0]?.exit_code, 5);
  assert.equal(earlySteps[1]?.status, "skipped");

  // 5. Async yield_ms -> exec_poll strips markers and completes cleanly with large output in step 1
  const asyncBatch = await fx.callTool("exec_run", {
    workspace_id: wsId,
    cmds: [
      "node -e 'console.log(\"A\".repeat(40000))'",
      "sleep 0.25; echo step2-done",
    ],
    yield_ms: 40,
    max_output_bytes: 2048,
  });
  assert.equal(asyncBatch.structuredContent?.running, true);
  assert.ok(!String(asyncBatch.content[0]?.text).includes("__GS_"));
  const asyncSid = Number(asyncBatch.structuredContent?.session_id);

  let polled = await fx.callTool("exec_poll", {
    workspace_id: wsId,
    session_id: asyncSid,
    yield_ms: 5_000,
  });
  for (let i = 0; i < 5 && polled.structuredContent?.running; i += 1) {
    polled = await fx.callTool("exec_poll", {
      workspace_id: wsId,
      session_id: asyncSid,
      yield_ms: 5_000,
    });
  }
  assert.equal(polled.structuredContent?.running, false);
  assert.equal(polled.structuredContent?.exit_code, 0);
  assert.ok(!String(polled.content[0]?.text).includes("__GS_"));
  const polledSteps = polled.structuredContent?.steps as Array<{ status: string; output?: string }>;
  assert.equal(polledSteps.length, 2);
  assert.equal(polledSteps[0]?.status, "ok");
  assert.equal(polledSteps[1]?.status, "ok");
  assert.match(polledSteps[1]?.output ?? "", /step2-done/);
});

test("Review round-2 fixes: pre-step syntax errors, replay clamping & tail hint, water-filling 16-file 4KiB read, batch archive cleanliness, trimmed line-number prefix, and verify launch isolation", async (t) => {
  // 1. allocateWaterFillingBudgets never over-allocates or starves tail items under tight budgets
  const tight = allocateWaterFillingBudgets([300, 300, 300, 300], 1_000);
  assert.deepEqual(tight, [250, 250, 250, 250]);
  const cappedBySize = allocateWaterFillingBudgets([400, 5_000, 5_000], 3_000);
  assert.equal(cappedBySize[0], 400);
  assert.equal(cappedBySize[1], 1_300);
  assert.equal(cappedBySize[2], 1_300);

  // 2. read_files with 4 KiB outputBudgetBytes and 16 files >256B returns useful slices for all 16 files (zero dropped)
  const smallFx = await createToolsFixture(4 * 1024, { toolProfile: "compact", agentdEnabled: false });
  t.after(() => smallFx.cleanup());
  const fileNames: string[] = [];
  for (let i = 1; i <= 16; i += 1) {
    const name = `f${String(i).padStart(2, "0")}.txt`;
    fileNames.push(name);
    const body = Array.from({ length: 20 }, (_, j) => `line_${j + 1}_${"a".repeat(20)}`).join("\n") + "\n";
    await writeFile(join(smallFx.projectDir, name), body, "utf8");
  }
  const openedSmall = await smallFx.callTool("open_workspace", { path: smallFx.projectDir });
  const smallWsId = String(openedSmall.structuredContent?.workspace_id);

  const read16 = await smallFx.callTool("read_files", {
    workspace_id: smallWsId,
    files: fileNames.map((path) => ({ path })),
  });
  assert.notEqual(read16.isError, true);
  const read16Items = read16.structuredContent?.files as Array<{
    path: string;
    content?: string;
    end_line?: number;
    next_offset?: number;
    error?: string;
  }>;
  assert.equal(read16Items.length, 16);
  for (const item of read16Items) {
    assert.equal(item.error, undefined, `expected ${item.path} not to be omitted`);
    assert.ok((item.content ?? "").length > 0, `expected content for ${item.path}`);
    assert.ok(typeof item.end_line === "number" && item.end_line >= 1);
    assert.equal(item.next_offset, item.end_line + 1);
  }

  // 3. exec_poll replay clamps window to outputBudgetBytes (no middle drop) and emits accurate tail_bytes hint
  const bigRun = await smallFx.callTool("exec_run", {
    workspace_id: smallWsId,
    command: `node -e 'for (let i = 1; i <= 300; i++) console.log("ROW_" + String(i).padStart(3, "0") + "_" + "q".repeat(25))'`,
    max_output_bytes: 2048,
  });
  const bigSid = Number(bigRun.structuredContent?.session_id);
  const totalArchived = Number(bigRun.structuredContent?.total_output_bytes);
  assert.ok(totalArchived > 8_000);

  // Requesting default max_output_bytes (24 KiB) under 4 KiB outputBudgetBytes must clamp cleanly without middle omission
  const replayPage1 = await smallFx.callTool("exec_poll", {
    workspace_id: smallWsId,
    session_id: bigSid,
    offset_bytes: 0,
  });
  assert.notEqual(replayPage1.isError, true);
  assert.ok(!(replayPage1.content[0]?.text ?? "").includes("[truncated"), "replay must not middle-truncate");
  const end1 = Number(replayPage1.structuredContent?.output_end_bytes);
  assert.ok(end1 > 0 && end1 <= 4 * 1024 - 512, `expected clamped end <= 3584, got ${end1}`);
  assert.match(replayPage1.content[0]?.text ?? "", new RegExp(`exec_poll\\(offset_bytes=${end1}\\)`));

  // tail_bytes replay reaches totalBytes so must NOT advise offset_bytes=totalBytes
  const replayTail = await smallFx.callTool("exec_poll", {
    workspace_id: smallWsId,
    session_id: bigSid,
    tail_bytes: 1500,
  });
  assert.equal(replayTail.structuredContent?.output_end_bytes, totalArchived);
  assert.doesNotMatch(replayTail.content[0]?.text ?? "", new RegExp(`offset_bytes=${totalArchived}\\)`));
  assert.match(replayTail.content[0]?.text ?? "", /earlier bytes 0-\d+ available via exec_poll\(offset_bytes=0\)/);

  // 4. exec_run(cmds) surfaces shell syntax error before step 1 instead of swallowing it, and produces clean archive without extra blank lines
  if (process.platform !== "win32") {
    const syntaxFail = await smallFx.callTool("exec_run", {
      workspace_id: smallWsId,
      cmds: ["echo 'unterminated", "echo after"],
    });
    assert.notEqual(syntaxFail.isError, true);
    assert.notEqual(syntaxFail.structuredContent?.exit_code, 0);
    assert.match(syntaxFail.content[0]?.text ?? "", /syntax error|unexpected|unmatched|EOF/i);

    const cleanBatch = await smallFx.callTool("exec_run", {
      workspace_id: smallWsId,
      cmds: ["echo alpha", "echo beta"],
    });
    const cleanSid = Number(cleanBatch.structuredContent?.session_id);
    const cleanArchive = await smallFx.callTool("exec_poll", {
      workspace_id: smallWsId,
      session_id: cleanSid,
      offset_bytes: 0,
    });
    assert.equal(cleanArchive.structuredContent?.output, "alpha\nbeta\n");

    // Batch with grandchild keeping stdio open still resolves running steps on exit without prematurely breaking stream
    const gcBatch = await smallFx.callTool("exec_run", {
      workspace_id: smallWsId,
      cmds: ["echo step1-ok", "(sleep 0.25) & echo step2-ok"],
      yield_ms: 5_000,
    });
    assert.equal(gcBatch.structuredContent?.running, false);
    assert.equal(gcBatch.structuredContent?.exit_code, 0);
    const gcSteps = gcBatch.structuredContent?.steps as Array<{ status: string }>;
    assert.equal(gcSteps[0]?.status, "ok");
    assert.equal(gcSteps[1]?.status, "ok");
  }

  // 5. detectCopiedLineNumberPrefix handles trimmed empty line numbers ("11:")
  const multiWithBlank = "first();\n\nsecond();\n";
  assert.throws(
    () =>
      applyExactEdits(multiWithBlank, [
        { old_text: "1: first();\n2:\n3: second();", new_text: "first();\n\nthird();" },
      ]),
    /copied line-number prefixes/i,
  );

  // 6. apply_edits create counts POSIX 1-line file with trailing newline as +1 (not +2), and isolates verify launch failures
  const created1 = await smallFx.callTool("apply_edits", {
    workspace_id: smallWsId,
    files: [{ path: "one-line.txt", create: "hello\n" }],
  });
  assert.equal(created1.structuredContent?.total_additions, 1);

  // Fill all 16 active sessions so verify launch throws, and verify committed file edits are STILL reported
  const bgIds: number[] = [];
  if (process.platform !== "win32") {
    try {
      for (let i = 0; i < 16; i += 1) {
        const bg = await smallFx.callTool("exec_run", {
          workspace_id: smallWsId,
          command: "sleep 30",
          yield_ms: 0,
        });
        assert.equal(bg.structuredContent?.running, true);
        bgIds.push(Number(bg.structuredContent?.session_id));
      }
      const verifyLaunchFail = await smallFx.callTool("apply_edits", {
        workspace_id: smallWsId,
        files: [{ path: "committed-despite-verify-err.txt", create: "saved\n" }],
        verify: "echo should-fail-to-start",
      });
      assert.notEqual(verifyLaunchFail.isError, true);
      assert.equal(verifyLaunchFail.structuredContent?.applied_count, 1);
      assert.match(String(verifyLaunchFail.structuredContent?.verify_error ?? ""), /Maximum of 16/);
      assert.match(verifyLaunchFail.content[0]?.text ?? "", /already written to disk/i);
      assert.equal(await readFile(join(smallFx.projectDir, "committed-despite-verify-err.txt"), "utf8"), "saved\n");
    } finally {
      for (const id of bgIds) {
        await smallFx.callTool("exec_kill", { workspace_id: smallWsId, session_id: id, signal: "SIGKILL" });
      }
    }
  }
});

test("Server observability & defaults: 40s exec yield default, requestId correlation, bodyMs/handlerMs/toolName, tool metrics, and debug probe levels", async (t) => {
  assert.equal(DEFAULT_EXEC_RUN_YIELD_MS, 40_000);
  assert.equal(DEFAULT_EXEC_POLL_YIELD_MS, 40_000);

  const fx = await createToolsFixture(16 * 1024, {
    toolProfile: "compact",
    agentdEnabled: false,
    toolCalls: true,
    requests: true,
  });
  t.after(() => fx.cleanup());

  const records: LogRecord[] = [];
  const unregister = registerLogObserver(fx.running.config.logging, (rec) => {
    records.push(rec);
  });
  t.after(unregister);

  // 1. Routine probes (/healthz 200, GET /mcp 405, notifications/initialized 202) log at debug level
  const healthRes = await fetch(`${fx.baseUrl}/healthz`);
  assert.equal(healthRes.status, 200);
  const getMcpRes = await fetch(`${fx.baseUrl}/mcp`, {
    method: "GET",
    headers: { Authorization: `Bearer ${fx.token}` },
  });
  assert.equal(getMcpRes.status, 405);
  const notifRes = await fetch(`${fx.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${fx.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notifRes.status, 202);

  const healthLog = records.find((r) => r.event === "http_request" && r.fields.path === "/healthz");
  assert.equal(healthLog?.level, "debug");
  const get405Log = records.find((r) => r.event === "http_request" && r.fields.method === "GET" && r.fields.path === "/mcp");
  assert.equal(get405Log?.level, "debug");
  const notifLog = records.find((r) => r.event === "http_request" && r.fields.rpcMethod === "notifications/initialized");
  assert.equal(notifLog?.level, "debug");

  // 2. Open workspace and test batch_search all-failed -> warn + success=false + firstError + requestId correlation
  const opened = await fx.callTool("open_workspace", { path: fx.projectDir });
  const wsId = String(opened.structuredContent?.workspace_id);

  records.length = 0;
  await fx.callTool("batch_search", {
    workspace_id: wsId,
    queries: [{ type: "git", pattern: "push origin main" }],
  });

  const bsToolLog = records.find((r) => r.event === "tool_call" && r.fields.tool === "batch_search");
  const bsHttpLog = records.find((r) => r.event === "http_request" && r.fields.toolName === "batch_search");
  assert.ok(bsToolLog && bsHttpLog);
  assert.equal(bsToolLog.level, "warn");
  assert.equal(bsToolLog.fields.success, false);
  assert.equal(bsToolLog.fields.failed, 1);
  assert.deepEqual(bsToolLog.fields.queryTypes, ["git"]);
  assert.match(String(bsToolLog.fields.firstError), /Disallowed git subcommand/);
  assert.ok(typeof bsToolLog.fields.responseBytes === "number" && bsToolLog.fields.responseBytes > 0);
  assert.equal(bsToolLog.fields.requestId, bsHttpLog.fields.requestId);
  assert.equal(bsHttpLog.level, "info");
  assert.equal(typeof bsHttpLog.fields.bodyMs, "number");
  assert.equal(typeof bsHttpLog.fields.handlerMs, "number");
  assert.ok(typeof bsHttpLog.fields.resBytes === "number" && bsHttpLog.fields.resBytes > 0);

  // 3. read_files logs budget/error metrics and marks all-failed reads as success=false
  records.length = 0;
  await fx.callTool("read_files", {
    workspace_id: wsId,
    files: [{ path: "does-not-exist.ts" }],
  });
  const rfFailLog = records.find((r) => r.event === "tool_call" && r.fields.tool === "read_files");
  assert.ok(rfFailLog);
  assert.equal(rfFailLog.level, "warn");
  assert.equal(rfFailLog.fields.success, false);
  assert.equal(rfFailLog.fields.errorCount, 1);
  assert.deepEqual(rfFailLog.fields.modes, ["lines"]);
  assert.ok(typeof rfFailLog.fields.firstError === "string" && rfFailLog.fields.firstError.length > 0);

  // 4. exec_run logs compact/collapsed/outputTruncated/responseBytes
  records.length = 0;
  await fx.callTool("exec_run", {
    workspace_id: wsId,
    command: "printf 'a\\nb\\n'",
    compact: true,
  });
  const execLog = records.find((r) => r.event === "tool_call" && r.fields.tool === "exec_run");
  assert.ok(execLog);
  assert.equal(execLog.fields.compact, true);
  assert.equal(execLog.fields.collapsed, true);
  assert.equal(execLog.fields.outputTruncated, false);
  assert.ok(typeof execLog.fields.responseBytes === "number" && execLog.fields.responseBytes > 0);
});
