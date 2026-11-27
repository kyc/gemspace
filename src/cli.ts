#!/usr/bin/env node
import { execFile } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  defaultGemspaceConfig,
  expandHomePath,
  gemspaceConfigDir,
  gemspaceConfigSchema,
  generateOwnerToken,
  isLoopbackHostname,
  loadConfig,
  normalizeAllowedHosts,
  parsePublicBaseUrl,
  writeGemspaceAuth,
  writeGemspaceConfig,
  type ServerConfig,
  type ToolProfile,
} from "./config.js";
import { GemspaceDatabase } from "./db.js";
import { createApp } from "./http/app.js";
import {
  configureHttpServer,
  GEMSPACE_VERSION,
  shutdownHttpServer,
} from "./http/mcp.js";
import { AGENTD_PROTOCOL_VERSION, AgentdClient, AgentdClientError } from "./runtime/agentd-client.js";
import { runMaintenanceSweep } from "./runtime/maintenance.js";
import { WorkspaceRegistry } from "./workspace/registry.js";
import { isPathInsideRoot } from "./workspace/roots.js";

const execFileAsync = promisify(execFile);

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  required: boolean;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  configDir: string;
  checks: DoctorCheck[];
}

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [command, ...rest] = argv;

  if (!command || command === "-h" || command === "--help" || command === "help") {
    printUsage();
    return 0;
  }

  if (command === "-v" || command === "--version" || command === "version") {
    process.stdout.write(`gemspace ${GEMSPACE_VERSION}\n`);
    return 0;
  }

  switch (command) {
    case "init":
      return runInit(rest, env);
    case "serve":
      return runServe(rest, env);
    case "doctor":
      return runDoctor(rest, env);
    case "status":
    case "sessions":
      return runStatus(rest, env);
    case "cleanup":
    case "prune":
      return runCleanup(rest, env);
    default:
      process.stderr.write(`Unknown command: ${command}\n\n`);
      printUsage(process.stderr);
      return 1;
  }
}

interface ParsedFlags {
  booleans: Set<string>;
  singles: Map<string, string>;
  multiples: Map<string, string[]>;
  positionals: string[];
}

function parseFlags(
  args: readonly string[],
  spec: {
    booleans?: readonly string[];
    singles?: readonly string[];
    multiples?: readonly string[];
  },
): ParsedFlags {
  const boolSet = new Set(spec.booleans ?? []);
  const singleSet = new Set(spec.singles ?? []);
  const multiSet = new Set(spec.multiples ?? []);

  const result: ParsedFlags = {
    booleans: new Set(),
    singles: new Map(),
    multiples: new Map(),
    positionals: [],
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) {
      result.positionals.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);

    if (boolSet.has(flag)) {
      result.booleans.add(flag);
      continue;
    }

    if (singleSet.has(flag) || multiSet.has(flag)) {
      const value = inlineValue ?? args[i + 1];
      if (value === undefined || (inlineValue === undefined && value.startsWith("--"))) {
        throw new Error(`Flag ${flag} requires a value.`);
      }
      if (inlineValue === undefined) i += 1;

      if (singleSet.has(flag)) {
        result.singles.set(flag, value);
      } else {
        const list = result.multiples.get(flag) ?? [];
        list.push(value);
        result.multiples.set(flag, list);
      }
      continue;
    }

    throw new Error(`Unknown option: ${flag}`);
  }

  return result;
}

async function runInit(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const flags = parseFlags(args, {
    booleans: ["--force", "--json", "--enable-agentd", "--help", "-h"],
    singles: ["--config-dir", "--state-dir", "--host", "--port", "--public-url", "--tool-profile"],
    multiples: ["--allowed-root", "--redirect-host"],
  });

  if (flags.booleans.has("--help") || flags.booleans.has("-h")) {
    process.stdout.write(
      [
        "Usage: gemspace init [options]",
        "",
        "Options:",
        "  --config-dir <dir>           Config directory (default: ~/.config/gemspace)",
        "  --state-dir <dir>            State directory (default: ~/.local/share/gemspace)",
        "  --host <host>                Bind host (default: 127.0.0.1)",
        "  --port <port>                Bind port (default: 7677)",
        "  --public-url <url>           Public base URL (e.g. Cloudflare tunnel HTTPS origin; non-loopback HTTPS auto-sets trustProxy=loopback)",
        "  --tool-profile <profile>     MCP tool profile: compact (default, 8 batched core tools) or full",
        "  --enable-agentd              Enable devspace-agentd subagent_* tools (default: disabled)",
        "  --allowed-root <dir>         Allowed workspace root (repeatable; defaults to current dir)",
        "  --redirect-host <host>       Extra allowed OAuth redirect host (repeatable)",
        "  --force                      Overwrite existing config.json and rotate auth.json",
        "  --json                       Emit machine-readable JSON output",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(flags.singles.has("--config-dir") ? { GEMSPACE_CONFIG_DIR: flags.singles.get("--config-dir") } : {}),
  };

  const configDir = gemspaceConfigDir(effectiveEnv);
  const configPath = join(configDir, "config.json");
  const authPath = join(configDir, "auth.json");
  const force = flags.booleans.has("--force");

  const base = defaultGemspaceConfig();
  const host = flags.singles.get("--host") ?? base.server.host;
  const port = flags.singles.has("--port") ? parsePort(flags.singles.get("--port")!) : base.server.port;
  const rawToolProfile = flags.singles.get("--tool-profile") ?? "compact";
  if (rawToolProfile !== "compact" && rawToolProfile !== "full") {
    throw new Error(`Invalid --tool-profile value "${rawToolProfile}". Expected "compact" or "full".`);
  }
  const toolProfile: ToolProfile = rawToolProfile;
  const agentdEnabled = flags.booleans.has("--enable-agentd");
  const publicBaseUrl = flags.singles.has("--public-url")
    ? parsePublicBaseUrl(flags.singles.get("--public-url")!)
    : base.server.publicBaseUrl;
  // A non-loopback HTTPS publicBaseUrl means all traffic arrives through a
  // reverse proxy (e.g. cloudflared); without trustProxy every client shares
  // the proxy's socket IP, so one attacker's failed /authorize attempts lock
  // out the owner and OAuth rate limits collide. Auto-enable loopback trust.
  const tunnelOrigin = publicBaseUrl !== null
    ? (() => {
        const pub = new URL(publicBaseUrl);
        return pub.protocol === "https:" && !isLoopbackHostname(pub.hostname);
      })()
    : false;
  const trustProxy = tunnelOrigin ? ("loopback" as const) : base.server.trustProxy;
  const stateDir = flags.singles.get("--state-dir") ?? base.storage.stateDir;

  const allowedRoots = (flags.multiples.get("--allowed-root") ?? [process.cwd()]).map((entry) =>
    resolve(expandHomePath(entry)),
  );
  const extraRedirectHosts = flags.multiples.get("--redirect-host") ?? [];
  const allowedRedirectHosts = normalizeAllowedHosts([
    ...base.oauth.allowedRedirectHosts,
    ...extraRedirectHosts,
  ]);

  let configCreated = false;
  if (!existsSync(configPath) || force) {
    writeGemspaceConfig(configDir, {
      ...base,
      server: {
        ...base.server,
        host,
        port,
        publicBaseUrl,
        trustProxy,
        toolProfile,
      },
      storage: { stateDir },
      workspaces: {
        ...base.workspaces,
        allowedRoots,
      },
      oauth: {
        ...base.oauth,
        allowedRedirectHosts,
      },
      agentd: {
        ...base.agentd,
        enabled: agentdEnabled,
      },
    });
    configCreated = true;
  }

  let authCreated = false;
  let generatedToken: string | undefined;
  if (!existsSync(authPath) || force) {
    generatedToken = generateOwnerToken();
    writeGemspaceAuth(configDir, generatedToken);
    authCreated = true;
  }

  const summary = {
    configDir,
    configPath,
    configWritten: configCreated,
    authPath,
    authWritten: authCreated,
    ...(generatedToken ? { ownerToken: generatedToken } : {}),
    host,
    port,
    publicBaseUrl,
    trustProxy,
    toolProfile,
    agentdEnabled,
    allowedRoots,
  };

  if (flags.booleans.has("--json")) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(`GemSpace config directory: ${configDir}\n`);
  process.stdout.write(`  config.json: ${configCreated ? "written" : "kept existing"} (${configPath})\n`);
  process.stdout.write(`  auth.json:   ${authCreated ? "written" : "kept existing"} (${authPath})\n`);
  if (generatedToken) {
    process.stdout.write(`  owner token: ${generatedToken}\n`);
    process.stdout.write("  (Save this password; you will enter it on /authorize when connecting Gemini.)\n");
  }
  process.stdout.write(`  listen:      ${formatOrigin(host, port)}\n`);
  process.stdout.write(`  profile:     ${toolProfile} (agentd: ${agentdEnabled ? "enabled" : "disabled"})\n`);
  if (tunnelOrigin) {
    process.stdout.write("  trust proxy:  loopback (auto-enabled for non-loopback HTTPS public URL)\n");
  }
  process.stdout.write(`  roots:       ${allowedRoots.join(", ")}\n`);
  process.stdout.write("Next step: run `gemspace doctor` to verify environment, then `gemspace serve`.\n");
  return 0;
}

async function runServe(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const flags = parseFlags(args, {
    booleans: ["--help", "-h"],
    singles: ["--config-dir", "--state-dir", "--host", "--port", "--public-url"],
  });

  if (flags.booleans.has("--help") || flags.booleans.has("-h")) {
    process.stdout.write(
      [
        "Usage: gemspace serve [options]",
        "",
        "Options:",
        "  --config-dir <dir>   Override config directory",
        "  --state-dir <dir>    Override state directory",
        "  --host <host>        Override bind host (default from config: 127.0.0.1)",
        "  --port <port>        Override bind port (default from config: 7677)",
        "  --public-url <url>   Override public base URL",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(flags.singles.has("--config-dir") ? { GEMSPACE_CONFIG_DIR: flags.singles.get("--config-dir") } : {}),
    ...(flags.singles.has("--state-dir") ? { GEMSPACE_STATE_DIR: flags.singles.get("--state-dir") } : {}),
  };

  let config: ServerConfig = loadConfig(effectiveEnv);

  const overrideHost = flags.singles.get("--host");
  const overridePort = flags.singles.has("--port") ? parsePort(flags.singles.get("--port")!) : undefined;
  const overridePublicUrl = flags.singles.has("--public-url")
    ? parsePublicBaseUrl(flags.singles.get("--public-url")!)
    : undefined;

  if (overrideHost !== undefined || overridePort !== undefined || overridePublicUrl !== undefined) {
    const nextHost = overrideHost ?? config.host;
    const nextPort = overridePort ?? config.port;
    const nextPublicBaseUrl = overridePublicUrl
      ?? (!config.publicBaseUrlExplicit && (flags.singles.has("--host") || flags.singles.has("--port"))
        ? formatOrigin(nextHost === "0.0.0.0" || nextHost === "::" ? "127.0.0.1" : nextHost, nextPort)
        : config.publicBaseUrl);

    config = {
      ...config,
      host: nextHost,
      port: nextPort,
      publicBaseUrl: nextPublicBaseUrl,
      publicBaseUrlExplicit: overridePublicUrl !== undefined || config.publicBaseUrlExplicit,
      allowedHosts: normalizeAllowedHosts([
        ...config.allowedHosts,
        nextHost,
        new URL(nextPublicBaseUrl).hostname,
      ]),
    };
  }

  const running = createApp({ config });
  const httpServer = running.app.listen(config.port, config.host);
  configureHttpServer(httpServer);

  await once(httpServer, "listening");

  const localOrigin = formatOrigin(config.host, config.port);
  process.stdout.write(`gemspace ${GEMSPACE_VERSION} listening on ${localOrigin}/mcp\n`);
  process.stdout.write(`healthz:         ${localOrigin}/healthz\n`);
  process.stdout.write(`public base url: ${config.publicBaseUrl}\n`);
  process.stdout.write(`tool profile:    ${config.toolProfile} (agentd: ${config.agentd.enabled ? "enabled" : "disabled"})\n`);
  process.stdout.write(`trust proxy:     ${config.trustProxy}\n`);
  process.stdout.write(`allowed roots:   ${config.allowedRoots.join(", ")}\n`);
  process.stdout.write(`state dir:       ${config.stateDir}\n`);
  process.stdout.write(`max body bytes:  ${config.maxBodyBytes}\n`);
  process.stdout.write(`oauth metadata:  ${running.oauth.resourceMetadataUrl}\n`);

  return new Promise<number>((resolveExit) => {
    let shuttingDown = false;

    const handleSignal = (signal: NodeJS.Signals) => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.stdout.write(`gemspace received ${signal}, shutting down...\n`);
      void shutdownHttpServer(httpServer, running.close)
        .then(() => resolveExit(0))
        .catch((error) => {
          process.stderr.write(
            `gemspace shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          resolveExit(1);
        });
    };

    process.once("SIGINT", handleSignal);
    process.once("SIGTERM", handleSignal);
  });
}

export async function runDoctorChecks(
  options: {
    env?: NodeJS.ProcessEnv;
    checkLive?: boolean;
  } = {},
): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const configDir = gemspaceConfigDir(env);
  const configPath = join(configDir, "config.json");
  const authPath = join(configDir, "auth.json");
  const checks: DoctorCheck[] = [];

  // 1. Node.js runtime & node:sqlite
  const major = Number(process.versions.node.split(".")[0]);
  const minor = Number(process.versions.node.split(".")[1]);
  const nodeOk = (major > 22 || (major === 22 && minor >= 19)) && major < 27;
  checks.push({
    name: "node",
    status: nodeOk ? "ok" : "fail",
    detail: `Node.js ${process.versions.node} (expected >=22.19 <27)`,
    required: true,
  });

  // 2. config.json validation
  let loadedConfig: ServerConfig | undefined;
  if (!existsSync(configPath)) {
    checks.push({
      name: "config",
      status: "warn",
      detail: `Missing ${configPath} (using defaults; run \`gemspace init\`)`,
      required: false,
    });
  } else {
    try {
      const parsed = gemspaceConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf8")));
      checks.push({
        name: "config",
        status: "ok",
        detail: `Valid v${parsed.configVersion} config at ${configPath} (listen ${parsed.server.host}:${parsed.server.port})`,
        required: true,
      });
    } catch (error) {
      checks.push({
        name: "config",
        status: "fail",
        detail: `Invalid config.json: ${error instanceof Error ? error.message : String(error)}`,
        required: true,
      });
    }
  }

  // 3. auth / owner token + full loadConfig check
  try {
    loadedConfig = loadConfig(env);
    const authSource = env.GEMSPACE_OAUTH_OWNER_TOKEN ? "env GEMSPACE_OAUTH_OWNER_TOKEN" : authPath;
    checks.push({
      name: "auth",
      status: "ok",
      detail: `Owner token available via ${authSource}`,
      required: true,
    });
  } catch (error) {
    checks.push({
      name: "auth",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
      required: true,
    });
  }

  // 3b. Reverse-proxy trust guidance for tunneled deployments
  if (loadedConfig) {
    const pub = new URL(loadedConfig.publicBaseUrl);
    if (pub.protocol === "https:" && !isLoopbackHostname(pub.hostname) && loadedConfig.trustProxy === false) {
      checks.push({
        name: "trust_proxy",
        status: "warn",
        detail:
          `publicBaseUrl ${loadedConfig.publicBaseUrl} is behind a non-loopback HTTPS origin but server.trustProxy=false. ` +
            "All remote clients will share the proxy's socket IP: 10 failed /authorize attempts lock out the owner, and OAuth token/registration rate limits collide across clients. " +
            'Set server.trustProxy="loopback" (bind host 127.0.0.1 keeps this safe to trust).',
        required: false,
      });
    } else if (loadedConfig.trustProxy !== false) {
      checks.push({
        name: "trust_proxy",
        status: "ok",
        detail: `server.trustProxy=${loadedConfig.trustProxy} (X-Forwarded-For honored for OAuth lockout/rate-limit keys)`,
        required: false,
      });
    }
  }

  // 4. Allowed roots & stateDir SQLite
  if (loadedConfig) {
    const missingRoots = loadedConfig.allowedRoots.filter((root) => {
      try {
        return !statSync(root).isDirectory();
      } catch {
        return true;
      }
    });
    checks.push({
      name: "allowed_roots",
      status: missingRoots.length === 0 ? "ok" : "fail",
      detail: missingRoots.length === 0
        ? `${loadedConfig.allowedRoots.length} root(s) readable: ${loadedConfig.allowedRoots.join(", ")}`
        : `Unreadable root(s): ${missingRoots.join(", ")}`,
      required: true,
    });

    try {
      const db = new GemspaceDatabase(loadedConfig.stateDir);
      db.close();
      checks.push({
        name: "sqlite_state",
        status: "ok",
        detail: `SQLite state accessible at ${join(loadedConfig.stateDir, "state.sqlite")}`,
        required: true,
      });
    } catch (error) {
      checks.push({
        name: "sqlite_state",
        status: "fail",
        detail: `SQLite open failed: ${error instanceof Error ? error.message : String(error)}`,
        required: true,
      });
    }
  }

  // 5. External binaries: git & rg
  const gitVer = await probeBinary("git", ["--version"]);
  checks.push({
    name: "git",
    status: gitVer ? "ok" : "warn",
    detail: gitVer ?? "git not found in PATH (git_status will be unavailable)",
    required: false,
  });

  const rgVer = await probeBinary("rg", ["--version"]);
  checks.push({
    name: "ripgrep",
    status: rgVer ? "ok" : "warn",
    detail: rgVer ?? "rg not found in PATH (grep will use Node fallback)",
    required: false,
  });

  // 6. DevSpace agentd bridge readiness (reads configured agentd.stateDir + live protocol probe)
  const agentdEnabled = loadedConfig ? loadedConfig.agentd.enabled : true;
  const devspaceStateDir = loadedConfig
    ? loadedConfig.agentd.stateDir
    : resolve(homedir(), ".local", "share", "devspace");
  const agentdSock = join(devspaceStateDir, "agentd.sock");
  const agentdSecret = join(devspaceStateDir, "agentd.secret");

  if (!agentdEnabled) {
    checks.push({
      name: "devspace_agentd",
      status: "ok",
      detail: "Disabled by configuration (agentd.enabled=false)",
      required: false,
    });
  } else if (existsSync(agentdSock)) {
    const probeClient = new AgentdClient({
      stateDir: devspaceStateDir,
      autoSpawn: false,
      requestTimeoutMs: 2_000,
    });
    try {
      const status = await probeClient.daemonStatus();
      const protoOk = status.protocolVersion === AGENTD_PROTOCOL_VERSION;
      checks.push({
        name: "devspace_agentd",
        status: protoOk ? "ok" : "warn",
        detail: protoOk
          ? `Running at ${agentdSock} (pid ${status.pid}, protocol v${status.protocolVersion}, activeTurns=${status.activeTurns})`
          : `Running at ${agentdSock} with protocol v${status.protocolVersion} (expected v${AGENTD_PROTOCOL_VERSION})`,
        required: false,
      });
    } catch (error) {
      const code = error instanceof AgentdClientError ? `[${error.code}] ` : "";
      checks.push({
        name: "devspace_agentd",
        status: "warn",
        detail: `Socket present at ${agentdSock} but probe failed: ${code}${error instanceof Error ? error.message : String(error)}`,
        required: false,
      });
    }
  } else {
    const secretReady = existsSync(agentdSecret);
    checks.push({
      name: "devspace_agentd",
      status: "warn",
      detail: secretReady
        ? `Idle (socket absent, secret present at ${agentdSecret}; will auto-spawn on demand)`
        : `Not detected under ${devspaceStateDir} (optional unless using subagent_* tools)`,
      required: false,
    });
  }

  // 6b. Worktree × Subagent root compatibility hint
  if (loadedConfig && loadedConfig.agentd.enabled) {
    const wtInsideAllowed = loadedConfig.allowedRoots.some((root) =>
      isPathInsideRoot(loadedConfig.worktreeRoot, root),
    );
    if (!wtInsideAllowed) {
      checks.push({
        name: "worktree_subagent_root",
        status: "warn",
        detail: `worktreeRoot (${loadedConfig.worktreeRoot}) is outside allowedRoots; if combining open_workspace(mode='worktree') with subagent_start, ensure devspace-agentd also allows this directory.`,
        required: false,
      });
    }
  }

  // 7. Optional live /healthz probe (requests loopback-only runtime diagnostics)
  if (loadedConfig) {
    const probeHost = loadedConfig.host === "0.0.0.0" || loadedConfig.host === "::"
      ? "127.0.0.1"
      : loadedConfig.host;
    const healthUrl = `${formatOrigin(probeHost, loadedConfig.port)}/healthz`;
    try {
      const res = await fetch(`${healthUrl}?details=1`, { signal: AbortSignal.timeout(1_500) });
      const text = await res.text();
      let detail = res.ok
        ? `Healthy (${res.status}) at ${healthUrl}`
        : `HTTP ${res.status}: ${text.slice(0, 120)}`;

      if (res.ok) {
        try {
          const parsed = JSON.parse(text) as {
            diagnostics?: {
              uptimeSeconds?: number;
              activeWorkspaces?: number;
              activeWorktrees?: number;
              activeProcesses?: number;
              oauthClients?: { registered?: number; max?: number };
              lastMaintenanceSweep?: { completedAt?: string; errorCount?: number } | null;
            };
          };
          const diag = parsed.diagnostics;
          if (diag) {
            const parts: string[] = [];
            if (typeof diag.activeWorkspaces === "number") {
              parts.push(`workspaces=${diag.activeWorkspaces} (worktrees=${diag.activeWorktrees ?? 0})`);
            }
            if (typeof diag.activeProcesses === "number") {
              parts.push(`procs=${diag.activeProcesses}`);
            }
            if (diag.oauthClients && typeof diag.oauthClients.registered === "number") {
              parts.push(`oauthClients=${diag.oauthClients.registered}/${diag.oauthClients.max ?? "?"}`);
            }
            if (diag.lastMaintenanceSweep?.completedAt) {
              parts.push(
                `lastSweep=${diag.lastMaintenanceSweep.completedAt}` +
                  (diag.lastMaintenanceSweep.errorCount ? ` (errors=${diag.lastMaintenanceSweep.errorCount})` : ""),
              );
            }
            if (parts.length > 0) {
              detail = `${detail} [${parts.join(", ")}]`;
            }
          }
        } catch {
          // Ignore non-JSON bodies; status check already succeeded.
        }
      }

      checks.push({
        name: "live_healthz",
        status: res.ok ? "ok" : "fail",
        detail,
        required: Boolean(options.checkLive),
      });
    } catch {
      checks.push({
        name: "live_healthz",
        status: options.checkLive ? "fail" : "warn",
        detail: `No live server listening at ${healthUrl}`,
        required: Boolean(options.checkLive),
      });
    }
  }

  const ok = checks.every((check) => !check.required || check.status !== "fail");
  return {
    ok,
    version: GEMSPACE_VERSION,
    configDir,
    checks,
  };
}

async function runDoctor(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const flags = parseFlags(args, {
    booleans: ["--json", "--check-live", "--help", "-h"],
    singles: ["--config-dir", "--state-dir"],
  });

  if (flags.booleans.has("--help") || flags.booleans.has("-h")) {
    process.stdout.write(
      [
        "Usage: gemspace doctor [options]",
        "",
        "Options:",
        "  --config-dir <dir>   Override config directory",
        "  --state-dir <dir>    Override state directory",
        "  --check-live         Fail if /healthz is not reachable on the configured host:port",
        "  --json               Emit machine-readable JSON output",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(flags.singles.has("--config-dir") ? { GEMSPACE_CONFIG_DIR: flags.singles.get("--config-dir") } : {}),
    ...(flags.singles.has("--state-dir") ? { GEMSPACE_STATE_DIR: flags.singles.get("--state-dir") } : {}),
  };

  const report = await runDoctorChecks({
    env: effectiveEnv,
    checkLive: flags.booleans.has("--check-live"),
  });

  if (flags.booleans.has("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  process.stdout.write(`gemspace doctor (v${report.version})\n`);
  for (const check of report.checks) {
    const tag = check.status === "ok" ? "OK  " : check.status === "warn" ? "WARN" : "FAIL";
    process.stdout.write(`  [${tag}] ${check.name}: ${check.detail}\n`);
  }
  return report.ok ? 0 : 1;
}

async function runStatus(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const flags = parseFlags(args, {
    booleans: ["--json", "--help", "-h"],
    singles: ["--config-dir", "--state-dir", "--revoke-client"],
  });

  if (flags.booleans.has("--help") || flags.booleans.has("-h")) {
    process.stdout.write(
      [
        "Usage: gemspace status [options]",
        "Alias: gemspace sessions [options]",
        "",
        "Inspect active workspaces, registered OAuth clients, and live server diagnostics,",
        "or revoke a specific OAuth client and its tokens.",
        "",
        "Options:",
        "  --config-dir <dir>           Override config directory",
        "  --state-dir <dir>            Override state directory",
        "  --revoke-client <client_id>  Delete an OAuth client and revoke all its tokens",
        "  --json                       Emit machine-readable JSON output",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(flags.singles.has("--config-dir") ? { GEMSPACE_CONFIG_DIR: flags.singles.get("--config-dir") } : {}),
    ...(flags.singles.has("--state-dir") ? { GEMSPACE_STATE_DIR: flags.singles.get("--state-dir") } : {}),
  };

  const config = loadConfig(effectiveEnv);
  const db = new GemspaceDatabase(
    config.stateDir,
    config.oauth.refreshTokenGraceSeconds,
    config.oauth.maxRegisteredClients,
  );

  try {
    const revokeClientId = flags.singles.get("--revoke-client");
    if (revokeClientId !== undefined) {
      const revoked = db.deleteClientAndTokens(revokeClientId);
      const payload = { clientId: revokeClientId, ...revoked };
      if (flags.booleans.has("--json")) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else if (revoked.deleted) {
        process.stdout.write(
          `Revoked OAuth client ${revokeClientId} (access tokens removed: ${revoked.accessTokensRemoved}, refresh tokens removed: ${revoked.refreshTokensRemoved}).\n`,
        );
      } else {
        process.stderr.write(`OAuth client not found: ${revokeClientId}\n`);
      }
      return revoked.deleted ? 0 : 1;
    }

    const stats = db.getStats();
    const workspaces = db.listActiveWorkspaceSessions();
    const oauthClients = db.listOAuthClients();

    const probeHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
    const healthUrl = `${formatOrigin(probeHost, config.port)}/healthz?details=1`;
    let live: { running: boolean; url: string; diagnostics?: unknown } = {
      running: false,
      url: healthUrl,
    };
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1_200) });
      if (res.ok) {
        const body = (await res.json()) as { diagnostics?: unknown };
        live = {
          running: true,
          url: healthUrl,
          ...(body.diagnostics ? { diagnostics: body.diagnostics } : {}),
        };
      }
    } catch {
      // Server not running locally; report offline state without failing.
    }

    const report = {
      version: GEMSPACE_VERSION,
      stateDir: config.stateDir,
      live,
      stats,
      workspaces,
      oauthClients,
    };

    if (flags.booleans.has("--json")) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    }

    process.stdout.write(`gemspace status (v${GEMSPACE_VERSION})\n`);
    process.stdout.write(`  server:        ${live.running ? `running (${config.host}:${config.port})` : "not running"}\n`);
    process.stdout.write(
      `  workspaces:    ${stats.activeWorkspaces} active (${stats.activeWorktrees} worktree)\n`,
    );
    process.stdout.write(
      `  oauth clients: ${stats.oauthClients}/${stats.maxRegisteredClients} registered (tokens: ${stats.activeAccessTokens} access, ${stats.activeRefreshTokens} refresh)\n`,
    );

    if (workspaces.length > 0) {
      process.stdout.write("\nActive workspaces:\n");
      for (const ws of workspaces) {
        process.stdout.write(
          `  - ${ws.id} [${ws.mode}] ${ws.root} (last_used=${ws.lastUsedAt})\n`,
        );
      }
    }

    if (oauthClients.length > 0) {
      process.stdout.write("\nRegistered OAuth clients:\n");
      for (const client of oauthClients) {
        const name = client.clientName ? ` (${client.clientName})` : "";
        const lastUsed = new Date(client.lastUsedAt * 1000).toISOString();
        process.stdout.write(
          `  - ${client.clientId}${name} [${client.authMethod}] tokens=${client.activeAccessTokens}a/${client.activeRefreshTokens}r last_used=${lastUsed}\n`,
        );
      }
    }

    return 0;
  } finally {
    db.close();
  }
}

async function runCleanup(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const flags = parseFlags(args, {
    booleans: ["--tokens-only", "--worktrees-only", "--dry-run", "--force", "--force-dirty", "--json", "--help", "-h"],
    singles: ["--config-dir", "--state-dir", "--stale-hours"],
  });

  if (flags.booleans.has("--help") || flags.booleans.has("-h")) {
    process.stdout.write(
      [
        "Usage: gemspace cleanup [options]",
        "",
        "Prune expired OAuth tokens, stale managed Git worktrees, and orphaned worktree directories.",
        "",
        "Options:",
        "  --config-dir <dir>       Override config directory",
        "  --state-dir <dir>        Override state directory",
        "  --tokens-only            Only prune expired OAuth access/refresh tokens",
        "  --worktrees-only         Only prune stale and orphaned managed Git worktrees",
        "  --stale-hours <hours>    Override idle TTL in hours for active worktrees (0 disables)",
        "  --dry-run                Preview items that would be cleaned without modifying state or disk",
        "  --force                  Allow worktree cleanup while a gemspace server is detected running",
        "  --force-dirty            Also remove stale worktrees that contain uncommitted changes",
        "  --json                   Emit machine-readable JSON output",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const tokensOnly = flags.booleans.has("--tokens-only");
  const worktreesOnly = flags.booleans.has("--worktrees-only");
  if (tokensOnly && worktreesOnly) {
    throw new Error("Cannot combine --tokens-only and --worktrees-only.");
  }

  let staleHoursOverride: number | undefined;
  if (flags.singles.has("--stale-hours")) {
    const raw = Number(flags.singles.get("--stale-hours")!);
    if (!Number.isInteger(raw) || raw < 0 || raw > 24 * 365) {
      throw new Error(`Invalid --stale-hours value: ${flags.singles.get("--stale-hours")}`);
    }
    staleHoursOverride = raw;
  }

  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(flags.singles.has("--config-dir") ? { GEMSPACE_CONFIG_DIR: flags.singles.get("--config-dir") } : {}),
    ...(flags.singles.has("--state-dir") ? { GEMSPACE_STATE_DIR: flags.singles.get("--state-dir") } : {}),
  };

  const config = loadConfig(effectiveEnv);
  const db = new GemspaceDatabase(
    config.stateDir,
    config.oauth.refreshTokenGraceSeconds,
    config.oauth.maxRegisteredClients,
  );

  try {
    const includeWorktrees = !tokensOnly;
    if (includeWorktrees && !flags.booleans.has("--dry-run") && !flags.booleans.has("--force")) {
      // A concurrently running server may hold active worktree sessions or be
      // writing into the same root; refuse destructive worktree cleanup while live.
      if (await isServerRunning(config)) {
        throw new Error(
          "Refusing worktree cleanup while a gemspace server appears to be running on " +
            `${config.host}:${config.port}. Stop the server first, or pass --force to proceed anyway.`,
        );
      }
    }

    const workspaces = new WorkspaceRegistry(config, db);
    const result = await runMaintenanceSweep(
      { config, db, workspaces },
      {
        includeTokens: !worktreesOnly,
        includeWorktrees,
        staleWorktreeTtlHours: staleHoursOverride,
        ...(flags.booleans.has("--force-dirty")
          ? { dirtyStalePolicy: "force" as const }
          : {}),
        dryRun: flags.booleans.has("--dry-run"),
      },
    );

    if (flags.booleans.has("--json")) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const prefix = result.dryRun ? "[dry-run] " : "";
      process.stdout.write(
        `${prefix}gemspace cleanup completed in ${result.durationMs}ms:\n` +
          `  expired access tokens:  ${result.accessTokensRemoved}\n` +
          `  expired refresh tokens: ${result.refreshTokensRemoved}\n` +
          `  stale worktrees closed: ${result.staleWorktreesClosed.length}\n` +
          (result.skippedBusyWorktrees.length > 0
            ? `  busy worktrees skipped: ${result.skippedBusyWorktrees.length}\n`
            : "") +
          (result.skippedDirtyWorktrees.length > 0
            ? `  dirty stale worktrees skipped: ${result.skippedDirtyWorktrees.length} (use --force-dirty to remove)\n`
            : "") +
          `  orphaned worktrees:     ${result.orphanedWorktreesPruned.length}\n` +
          (result.skippedForeignWorktrees.length > 0
            ? `  foreign dirs skipped:   ${result.skippedForeignWorktrees.length}\n`
            : "") +
          `  activity events pruned: ${result.activityEventsRemoved}\n`,
      );
      for (const path of result.staleWorktreesClosed) {
        process.stdout.write(`    - stale: ${path}\n`);
      }
      for (const path of result.skippedDirtyWorktrees) {
        process.stdout.write(`    - dirty (left in place): ${path}\n`);
      }
      for (const path of result.orphanedWorktreesPruned) {
        process.stdout.write(`    - orphan: ${path}\n`);
      }
      for (const path of result.skippedForeignWorktrees) {
        process.stdout.write(`    - foreign (left untouched): ${path}\n`);
      }
      for (const err of result.errors) {
        process.stderr.write(`  [WARN] ${err}\n`);
      }
    }

    return result.errors.length > 0 ? 1 : 0;
  } finally {
    db.close();
  }
}

async function isServerRunning(config: ServerConfig): Promise<boolean> {
  const probeHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  const healthUrl = `${formatOrigin(probeHost, config.port)}/healthz`;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1_200) });
    return res.ok;
  } catch {
    return false;
  }
}

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return port;
}

function formatOrigin(host: string, port: number): string {
  const formattedHost = isIP(host) === 6 ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

async function probeBinary(cmd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 3_000, windowsHide: true });
    const firstLine = stdout.split(/\r?\n/)[0]?.trim();
    return firstLine || `${cmd} available`;
  } catch {
    return undefined;
  }
}

function printUsage(stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(
    [
      `gemspace v${GEMSPACE_VERSION} — Lightweight Gemini-focused local coding MCP server`,
      "",
      "Usage: gemspace <command> [options]",
      "",
      "Commands:",
      "  init      Initialize config.json and auth.json in ~/.config/gemspace",
      "  serve     Start the Streamable HTTP MCP + OAuth 2.1 server (default port 7677)",
      "  doctor    Verify Node, config, auth, SQLite, allowed roots, git, rg, and live health",
      "  status    Inspect active workspaces/OAuth clients or revoke a client (alias: sessions)",
      "  cleanup   Prune expired OAuth tokens, stale worktree sessions, and orphaned worktrees",
      "",
      "Run `gemspace <command> --help` for command-specific options.",
      "",
    ].join("\n"),
  );
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;
  try {
    const modulePath = await realpath(fileURLToPath(import.meta.url));
    const entryPath = await realpath(process.argv[1]);
    return modulePath === entryPath;
  } catch {
    return false;
  }
}

export function isReadableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

if (await isMainModule()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error) => {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
}
