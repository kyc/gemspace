import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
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
  type ServerConfig,
} from "../src/config.js";
import { GemspaceDatabase } from "../src/db.js";
import { createApp, type GemspaceApp } from "../src/http/app.js";
import { isRedirectUriAllowed, SlidingWindowCounter } from "../src/http/oauth.js";

const TEST_OWNER_TOKEN = "test-owner-password-0123456789";

function buildUri(scheme: string, authority: string, path = ""): string {
  return `${scheme}://${authority}${path}`;
}

function testDomain(sub: string): string {
  return [sub, "example", "invalid"].join(".");
}

interface TestFixture {
  baseUrl: string;
  config: ServerConfig;
  running: GemspaceApp;
  cleanup: () => Promise<void>;
}

async function startTestApp(overrides: Partial<GemspaceConfigInput> = {}): Promise<TestFixture> {
  const dir = await mkdtemp(join(tmpdir(), "gemspace-oauth-test-"));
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
    storage: {
      stateDir,
    },
    workspaces: {
      ...base.workspaces,
      allowedRoots: [dir],
      ...overrides.workspaces,
    },
    logging: {
      ...base.logging,
      level: "silent",
      requests: false,
      toolCalls: false,
      ...overrides.logging,
    },
    oauth: {
      ...base.oauth,
      ...overrides.oauth,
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

  const running = createApp({ config });
  const listener = running.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const baseUrl = buildUri("http", `127.0.0.1:${port}`);

  return {
    baseUrl,
    config,
    running,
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

function makePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function registerClient(
  baseUrl: string,
  redirectUris: string[],
  clientName = "Gemini Test Client",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: redirectUris,
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("redirect_uri scheme validation enforces HTTPS remotely and HTTP/HTTPS only on loopback", async (t) => {
  const allowedHosts = ["gemini.google.com", "localhost", "127.0.0.1", "[::1]"];

  // Allowed URIs
  assert.equal(isRedirectUriAllowed(buildUri("https", "gemini.google.com", "/oauth/callback"), allowedHosts), true);
  assert.equal(isRedirectUriAllowed(buildUri("http", "127.0.0.1:8787", "/cb"), allowedHosts), true);
  assert.equal(isRedirectUriAllowed(buildUri("http", "localhost:3000", "/cb"), allowedHosts), true);
  assert.equal(isRedirectUriAllowed(buildUri("http", "[::1]:8787", "/cb"), allowedHosts), true);
  assert.equal(isRedirectUriAllowed(buildUri("https", "[::1]", "/cb"), allowedHosts), true);

  // Disallowed schemes, hosts, credentials, and fragments
  assert.equal(isRedirectUriAllowed(buildUri("http", "gemini.google.com", "/oauth/callback"), allowedHosts), false);
  assert.equal(isRedirectUriAllowed(buildUri("ftp", "gemini.google.com", "/oauth/callback"), allowedHosts), false);
  assert.equal(isRedirectUriAllowed(buildUri("ws", "gemini.google.com", "/oauth/callback"), allowedHosts), false);
  assert.equal(isRedirectUriAllowed(buildUri("file", "localhost", "/etc/passwd"), allowedHosts), false);
  assert.equal(isRedirectUriAllowed(buildUri("javascript", "localhost", "/%0aalert(1)"), allowedHosts), false);
  assert.equal(isRedirectUriAllowed(buildUri("https", testDomain("evil"), "/cb"), allowedHosts), false);
  assert.equal(isRedirectUriAllowed(buildUri("https", "user:pass@gemini.google.com", "/cb"), allowedHosts), false);
  assert.equal(isRedirectUriAllowed(buildUri("https", "gemini.google.com", "/cb#frag"), allowedHosts), false);

  // End-to-end check on /register
  const fx = await startTestApp();
  t.after(() => fx.cleanup());

  const downgraded = await registerClient(fx.baseUrl, [buildUri("http", "gemini.google.com", "/callback")]);
  assert.equal(downgraded.status, 400);
  assert.equal(downgraded.body.error, "invalid_redirect_uri");

  const fileScheme = await registerClient(fx.baseUrl, [buildUri("file", "localhost", "/tmp/x")]);
  assert.equal(fileScheme.status, 400);
  assert.equal(fileScheme.body.error, "invalid_redirect_uri");

  const valid = await registerClient(fx.baseUrl, [buildUri("https", "gemini.google.com", "/callback")]);
  assert.equal(valid.status, 201);
  assert.equal(typeof valid.body.client_id, "string");
});

test("/authorize sends anti-clickjacking headers, enforces same-origin POST, and locks out after 10 bad passwords", async (t) => {
  const fx = await startTestApp();
  t.after(() => fx.cleanup());

  const redirectUri = buildUri("https", "gemini.google.com", "/callback");
  const reg = await registerClient(fx.baseUrl, [redirectUri]);
  assert.equal(reg.status, 201);
  const clientId = String(reg.body.client_id);
  const { challenge } = makePkce();

  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "gemspace",
    state: "state-123",
    resource: `${fx.config.publicBaseUrl}/mcp`,
  });

  // 1. GET /authorize security headers
  const getRes = await fetch(`${fx.baseUrl}/authorize?${query.toString()}`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("x-frame-options"), "DENY");
  assert.match(getRes.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.doesNotMatch(
    getRes.headers.get("content-security-policy") ?? "",
    /form-action/,
    "CSP must not set form-action so Chromium allows multi-hop OAuth callback redirects",
  );
  assert.equal(getRes.headers.get("referrer-policy"), "same-origin");
  assert.equal(getRes.headers.get("cache-control"), "no-store");
  assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");

  const formBody = new URLSearchParams({
    ...Object.fromEntries(query.entries()),
    owner_token: "wrong-password-attempt",
  });

  // 2. Cross-origin POST rejected with 403
  const crossOrigin = await fetch(`${fx.baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: buildUri("https", testDomain("attacker")),
    },
    body: formBody.toString(),
    redirect: "manual",
  });
  assert.equal(crossOrigin.status, 403);

  // Missing Origin/Referer (without Sec-Fetch-Site: same-origin) also rejected with 403
  const noOrigin = await fetch(`${fx.baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: formBody.toString(),
    redirect: "manual",
  });
  assert.equal(noOrigin.status, 403);

  // Origin: null + Sec-Fetch-Site: cross-site rejected with 403
  const nullCrossSite = await fetch(`${fx.baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "null",
      "Sec-Fetch-Site": "cross-site",
    },
    body: formBody.toString(),
    redirect: "manual",
  });
  assert.equal(nullCrossSite.status, 403);

  // Origin: null + Sec-Fetch-Site: same-origin (privacy extension / no-referrer form POST) passes same-origin check
  const validFormBody = new URLSearchParams({
    ...Object.fromEntries(query.entries()),
    owner_token: TEST_OWNER_TOKEN,
  });
  const nullSameOrigin = await fetch(`${fx.baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "null",
      "Sec-Fetch-Site": "same-origin",
    },
    body: validFormBody.toString(),
    redirect: "manual",
  });
  assert.equal(nullSameOrigin.status, 302, "Should pass same-origin gate and issue authorization code");

  // 3. 10 failed same-origin attempts -> 401; 11th attempt -> 429 lockout (even with valid password)
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const failRes = await fetch(`${fx.baseUrl}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: fx.baseUrl,
      },
      body: formBody.toString(),
      redirect: "manual",
    });
    assert.equal(failRes.status, 401, `expected 401 on attempt ${attempt}`);
    assert.equal(failRes.headers.get("x-frame-options"), "DENY");
  }

  const lockedBody = new URLSearchParams({
    ...Object.fromEntries(query.entries()),
    owner_token: TEST_OWNER_TOKEN,
  });
  const lockedRes = await fetch(`${fx.baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: fx.baseUrl,
    },
    body: lockedBody.toString(),
    redirect: "manual",
  });
  assert.equal(lockedRes.status, 429);
});

test("Bearer auth returns RFC 9728 WWW-Authenticate with resource_metadata on missing, invalid, and mismatched resource tokens", async (t) => {
  const canonicalHost = testDomain("gemspace");
  const canonicalBase = buildUri("https", canonicalHost);
  const allowedAlias = buildUri("https", testDomain("tunnel"), "/v1/mcp");
  const fx = await startTestApp({
    server: {
      publicBaseUrl: canonicalBase,
      allowedHosts: [canonicalHost, "127.0.0.1"],
    },
    oauth: {
      allowedResourceUrls: [allowedAlias],
    },
  });
  t.after(() => fx.cleanup());

  const expectedMetaUrl = `${canonicalBase}/.well-known/oauth-protected-resource/mcp`;

  // 1. Missing Authorization header -> 401 + WWW-Authenticate + JSON-RPC error
  const noAuth = await fetch(`${fx.baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get("www-authenticate") ?? "", /Bearer error="invalid_token"/);
  assert.ok(
    (noAuth.headers.get("www-authenticate") ?? "").includes(`resource_metadata="${expectedMetaUrl}"`),
  );
  const noAuthJson = (await noAuth.json()) as { jsonrpc?: string; error?: { code?: number } };
  assert.equal(noAuthJson.jsonrpc, "2.0");
  assert.equal(noAuthJson.error?.code, -32001);

  // 2. Seed a client and tokens for canonical, allowed alias, and disallowed resource
  const reg = await registerClient(fx.baseUrl, [buildUri("https", "gemini.google.com", "/callback")]);
  const clientId = String(reg.body.client_id);
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;

  const seedToken = (rawToken: string, resource: string, scopes = ["gemspace"]) => {
    const hash = createHash("sha256").update(rawToken).digest("base64url");
    fx.running.db.saveTokenPair({
      accessTokenHash: hash,
      accessToken: { clientId, scopes, expiresAt, resource },
      refreshTokenHash: createHash("sha256").update(`rt-${rawToken}`).digest("base64url"),
      refreshToken: { clientId, scopes, expiresAt: expiresAt + 3600, resource },
    });
  };

  seedToken("tok-bad-resource", buildUri("https", testDomain("other"), "/mcp"));
  seedToken("tok-wrong-scope", `${canonicalBase}/mcp`, ["other"]);
  seedToken("tok-alias", allowedAlias);

  // Disallowed resource -> 401 WITH WWW-Authenticate resource_metadata
  const badResource = await fetch(`${fx.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: "Bearer tok-bad-resource",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(badResource.status, 401);
  const wwwAuthBad = badResource.headers.get("www-authenticate") ?? "";
  assert.match(wwwAuthBad, /error="invalid_token"/);
  assert.ok(wwwAuthBad.includes(`resource_metadata="${expectedMetaUrl}"`));

  // Insufficient scope -> 403 WITH WWW-Authenticate
  const wrongScope = await fetch(`${fx.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: "Bearer tok-wrong-scope",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(wrongScope.status, 403);
  assert.match(wrongScope.headers.get("www-authenticate") ?? "", /error="insufficient_scope"/);

  // Allowed alias resource -> 200 on initialize
  const okAlias = await fetch(`${fx.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: "Bearer tok-alias",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    }),
  });
  assert.equal(okAlias.status, 200, await okAlias.clone().text());

  // Protected Resource Metadata endpoint matches RFC 9728
  const prmRes = await fetch(`${fx.baseUrl}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(prmRes.status, 200);
  const prm = (await prmRes.json()) as { resource?: string; authorization_servers?: string[] };
  assert.equal(prm.resource, `${canonicalBase}/mcp`);
  assert.deepEqual(prm.authorization_servers, [`${canonicalBase}/`]);
});

test("OAuth token exchange enforces RFC 6749 redirect_uri presence and RFC 7009 client-owned revocation", async (t) => {
  const fx = await startTestApp();
  t.after(() => fx.cleanup());

  const redirectUri = buildUri("https", "gemini.google.com", "/callback");
  const regA = await registerClient(fx.baseUrl, [redirectUri], "Client A");
  const regB = await registerClient(fx.baseUrl, [redirectUri], "Client B");
  const clientA = String(regA.body.client_id);
  const clientB = String(regB.body.client_id);

  const authorize = async (clientId: string, challenge: string): Promise<string> => {
    const body = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "gemspace",
      resource: `${fx.config.publicBaseUrl}/mcp`,
      owner_token: TEST_OWNER_TOKEN,
    });
    const res = await fetch(`${fx.baseUrl}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: fx.baseUrl,
      },
      body: body.toString(),
      redirect: "manual",
    });
    assert.equal(res.status, 302);
    const location = res.headers.get("location");
    assert.ok(location);
    const code = new URL(location).searchParams.get("code");
    assert.ok(code);
    return code;
  };

  // 1. Omitting redirect_uri on /token when it was provided on /authorize MUST fail
  const pkce1 = makePkce();
  const code1 = await authorize(clientA, pkce1.challenge);
  const missingRedirectRes = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientA,
      code: code1,
      code_verifier: pkce1.verifier,
    }).toString(),
  });
  assert.equal(missingRedirectRes.status, 400);
  const missingRedirectJson = (await missingRedirectRes.json()) as { error?: string };
  assert.equal(missingRedirectJson.error, "invalid_grant");

  // 2. Complete valid exchange with redirect_uri
  const pkce2 = makePkce();
  const code2 = await authorize(clientA, pkce2.challenge);
  const tokenRes = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientA,
      code: code2,
      code_verifier: pkce2.verifier,
      redirect_uri: redirectUri,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);

  // 3. Client B attempting to revoke Client A's token MUST NOT delete Client A's token
  const crossRevoke = await fetch(`${fx.baseUrl}/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientB,
      token: tokens.access_token,
    }).toString(),
  });
  assert.equal(crossRevoke.status, 200);
  assert.ok(fx.running.oauth.verifyAccessToken(tokens.access_token));

  // 4. Client A revoking its own token succeeds
  const selfRevoke = await fetch(`${fx.baseUrl}/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientA,
      token: tokens.access_token,
    }).toString(),
  });
  assert.equal(selfRevoke.status, 200);
  assert.equal(fx.running.oauth.verifyAccessToken(tokens.access_token), undefined);
});

test("OAuth client_secret is hashed at rest, malformed Basic headers return 401, and auth methods are enforced", async (t) => {
  const fx = await startTestApp({
    oauth: {
      refreshTokenGraceSeconds: 0,
      maxRegisteredClients: 2,
    },
  });
  t.after(() => fx.cleanup());

  const redirectUri = buildUri("https", "gemini.google.com", "/callback");

  // 1. Register client_secret_basic client: plaintext secret returned once, stored as hash only
  const basicRegRes = await fetch(`${fx.baseUrl}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Basic Client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "client_secret_basic",
    }),
  });
  assert.equal(basicRegRes.status, 201);
  const basicClient = (await basicRegRes.json()) as {
    client_id: string;
    client_secret?: string;
    client_secret_hash?: string;
  };
  assert.ok(basicClient.client_secret && basicClient.client_secret.length >= 32);
  assert.equal(basicClient.client_secret_hash, undefined);

  const persisted = fx.running.db.getClient(basicClient.client_id);
  assert.ok(persisted);
  assert.equal(persisted.client_secret, undefined, "Plaintext client_secret must never be persisted");
  assert.ok(persisted.client_secret_hash && persisted.client_secret_hash.length > 20);

  // 2. Malformed Basic Authorization headers must return 401 invalid_client (never 500)
  for (const badAuth of [
    `Basic ${Buffer.from("%ZZ:secret").toString("base64")}`,
    `Basic ${Buffer.from("no-colon-here").toString("base64")}`,
    "Basic !!!not-base64!!!",
    "Digest foo=bar",
  ]) {
    const res = await fetch(`${fx.baseUrl}/token`, {
      method: "POST",
      headers: {
        Authorization: badAuth,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "x" }).toString(),
    });
    assert.equal(res.status, 401, `Expected 401 for Authorization=${badAuth}`);
    const body = (await res.json()) as { error?: string };
    assert.equal(body.error, "invalid_client");
  }

  // Authorize basicClient to obtain a real code
  const pkce = makePkce();
  const authRes = await fetch(`${fx.baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: fx.baseUrl,
    },
    body: new URLSearchParams({
      response_type: "code",
      client_id: basicClient.client_id,
      redirect_uri: redirectUri,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      scope: "gemspace",
      resource: `${fx.config.publicBaseUrl}/mcp`,
      owner_token: TEST_OWNER_TOKEN,
    }).toString(),
    redirect: "manual",
  });
  assert.equal(authRes.status, 302);
  const authCode = new URL(authRes.headers.get("location")!).searchParams.get("code")!;

  // 3. Using client_secret_post body against a client_secret_basic client must fail with 401
  const wrongMethod = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: basicClient.client_id,
      client_secret: basicClient.client_secret,
      code: authCode,
      code_verifier: pkce.verifier,
      redirect_uri: redirectUri,
    }).toString(),
  });
  assert.equal(wrongMethod.status, 401);

  // 4. Valid HTTP Basic authentication exchanges code & supports refresh rotation with replay protection
  const basicHeader = `Basic ${Buffer.from(`${encodeURIComponent(basicClient.client_id)}:${encodeURIComponent(basicClient.client_secret)}`).toString("base64")}`;
  const tokenRes = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: {
      Authorization: basicHeader,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      code_verifier: pkce.verifier,
      redirect_uri: redirectUri,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200, await tokenRes.clone().text());
  const pair1 = (await tokenRes.json()) as { access_token: string; refresh_token: string };

  const rotatedRes = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: {
      Authorization: basicHeader,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: pair1.refresh_token,
    }).toString(),
  });
  assert.equal(rotatedRes.status, 200);
  const pair2 = (await rotatedRes.json()) as { access_token: string; refresh_token: string };
  assert.notEqual(pair2.refresh_token, pair1.refresh_token);

  // Replaying consumed refresh token with grace=0 fails with 400 invalid_grant
  const replayRes = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: {
      Authorization: basicHeader,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: pair1.refresh_token,
    }).toString(),
  });
  assert.equal(replayRes.status, 400);
  assert.equal(((await replayRes.json()) as { error?: string }).error, "invalid_grant");

  // 5. Public client ("none") rejects unexpected client_secret and capacity eviction removes idle clients
  const idleClient = await registerClient(fx.baseUrl, [redirectUri], "Idle Client");
  assert.equal(idleClient.status, 201);
  const publicClientId = String(idleClient.body.client_id);

  const unexpectedSecret = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: publicClientId,
      client_secret: "should-be-rejected",
      refresh_token: "dummy",
    }).toString(),
  });
  assert.equal(unexpectedSecret.status, 401);

  // maxRegisteredClients=2: registering a 3rd client evicts the idle 2nd client cleanly
  const thirdClient = await registerClient(fx.baseUrl, [redirectUri], "Third Client");
  assert.equal(thirdClient.status, 201);
  assert.equal(fx.running.db.getClient(publicClientId), undefined);
});

test("OAuth metadata and RFC 9728 resource_metadata preserve publicBaseUrl path prefix", async (t) => {
  const host = testDomain("prefixed");
  const prefixedBase = buildUri("https", host, "/gemspace");
  const fx = await startTestApp({
    server: {
      publicBaseUrl: prefixedBase,
      allowedHosts: [host, "127.0.0.1"],
    },
  });
  t.after(() => fx.cleanup());

  const asRes = await fetch(`${fx.baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(asRes.status, 200);
  const asMeta = (await asRes.json()) as Record<string, string>;
  assert.equal(asMeta.authorization_endpoint, `${prefixedBase}/authorize`);
  assert.equal(asMeta.token_endpoint, `${prefixedBase}/token`);
  assert.equal(asMeta.registration_endpoint, `${prefixedBase}/register`);
  assert.equal(asMeta.revocation_endpoint, `${prefixedBase}/revoke`);

  const prmRes = await fetch(`${fx.baseUrl}/.well-known/oauth-protected-resource/gemspace/mcp`);
  assert.equal(prmRes.status, 200);
  const prm = (await prmRes.json()) as { resource?: string };
  assert.equal(prm.resource, `${prefixedBase}/mcp`);

  const prmRootRes = await fetch(`${fx.baseUrl}/.well-known/oauth-protected-resource`);
  assert.equal(prmRootRes.status, 200);
  const prmRoot = (await prmRootRes.json()) as { resource?: string };
  assert.equal(prmRoot.resource, `${prefixedBase}/mcp`);

  const challenge = await fetch(`${fx.baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(challenge.status, 401);
  assert.ok(
    (challenge.headers.get("www-authenticate") ?? "").includes(
      `resource_metadata="${buildUri("https", host, "/.well-known/oauth-protected-resource/gemspace/mcp")}"`,
    ),
  );
});

test("OAuth client revoked out-of-band (e.g. CLI --revoke-client) is immediately rejected without stale cache", async (t) => {
  const fx = await startTestApp();
  t.after(() => fx.cleanup());

  const redirectUri = buildUri("https", "gemini.google.com", "/callback");
  const reg = await registerClient(fx.baseUrl, [redirectUri], "Revokable Client");
  assert.equal(reg.status, 201);
  const clientId = String(reg.body.client_id);
  const { challenge } = makePkce();

  const authQuery = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });

  // Prime any lookup path in the running server first.
  const beforeRevoke = await fetch(`${fx.baseUrl}/authorize?${authQuery.toString()}`);
  assert.equal(beforeRevoke.status, 200);

  // Revoke from a separate SQLite connection (simulating `gemspace status --revoke-client`).
  const externalDb = new GemspaceDatabase(fx.config.stateDir);
  try {
    const revoked = externalDb.deleteClientAndTokens(clientId);
    assert.equal(revoked.deleted, true);
  } finally {
    externalDb.close();
  }

  // Running server must immediately reject /authorize and /token for the revoked client.
  const afterAuth = await fetch(`${fx.baseUrl}/authorize?${authQuery.toString()}`);
  assert.equal(afterAuth.status, 400);
  const afterAuthBody = (await afterAuth.json()) as { error?: string };
  assert.equal(afterAuthBody.error, "invalid_client");

  const afterToken = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: "dummy",
    }).toString(),
  });
  assert.equal(afterToken.status, 401);
  const afterTokenBody = (await afterToken.json()) as { error?: string };
  assert.equal(afterTokenBody.error, "invalid_client");
});

test("P2-3: SlidingWindowCounter evicts by LRU activity instead of insertion order", () => {
  const counter = new SlidingWindowCounter(60_000, 1);
  counter.record("ip-a");
  counter.record("ip-b");
  // Fill the map exactly to capacity (MAX_KEYS = 1024).
  for (let i = 0; i < 1_022; i += 1) {
    counter.record(`filler-${i}`);
  }
  // Touch ip-a again: it moves to the MRU end, making ip-b the LRU key.
  assert.equal(counter.isExceeded("ip-a"), true);

  // Overflowing by one key must evict the least recently active (ip-b), not the
  // recently touched ip-a. The old insertion-order eviction would drop ip-a.
  counter.record("overflowing-key");
  assert.equal(counter.isExceeded("ip-a"), true, "recently touched keys must survive an overflow");
  assert.equal(counter.isExceeded("ip-b"), false, "the least recently active key is the one evicted");
});

test("P2-3: full pending-code pool rejects with 429 instead of evicting in-flight codes", async (t) => {
  const fx = await startTestApp();
  t.after(() => fx.cleanup());

  const reg = await registerClient(fx.baseUrl, ["https://gemini.google.com/callback"]);
  const clientId = reg.body.client_id as string;

  const firstPkce = makePkce();
  let firstCode: string | undefined;
  let firstLocation: string | undefined;
  const statuses: number[] = [];

  // Pool capacity is 256 (MAX_PENDING_CODES); fill it and issue one more.
  for (let i = 0; i < 257; i += 1) {
    const pkce = i === 0 ? firstPkce : makePkce();
    const body = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://gemini.google.com/callback",
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      owner_token: TEST_OWNER_TOKEN,
    });
    const res = await fetch(`${fx.baseUrl}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: fx.baseUrl,
      },
      body: body.toString(),
      redirect: "manual",
    });
    statuses.push(res.status);
    if (i === 0) {
      firstLocation = res.headers.get("location") ?? "";
    }
  }

  assert.equal(statuses.filter((s) => s === 302).length, 256);
  assert.equal(statuses[256], 429, "the 257th pending code must be rejected, not force-evict an earlier one");

  const redirect = new URL(firstLocation ?? "");
  firstCode = redirect.searchParams.get("code") ?? undefined;
  assert.ok(firstCode, "first authorize must have produced a redirect code");

  // The very first code is still redeemable after the pool overflow: no eviction.
  const tokenRes = await fetch(`${fx.baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: firstCode,
      client_id: clientId,
      code_verifier: firstPkce.verifier,
      redirect_uri: "https://gemini.google.com/callback",
    }).toString(),
  });
  assert.equal(tokenRes.status, 200, "in-flight codes must survive a full code pool");
});
