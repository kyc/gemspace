import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { GemspaceDatabase } from "../src/db.js";
import { AGENTD_PROTOCOL_VERSION, resolveAgentdPaths } from "../src/runtime/agentd-client.js";

const execFileAsync = promisify(execFile);
const BIN_PATH = resolve(process.cwd(), "bin/gemspace.js");

function localOrigin(port: number): string {
  return ["http", "://", `127.0.0.1:${port}`].join("");
}

test("CLI bin/gemspace.js supports init, doctor, and serve lifecycle", async (t) => {
  assert.ok(existsSync(BIN_PATH), "bin/gemspace.js should exist");

  const tempRoot = await mkdtemp(join(tmpdir(), "gemspace-cli-test-"));
  const configDir = join(tempRoot, "config");
  const stateDir = join(tempRoot, "state");

  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  };

  // 1. init --json creates config.json and auth.json
  const initOut = await execFileAsync(process.execPath, [
    BIN_PATH,
    "init",
    "--allowed-root", tempRoot,
    "--state-dir", stateDir,
    "--json",
  ], { env: baseEnv });

  const initJson = JSON.parse(initOut.stdout) as {
    configWritten: boolean;
    authWritten: boolean;
    ownerToken?: string;
    port: number;
    toolProfile: string;
    agentdEnabled: boolean;
  };
  assert.equal(initJson.configWritten, true);
  assert.equal(initJson.authWritten, true);
  assert.ok(initJson.ownerToken && initJson.ownerToken.length >= 16);
  assert.equal(initJson.port, 7677);
  assert.equal(initJson.toolProfile, "compact");
  assert.equal(initJson.agentdEnabled, false);

  const writtenCfg = JSON.parse(await readFile(join(configDir, "config.json"), "utf8")) as {
    server: { toolProfile: string };
    agentd: { enabled: boolean };
  };
  assert.equal(writtenCfg.server.toolProfile, "compact");
  assert.equal(writtenCfg.agentd.enabled, false);

  // 2. Second init without --force preserves existing files and does not rotate owner token
  const authBefore = await readFile(join(configDir, "auth.json"), "utf8");
  const initAgain = await execFileAsync(process.execPath, [
    BIN_PATH,
    "init",
    "--json",
  ], { env: baseEnv });
  const initAgainJson = JSON.parse(initAgain.stdout) as {
    configWritten: boolean;
    authWritten: boolean;
    ownerToken?: string;
  };
  assert.equal(initAgainJson.configWritten, false);
  assert.equal(initAgainJson.authWritten, false);
  assert.equal(initAgainJson.ownerToken, undefined);
  assert.equal(await readFile(join(configDir, "auth.json"), "utf8"), authBefore);

  // 3. doctor --json passes offline checks (switch config port away from 7677 so doctor does not probe a live local server)
  const testPort = 17677 + Math.floor(Math.random() * 1000);
  const cfgPath = join(configDir, "config.json");
  const initialCfg = JSON.parse(await readFile(cfgPath, "utf8")) as { server: { port: number } };
  initialCfg.server.port = testPort;
  await writeFile(cfgPath, `${JSON.stringify(initialCfg, null, 2)}\n`, { mode: 0o600 });

  const doctorOut = await execFileAsync(process.execPath, [
    BIN_PATH,
    "doctor",
    "--json",
  ], { env: baseEnv });
  const doctorJson = JSON.parse(doctorOut.stdout) as {
    ok: boolean;
    checks: Array<{ name: string; status: string }>;
  };
  assert.equal(doctorJson.ok, true);
  assert.equal(doctorJson.checks.find((c) => c.name === "config")?.status, "ok");
  assert.equal(doctorJson.checks.find((c) => c.name === "auth")?.status, "ok");
  assert.equal(doctorJson.checks.find((c) => c.name === "sqlite_state")?.status, "ok");

  // 4. serve on an ephemeral test port responds on /healthz and shuts down cleanly on SIGTERM
  const child = spawn(process.execPath, [
    BIN_PATH,
    "serve",
    "--port", String(testPort),
  ], {
    env: baseEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });

  try {
    const healthUrl = `${localOrigin(testPort)}/healthz`;
    let healthRes: Response | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        healthRes = await fetch(healthUrl, { signal: AbortSignal.timeout(500) });
        if (healthRes.ok) break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    assert.ok(healthRes && healthRes.ok, `Server did not become healthy. stdout=${stdout}`);
    const body = (await healthRes.json()) as { ok?: boolean; name?: string; diagnostics?: unknown };
    assert.equal(body.ok, true);
    assert.equal(body.name, "gemspace");
    assert.equal(body.diagnostics, undefined, "Default /healthz must omit diagnostics");

    // Loopback /healthz?details=1 exposes runtime diagnostics
    const detailRes = await fetch(`${healthUrl}?details=1`, { signal: AbortSignal.timeout(1_000) });
    assert.equal(detailRes.status, 200);
    const detailBody = (await detailRes.json()) as {
      ok?: boolean;
      diagnostics?: {
        activeWorkspaces?: number;
        activeProcesses?: number;
        oauthClients?: { registered?: number; max?: number };
      };
    };
    assert.equal(detailBody.ok, true);
    assert.equal(typeof detailBody.diagnostics?.activeWorkspaces, "number");
    assert.equal(typeof detailBody.diagnostics?.activeProcesses, "number");
    assert.equal(typeof detailBody.diagnostics?.oauthClients?.max, "number");

    // Proxied /healthz?details=1 must NOT leak diagnostics
    const proxiedRes = await fetch(`${healthUrl}?details=1`, {
      headers: { "x-forwarded-for": "203.0.113.10" },
      signal: AbortSignal.timeout(1_000),
    });
    assert.equal(proxiedRes.status, 200);
    const proxiedBody = (await proxiedRes.json()) as { diagnostics?: unknown };
    assert.equal(proxiedBody.diagnostics, undefined);

    // Verify `doctor --check-live` reports diagnostics against testPort
    const liveDoctorOut = await execFileAsync(process.execPath, [
      BIN_PATH,
      "doctor",
      "--check-live",
      "--json",
    ], { env: baseEnv });
    const liveDoctorJson = JSON.parse(liveDoctorOut.stdout) as {
      ok: boolean;
      checks: Array<{ name: string; status: string; detail: string }>;
    };
    assert.equal(liveDoctorJson.ok, true);
    const liveCheck = liveDoctorJson.checks.find((c) => c.name === "live_healthz");
    assert.equal(liveCheck?.status, "ok");
    assert.match(liveCheck?.detail ?? "", /workspaces=\d+/);
    assert.match(liveCheck?.detail ?? "", /oauthClients=\d+\/\d+/);
  } finally {
    child.kill("SIGTERM");
    const exitCode = await new Promise<number | null>((resolveExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolveExit(null);
      }, 4_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
    assert.equal(exitCode, 0);
  }
});

test("CLI serve --port preserves explicit publicBaseUrl and doctor probes configured agentd.stateDir", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "gemspace-cli-regress-"));
  const configDir = join(tempRoot, "config");
  const stateDir = join(tempRoot, "state");
  const customAgentdDir = join(tempRoot, "custom-agentd");
  const publicUrl = ["https", "://", ["tunnel", "example", "invalid"].join(".")].join("");

  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  // Start a lightweight Protocol v9 mock daemon in customAgentdDir
  const paths = resolveAgentdPaths(customAgentdDir);
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  const secret = randomBytes(32).toString("hex");
  await writeFile(paths.secretPath, `${secret}\n`, { mode: 0o600 });

  const mockServer = createNetServer((socket) => {
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      const req = JSON.parse(buf.slice(0, idx)) as { requestId: string; method: string };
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
    });
  });
  await new Promise<void>((res, rej) => {
    mockServer.once("error", rej);
    mockServer.listen(paths.socketPath, () => res());
  });
  t.after(() => new Promise<void>((res) => mockServer.close(() => res())));

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    DEVSPACE_STATE_DIR: customAgentdDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  };

  // 1. init with explicit --public-url, isolated test port, and --enable-agentd
  const isolatedPort = 20677 + Math.floor(Math.random() * 1000);
  await execFileAsync(process.execPath, [
    BIN_PATH,
    "init",
    "--allowed-root", tempRoot,
    "--state-dir", stateDir,
    "--port", String(isolatedPort),
    "--public-url", publicUrl,
    "--enable-agentd",
  ], { env: baseEnv });

  // 2. doctor probes customAgentdDir and detects live protocol v9 + worktree_subagent_root warning
  const doctorOut = await execFileAsync(process.execPath, [
    BIN_PATH,
    "doctor",
    "--json",
  ], { env: baseEnv });
  const report = JSON.parse(doctorOut.stdout) as {
    ok: boolean;
    checks: Array<{ name: string; status: string; detail: string }>;
  };
  assert.equal(report.ok, true);
  const agentdCheck = report.checks.find((c) => c.name === "devspace_agentd");
  assert.equal(agentdCheck?.status, "ok");
  assert.match(agentdCheck?.detail ?? "", /protocol v9/i);
  assert.ok(agentdCheck?.detail.includes(customAgentdDir));

  // P1-2: init auto-enables loopback proxy trust for non-loopback HTTPS origins,
  // and doctor surfaces the resolved trustProxy state.
  const cfgAfterInit = JSON.parse(
    await readFile(join(configDir, "config.json"), "utf8"),
  ) as { server: { trustProxy: unknown } };
  assert.equal(cfgAfterInit.server.trustProxy, "loopback");
  const trustCheck = report.checks.find((c) => c.name === "trust_proxy");
  assert.equal(trustCheck?.status, "ok");
  assert.match(trustCheck?.detail ?? "", /loopback/);

  const wtRootCheck = report.checks.find((c) => c.name === "worktree_subagent_root");
  assert.equal(wtRootCheck?.status, "warn");

  // 3. serve --port <ephemeral> must NOT clobber the explicit publicBaseUrl from config.json
  const testPort = 18677 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [
    BIN_PATH,
    "serve",
    "--port", String(testPort),
  ], {
    env: baseEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });

  try {
    const healthUrl = `${localOrigin(testPort)}/healthz`;
    const deadline = Date.now() + 5_000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(500) });
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    assert.equal(healthy, true, `serve did not start: ${stdout}`);
    assert.match(stdout, new RegExp(`public base url:\\s+${publicUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(stdout, /trust proxy:\s+loopback/);
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolveExit();
      }, 4_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
});

test("CLI gemspace status lists workspaces/OAuth clients and supports --revoke-client", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "gemspace-status-cli-"));
  const configDir = join(tempRoot, "config");
  const stateDir = join(tempRoot, "state");

  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  };

  await execFileAsync(process.execPath, [
    BIN_PATH,
    "init",
    "--allowed-root", tempRoot,
    "--state-dir", stateDir,
    "--port", "19677",
  ], { env: baseEnv });

  // Seed one workspace session and one OAuth client with active tokens
  const db = new GemspaceDatabase(stateDir);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();
  db.upsertWorkspaceSession({
    id: "ws_status0001",
    root: tempRoot,
    canonicalRoot: tempRoot,
    mode: "checkout",
    status: "active",
    createdAt: nowIso,
    lastUsedAt: nowIso,
  });
  db.saveClient({
    client_id: "client-to-revoke",
    client_id_issued_at: nowSeconds - 10,
    client_name: "Status Test Client",
    redirect_uris: ["https://gemini.google.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  db.saveTokenPair({
    accessTokenHash: createHash("sha256").update("status-at").digest("base64url"),
    accessToken: { clientId: "client-to-revoke", scopes: ["gemspace"], expiresAt: nowSeconds + 3600 },
    refreshTokenHash: createHash("sha256").update("status-rt").digest("base64url"),
    refreshToken: { clientId: "client-to-revoke", scopes: ["gemspace"], expiresAt: nowSeconds + 7200 },
  });
  db.close();

  // 1. gemspace status --json lists active workspace and OAuth client with token counts
  const statusOut = await execFileAsync(process.execPath, [BIN_PATH, "status", "--json"], { env: baseEnv });
  const statusJson = JSON.parse(statusOut.stdout) as {
    stats: { activeWorkspaces: number; oauthClients: number; activeAccessTokens: number };
    workspaces: Array<{ id: string }>;
    oauthClients: Array<{ clientId: string; clientName?: string; activeAccessTokens: number; activeRefreshTokens: number }>;
  };
  assert.equal(statusJson.stats.activeWorkspaces, 1);
  assert.equal(statusJson.stats.oauthClients, 1);
  assert.equal(statusJson.stats.activeAccessTokens, 1);
  assert.equal(statusJson.workspaces[0]?.id, "ws_status0001");
  assert.equal(statusJson.oauthClients[0]?.clientId, "client-to-revoke");
  assert.equal(statusJson.oauthClients[0]?.clientName, "Status Test Client");
  assert.equal(statusJson.oauthClients[0]?.activeAccessTokens, 1);
  assert.equal(statusJson.oauthClients[0]?.activeRefreshTokens, 1);

  // 2. gemspace status --revoke-client removes the client and all its tokens
  const revokeOut = await execFileAsync(
    process.execPath,
    [BIN_PATH, "status", "--revoke-client", "client-to-revoke", "--json"],
    { env: baseEnv },
  );
  const revokeJson = JSON.parse(revokeOut.stdout) as {
    deleted: boolean;
    accessTokensRemoved: number;
    refreshTokensRemoved: number;
  };
  assert.equal(revokeJson.deleted, true);
  assert.equal(revokeJson.accessTokensRemoved, 1);
  assert.equal(revokeJson.refreshTokensRemoved, 1);

  // 3. Subsequent status shows 0 clients and 0 tokens
  const afterOut = await execFileAsync(process.execPath, [BIN_PATH, "sessions", "--json"], { env: baseEnv });
  const afterJson = JSON.parse(afterOut.stdout) as {
    stats: { oauthClients: number; activeAccessTokens: number; activeRefreshTokens: number };
    oauthClients: unknown[];
  };
  assert.equal(afterJson.stats.oauthClients, 0);
  assert.equal(afterJson.stats.activeAccessTokens, 0);
  assert.equal(afterJson.stats.activeRefreshTokens, 0);
  assert.equal(afterJson.oauthClients.length, 0);
});

test("P1-2: doctor warns when a tunneled publicBaseUrl runs without trustProxy", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "gemspace-cli-trustproxy-"));
  const configDir = join(tempRoot, "config");
  const stateDir = join(tempRoot, "state");
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  };

  const isolatedPort = 21677 + Math.floor(Math.random() * 1000);
  await execFileAsync(process.execPath, [
    BIN_PATH,
    "init",
    "--allowed-root", tempRoot,
    "--state-dir", stateDir,
    "--port", String(isolatedPort),
    "--public-url", "https://tunnel.example.invalid",
  ], { env });

  // init auto-enables loopback trust for non-loopback HTTPS origins
  const cfg = JSON.parse(
    await readFile(join(configDir, "config.json"), "utf8"),
  ) as { server: { trustProxy: unknown } };
  assert.equal(cfg.server.trustProxy, "loopback");

  // Downgrade back to false and expect a doctor warning about the shared lockout key
  cfg.server.trustProxy = false;
  await writeFile(join(configDir, "config.json"), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });

  const doctorOut = await execFileAsync(process.execPath, [BIN_PATH, "doctor", "--json"], { env });
  const report = JSON.parse(doctorOut.stdout) as {
    checks: Array<{ name: string; status: string; detail: string }>;
  };
  const trustCheck = report.checks.find((c) => c.name === "trust_proxy");
  assert.equal(trustCheck?.status, "warn");
  assert.match(trustCheck?.detail ?? "", /lock out the owner/);
});
