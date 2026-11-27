import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export interface DiscoveredProvider {
  id: string;
  driver: string;
  enabled: boolean;
  model?: string;
  effort?: string;
}

export interface DiscoveredProfile {
  name: string;
  description: string;
  provider: string;
  model?: string;
  effort?: string;
  source: "global" | "workspace";
}

export interface DevspaceTargetCatalog {
  configDir: string;
  configFound: boolean;
  subagentsEnabled?: boolean;
  providers: DiscoveredProvider[];
  profiles: DiscoveredProfile[];
}

const KNOWN_DIRECT_DRIVERS = new Set(["claude", "codex", "opencode", "pi", "grok", "acp"]);
const KNOWN_ACP_FLAVORS = new Set(["gemini", "kiro", "qwen", "goose"]);

export function resolveDevspaceConfigDir(
  configuredDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = configuredDir?.trim() || env.DEVSPACE_CONFIG_DIR?.trim() || join(homedir(), ".devspace");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return resolve(homedir(), raw.slice(2));
  return resolve(raw);
}

/**
 * Discover configured subagent providers and agent profiles from DevSpace's config directory
 * and the active workspace. Strictly omits secrets, environment variables, and raw commands.
 */
export async function discoverDevspaceTargets(options: {
  configDir?: string;
  workspaceRoot: string;
  env?: NodeJS.ProcessEnv;
}): Promise<DevspaceTargetCatalog> {
  const configDir = resolveDevspaceConfigDir(options.configDir, options.env);
  const { configFound, subagentsEnabled, providers } = await readProvidersFromConfig(configDir);

  const profileMap = new Map<string, DiscoveredProfile>();
  const globalProfiles = await loadProfilesFromDir(join(configDir, "agents"), "global");
  for (const profile of globalProfiles) {
    profileMap.set(profile.name, profile);
  }
  const workspaceProfiles = await loadProfilesFromDir(
    join(options.workspaceRoot, ".devspace", "agents"),
    "workspace",
  );
  for (const profile of workspaceProfiles) {
    profileMap.set(profile.name, profile);
  }

  const profiles = [...profileMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  return {
    configDir,
    configFound,
    ...(subagentsEnabled !== undefined ? { subagentsEnabled } : {}),
    providers,
    profiles,
  };
}

async function readProvidersFromConfig(configDir: string): Promise<{
  configFound: boolean;
  subagentsEnabled?: boolean;
  providers: DiscoveredProvider[];
}> {
  const candidates = [join(configDir, "config.jsonc"), join(configDir, "config.json")];
  const configPath = candidates.find((p) => existsSync(p));
  if (!configPath) {
    return { configFound: false, providers: [] };
  }

  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(stripJsonc(raw)) as unknown;
    const root = asRecord(parsed);
    const subagents = asRecord(root?.subagents);
    if (!subagents) {
      return { configFound: true, providers: [] };
    }

    const subagentsEnabled = typeof subagents.enabled === "boolean" ? subagents.enabled : undefined;
    const rawProviders = Array.isArray(subagents.providers) ? subagents.providers : [];
    const providers: DiscoveredProvider[] = [];

    for (const item of rawProviders) {
      const rec = asRecord(item);
      if (!rec) continue;
      const id = optionalNonEmptyString(rec.id);
      if (!id) continue;
      const enabled = typeof rec.enabled === "boolean" ? rec.enabled : true;
      const rawDriver = optionalNonEmptyString(rec.driver);
      const driver = inferDriver(id, rawDriver);
      const model = optionalNonEmptyString(rec.model);
      const effort = optionalNonEmptyString(rec.effort);

      providers.push({
        id,
        driver,
        enabled,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
    }

    return { configFound: true, subagentsEnabled, providers };
  } catch {
    return { configFound: true, providers: [] };
  }
}

function inferDriver(id: string, declaredDriver?: string): string {
  if (declaredDriver) {
    return KNOWN_ACP_FLAVORS.has(declaredDriver) ? "acp" : declaredDriver;
  }
  if (KNOWN_DIRECT_DRIVERS.has(id)) return id;
  if (KNOWN_ACP_FLAVORS.has(id)) return "acp";
  return "acp";
}

async function loadProfilesFromDir(
  dir: string,
  source: "global" | "workspace",
): Promise<DiscoveredProfile[]> {
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }

  const profiles: DiscoveredProfile[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const fullPath = join(dir, entry);
    try {
      const content = await readFile(fullPath, "utf8");
      const fm = parseSimpleFrontmatter(content);
      if (!fm) continue;
      if (fm.disabled === "true") continue;

      const provider = optionalNonEmptyString(fm.provider);
      if (!provider) continue;

      const name = optionalNonEmptyString(fm.name) ?? basename(entry, ".md");
      const description = optionalNonEmptyString(fm.description) ?? "";
      const model = optionalNonEmptyString(fm.model);
      const effort = optionalNonEmptyString(fm.effort);

      profiles.push({
        name,
        description,
        provider,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        source,
      });
    } catch {
      // Skip unreadable or malformed profile files.
    }
  }

  return profiles;
}

/**
 * Strips single-line (`//`), multi-line (`/* ... *\/`) JSONC comments and trailing commas
 * outside of double-quoted JSON strings.
 */
export function stripJsonc(input: string): string {
  let out = "";
  let inString = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "\"") {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === "\"") {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = "";
  inString = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j]!;
    const next = out[j + 1];

    if (inString) {
      cleaned += ch;
      if (ch === "\\" && next !== undefined) {
        cleaned += next;
        j += 1;
        continue;
      }
      if (ch === "\"") inString = false;
      continue;
    }

    if (ch === "\"") {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k += 1;
      if (out[k] === "}" || out[k] === "]") {
        continue;
      }
    }

    cleaned += ch;
  }

  return cleaned;
}

/**
 * Parses flat scalar `key: value` pairs from YAML frontmatter delimited by `---`.
 */
function parseSimpleFrontmatter(content: string): Record<string, string> | undefined {
  const normalized = content.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return undefined;

  const result: Record<string, string> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "---") {
      return result;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;

    const key = trimmed.slice(0, colon).trim();
    let value = trimmed.slice(colon + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }

  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}
