import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import {
  buildOAuthProtectedResourceMetadata,
  checkResourceAllowed,
  getOAuthProtectedResourceMetadataUrl,
  resourceUrlFromServerUrl,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { isLoopbackHostname, normalizeHostnameEntry, type ServerConfig } from "../config.js";
import { ClientCapacityError, type GemspaceDatabase, type StoredOAuthClient } from "../db.js";
import { logEvent, requestIp, requestPath } from "../logger.js";

declare global {
  namespace Express {
    interface Request {
      auth?: AuthInfo;
    }
  }
}

const CODE_TTL_MS = 5 * 60 * 1_000;
const MAX_PENDING_CODES = 256;
const LOGIN_WINDOW_MS = 15 * 60 * 1_000;
const MAX_FAILED_LOGINS = 10;
const REGISTER_WINDOW_MS = 60 * 60 * 1_000;
const MAX_REGISTER_PER_WINDOW = 20;
const TOKEN_WINDOW_MS = 15 * 60 * 1_000;
const MAX_TOKEN_PER_WINDOW = 60;

interface PendingAuthCode {
  clientId: string;
  redirectUri: string;
  redirectUriProvided: boolean;
  codeChallenge: string;
  scopes: string[];
  resource: URL;
  expiresAtMs: number;
}

class OAuthHttpError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = "OAuthHttpError";
  }

  toJSON(): { error: string; error_description: string } {
    return {
      error: this.errorCode,
      error_description: this.message,
    };
  }
}

export class SlidingWindowCounter {
  private readonly buckets = new Map<string, number[]>();
  private static readonly MAX_KEYS = 1_024;

  constructor(
    private readonly windowMs: number,
    private readonly limit: number,
  ) {}

  isExceeded(key: string, now = Date.now()): boolean {
    return this.prune(key, now).length >= this.limit;
  }

  hit(key: string, now = Date.now()): boolean {
    const entries = this.prune(key, now);
    if (entries.length >= this.limit) return false;
    entries.push(now);
    this.set(key, entries);
    return true;
  }

  record(key: string, now = Date.now()): void {
    const entries = this.prune(key, now);
    entries.push(now);
    this.set(key, entries);
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }

  /** Insertion order doubles as LRU-by-last-activity (prune re-inserts touched keys). */
  private set(key: string, entries: number[]): void {
    this.buckets.delete(key);
    if (!this.buckets.has(key) && this.buckets.size >= SlidingWindowCounter.MAX_KEYS) {
      // Evict the least-recently-active key: pruning above refreshes insertion
      // order for every touched key, so the Map's first key is the one whose
      // window went untouched for the longest. An attacker spamming unique
      // source addresses can therefore reset only their own LRU slots, not
      // the failed-login counters of other clients.
      const lruKey = this.buckets.keys().next().value;
      if (lruKey !== undefined) this.buckets.delete(lruKey);
    }
    this.buckets.set(key, entries);
  }

  private prune(key: string, now: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing) return [];
    const cutoff = now - this.windowMs;
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      this.buckets.delete(key);
    } else if (recent.length !== existing.length) {
      this.buckets.delete(key);
      this.buckets.set(key, recent);
    } else {
      // No change in contents: still refresh LRU ordering on activity.
      this.buckets.delete(key);
      this.buckets.set(key, recent);
    }
    return recent;
  }
}

const registerClientSchema = z.object({
  client_name: z.string().trim().min(1).max(200).optional(),
  redirect_uris: z.array(z.string().trim().min(1)).min(1).max(16),
  grant_types: z.array(z.string().trim().min(1)).optional(),
  response_types: z.array(z.string().trim().min(1)).optional(),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).optional(),
  scope: z.string().trim().optional(),
});

const authorizePhase1Schema = z.object({
  client_id: z.string().min(1),
  redirect_uri: z.string().min(1).optional(),
});

const authorizePhase2Schema = z.object({
  response_type: z.literal("code"),
  code_challenge: z.string().min(43).max(128),
  code_challenge_method: z.literal("S256"),
  scope: z.string().optional(),
  state: z.string().max(1_024).optional(),
  resource: z.string().url().optional(),
});

const tokenAuthCodeSchema = z.object({
  grant_type: z.literal("authorization_code"),
  code: z.string().min(1),
  code_verifier: z.string().min(43).max(128),
  redirect_uri: z.string().min(1).optional(),
  resource: z.string().url().optional(),
});

const tokenRefreshSchema = z.object({
  grant_type: z.literal("refresh_token"),
  refresh_token: z.string().min(1),
  scope: z.string().optional(),
  resource: z.string().url().optional(),
});

const revokeRequestSchema = z.object({
  token: z.string().min(1),
  token_type_hint: z.enum(["access_token", "refresh_token"]).optional(),
});

export function isRedirectUriAllowed(uri: string, allowedHosts: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    return false;
  }

  const normalizedHost = normalizeHostnameEntry(parsed.hostname);
  if (isLoopbackHostname(normalizedHost)) {
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  }

  if (parsed.protocol !== "https:") return false;
  return allowedHosts.includes(normalizedHost);
}

/**
 * RFC 8252 §7.3 loopback redirect URI matching:
 * Exact match for non-loopback URIs; port relaxation only when both are loopback.
 */
export function redirectUriMatches(requested: string, registered: string): boolean {
  if (requested === registered) return true;
  let reqUrl: URL;
  let regUrl: URL;
  try {
    reqUrl = new URL(requested);
    regUrl = new URL(registered);
  } catch {
    return false;
  }

  const reqHost = normalizeHostnameEntry(reqUrl.hostname);
  const regHost = normalizeHostnameEntry(regUrl.hostname);
  if (!isLoopbackHostname(reqHost) || !isLoopbackHostname(regHost)) return false;

  return (
    reqUrl.protocol === regUrl.protocol &&
    reqHost === regHost &&
    reqUrl.pathname === regUrl.pathname &&
    reqUrl.search === regUrl.search
  );
}

export function isSameOriginRequest(req: Request, config: Pick<ServerConfig, "publicBaseUrl">): boolean {
  const fetchSite = req.header("sec-fetch-site")?.toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }

  const publicOriginUrl = new URL(config.publicBaseUrl);
  const allowedOrigins = new Set<string>([publicOriginUrl.origin]);
  const hostHeader = req.header("host");
  if (hostHeader) {
    const proto = req.secure || req.protocol === "https" ? "https" : "http";
    try {
      const candidate = new URL(`${proto}://${hostHeader}`);
      // Do not allow plain http:// for a public HTTPS origin unless accessing via loopback.
      if (
        proto === "https" ||
        publicOriginUrl.protocol === "http:" ||
        isLoopbackHostname(candidate.hostname)
      ) {
        allowedOrigins.add(candidate.origin);
      }
    } catch {
      // Ignore malformed host header (already checked by Host validation middleware).
    }
  }

  const origin = req.header("origin");
  if (origin && origin !== "null") {
    try {
      return allowedOrigins.has(new URL(origin).origin);
    } catch {
      return false;
    }
  }

  const referer = req.header("referer");
  if (referer) {
    try {
      return allowedOrigins.has(new URL(referer).origin);
    } catch {
      return false;
    }
  }

  // Browsers with Referrer-Policy: no-referrer or strict privacy extensions may send
  // Origin: null (and omit Referer) on same-origin <form method="post"> submissions,
  // while still setting the forbidden Sec-Fetch-Site: same-origin header.
  return fetchSite === "same-origin";
}

export interface GemspaceOAuth {
  router: Router;
  requireBearerAuth: RequestHandler;
  isResourceAllowed(resource: URL): boolean;
  verifyAccessToken(token: string): AuthInfo | undefined;
  resourceMetadataUrl: string;
}

export function createGemspaceOAuth(config: ServerConfig, db: GemspaceDatabase): GemspaceOAuth {
  const issuerUrl = new URL(config.publicBaseUrl);
  const baseWithSlash = new URL(`${config.publicBaseUrl.replace(/\/+$/, "")}/`);
  const mcpUrl = new URL("mcp", baseWithSlash);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);
  const allowedResourceUrls = new Set(
    config.oauth.allowedResourceUrls.map((url) => resourceUrlFromServerUrl(url).href),
  );
  const requiredScopes = [config.oauth.scopes[0] ?? "gemspace"];

  const pendingCodes = new Map<string, PendingAuthCode>();
  const failedLogins = new SlidingWindowCounter(LOGIN_WINDOW_MS, MAX_FAILED_LOGINS);
  const registerLimiter = new SlidingWindowCounter(REGISTER_WINDOW_MS, MAX_REGISTER_PER_WINDOW);
  const tokenLimiter = new SlidingWindowCounter(TOKEN_WINDOW_MS, MAX_TOKEN_PER_WINDOW);

  function isResourceAllowed(resource: URL): boolean {
    return (
      checkResourceAllowed({
        requestedResource: resource,
        configuredResource: resourceServerUrl,
      }) || allowedResourceUrls.has(resourceUrlFromServerUrl(resource).href)
    );
  }

  function pruneExpiredCodes(nowMs: number): void {
    for (const [code, record] of pendingCodes) {
      if (record.expiresAtMs < nowMs) pendingCodes.delete(code);
    }
  }

  function issueTokenPair(
    clientId: string,
    scopes: string[],
    resource: URL,
    consumedRefreshTokenHash?: string,
  ) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const accessToken = randomToken();
    const refreshToken = randomToken();

    const saved = db.saveTokenPair(
      {
        accessTokenHash: hashToken(accessToken),
        accessToken: {
          clientId,
          scopes,
          expiresAt: nowSeconds + config.oauth.accessTokenTtlSeconds,
          resource: resource.href,
        },
        refreshTokenHash: hashToken(refreshToken),
        refreshToken: {
          clientId,
          scopes,
          expiresAt: nowSeconds + config.oauth.refreshTokenTtlSeconds,
          resource: resource.href,
        },
      },
      consumedRefreshTokenHash,
    );

    if (!saved) {
      throw new OAuthHttpError(400, "invalid_grant", "Refresh token is invalid or already consumed.");
    }

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: config.oauth.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  function verifyAccessToken(token: string): AuthInfo | undefined {
    const record = db.getAccessToken(hashToken(token));
    if (!record || record.expiresAt <= Math.floor(Date.now() / 1000)) {
      return undefined;
    }

    let resource: URL | undefined;
    if (record.resource) {
      try {
        resource = new URL(record.resource);
      } catch {
        return undefined;
      }
    }

    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
      resource,
    };
  }

  function authenticateClient(req: Request): StoredOAuthClient {
    const body = asRecord(req.body);
    const bodyClientId = typeof body?.client_id === "string" ? body.client_id : undefined;
    const bodyClientSecret = typeof body?.client_secret === "string" ? body.client_secret : undefined;

    let basicClientId: string | undefined;
    let basicClientSecret: string | undefined;
    let usedBasic = false;

    const authHeader = req.header("authorization");
    if (authHeader !== undefined) {
      if (!authHeader.toLowerCase().startsWith("basic ")) {
        throw new OAuthHttpError(401, "invalid_client", "Unsupported Authorization scheme; expected Basic.");
      }
      const rawEncoded = authHeader.slice(6).trim();
      if (!rawEncoded || !/^[A-Za-z0-9+/=]+$/.test(rawEncoded)) {
        throw new OAuthHttpError(401, "invalid_client", "Malformed Basic Authorization header.");
      }
      const decoded = Buffer.from(rawEncoded, "base64").toString("utf8");
      const sepIndex = decoded.indexOf(":");
      if (sepIndex === -1) {
        throw new OAuthHttpError(401, "invalid_client", "Malformed Basic Authorization credentials.");
      }
      try {
        basicClientId = decodeURIComponent(decoded.slice(0, sepIndex));
        basicClientSecret = decodeURIComponent(decoded.slice(sepIndex + 1));
      } catch {
        throw new OAuthHttpError(401, "invalid_client", "Invalid percent-encoding in Basic Authorization header.");
      }
      if (!basicClientId) {
        throw new OAuthHttpError(401, "invalid_client", "Missing client_id in Basic Authorization header.");
      }
      if (bodyClientId && bodyClientId !== basicClientId) {
        throw new OAuthHttpError(401, "invalid_client", "Conflicting client_id credentials.");
      }
      usedBasic = true;
    }

    const clientId = basicClientId ?? bodyClientId;
    if (!clientId) {
      throw new OAuthHttpError(400, "invalid_request", "Missing client_id.");
    }

    const client = db.getClient(clientId);
    if (!client) {
      throw new OAuthHttpError(401, "invalid_client", "Invalid client_id.");
    }

    const method = client.token_endpoint_auth_method;
    let presentedSecret: string | undefined;

    if (method === "client_secret_basic") {
      if (!usedBasic || bodyClientSecret !== undefined) {
        throw new OAuthHttpError(401, "invalid_client", "Client must authenticate using HTTP Basic authentication.");
      }
      presentedSecret = basicClientSecret;
    } else if (method === "client_secret_post") {
      if (usedBasic) {
        throw new OAuthHttpError(401, "invalid_client", "Client must authenticate using client_secret_post in request body.");
      }
      presentedSecret = bodyClientSecret;
    } else {
      // Public client ("none"): reject unexpected Basic or body client_secret credentials.
      if (usedBasic || bodyClientSecret !== undefined) {
        throw new OAuthHttpError(401, "invalid_client", "Public client must not supply client_secret credentials.");
      }
    }

    if (client.client_secret_hash || client.client_secret) {
      if (!presentedSecret) {
        throw new OAuthHttpError(401, "invalid_client", "Missing client_secret.");
      }
      const matches = client.client_secret_hash
        ? safeEquals(hashToken(presentedSecret), client.client_secret_hash)
        : safeEquals(presentedSecret, client.client_secret!);
      if (!matches) {
        throw new OAuthHttpError(401, "invalid_client", "Invalid client_secret.");
      }
      if (
        client.client_secret_expires_at &&
        client.client_secret_expires_at > 0 &&
        client.client_secret_expires_at <= Math.floor(Date.now() / 1000)
      ) {
        throw new OAuthHttpError(401, "invalid_client", "Client secret has expired.");
      }
    }

    return client;
  }

  const router = express.Router();

  // --- RFC 8414 Authorization Server Metadata ---
  const authServerMetadata = {
    issuer: issuerUrl.href,
    authorization_endpoint: new URL("authorize", baseWithSlash).href,
    token_endpoint: new URL("token", baseWithSlash).href,
    registration_endpoint: new URL("register", baseWithSlash).href,
    revocation_endpoint: new URL("revoke", baseWithSlash).href,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: config.oauth.scopes,
  };

  const protectedResourceMetadata = buildOAuthProtectedResourceMetadata({
    oauthMetadata: authServerMetadata,
    resourceServerUrl,
    scopesSupported: config.oauth.scopes,
    resourceName: "GemSpace",
  });

  const prmRootPath = "/.well-known/oauth-protected-resource";
  const prmPath = `${prmRootPath}${resourceServerUrl.pathname === "/" ? "" : resourceServerUrl.pathname}`;
  const prmPaths = prmPath === prmRootPath ? [prmPath] : [prmPath, prmRootPath];

  router.options(["/.well-known/oauth-authorization-server", ...prmPaths, "/register", "/token", "/revoke"], (req, res) => {
    setApiCorsHeaders(req, res);
    res.sendStatus(204);
  });

  router.get("/.well-known/oauth-authorization-server", (req, res) => {
    setApiCorsHeaders(req, res);
    res.setHeader("Cache-Control", "no-store");
    res.json(authServerMetadata);
  });

  router.get(prmPaths, (req, res) => {
    setApiCorsHeaders(req, res);
    res.setHeader("Cache-Control", "no-store");
    res.json(protectedResourceMetadata);
  });

  // --- Dynamic Client Registration (RFC 7591) ---
  router.post("/register", express.json({ limit: "32kb" }), (req, res) => {
    setApiCorsHeaders(req, res);
    res.setHeader("Cache-Control", "no-store");

    const ip = requestIp(req, config.trustProxy);
    if (!registerLimiter.hit(ip)) {
      res.status(429).json({
        error: "too_many_requests",
        error_description: "Rate limit exceeded for client registration.",
      });
      return;
    }

    const parsed = registerClientSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "invalid_client_metadata",
        error_description: parsed.error.issues.map((i) => i.message).join("; "),
      });
      return;
    }

    const input = parsed.data;
    const disallowedUris = input.redirect_uris.filter(
      (uri) => !isRedirectUriAllowed(uri, config.oauth.allowedRedirectHosts),
    );
    if (disallowedUris.length > 0) {
      logEvent(config.logging, "warn", "oauth_register_rejected", {
        ip,
        reason: "disallowed_redirect_uri",
        disallowedHosts: Array.from(
          new Set(
            disallowedUris.map((uri) => {
              try {
                return new URL(uri).hostname;
              } catch {
                return "invalid-url";
              }
            }),
          ),
        ),
      });
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "All redirect_uris must use HTTPS on an allowed host, or HTTP/HTTPS on loopback.",
      });
      return;
    }

    const authMethod = input.token_endpoint_auth_method ?? "none";
    const nowSeconds = Math.floor(Date.now() / 1000);
    const clientSecret = authMethod === "none" ? undefined : randomBytes(32).toString("hex");
    const storedClient: StoredOAuthClient = {
      client_id: `gemspace-${randomUUID()}`,
      client_id_issued_at: nowSeconds,
      ...(clientSecret ? { client_secret_hash: hashToken(clientSecret), client_secret_expires_at: 0 } : {}),
      ...(input.client_name ? { client_name: input.client_name } : {}),
      redirect_uris: input.redirect_uris,
      grant_types: input.grant_types ?? ["authorization_code", "refresh_token"],
      response_types: input.response_types ?? ["code"],
      token_endpoint_auth_method: authMethod,
      ...(input.scope ? { scope: input.scope } : {}),
    };

    try {
      db.saveClient(storedClient);
      logEvent(config.logging, "info", "oauth_client_registered", {
        ip,
        clientId: storedClient.client_id,
        clientName: storedClient.client_name,
      });
      const { client_secret_hash: _omittedHash, ...publicFields } = storedClient;
      res.status(201).json({
        ...publicFields,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      });
    } catch (error) {
      if (error instanceof ClientCapacityError) {
        res.status(400).json({
          error: "invalid_client_metadata",
          error_description: error.message,
        });
        return;
      }
      throw error;
    }
  });

  // --- Authorization Endpoint (GET & POST /authorize) ---
  router.all("/authorize", express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
    setAuthorizeSecurityHeaders(res);

    if (req.method !== "GET" && req.method !== "POST") {
      res.status(405).type("text/plain").send("Method not allowed.");
      return;
    }

    if (req.method === "POST" && !isSameOriginRequest(req, config)) {
      logEvent(config.logging, "warn", "oauth_authorize_rejected", {
        ip: requestIp(req, config.trustProxy),
        reason: "cross_origin_post",
        fetchSite: req.header("sec-fetch-site"),
        origin: req.header("origin"),
        hasReferer: Boolean(req.header("referer")),
      });
      res.status(403).type("text/plain").send("Cross-origin authorization submission is not allowed.");
      return;
    }

    const rawParams = req.method === "POST" ? req.body : req.query;

    // Phase 1: Validate client_id and redirect_uri before any redirect is permitted.
    const phase1 = authorizePhase1Schema.safeParse(rawParams);
    if (!phase1.success) {
      res.status(400).json({
        error: "invalid_request",
        error_description: "Missing or invalid client_id or redirect_uri.",
      });
      return;
    }

    const client = db.getClient(phase1.data.client_id);
    if (!client) {
      res.status(400).json({
        error: "invalid_client",
        error_description: "Unknown client_id.",
      });
      return;
    }

    let redirectUri: string;
    const redirectUriProvided = phase1.data.redirect_uri !== undefined;
    if (phase1.data.redirect_uri !== undefined) {
      const requested = phase1.data.redirect_uri;
      if (
        !isRedirectUriAllowed(requested, config.oauth.allowedRedirectHosts) ||
        !client.redirect_uris.some((registered) => redirectUriMatches(requested, registered))
      ) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "Unregistered or disallowed redirect_uri.",
        });
        return;
      }
      redirectUri = requested;
    } else if (client.redirect_uris.length === 1 && client.redirect_uris[0]) {
      redirectUri = client.redirect_uris[0];
    } else {
      res.status(400).json({
        error: "invalid_request",
        error_description: "redirect_uri is required when a client has multiple registered URIs.",
      });
      return;
    }

    // Phase 2: Validate OAuth 2.1 + PKCE + RFC 8707 parameters.
    const phase2 = authorizePhase2Schema.safeParse(rawParams);
    if (!phase2.success) {
      redirectWithError(
        res,
        redirectUri,
        "invalid_request",
        phase2.error.issues.map((i) => i.message).join("; "),
        typeof asRecord(rawParams)?.state === "string" ? (asRecord(rawParams)?.state as string) : undefined,
      );
      return;
    }

    const { code_challenge, scope, state, resource: rawResource } = phase2.data;
    const resource = rawResource ? new URL(rawResource) : resourceServerUrl;
    if (!isResourceAllowed(resource)) {
      redirectWithError(res, redirectUri, "invalid_target", "Requested resource is not allowed.", state);
      return;
    }

    const requestedScopes = scope
      ? scope.split(/\s+/).filter(Boolean)
      : [...config.oauth.scopes];
    if (!requestedScopes.every((item) => config.oauth.scopes.includes(item))) {
      redirectWithError(res, redirectUri, "invalid_scope", "Requested scope is not supported.", state);
      return;
    }

    const formFields: Record<string, string | undefined> = {
      response_type: "code",
      client_id: client.client_id,
      ...(redirectUriProvided ? { redirect_uri: redirectUri } : {}),
      code_challenge,
      code_challenge_method: "S256",
      scope: requestedScopes.join(" "),
      state,
      resource: resource.href,
    };

    const clientDisplayName = client.client_name ?? client.client_id;

    if (req.method === "GET") {
      res.status(200).type("html").send(
        renderAuthorizeHtml({
          clientName: clientDisplayName,
          scopes: requestedScopes,
          resource,
          fields: formFields,
        }),
      );
      return;
    }

    // POST /authorize — verify owner password with per-IP lockout.
    const ip = requestIp(req, config.trustProxy);
    if (failedLogins.isExceeded(ip)) {
      logEvent(config.logging, "warn", "oauth_authorize_locked", { ip });
      res.status(429).type("html").send(
        renderAuthorizeHtml({
          error: "Too many failed attempts. Please wait 15 minutes before trying again.",
          clientName: clientDisplayName,
          scopes: requestedScopes,
          resource,
          fields: formFields,
        }),
      );
      return;
    }

    const bodyRecord = asRecord(req.body);
    const providedToken = typeof bodyRecord?.owner_token === "string" ? bodyRecord.owner_token : "";
    if (!safeEquals(providedToken, config.oauth.ownerToken)) {
      failedLogins.record(ip);
      logEvent(config.logging, "warn", "oauth_authorize_invalid_password", { ip });
      res.status(401).type("html").send(
        renderAuthorizeHtml({
          error: "The owner password was not accepted.",
          clientName: clientDisplayName,
          scopes: requestedScopes,
          resource,
          fields: formFields,
        }),
      );
      return;
    }

    failedLogins.clear(ip);
    const nowMs = Date.now();
    pruneExpiredCodes(nowMs);
    if (pendingCodes.size >= MAX_PENDING_CODES) {
      // Do not evict in-flight codes: dropping someone else's pending code
      // turns a full bucket into a cross-user DoS. Reject and retry instead.
      logEvent(config.logging, "warn", "oauth_code_pool_full", {
        ip,
        clientId: client.client_id,
      });
      res.status(429).type("html").send(
        renderAuthorizeHtml({
          error: "Too many pending authorizations. Please retry in a minute.",
          clientName: clientDisplayName,
          scopes: requestedScopes,
          resource,
          fields: formFields,
        }),
      );
      return;
    }

    const code = `code-${randomUUID()}`;
    pendingCodes.set(code, {
      clientId: client.client_id,
      redirectUri,
      redirectUriProvided,
      codeChallenge: code_challenge,
      scopes: requestedScopes,
      resource,
      expiresAtMs: nowMs + CODE_TTL_MS,
    });

    logEvent(config.logging, "info", "oauth_code_issued", {
      ip,
      clientId: client.client_id,
      scopes: requestedScopes,
    });

    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state !== undefined) target.searchParams.set("state", state);
    res.redirect(302, target.href);
  });

  // --- Token Endpoint (POST /token) ---
  router.post(
    "/token",
    express.urlencoded({ extended: false, limit: "32kb" }),
    express.json({ limit: "32kb" }),
    (req, res) => {
      setApiCorsHeaders(req, res);
      res.setHeader("Cache-Control", "no-store");

      const ip = requestIp(req, config.trustProxy);
      if (!tokenLimiter.hit(ip)) {
        res.status(429).json({
          error: "too_many_requests",
          error_description: "Rate limit exceeded for token requests.",
        });
        return;
      }

      try {
        const client = authenticateClient(req);
        const body = asRecord(req.body);
        const grantType = body?.grant_type;

        if (grantType === "authorization_code") {
          const parsed = tokenAuthCodeSchema.safeParse(req.body);
          if (!parsed.success) {
            throw new OAuthHttpError(400, "invalid_request", parsed.error.issues.map((i) => i.message).join("; "));
          }

          const { code, code_verifier, redirect_uri, resource: rawResource } = parsed.data;
          const nowMs = Date.now();
          pruneExpiredCodes(nowMs);
          const record = pendingCodes.get(code);

          if (!record || record.clientId !== client.client_id || record.expiresAtMs < nowMs) {
            throw new OAuthHttpError(400, "invalid_grant", "Invalid or expired authorization code.");
          }

          // Single-use: consume before further checks so replay attempts fail.
          pendingCodes.delete(code);

          if (!verifyPkceS256(code_verifier, record.codeChallenge)) {
            throw new OAuthHttpError(400, "invalid_grant", "PKCE code_verifier does not match code_challenge.");
          }

          // RFC 6749 §4.1.3: if redirect_uri was sent in /authorize, it MUST be sent and match here.
          if (record.redirectUriProvided) {
            if (!redirect_uri || redirect_uri !== record.redirectUri) {
              throw new OAuthHttpError(400, "invalid_grant", "redirect_uri is missing or does not match authorization request.");
            }
          } else if (redirect_uri && redirect_uri !== record.redirectUri) {
            throw new OAuthHttpError(400, "invalid_grant", "redirect_uri does not match authorization request.");
          }

          if (rawResource && !sameResource(new URL(rawResource), record.resource)) {
            throw new OAuthHttpError(400, "invalid_grant", "Requested resource does not match authorization grant.");
          }

          const tokens = issueTokenPair(client.client_id, record.scopes, record.resource);
          res.status(200).json(tokens);
          return;
        }

        if (grantType === "refresh_token") {
          const parsed = tokenRefreshSchema.safeParse(req.body);
          if (!parsed.success) {
            throw new OAuthHttpError(400, "invalid_request", parsed.error.issues.map((i) => i.message).join("; "));
          }

          const { refresh_token, scope, resource: rawResource } = parsed.data;
          const refreshHash = hashToken(refresh_token);
          const record = db.getRefreshToken(refreshHash);
          const nowSeconds = Math.floor(Date.now() / 1000);

          if (!record || record.clientId !== client.client_id || record.expiresAt <= nowSeconds) {
            throw new OAuthHttpError(400, "invalid_grant", "Invalid or expired refresh token.");
          }

          const recordedResource = record.resource ? new URL(record.resource) : undefined;
          if (!recordedResource || !isResourceAllowed(recordedResource)) {
            throw new OAuthHttpError(400, "invalid_grant", "Refresh token resource is no longer allowed.");
          }

          const requestedResource = rawResource ? new URL(rawResource) : recordedResource;
          if (!sameResource(requestedResource, recordedResource)) {
            throw new OAuthHttpError(400, "invalid_grant", "Requested resource does not match refresh token.");
          }

          const requestedScopes = scope ? scope.split(/\s+/).filter(Boolean) : record.scopes;
          if (!requestedScopes.every((item) => record.scopes.includes(item))) {
            throw new OAuthHttpError(400, "invalid_scope", "Refresh token cannot expand scopes.");
          }

          const tokens = issueTokenPair(client.client_id, requestedScopes, requestedResource, refreshHash);
          res.status(200).json(tokens);
          return;
        }

        throw new OAuthHttpError(400, "unsupported_grant_type", "Unsupported grant_type.");
      } catch (error) {
        if (error instanceof OAuthHttpError) {
          res.status(error.status).json(error.toJSON());
          return;
        }
        logEvent(config.logging, "error", "oauth_token_error", {
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({ error: "server_error", error_description: "Internal server error." });
      }
    },
  );

  // --- Revocation Endpoint (RFC 7009) ---
  router.post(
    "/revoke",
    express.urlencoded({ extended: false, limit: "16kb" }),
    express.json({ limit: "16kb" }),
    (req, res) => {
      setApiCorsHeaders(req, res);
      res.setHeader("Cache-Control", "no-store");

      const ip = requestIp(req, config.trustProxy);
      if (!tokenLimiter.hit(ip)) {
        res.status(429).json({
          error: "too_many_requests",
          error_description: "Rate limit exceeded for token revocation.",
        });
        return;
      }

      try {
        const client = authenticateClient(req);
        const parsed = revokeRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new OAuthHttpError(400, "invalid_request", "Missing token to revoke.");
        }

        db.revokeTokenForClient(client.client_id, hashToken(parsed.data.token));
        res.status(200).json({});
      } catch (error) {
        if (error instanceof OAuthHttpError) {
          res.status(error.status).json(error.toJSON());
          return;
        }
        res.status(500).json({ error: "server_error", error_description: "Internal server error." });
      }
    },
  );

  // --- Standard Express Bearer Auth Middleware (RFC 9728 compliant) ---
  const requireBearerAuth: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.header("authorization");
    if (!authHeader) {
      sendBearerChallenge(res, 401, "invalid_token", "Missing Authorization header.", requiredScopes, resourceMetadataUrl);
      return;
    }

    const [scheme, token, extra] = authHeader.trim().split(/\s+/);
    if (!scheme || scheme.toLowerCase() !== "bearer" || !token || extra !== undefined) {
      sendBearerChallenge(
        res,
        401,
        "invalid_token",
        "Invalid Authorization header format, expected 'Bearer <token>'.",
        requiredScopes,
        resourceMetadataUrl,
      );
      return;
    }

    const authInfo = verifyAccessToken(token);
    if (!authInfo) {
      logEvent(config.logging, "warn", "auth_denied", {
        ip: requestIp(req, config.trustProxy),
        path: requestPath(req),
        reason: "invalid_or_expired_token",
      });
      sendBearerChallenge(res, 401, "invalid_token", "Invalid or expired access token.", requiredScopes, resourceMetadataUrl);
      return;
    }

    if (!authInfo.resource || !isResourceAllowed(authInfo.resource)) {
      logEvent(config.logging, "warn", "auth_denied", {
        ip: requestIp(req, config.trustProxy),
        path: requestPath(req),
        clientId: authInfo.clientId,
        reason: "invalid_oauth_resource",
      });
      sendBearerChallenge(
        res,
        401,
        "invalid_token",
        "Access token is not valid for this MCP resource.",
        requiredScopes,
        resourceMetadataUrl,
      );
      return;
    }

    const hasAllScopes = requiredScopes.every((scope) => authInfo.scopes.includes(scope));
    if (!hasAllScopes) {
      sendBearerChallenge(res, 403, "insufficient_scope", "Insufficient OAuth scope.", requiredScopes, resourceMetadataUrl);
      return;
    }

    req.auth = authInfo;
    next();
  };

  return {
    router,
    requireBearerAuth,
    isResourceAllowed,
    verifyAccessToken,
    resourceMetadataUrl,
  };
}

function sendBearerChallenge(
  res: Response,
  status: 401 | 403,
  errorCode: string,
  description: string,
  requiredScopes: readonly string[],
  resourceMetadataUrl: string,
): void {
  const safeDescription = description.replace(/"/g, "'");
  const parts = [
    `Bearer error="${errorCode}"`,
    `error_description="${safeDescription}"`,
    ...(requiredScopes.length > 0 ? [`scope="${requiredScopes.join(" ")}"`] : []),
    `resource_metadata="${resourceMetadataUrl}"`,
  ];

  res.setHeader("WWW-Authenticate", parts.join(", "));
  res.setHeader("Cache-Control", "no-store");
  res.status(status).json({
    jsonrpc: "2.0",
    error: {
      code: status === 401 ? -32001 : -32003,
      message: description,
    },
    id: null,
  });
}

function setApiCorsHeaders(req: Request, res: Response): void {
  // OAuth API endpoints are consumed by non-browser MCP clients (no Origin
  // header — CORS headers are irrelevant to them) and by browser-based MCP
  // clients at arbitrary origins (DCR + public PKCE clients), so CORS
  // reflects the requester's Origin when present. Credentials are never
  // allowed on this surface, so reflecting an arbitrary origin grants no
  // access to responses carrying ambient browser credentials.
  const origin = req.header("origin");
  if (origin && origin !== "null") {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }
}

function setAuthorizeSecurityHeaders(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  // Intentionally omit `form-action`: Chromium enforces `form-action` across every downstream
  // 302 redirect hop (e.g. oauth-redirect.googleusercontent.com -> gemini.google.com), which
  // breaks OAuth callback chains that an authorization server cannot enumerate in advance.
  // With `default-src 'none'` (no scripts) and `base-uri 'none'`, the static form target cannot be hijacked.
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function redirectWithError(
  res: Response,
  redirectUri: string,
  errorCode: string,
  description: string,
  state?: string,
): void {
  const url = new URL(redirectUri);
  url.searchParams.set("error", errorCode);
  url.searchParams.set("error_description", description);
  if (state !== undefined) url.searchParams.set("state", state);
  res.redirect(302, url.href);
}

function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return safeEquals(computed, expectedChallenge);
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

function safeEquals(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

function sameResource(left: URL, right: URL): boolean {
  return resourceUrlFromServerUrl(left).href === resourceUrlFromServerUrl(right).href;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderAuthorizeHtml(params: {
  error?: string;
  clientName: string;
  scopes: string[];
  resource: URL;
  fields: Record<string, string | undefined>;
}): string {
  const errorBlock = params.error
    ? `<p class="error">${htmlEscape(params.error)}</p>`
    : "";

  const hiddenInputs = Object.entries(params.fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `        <input type="hidden" name="${htmlEscape(name)}" value="${htmlEscape(value)}" />`)
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Connect GemSpace</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #0f172a; color: #e2e8f0; }
      main { max-width: 440px; margin: 10vh auto; padding: 32px; background: #111827; border: 1px solid #334155; border-radius: 16px; }
      h1 { margin: 0 0 12px; font-size: 24px; }
      p { line-height: 1.5; color: #cbd5e1; }
      dl { padding: 14px; background: #020617; border-radius: 10px; }
      dt { color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; }
      dd { margin: 4px 0 10px; word-break: break-word; }
      label { display: block; margin: 16px 0 8px; font-weight: 600; }
      input { box-sizing: border-box; width: 100%; padding: 12px; border-radius: 8px; border: 1px solid #475569; background: #020617; color: #e2e8f0; font-size: 16px; }
      button { margin-top: 16px; width: 100%; border: 0; border-radius: 8px; padding: 12px; font-weight: 700; color: #020617; background: #38bdf8; cursor: pointer; }
      .error { color: #fecaca; background: #7f1d1d; border-radius: 8px; padding: 10px 12px; }
      .warning { color: #fde68a; }
    </style>
  </head>
  <body>
    <main>
      <h1>Connect GemSpace</h1>
      <p class="warning">Only approve if you intentionally initiated this connection to your local coding workspace.</p>
      ${errorBlock}
      <dl>
        <dt>Client</dt><dd>${htmlEscape(params.clientName)}</dd>
        <dt>Scope</dt><dd>${htmlEscape(params.scopes.join(" "))}</dd>
        <dt>Resource</dt><dd>${htmlEscape(params.resource.href)}</dd>
      </dl>
      <form method="post">
${hiddenInputs}
        <label for="owner_token">Owner password</label>
        <input id="owner_token" name="owner_token" type="password" autocomplete="current-password" autofocus required />
        <button type="submit">Authorize GemSpace</button>
      </form>
    </main>
  </body>
</html>`;
}
