import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import * as z from "zod/v4";
import type { LoggingConfig, TrustProxyConfig } from "./logger.js";

export const GEMSPACE_CONFIG_VERSION = 1 as const;
export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_OUTPUT_BUDGET_BYTES = 32 * 1024; // 32 KiB

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function expandHomePath(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return resolve(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function normalizeHostnameEntry(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed === "*") return "*";
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed;
  // Wrap bare IPv6 literals (e.g. "::1") so they match URL.hostname & SDK hostHeaderValidation.
  if (isIP(trimmed) === 6) return `[${trimmed}]`;
  return trimmed;
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(normalizeHostnameEntry(hostname));
}

const trustProxySchema = z.union([
  z.literal(false),
  z.literal("loopback"),
  z.number().int().min(1).max(10),
]).default(false);

const resourceUrlSchema = z.string().trim().url().refine((value) => {
  const parsed = URL.parse(value);
  if (!parsed) return false;
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
}, "Resource URLs must use HTTPS, or HTTP on localhost, 127.0.0.1, or [::1], without credentials or fragments.");

export type ToolProfile = "full" | "compact";

const toolProfileSchema = z.enum(["full", "compact"]).default("full");

const serverSectionSchema = z.object({
  host: z.string().trim().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65_535).default(7677),
  publicBaseUrl: z.string().trim().url().nullable().default(null),
  allowedHosts: z.array(z.string().trim().min(1)).default([]),
  trustProxy: trustProxySchema,
  maxBodyBytes: z.number().int().min(64 * 1024).max(32 * 1024 * 1024).default(DEFAULT_MAX_BODY_BYTES),
  outputBudgetBytes: z.number().int().min(4 * 1024).max(256 * 1024).default(DEFAULT_OUTPUT_BUDGET_BYTES),
  toolProfile: toolProfileSchema,
}).strict().prefault({});

const workspacesSectionSchema = z.object({
  allowedRoots: z.array(z.string().trim().min(1)).default([]),
  worktreeRoot: z.string().trim().min(1).default("~/.local/share/gemspace/worktrees"),
}).strict().prefault({});

const storageSectionSchema = z.object({
  stateDir: z.string().trim().min(1).default("~/.local/share/gemspace"),
}).strict().prefault({});

const loggingSectionSchema = z.object({
  level: z.enum(["silent", "error", "warn", "info", "debug"]).default("info"),
  format: z.enum(["json", "pretty"]).default("json"),
  requests: z.boolean().default(true),
  toolCalls: z.boolean().default(true),
  shellCommands: z.boolean().default(false),
}).strict().prefault({});

const oauthSectionSchema = z.object({
  accessTokenTtlSeconds: z.number().int().positive().default(60 * 60),
  refreshTokenTtlSeconds: z.number().int().positive().default(30 * 24 * 60 * 60),
  refreshTokenGraceSeconds: z.number().int().min(0).max(600).default(30),
  scopes: z.array(z.string().trim().min(1)).min(1).default(["gemspace"]),
  allowedResourceUrls: z.array(resourceUrlSchema).default([]),
  allowedRedirectHosts: z.array(z.string().trim().min(1)).min(1).default([
    "oauth-redirect.googleusercontent.com",
    "oauth-redirect-sandbox.googleusercontent.com",
    "oauth-redirect-test.googleusercontent.com",
    "gemini.google.com",
    "localhost",
    "127.0.0.1",
    "[::1]",
  ]),
  maxRegisteredClients: z.number().int().min(1).max(2_048).default(128),
}).strict().prefault({});

const agentdSectionSchema = z.object({
  enabled: z.boolean().default(true),
  stateDir: z.string().trim().min(1).default("~/.local/share/devspace"),
  configDir: z.string().trim().min(1).nullable().default(null),
  command: z.string().trim().min(1).nullable().default(null),
  defaultWriteMode: z.enum(["read_only", "allowed", "full_access"]).default("full_access"),
  idleTimeoutMs: z.number().int().min(5_000).max(3_600_000).default(300_000),
  startupTimeoutMs: z.number().int().min(1_000).max(120_000).default(15_000),
  requestTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
}).strict().prefault({});

const maintenanceSectionSchema = z.object({
  enabled: z.boolean().default(true),
  cleanupIntervalSeconds: z.number().int().min(30).max(24 * 60 * 60).default(15 * 60),
  staleWorktreeTtlHours: z.number().int().min(0).max(24 * 365).default(24),
  /** "skip" keeps stale worktrees with uncommitted changes on disk; "force" removes them. */
  dirtyStalePolicy: z.enum(["skip", "force"]).default("skip"),
  pruneOnStartup: z.boolean().default(true),
}).strict().prefault({});

export const gemspaceConfigSchema = z.object({
  configVersion: z.literal(GEMSPACE_CONFIG_VERSION).default(GEMSPACE_CONFIG_VERSION),
  server: serverSectionSchema,
  workspaces: workspacesSectionSchema,
  storage: storageSectionSchema,
  logging: loggingSectionSchema,
  oauth: oauthSectionSchema,
  agentd: agentdSectionSchema,
  maintenance: maintenanceSectionSchema,
}).strict();

export type GemspaceStoredConfig = z.output<typeof gemspaceConfigSchema>;
export type GemspaceConfigInput = z.input<typeof gemspaceConfigSchema>;

const authFileSchema = z.object({
  ownerToken: z.string().trim().min(16),
}).strict();

export interface OAuthConfig {
  ownerToken: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  refreshTokenGraceSeconds: number;
  scopes: string[];
  allowedResourceUrls: string[];
  allowedRedirectHosts: string[];
  maxRegisteredClients: number;
}

export interface AgentdConfig {
  enabled: boolean;
  stateDir: string;
  configDir?: string;
  command?: string;
  defaultWriteMode: "read_only" | "allowed" | "full_access";
  idleTimeoutMs: number;
  startupTimeoutMs: number;
  requestTimeoutMs: number;
}

export interface MaintenanceConfig {
  enabled: boolean;
  cleanupIntervalSeconds: number;
  staleWorktreeTtlHours: number;
  dirtyStalePolicy: "skip" | "force";
  pruneOnStartup: boolean;
}

export interface ServerConfig {
  configDir: string;
  stateDir: string;
  host: string;
  port: number;
  publicBaseUrl: string;
  publicBaseUrlExplicit: boolean;
  allowedHosts: string[];
  trustProxy: TrustProxyConfig;
  maxBodyBytes: number;
  outputBudgetBytes: number;
  toolProfile: ToolProfile;
  allowedRoots: string[];
  worktreeRoot: string;
  oauth: OAuthConfig;
  logging: LoggingConfig;
  agentd: AgentdConfig;
  maintenance: MaintenanceConfig;
}

export function gemspaceConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.GEMSPACE_CONFIG_DIR?.trim();
  if (configured) return resolve(expandHomePath(configured));
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return resolve(expandHomePath(xdg), "gemspace");
  return resolve(homedir(), ".config", "gemspace");
}

export function gemspaceStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.GEMSPACE_STATE_DIR?.trim();
  if (configured) return resolve(expandHomePath(configured));
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return resolve(expandHomePath(xdg), "gemspace");
  return resolve(homedir(), ".local", "share", "gemspace");
}

export function defaultGemspaceConfig(): GemspaceStoredConfig {
  return gemspaceConfigSchema.parse({ configVersion: GEMSPACE_CONFIG_VERSION });
}

export function generateOwnerToken(): string {
  return randomBytes(24).toString("base64url");
}

export function writeGemspaceConfig(configDir: string, config: GemspaceConfigInput): string {
  const parsed = gemspaceConfigSchema.parse(config);
  const dir = resolve(expandHomePath(configDir));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, "config.json");
  writeFileSync(filePath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

export function writeGemspaceAuth(configDir: string, ownerToken: string): string {
  const parsed = authFileSchema.parse({ ownerToken });
  const dir = resolve(expandHomePath(configDir));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, "auth.json");
  writeFileSync(filePath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

export function normalizeAllowedHosts(hosts: readonly string[]): string[] {
  const normalized = hosts.map(normalizeHostnameEntry).filter(Boolean);
  if (normalized.includes("*")) return ["*"];
  return Array.from(new Set(normalized));
}

export function parsePublicBaseUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

function localPublicBaseUrl(host: string, port: number): string {
  const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const formattedHost = isIP(publicHost) === 6 ? `[${publicHost}]` : publicHost;
  return `http://${formattedHost}:${port}`;
}

function parseRequiredSecret(value: string | undefined): string {
  const secret = value?.trim();
  if (!secret) {
    throw new Error("OAuth owner token is required. Set GEMSPACE_OAUTH_OWNER_TOKEN or run: gemspace init");
  }
  if (secret.length < 16) {
    throw new Error("OAuth owner token must be at least 16 characters long.");
  }
  return secret;
}

function readStoredConfig(path: string): GemspaceStoredConfig {
  const raw = readFileSync(path, "utf8");
  return gemspaceConfigSchema.parse(JSON.parse(raw) as unknown);
}

function readOwnerToken(path: string): string {
  const raw = readFileSync(path, "utf8");
  return authFileSchema.parse(JSON.parse(raw) as unknown).ownerToken;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const configDir = gemspaceConfigDir(env);
  const configPath = join(configDir, "config.json");
  const authPath = join(configDir, "auth.json");

  const stored = existsSync(configPath)
    ? readStoredConfig(configPath)
    : defaultGemspaceConfig();

  const authFromFile = existsSync(authPath)
    ? readOwnerToken(authPath)
    : undefined;

  const host = stored.server.host;
  const port = stored.server.port;
  const publicBaseUrlExplicit = stored.server.publicBaseUrl !== null;
  const publicBaseUrl = parsePublicBaseUrl(
    stored.server.publicBaseUrl ?? localPublicBaseUrl(host, port),
  );

  const stateDir = env.GEMSPACE_STATE_DIR?.trim()
    ? gemspaceStateDir(env)
    : resolve(expandHomePath(stored.storage.stateDir));

  const derivedAllowedHosts = normalizeAllowedHosts([
    "localhost",
    "127.0.0.1",
    "[::1]",
    host,
    new URL(publicBaseUrl).hostname,
    ...stored.server.allowedHosts,
  ]);

  const allowedRoots = (
    stored.workspaces.allowedRoots.length > 0
      ? stored.workspaces.allowedRoots
      : [process.cwd()]
  ).map((root) => resolve(expandHomePath(root)));

  const envToolProfile = env.GEMSPACE_TOOL_PROFILE?.trim();
  const toolProfile: ToolProfile = envToolProfile
    ? toolProfileSchema.parse(envToolProfile)
    : stored.server.toolProfile;

  return {
    configDir,
    stateDir,
    host,
    port,
    publicBaseUrl,
    publicBaseUrlExplicit,
    allowedHosts: derivedAllowedHosts,
    trustProxy: stored.server.trustProxy,
    maxBodyBytes: stored.server.maxBodyBytes,
    outputBudgetBytes: stored.server.outputBudgetBytes,
    toolProfile,
    allowedRoots,
    worktreeRoot: resolve(expandHomePath(stored.workspaces.worktreeRoot)),
    oauth: {
      ownerToken: parseRequiredSecret(env.GEMSPACE_OAUTH_OWNER_TOKEN ?? authFromFile),
      accessTokenTtlSeconds: stored.oauth.accessTokenTtlSeconds,
      refreshTokenTtlSeconds: stored.oauth.refreshTokenTtlSeconds,
      refreshTokenGraceSeconds: stored.oauth.refreshTokenGraceSeconds,
      scopes: stored.oauth.scopes,
      allowedResourceUrls: stored.oauth.allowedResourceUrls,
      allowedRedirectHosts: normalizeAllowedHosts(stored.oauth.allowedRedirectHosts),
      maxRegisteredClients: stored.oauth.maxRegisteredClients,
    },
    logging: {
      level: stored.logging.level,
      format: stored.logging.format,
      requests: stored.logging.requests,
      toolCalls: stored.logging.toolCalls,
      shellCommands: stored.logging.shellCommands,
    },
    agentd: {
      enabled: stored.agentd.enabled,
      stateDir: resolve(expandHomePath(env.DEVSPACE_STATE_DIR?.trim() || stored.agentd.stateDir)),
      ...(env.DEVSPACE_CONFIG_DIR?.trim()
        ? { configDir: resolve(expandHomePath(env.DEVSPACE_CONFIG_DIR.trim())) }
        : stored.agentd.configDir
          ? { configDir: resolve(expandHomePath(stored.agentd.configDir)) }
          : {}),
      ...(stored.agentd.command ? { command: stored.agentd.command } : {}),
      defaultWriteMode: stored.agentd.defaultWriteMode,
      idleTimeoutMs: stored.agentd.idleTimeoutMs,
      startupTimeoutMs: stored.agentd.startupTimeoutMs,
      requestTimeoutMs: stored.agentd.requestTimeoutMs,
    },
    maintenance: {
      enabled: stored.maintenance.enabled,
      cleanupIntervalSeconds: stored.maintenance.cleanupIntervalSeconds,
      staleWorktreeTtlHours: stored.maintenance.staleWorktreeTtlHours,
      dirtyStalePolicy: stored.maintenance.dirtyStalePolicy,
      pruneOnStartup: stored.maintenance.pruneOnStartup,
    },
  };
}
