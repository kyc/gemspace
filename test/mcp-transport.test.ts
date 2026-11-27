import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as z from "zod/v4";
import {
  defaultGemspaceConfig,
  loadConfig,
  normalizeAllowedHosts,
  writeGemspaceAuth,
  writeGemspaceConfig,
  type GemspaceConfigInput,
} from "../src/config.js";
import { createApp, type GemspaceApp } from "../src/http/app.js";
import {
  buildGemspaceInstructions,
  configureHttpServer,
  GEMSPACE_HTTP_HEADERS_TIMEOUT_MS,
  GEMSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS,
  GEMSPACE_SERVER_INSTRUCTIONS,
} from "../src/http/mcp.js";

const TEST_OWNER_TOKEN = "transport-test-owner-password-987654";

interface RawHttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function sendRawHttp(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function startTransportApp(overrides: Partial<GemspaceConfigInput> = {}): Promise<{
  port: number;
  running: GemspaceApp;
  accessToken: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "gemspace-transport-test-"));
  const configDir = join(dir, "config");
  const stateDir = join(dir, "state");

  const base = defaultGemspaceConfig();
  const merged: GemspaceConfigInput = {
    ...base,
    ...overrides,
    server: {
      ...base.server,
      ...overrides.server,
    },
    storage: { stateDir },
    workspaces: {
      ...base.workspaces,
      allowedRoots: [dir],
    },
    logging: {
      ...base.logging,
      level: "silent",
      requests: false,
      toolCalls: false,
    },
  };

  writeGemspaceConfig(configDir, merged);
  writeGemspaceAuth(configDir, TEST_OWNER_TOKEN);

  const config = loadConfig({
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
    GEMSPACE_STATE_DIR: stateDir,
    GEMSPACE_OAUTH_OWNER_TOKEN: undefined,
  });

  const running = createApp({
    config,
    registerTools: (server) => {
      server.registerTool(
        "echo_size",
        {
          title: "Echo payload size",
          description: "Returns the byte length of the supplied payload.",
          inputSchema: z.object({
            payload: z.string(),
          }),
          outputSchema: z.object({
            length: z.number(),
          }),
        },
        async ({ payload }) => ({
          content: [{ type: "text", text: `length:${payload.length}` }],
          structuredContent: { length: payload.length },
        }),
      );
    },
  });

  const clientId = "gemspace-transport-client";
  running.db.saveClient({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: "Transport Test",
    redirect_uris: ["https://gemini.google.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });

  const accessToken = "transport-access-token-123456";
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const resource = `${config.publicBaseUrl}/mcp`;
  running.db.saveTokenPair({
    accessTokenHash: createHash("sha256").update(accessToken).digest("base64url"),
    accessToken: { clientId, scopes: ["gemspace"], expiresAt, resource },
    refreshTokenHash: createHash("sha256").update("transport-refresh-token").digest("base64url"),
    refreshToken: { clientId, scopes: ["gemspace"], expiresAt: expiresAt + 3600, resource },
  });

  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;

  return {
    port,
    running,
    accessToken,
    cleanup: async () => {
      await running.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((err) => (err ? reject(err) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("IPv6 loopback host normalization wraps bare ::1 and accepts Host: [::1]:port", async (t) => {
  assert.deepEqual(normalizeAllowedHosts(["::1", "LOCALHOST", "127.0.0.1", "[::1]"]), [
    "[::1]",
    "localhost",
    "127.0.0.1",
  ]);

  const fx = await startTransportApp();
  t.after(() => fx.cleanup());

  // Default config includes "[::1]" -> must be allowed on /healthz and /mcp
  const healthIpv6 = await sendRawHttp({
    port: fx.port,
    method: "GET",
    path: "/healthz",
    headers: { Host: `[::1]:${fx.port}` },
  });
  assert.equal(healthIpv6.status, 200);
  assert.match(healthIpv6.body, /"ok":true/);

  const mcpIpv6 = await sendRawHttp({
    port: fx.port,
    method: "POST",
    path: "/mcp",
    headers: {
      Host: `[::1]:${fx.port}`,
      Authorization: `Bearer ${fx.accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "ipv6-init",
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "ipv6-client", version: "1.0.0" },
      },
    }),
  });
  assert.equal(mcpIpv6.status, 200, mcpIpv6.body);
  assert.match(mcpIpv6.body, /"gemspace"/);

  // Unknown host -> 403 JSON-RPC error
  const evilHost = await sendRawHttp({
    port: fx.port,
    method: "GET",
    path: "/healthz",
    headers: { Host: "evil.rebind.test:7677" },
  });
  assert.equal(evilHost.status, 403);
  const evilJson = JSON.parse(evilHost.body) as { jsonrpc?: string; error?: { code?: number } };
  assert.equal(evilJson.jsonrpc, "2.0");
  assert.equal(evilJson.error?.code, -32000);
});

test("/mcp accepts >100KB JSON tool payloads (256KB) under the 8 MiB limit", async (t) => {
  const fx = await startTransportApp();
  t.after(() => fx.cleanup());

  const largePayload = "A".repeat(256 * 1024);
  const res = await sendRawHttp({
    port: fx.port,
    method: "POST",
    path: "/mcp",
    headers: {
      Host: `127.0.0.1:${fx.port}`,
      Authorization: `Bearer ${fx.accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "large-call",
      method: "tools/call",
      params: {
        name: "echo_size",
        arguments: { payload: largePayload },
      },
    }),
  });

  assert.equal(res.status, 200, res.body);
  assert.match(res.body, /length:262144/);
});

test("/mcp returns JSON-RPC 2.0 errors (never HTML) for malformed JSON (400) and oversized payloads (413)", async (t) => {
  const fx = await startTransportApp({
    server: {
      maxBodyBytes: 64 * 1024,
    },
  });
  t.after(() => fx.cleanup());

  // 1. Malformed JSON -> 400 JSON-RPC -32700
  const malformed = await sendRawHttp({
    port: fx.port,
    method: "POST",
    path: "/mcp",
    headers: {
      Host: `127.0.0.1:${fx.port}`,
      Authorization: `Bearer ${fx.accessToken}`,
      "Content-Type": "application/json",
    },
    body: '{"jsonrpc": "2.0", "id": 1, ',
  });
  assert.equal(malformed.status, 400);
  assert.match(String(malformed.headers["content-type"] ?? ""), /application\/json/);
  const malformedJson = JSON.parse(malformed.body) as { jsonrpc?: string; error?: { code?: number } };
  assert.equal(malformedJson.jsonrpc, "2.0");
  assert.equal(malformedJson.error?.code, -32700);

  // 2. Oversized body (> 64KB) -> 413 JSON-RPC -32600
  const tooLarge = await sendRawHttp({
    port: fx.port,
    method: "POST",
    path: "/mcp",
    headers: {
      Host: `127.0.0.1:${fx.port}`,
      Authorization: `Bearer ${fx.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "too-big",
      method: "tools/call",
      params: { name: "echo_size", arguments: { payload: "X".repeat(96 * 1024) } },
    }),
  });
  assert.equal(tooLarge.status, 413);
  assert.match(String(tooLarge.headers["content-type"] ?? ""), /application\/json/);
  const tooLargeJson = JSON.parse(tooLarge.body) as { jsonrpc?: string; error?: { code?: number } };
  assert.equal(tooLargeJson.jsonrpc, "2.0");
  assert.equal(tooLargeJson.error?.code, -32600);
});

test("configureHttpServer aligns headersTimeout above keepAliveTimeout and instructions cover remote batch tools", () => {
  const srv = createServer();
  configureHttpServer(srv);
  assert.equal(srv.keepAliveTimeout, GEMSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS);
  assert.equal(srv.headersTimeout, GEMSPACE_HTTP_HEADERS_TIMEOUT_MS);
  assert.ok(srv.headersTimeout > srv.keepAliveTimeout);

  assert.match(GEMSPACE_SERVER_INSTRUCTIONS, /batch_search/);
  assert.match(GEMSPACE_SERVER_INSTRUCTIONS, /apply_edits/);
  assert.match(GEMSPACE_SERVER_INSTRUCTIONS, /verify/);
  assert.match(GEMSPACE_SERVER_INSTRUCTIONS, /mode='outline'/);
  assert.match(GEMSPACE_SERVER_INSTRUCTIONS, /compact=true/);
  assert.doesNotMatch(GEMSPACE_SERVER_INSTRUCTIONS, /subagent_start/);

  const withSubagents = buildGemspaceInstructions({ subagentEnabled: true });
  assert.match(withSubagents, /subagent_start/);

  const compact = buildGemspaceInstructions({ toolProfile: "compact", subagentEnabled: false });
  assert.match(compact, /apply_edits/);
  assert.match(compact, /batch_search/);
  assert.doesNotMatch(compact, /edit_file/);
  assert.doesNotMatch(compact, /write_file/);
  assert.doesNotMatch(compact, /subagent_start/);
});
