import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  defaultGemspaceConfig,
  loadConfig,
  writeGemspaceAuth,
  writeGemspaceConfig,
} from "../src/config.js";
import { GemspaceDatabase } from "../src/db.js";
import { createApp } from "../src/http/app.js";
import {
  MaintenanceScheduler,
  runMaintenanceSweep,
} from "../src/runtime/maintenance.js";
import { ProcessSessionManager } from "../src/runtime/process-sessions.js";
import { WorkspaceRegistry } from "../src/workspace/registry.js";

const execFileAsync = promisify(execFile);
const BIN_PATH = resolve(process.cwd(), "bin/gemspace.js");

function testResourceUrl(): string {
  return ["http", "://", "127.0.0.1:7677", "/mcp"].join("");
}

function testRedirectUrl(): string {
  return ["https", "://", ["gemini", "google", "com"].join("."), "/callback"].join("");
}

async function createMaintenanceFixture() {
  const root = await mkdtemp(join(tmpdir(), "gemspace-maint-test-"));
  const allowedRoot = join(root, "allowed");
  const repoDir = join(allowedRoot, "repo");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const worktreeRoot = join(allowedRoot, ".gemspace-worktrees");
  // Isolate from any real gemspace server on the default port (7677) so the
  // cleanup CLI's live-server probe sees a truly idle fixture port.
  const port = 24_000 + Math.floor(Math.random() * 2_000);

  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "maint@gemspace.invalid"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Maint Test"], { cwd: repoDir });
  await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoDir });

  const base = defaultGemspaceConfig();
  writeGemspaceConfig(configDir, {
    ...base,
    server: { ...base.server, port },
    storage: { stateDir },
    workspaces: { allowedRoots: [allowedRoot], worktreeRoot },
    logging: { ...base.logging, level: "silent", requests: false, toolCalls: false },
    agentd: { ...base.agentd, enabled: false },
    maintenance: {
      enabled: true,
      cleanupIntervalSeconds: 60,
      staleWorktreeTtlHours: 24,
      pruneOnStartup: false,
    },
  });
  writeGemspaceAuth(configDir, "maint-owner-token-1234567890");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  };
  const config = loadConfig(env);

  return {
    root,
    repoDir,
    configDir,
    stateDir,
    worktreeRoot,
    env,
    config,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

// Creates a realistic orphan: a genuine git worktree with gemspace naming whose
// workspace session no longer exists in the state DB.
async function createAbandonedWorktree(
  repoDir: string,
  worktreeRoot: string,
  wsId: string,
): Promise<string> {
  const target = join(worktreeRoot, `repo-${wsId}`);
  await execFileAsync("git", ["worktree", "add", "--detach", "--", target, "HEAD"], {
    cwd: repoDir,
  });
  return target;
}

function seedTokens(db: GemspaceDatabase, nowSeconds: number): void {
  const clientId = "maint-client";
  const resource = testResourceUrl();
  db.saveClient({
    client_id: clientId,
    client_id_issued_at: nowSeconds - 10_000,
    redirect_uris: [testRedirectUrl()],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });

  // Expired pair
  db.saveTokenPair({
    accessTokenHash: createHash("sha256").update("expired-at").digest("base64url"),
    accessToken: {
      clientId,
      scopes: ["gemspace"],
      expiresAt: nowSeconds - 60,
      resource,
    },
    refreshTokenHash: createHash("sha256").update("expired-rt").digest("base64url"),
    refreshToken: {
      clientId,
      scopes: ["gemspace"],
      expiresAt: nowSeconds - 10,
      resource,
    },
  });

  // Valid pair
  db.saveTokenPair({
    accessTokenHash: createHash("sha256").update("valid-at").digest("base64url"),
    accessToken: {
      clientId,
      scopes: ["gemspace"],
      expiresAt: nowSeconds + 3600,
      resource,
    },
    refreshTokenHash: createHash("sha256").update("valid-rt").digest("base64url"),
    refreshToken: {
      clientId,
      scopes: ["gemspace"],
      expiresAt: nowSeconds + 7200,
      resource,
    },
  });
}

test("runMaintenanceSweep supports dry-run and prunes expired tokens, stale worktrees, and orphan directories", async (t) => {
  const fx = await createMaintenanceFixture();
  t.after(() => fx.cleanup());

  const db = new GemspaceDatabase(fx.stateDir);
  t.after(() => db.close());
  const workspaces = new WorkspaceRegistry(fx.config, db);

  const nowMs = Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  seedTokens(db, nowSeconds);

  // Create two managed worktrees: one stale (>48h idle) and one fresh
  const staleWt = await workspaces.openWorkspace({ path: fx.repoDir, mode: "worktree" });
  const freshWt = await workspaces.openWorkspace({ path: fx.repoDir, mode: "worktree" });

  const staleIso = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
  db.touchWorkspaceSession(staleWt.workspace.id, staleIso);

  // Create an abandoned managed worktree inside worktreeRoot (no session in DB)
  const orphanDir = await createAbandonedWorktree(fx.repoDir, fx.worktreeRoot, "ws_deadbeef01");

  // 1. Dry run reports everything without deleting
  const dry = await runMaintenanceSweep(
    { config: fx.config, db, workspaces },
    { dryRun: true, nowMs },
  );
  assert.equal(dry.dryRun, true);
  assert.equal(dry.accessTokensRemoved, 1);
  assert.equal(dry.refreshTokensRemoved, 1);
  assert.deepEqual(dry.staleWorktreesClosed, [staleWt.workspace.canonicalRoot]);
  assert.equal(dry.orphanedWorktreesPruned.length, 1);
  assert.equal(dry.errors.length, 0);

  // Everything still exists on disk and in DB after dry-run
  assert.equal(existsSync(staleWt.workspace.canonicalRoot), true);
  assert.equal(existsSync(freshWt.workspace.canonicalRoot), true);
  assert.equal(existsSync(orphanDir), true);
  assert.ok(db.getAccessToken(createHash("sha256").update("expired-at").digest("base64url")));

  // 2. Real sweep cleans expired tokens, stale worktree, and orphan dir while preserving fresh items
  const actual = await runMaintenanceSweep(
    { config: fx.config, db, workspaces },
    { dryRun: false, nowMs },
  );
  assert.equal(actual.dryRun, false);
  assert.equal(actual.accessTokensRemoved, 1);
  assert.equal(actual.refreshTokensRemoved, 1);
  assert.deepEqual(actual.staleWorktreesClosed, [staleWt.workspace.canonicalRoot]);
  assert.equal(actual.orphanedWorktreesPruned.length, 1);
  assert.equal(actual.errors.length, 0);

  assert.equal(existsSync(staleWt.workspace.canonicalRoot), false);
  assert.equal(existsSync(orphanDir), false);
  assert.equal(existsSync(freshWt.workspace.canonicalRoot), true, "Fresh active worktree must remain");

  assert.equal(db.getAccessToken(createHash("sha256").update("expired-at").digest("base64url")), undefined);
  assert.equal(db.getRefreshToken(createHash("sha256").update("expired-rt").digest("base64url")), undefined);
  assert.ok(db.getAccessToken(createHash("sha256").update("valid-at").digest("base64url")));
  assert.ok(db.getRefreshToken(createHash("sha256").update("valid-rt").digest("base64url")));
  assert.equal(db.getWorkspaceSession(staleWt.workspace.id)?.status, "closed");
  assert.equal(db.getWorkspaceSession(freshWt.workspace.id)?.status, "active");
});

test("MaintenanceScheduler deduplicates concurrent sweeps and integrates cleanly with createApp lifecycle", async (t) => {
  const fx = await createMaintenanceFixture();
  t.after(() => fx.cleanup());

  const app = createApp({ config: fx.config });
  t.after(() => app.close());

  assert.equal(app.maintenance.getLastSweep(), undefined);
  const [r1, r2] = await Promise.all([
    app.maintenance.runNow(),
    app.maintenance.runNow(),
  ]);
  assert.strictEqual(r1, r2, "Concurrent maintenance sweeps should share the in-flight promise");
  const lastSweep = app.maintenance.getLastSweep();
  assert.ok(lastSweep, "MaintenanceScheduler should record lastSweep summary");
  assert.equal(lastSweep.errorCount, 0);

  const standalone = new MaintenanceScheduler({
    config: fx.config,
    db: app.db,
    workspaces: app.workspaces,
  });
  standalone.start();
  await standalone.stop();
});

test("P0-3 stale worktree cleanup skips uncommitted changes unless dirtyStalePolicy=force", async (t) => {
  const fx = await createMaintenanceFixture();
  t.after(() => fx.cleanup());

  const db = new GemspaceDatabase(fx.stateDir);
  t.after(() => db.close());
  const workspaces = new WorkspaceRegistry(fx.config, db);

  const nowMs = Date.now();
  const dirtyWt = await workspaces.openWorkspace({ path: fx.repoDir, mode: "worktree" });

  // Uncommitted change inside the worktree
  await writeFile(join(dirtyWt.workspace.canonicalRoot, "uncommitted.txt"), "precious\n", "utf8");

  // Mark stale (>48h idle)
  const staleIso = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
  db.touchWorkspaceSession(dirtyWt.workspace.id, staleIso);

  // 1. Default policy: dirty stale worktree is skipped, files preserved
  const skipSweep = await runMaintenanceSweep(
    { config: fx.config, db, workspaces },
    { dryRun: false, nowMs },
  );
  assert.deepEqual(skipSweep.staleWorktreesClosed, []);
  assert.deepEqual(skipSweep.skippedDirtyWorktrees, [dirtyWt.workspace.canonicalRoot]);
  assert.equal(
    await readFile(join(dirtyWt.workspace.canonicalRoot, "uncommitted.txt"), "utf8"),
    "precious\n",
    "Uncommitted work must never be destroyed by the default policy",
  );

  // 2. dry-run with policy skipped: also reports (and deletes nothing)
  const drySkip = await runMaintenanceSweep(
    { config: fx.config, db, workspaces },
    { dryRun: true, nowMs, dirtyStalePolicy: "force" },
  );
  assert.deepEqual(drySkip.staleWorktreesClosed, [dirtyWt.workspace.canonicalRoot]);
  assert.equal(existsSync(join(dirtyWt.workspace.canonicalRoot, "uncommitted.txt")), true);

  // 3. Explicit force policy removes the dirty worktree
  const forceSweep = await runMaintenanceSweep(
    { config: fx.config, db, workspaces },
    { dirtyStalePolicy: "force", dryRun: false, nowMs },
  );
  assert.deepEqual(forceSweep.staleWorktreesClosed, [dirtyWt.workspace.canonicalRoot]);
  assert.equal(forceSweep.skippedDirtyWorktrees.length, 0);
  assert.equal(existsSync(dirtyWt.workspace.canonicalRoot), false);
});

test("P1-3: runNow chains different-options sweeps instead of collapsing them", async (t) => {
  const fx = await createMaintenanceFixture();
  t.after(() => fx.cleanup());

  const db = new GemspaceDatabase(fx.stateDir);
  t.after(() => db.close());
  const workspaces = new WorkspaceRegistry(fx.config, db);
  const scheduler = new MaintenanceScheduler({ config: fx.config, db, workspaces });

  // Identical default options deduplicate onto the in-flight sweep
  const [d1, d2] = await Promise.all([scheduler.runNow(), scheduler.runNow()]);
  assert.strictEqual(d1, d2);

  // A dry-run started during a real sweep must keep its own semantics
  // instead of silently receiving the real sweep's result (and vice versa).
  const [real, dry] = await Promise.all([
    scheduler.runNow(),
    scheduler.runNow({ dryRun: true }),
  ]);
  assert.equal(real.dryRun, false);
  assert.equal(dry.dryRun, true);
  assert.notStrictEqual(real, dry);
});

test("runMaintenanceSweep skips stale worktrees with active running processes", async (t) => {
  const fx = await createMaintenanceFixture();
  t.after(() => fx.cleanup());

  const db = new GemspaceDatabase(fx.stateDir);
  t.after(() => db.close());
  const workspaces = new WorkspaceRegistry(fx.config, db);
  const processSessions = new ProcessSessionManager();
  t.after(() => processSessions.shutdown());

  const nowMs = Date.now();
  const busyWt = await workspaces.openWorkspace({ path: fx.repoDir, mode: "worktree" });
  const idleWt = await workspaces.openWorkspace({ path: fx.repoDir, mode: "worktree" });

  // Mark both worktrees stale (>48h old)
  const staleIso = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
  db.touchWorkspaceSession(busyWt.workspace.id, staleIso);
  db.touchWorkspaceSession(idleWt.workspace.id, staleIso);

  // Start a running process inside busyWt
  await processSessions.start({
    workspaceId: busyWt.workspace.id,
    workspaceRoot: busyWt.workspace.canonicalRoot,
    command: "sleep 30",
    cwd: busyWt.workspace.canonicalRoot,
    yieldMs: 120,
  });

  const sweep = await runMaintenanceSweep(
    { config: fx.config, db, workspaces, processSessions },
    { dryRun: false, nowMs },
  );

  assert.deepEqual(sweep.staleWorktreesClosed, [idleWt.workspace.canonicalRoot]);
  assert.deepEqual(sweep.skippedBusyWorktrees, [busyWt.workspace.canonicalRoot]);
  assert.equal(existsSync(idleWt.workspace.canonicalRoot), false);
  assert.equal(existsSync(busyWt.workspace.canonicalRoot), true, "Busy worktree must not be pruned");
  assert.equal(db.getWorkspaceSession(busyWt.workspace.id)?.status, "active");
});

test("P0-1: gemspace cleanup refuses worktree cleanup while a server is live unless --force", async (t) => {
  const fx = await createMaintenanceFixture();
  t.after(() => fx.cleanup());

  // One stale worktree to clean up
  const db = new GemspaceDatabase(fx.stateDir);
  const workspaces = new WorkspaceRegistry(fx.config, db);
  const staleWt = await workspaces.openWorkspace({ path: fx.repoDir, mode: "worktree" });
  db.touchWorkspaceSession(
    staleWt.workspace.id,
    new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString(),
  );
  db.close();

  // A live server bound to the configured host:port
  const app = createApp({ config: fx.config });
  t.after(() => app.close());
  const listener = app.app.listen(fx.config.port, "127.0.0.1");
  t.after(() => new Promise((res, rej) => listener.close((e) => (e ? rej(e) : res(undefined)))));
  await once(listener, "listening");
  t.after(() => listener.closeAllConnections());

  // 1. Without --force: refusal, exit code non-zero, nothing deleted
  const refuse = await execFileAsync(
    process.execPath,
    [BIN_PATH, "cleanup", "--json"],
    { env: fx.env },
  ).then(
    (out) => ({ ok: true as const, out }),
    (err) => ({ ok: false as const, err }),
  );
  assert.equal(refuse.ok, false, "cleanup must exit non-zero while a server is live");
  assert.match(refuse.err.stderr, /Refusing worktree cleanup/);
  assert.equal(existsSync(staleWt.workspace.canonicalRoot), true, "Nothing may be pruned on refusal");

  // 2. With --force: proceeds and performs the cleanup
  const forced = await execFileAsync(
    process.execPath,
    [BIN_PATH, "cleanup", "--json", "--force"],
    { env: fx.env },
  );
  const forcedJson = JSON.parse(forced.stdout) as { staleWorktreesClosed: string[]; errors: string[] };
  assert.deepEqual(forcedJson.staleWorktreesClosed, [staleWt.workspace.canonicalRoot]);
  assert.equal(forcedJson.errors.length, 0);
  assert.equal(existsSync(staleWt.workspace.canonicalRoot), false);
});

test("CLI gemspace cleanup supports --dry-run, --tokens-only, and full cleanup over JSON output", async (t) => {
  const fx = await createMaintenanceFixture();
  t.after(() => fx.cleanup());

  // Seed expired token + stale worktree + orphan directory
  const db = new GemspaceDatabase(fx.stateDir);
  const workspaces = new WorkspaceRegistry(fx.config, db);
  const nowSeconds = Math.floor(Date.now() / 1000);
  seedTokens(db, nowSeconds);
  const staleWt = await workspaces.openWorkspace({ path: fx.repoDir, mode: "worktree" });
  db.touchWorkspaceSession(
    staleWt.workspace.id,
    new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString(),
  );
  const orphanDir = await createAbandonedWorktree(fx.repoDir, fx.worktreeRoot, "ws_cafecafe01");
  db.close();

  // 1. --dry-run --json
  const dryOut = await execFileAsync(
    process.execPath,
    [BIN_PATH, "cleanup", "--dry-run", "--json"],
    { env: fx.env },
  );
  const dryJson = JSON.parse(dryOut.stdout) as {
    dryRun: boolean;
    accessTokensRemoved: number;
    refreshTokensRemoved: number;
    staleWorktreesClosed: string[];
    orphanedWorktreesPruned: string[];
  };
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.accessTokensRemoved, 1);
  assert.equal(dryJson.refreshTokensRemoved, 1);
  assert.equal(dryJson.staleWorktreesClosed.length, 1);
  assert.equal(dryJson.orphanedWorktreesPruned.length, 1);
  assert.equal(existsSync(orphanDir), true);

  // 2. --tokens-only --json prunes tokens only
  const tokensOnlyOut = await execFileAsync(
    process.execPath,
    [BIN_PATH, "cleanup", "--tokens-only", "--json"],
    { env: fx.env },
  );
  const tokensJson = JSON.parse(tokensOnlyOut.stdout) as {
    accessTokensRemoved: number;
    refreshTokensRemoved: number;
    staleWorktreesClosed: string[];
    orphanedWorktreesPruned: string[];
  };
  assert.equal(tokensJson.accessTokensRemoved, 1);
  assert.equal(tokensJson.refreshTokensRemoved, 1);
  assert.equal(tokensJson.staleWorktreesClosed.length, 0);
  assert.equal(tokensJson.orphanedWorktreesPruned.length, 0);
  assert.equal(existsSync(orphanDir), true);

  // 3. Full cleanup removes stale worktree & orphan dir
  const fullOut = await execFileAsync(
    process.execPath,
    [BIN_PATH, "cleanup", "--json"],
    { env: fx.env },
  );
  const fullJson = JSON.parse(fullOut.stdout) as {
    accessTokensRemoved: number;
    refreshTokensRemoved: number;
    staleWorktreesClosed: string[];
    orphanedWorktreesPruned: string[];
    errors: string[];
  };
  assert.equal(fullJson.accessTokensRemoved, 0);
  assert.equal(fullJson.refreshTokensRemoved, 0);
  assert.equal(fullJson.staleWorktreesClosed.length, 1);
  assert.equal(fullJson.orphanedWorktreesPruned.length, 1);
  assert.equal(fullJson.errors.length, 0);
  assert.equal(existsSync(staleWt.workspace.canonicalRoot), false);
  assert.equal(existsSync(orphanDir), false);
});
