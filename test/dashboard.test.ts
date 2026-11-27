import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  defaultGemspaceConfig,
  loadConfig,
  writeGemspaceAuth,
  writeGemspaceConfig,
  type GemspaceConfigInput,
} from "../src/config.js";
import { createApp, type GemspaceApp } from "../src/http/app.js";
import { logEvent } from "../src/logger.js";

const TEST_OWNER_TOKEN = "dashboard-test-owner-secret-value-123456";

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

async function startDashboardApp(overrides: Partial<GemspaceConfigInput> = {}): Promise<{
  port: number;
  dir: string;
  running: GemspaceApp;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "gemspace-dashboard-test-"));
  const configDir = join(dir, "config");
  const stateDir = join(dir, "state");

  const base = defaultGemspaceConfig();
  const merged: GemspaceConfigInput = {
    ...base,
    ...overrides,
    server: {
      ...base.server,
      ...overrides.server,
      allowedHosts: ["*"],
    },
    storage: { stateDir },
    workspaces: {
      ...base.workspaces,
      allowedRoots: [dir],
    },
    agentd: {
      ...base.agentd,
      enabled: false,
    },
    logging: {
      ...base.logging,
      level: "silent",
      requests: true,
      toolCalls: true,
    },
  };

  writeGemspaceConfig(configDir, merged);
  writeGemspaceAuth(configDir, TEST_OWNER_TOKEN);

  const config = loadConfig({
    ...process.env,
    GEMSPACE_CONFIG_DIR: configDir,
  });

  const running = createApp({ config });
  const server = running.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    dir,
    running,
    cleanup: async () => {
      await running.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("dashboard enforces loopback-only access, read-only methods, and security headers", async () => {
  const ctx = await startDashboardApp();
  try {
    const htmlRes = await sendRawHttp({ port: ctx.port, method: "GET", path: "/ui" });
    assert.equal(htmlRes.status, 200);
    assert.match(String(htmlRes.headers["content-type"]), /text\/html/);
    assert.equal(htmlRes.headers["x-frame-options"], "DENY");
    assert.equal(htmlRes.headers["x-content-type-options"], "nosniff");
    assert.equal(htmlRes.headers["cache-control"], "no-store");
    assert.match(String(htmlRes.headers["content-security-policy"]), /script-src 'self'/);
    assert.ok(htmlRes.body.includes("GemSpace Local Console"));
    assert.ok(htmlRes.body.includes('id="overview-recent-list"'));
    assert.ok(htmlRes.body.includes('id="infra-drawer"'));
    assert.ok(htmlRes.body.includes('id="profile-pill"'));
    assert.ok(htmlRes.body.includes('id="theme-btn"'));
    assert.ok(htmlRes.body.includes('id="live-metrics"'));
    assert.ok(htmlRes.body.includes('id="hist-tool"'));
    assert.ok(!/\son[a-z]+=/i.test(htmlRes.body), "HTML must not contain inline event handlers under strict CSP");
    assert.ok(!/\sstyle=/i.test(htmlRes.body), "HTML must not contain inline style attributes under strict CSP");

    const cssRes = await sendRawHttp({ port: ctx.port, method: "GET", path: "/ui/app.css" });
    assert.equal(cssRes.status, 200);
    assert.match(String(cssRes.headers["content-type"]), /text\/css/);

    const jsRes = await sendRawHttp({ port: ctx.port, method: "GET", path: "/ui/app.js" });
    assert.equal(jsRes.status, 200);
    assert.match(String(jsRes.headers["content-type"]), /javascript/);
    // Validate that embedded client JS parses cleanly as valid JavaScript syntax.
    assert.doesNotThrow(() => new Function(jsRes.body));

    const iconSvgRes = await sendRawHttp({ port: ctx.port, method: "GET", path: "/ui/favicon.svg" });
    assert.equal(iconSvgRes.status, 200);
    assert.match(String(iconSvgRes.headers["content-type"]), /image\/svg\+xml/);

    const iconIcoRes = await sendRawHttp({ port: ctx.port, method: "GET", path: "/favicon.ico" });
    assert.equal(iconIcoRes.status, 204);

    // Reject reverse-proxy / tunnel headers.
    const xffRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: "/ui/api/overview",
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    assert.equal(xffRes.status, 403);

    const cfRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: "/ui",
      headers: { "cf-connecting-ip": "203.0.113.10" },
    });
    assert.equal(cfRes.status, 403);

    // Reject non-loopback Host header.
    const hostRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: "/ui/api/overview",
      headers: { host: "remote-host.invalid" },
    });
    assert.equal(hostRes.status, 403);

    // Reject mutating methods (strictly read-only).
    const postRes = await sendRawHttp({
      port: ctx.port,
      method: "POST",
      path: "/ui/api/overview",
    });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers["allow"], "GET, HEAD");
  } finally {
    await ctx.cleanup();
  }
});

test("dashboard overview and history expose runtime state while redacting secrets", async () => {
  const ctx = await startDashboardApp();
  try {
    // Open a workspace so it appears in overview and workspace history.
    const opened = await ctx.running.workspaces.openWorkspace({ path: ctx.dir });

    // Emit structured log events including a sensitive field to verify redaction.
    logEvent(ctx.running.config.logging, "info", "tool_call", {
      tool: "read_files",
      workspaceId: opened.workspace.id,
      success: true,
      durationMs: 14,
      authorization: "Bearer super-secret-token-value",
    });
    logEvent(ctx.running.config.logging, "warn", "oauth_authorize_failed", {
      ip: "127.0.0.1",
      error: "Invalid password",
      ownerToken: TEST_OWNER_TOKEN,
    });

    const overviewRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: "/ui/api/overview",
    });
    assert.equal(overviewRes.status, 200);
    assert.ok(!overviewRes.body.includes(TEST_OWNER_TOKEN), "overview must never expose ownerToken");
    const overview = JSON.parse(overviewRes.body) as {
      server: { name: string; allowedRoots: string[]; toolProfile: string; outputBudgetBytes: number };
      stats: { activeWorkspaces: number; activityEvents: number };
      workspaces: Array<{ id: string }>;
      agentd: { enabled: boolean; daemon: { state: string } };
    };
    assert.equal(overview.server.name, "gemspace");
    assert.equal(overview.server.toolProfile, "full");
    assert.equal(overview.server.outputBudgetBytes, 32768);
    assert.equal(overview.stats.activeWorkspaces, 1);
    assert.ok(overview.stats.activityEvents >= 2);
    assert.equal(overview.workspaces[0]?.id, opened.workspace.id);
    assert.equal(overview.agentd.enabled, false);
    assert.equal(overview.agentd.daemon.state, "disabled");

    // History filtering + redaction + workspace history.
    const histRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: `/ui/api/history?category=tool&workspaceId=${encodeURIComponent(opened.workspace.id)}&includeWorkspaces=1`,
    });
    assert.equal(histRes.status, 200);
    assert.ok(!histRes.body.includes("super-secret-token-value"), "secret must be redacted");
    assert.ok(!histRes.body.includes(TEST_OWNER_TOKEN), "ownerToken must be redacted");

    const hist = JSON.parse(histRes.body) as {
      events: {
        items: Array<{ id: number; tool?: string; category: string; details?: Record<string, unknown> }>;
        total: number;
      };
      workspaces: Array<{ id: string }>;
    };
    assert.equal(hist.events.total, 1);
    assert.equal(hist.events.items[0]?.tool, "read_files");
    assert.equal(hist.events.items[0]?.details?.authorization, "[redacted]");
    assert.equal(hist.workspaces.length, 1);
    assert.equal(hist.workspaces[0]?.id, opened.workspace.id);

    // Ensure /ui and /favicon.ico self-requests were not recorded as noisy activity events.
    const uiNoiseRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: "/ui/api/history?search=/ui/api",
    });
    const uiNoise = JSON.parse(uiNoiseRes.body) as { events: { total: number } };
    assert.equal(uiNoise.events.total, 0);

    const faviconNoiseRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: "/ui/api/history?search=favicon",
    });
    const faviconNoise = JSON.parse(faviconNoiseRes.body) as { events: { total: number } };
    assert.equal(faviconNoise.events.total, 0);

    // Ensure expected stateless MCP GET /mcp -> 405 SSE probe is not recorded as an error event.
    logEvent(ctx.running.config.logging, "info", "http_request", {
      method: "GET",
      path: "/mcp",
      status: 405,
      durationMs: 1,
      ip: "127.0.0.1",
    });
    const mcpProbeRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: "/ui/api/history?category=http",
    });
    const mcpProbe = JSON.parse(mcpProbeRes.body) as { events: { total: number } };
    assert.equal(mcpProbe.events.total, 0);

    // Search query escapes SQL LIKE wildcards ('_' and '%') literally.
    logEvent(ctx.running.config.logging, "info", "tool_call", {
      tool: "readXfiles",
      workspaceId: opened.workspace.id,
      success: true,
      durationMs: 2,
    });
    const literalSearchRes = await sendRawHttp({
      port: ctx.port,
      method: "GET",
      path: "/ui/api/history?search=read_files",
    });
    assert.equal(literalSearchRes.status, 200);
    const literalSearch = JSON.parse(literalSearchRes.body) as {
      events: { total: number; items: Array<{ tool?: string }> };
    };
    assert.equal(literalSearch.events.total, 1);
    assert.equal(literalSearch.events.items[0]?.tool, "read_files");
  } finally {
    await ctx.cleanup();
  }
});

test("dashboard SSE endpoint streams initial snapshot and live activity events", async () => {
  const ctx = await startDashboardApp();
  try {
    const received = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: ctx.port,
          method: "GET",
          path: "/ui/api/events",
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers["content-type"]), /text\/event-stream/);

          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buffer += chunk;
            if (buffer.includes("event: snapshot") && !buffer.includes("sse_live_probe")) {
              logEvent(ctx.running.config.logging, "info", "tool_call", {
                tool: "sse_live_probe",
                workspaceId: "ws_sse_test",
                success: true,
                durationMs: 7,
              });
            }
            if (buffer.includes("event: activity") && buffer.includes("sse_live_probe")) {
              req.destroy();
              resolve(buffer);
            }
          });
        },
      );
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ECONNRESET") return;
        reject(err);
      });
      req.end();
    });

    assert.ok(received.includes("event: snapshot"));
    assert.ok(received.includes("event: activity"));
    assert.ok(received.includes("sse_live_probe"));
  } finally {
    await ctx.cleanup();
  }
});
