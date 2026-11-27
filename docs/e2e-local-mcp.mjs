import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const BASE = (process.env.GEMSPACE_BASE_URL ?? "http://127.0.0.1:7677").replace(/\/+$/, "");
const REDIRECT = `${BASE}/oauth/callback`;
const WORKSPACE_PATH = resolve(process.env.GEMSPACE_WORKSPACE_PATH ?? process.cwd());
const TARGET = process.env.GEMSPACE_E2E_TARGET ?? "default";
const CORE_ONLY =
  process.argv.includes("--core-only") ||
  process.env.GEMSPACE_E2E_CORE_ONLY === "1" ||
  process.env.GEMSPACE_E2E_CORE_ONLY === "true";

function resolveConfigDir() {
  const explicit = process.env.GEMSPACE_CONFIG_DIR?.trim();
  if (explicit) return resolve(explicit);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(resolve(xdg), "gemspace");
  return join(homedir(), ".config", "gemspace");
}

function loadOwnerToken() {
  const fromEnv = process.env.GEMSPACE_OAUTH_OWNER_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const authPath = join(resolveConfigDir(), "auth.json");
  const auth = JSON.parse(readFileSync(authPath, "utf8"));
  if (!auth.ownerToken) throw new Error(`Missing ownerToken in ${authPath}`);
  return auth.ownerToken;
}

async function discoverResourceUrl() {
  const explicit = process.env.GEMSPACE_RESOURCE_URL?.trim();
  if (explicit) return explicit;
  const prmUrl = `${BASE}/.well-known/oauth-protected-resource/mcp`;
  const res = await fetch(prmUrl);
  if (!res.ok) {
    throw new Error(`Failed to discover protected resource metadata at ${prmUrl}: HTTP ${res.status}`);
  }
  const meta = await res.json();
  if (typeof meta.resource !== "string" || !meta.resource) {
    throw new Error(`Protected resource metadata missing 'resource': ${JSON.stringify(meta)}`);
  }
  return meta.resource;
}

const b64url = (buf) => buf.toString("base64url");

const ownerToken = loadOwnerToken();
const RESOURCE = await discoverResourceUrl();
console.log("discovered resource:", RESOURCE);

let clientId;
let accessToken;
let refreshToken;

try {
  // 1. Dynamic Client Registration
  const reg = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "gemspace-local-e2e",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "gemspace",
    }),
  });
  const client = await reg.json();
  if (!reg.ok) throw new Error(`register failed: ${JSON.stringify(client)}`);
  clientId = client.client_id;
  console.log("registered client:", clientId);

  // 2. PKCE + authorize (POST with owner_token)
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(8));

  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "gemspace",
    state,
    resource: RESOURCE,
    owner_token: ownerToken,
  });

  const authz = await fetch(`${BASE}/authorize`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
    },
    body: authParams.toString(),
    redirect: "manual",
  });
  console.log("authorize status:", authz.status);
  const loc = authz.headers.get("location") ?? "";
  if (!loc) {
    const text = await authz.text();
    throw new Error(`authorize no redirect: ${authz.status} ${text.slice(0, 300)}`);
  }
  const cb = new URL(loc);
  const code = cb.searchParams.get("code");
  if (!code) throw new Error(`no code in redirect: ${loc}`);
  console.log("got auth code");

  // 3. Token exchange
  const tok = await fetch(`${BASE}/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  });
  const tokens = await tok.json();
  if (!tok.ok) throw new Error(`token failed: ${JSON.stringify(tokens)}`);
  accessToken = tokens.access_token;
  refreshToken = tokens.refresh_token;
  console.log("got access token");

  // 4. MCP calls
  let rpcId = 0;
  async function mcp(method, params) {
    rpcId += 1;
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
    });
    const text = await res.text();
    const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
    const payload = dataLine ? dataLine.slice(5).trim() : text;
    return { status: res.status, body: JSON.parse(payload) };
  }

  async function callTool(name, args) {
    const r = await mcp("tools/call", { name, arguments: args });
    if (r.body.error) return { error: r.body.error };
    const content = r.body.result?.content ?? [];
    const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    return { status: r.status, text, structured: r.body.result?.structuredContent };
  }

  // initialize
  const init = await mcp("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "e2e", version: "0.0.1" },
  });
  console.log("initialize:", init.status, init.body.result ? "ok" : JSON.stringify(init.body).slice(0, 200));

  // open_workspace
  const ws = await callTool("open_workspace", { path: WORKSPACE_PATH });
  console.log("open_workspace:", ws.status);
  console.log(ws.text?.slice(0, 800));
  const wsId = ws.structured?.workspace_id;
  if (!wsId) {
    console.log("structured:", JSON.stringify(ws.structured).slice(0, 500));
    process.exitCode = 1;
  } else {
    console.log("workspace_id:", wsId);

    if (CORE_ONLY) {
      const listRes = await mcp("tools/list", {});
      const toolNames = new Set((listRes.body.result?.tools ?? []).map((t) => t.name));
      console.log("tools/list:", listRes.status, `count=${toolNames.size}`);

      const searchRes = await callTool("batch_search", {
        workspace_id: wsId,
        queries: [{ type: "glob", pattern: "package.json", max_results: 5 }],
      });
      console.log("batch_search:", searchRes.status, JSON.stringify(searchRes.structured));
      const readRes = await callTool("read_files", {
        workspace_id: wsId,
        files: [{ path: "package.json", offset: 1, limit: 10 }],
      });
      console.log("read_files:", readRes.status, (readRes.text ?? "").slice(0, 300));
      if (toolNames.has("subagent_status")) {
        const statusRes = await callTool("subagent_status", { workspace_id: wsId });
        console.log("subagent_status:", statusRes.status, (statusRes.text ?? "").slice(0, 400));
      } else {
        console.log("subagent_status: skipped (agentd disabled)");
      }
    } else {
      // subagent_start
      const start = await callTool("subagent_start", {
        workspace_id: wsId,
        target: TARGET,
        prompt: "Reply with exactly: PONG",
      });
      console.log("subagent_start:", start.status);
      console.log(start.text?.slice(0, 800));
      console.log("structured:", JSON.stringify(start.structured).slice(0, 800));
      const agentId = start.structured?.agent_id;
      if (!agentId) {
        process.exitCode = 1;
      } else {
        // subagent_wait
        for (let i = 0; i < 30; i += 1) {
          const w = await callTool("subagent_wait", {
            workspace_id: wsId,
            agent_ids: [agentId],
            timeout_ms: 15000,
          });
          console.log(`wait[${i}]:`, w.status, (w.text ?? "").slice(0, 300));
          const st = w.structured;
          if (st && JSON.stringify(st).match(/completed|failed|stopped/)) {
            console.log("final:", JSON.stringify(st).slice(0, 2000));
            break;
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
  }
} finally {
  // 5. Best-effort RFC 7009 token revocation so ephemeral test tokens do not linger
  if (clientId) {
    for (const token of [accessToken, refreshToken].filter(Boolean)) {
      try {
        await fetch(`${BASE}/revoke`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_id: clientId, token }),
        });
      } catch {
        // Ignore cleanup errors.
      }
    }
    console.log("revoked ephemeral tokens");
  }
}
