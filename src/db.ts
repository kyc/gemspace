import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type WorkspaceMode = "checkout" | "worktree";
export type WorkspaceStatus = "active" | "closed";

export interface StoredOAuthClient {
  client_id: string;
  client_id_issued_at: number;
  /** SHA-256 base64url hash of client_secret; plaintext secrets are never persisted. */
  client_secret_hash?: string;
  /** Legacy/in-memory fallback; prefer client_secret_hash for persistence. */
  client_secret?: string;
  client_secret_expires_at?: number;
  client_name?: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  scope?: string;
}

export interface PersistedTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

export interface PersistedTokenPair {
  accessTokenHash: string;
  accessToken: PersistedTokenRecord;
  refreshTokenHash: string;
  refreshToken: PersistedTokenRecord;
}

export interface TokenPruneResult {
  accessTokensRemoved: number;
  refreshTokensRemoved: number;
}

export interface WorkspaceSessionRecord {
  id: string;
  root: string;
  canonicalRoot: string;
  mode: WorkspaceMode;
  sourceRoot?: string;
  baseRef?: string;
  baseSha?: string;
  status: WorkspaceStatus;
  createdAt: string;
  lastUsedAt: string;
}

export interface DatabaseStats {
  oauthClients: number;
  maxRegisteredClients: number;
  activeAccessTokens: number;
  activeRefreshTokens: number;
  activeWorkspaces: number;
  activeWorktrees: number;
  closedWorkspaces: number;
  activityEvents: number;
}

export type ActivityCategory = "tool" | "auth" | "maintenance" | "http" | "system";

export interface ActivityEventRecord {
  id: number;
  at: string;
  level: string;
  category: ActivityCategory;
  event: string;
  summary: string;
  workspaceId?: string;
  tool?: string;
  success?: boolean;
  durationMs?: number;
  details?: Record<string, unknown>;
}

export interface NewActivityEvent {
  at: string;
  level: string;
  category: ActivityCategory;
  event: string;
  summary: string;
  workspaceId?: string;
  tool?: string;
  success?: boolean;
  durationMs?: number;
  details?: Record<string, unknown>;
}

export interface ActivityQuery {
  category?: ActivityCategory;
  level?: string;
  workspaceId?: string;
  tool?: string;
  search?: string;
  beforeId?: number;
  limit?: number;
}

export interface OAuthClientSummary {
  clientId: string;
  clientName?: string;
  authMethod: string;
  issuedAt: number;
  lastUsedAt: number;
  activeAccessTokens: number;
  activeRefreshTokens: number;
}

export interface ClientRevokeResult {
  deleted: boolean;
  accessTokensRemoved: number;
  refreshTokensRemoved: number;
}

export class ClientCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientCapacityError";
  }
}

const PRUNE_INTERVAL_SECONDS = 5 * 60;

export class GemspaceDatabase {
  private readonly db: DatabaseSync;
  private lastPrunedAtSeconds = 0;

  constructor(
    stateDir: string,
    private readonly refreshTokenGraceSeconds = 0,
    private readonly maxRegisteredClients = 128,
  ) {
    const dir = resolve(stateDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort permission hardening on platforms that support POSIX modes.
    }

    const dbPath = join(dir, "state.sqlite");
    this.db = new DatabaseSync(dbPath);
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Ignore if file has not been flushed yet or platform ignores chmod.
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT,
        client_json TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_access_tokens (
        token_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
        scopes_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        resource TEXT
      );

      CREATE INDEX IF NOT EXISTS oauth_access_tokens_expires_idx
        ON oauth_access_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS oauth_access_tokens_client_idx
        ON oauth_access_tokens(client_id);

      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
        scopes_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        resource TEXT
      );

      CREATE INDEX IF NOT EXISTS oauth_refresh_tokens_expires_idx
        ON oauth_refresh_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS oauth_refresh_tokens_client_idx
        ON oauth_refresh_tokens(client_id);

      CREATE TABLE IF NOT EXISTS workspace_sessions (
        id TEXT PRIMARY KEY,
        root TEXT NOT NULL,
        canonical_root TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'checkout',
        source_root TEXT,
        base_ref TEXT,
        base_sha TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS workspace_sessions_canonical_idx
        ON workspace_sessions(canonical_root, mode, status, last_used_at);

      CREATE TABLE IF NOT EXISTS activity_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        level TEXT NOT NULL,
        category TEXT NOT NULL,
        event TEXT NOT NULL,
        summary TEXT NOT NULL,
        workspace_id TEXT,
        tool TEXT,
        success INTEGER,
        duration_ms INTEGER,
        details_json TEXT
      );

      CREATE INDEX IF NOT EXISTS activity_events_at_idx
        ON activity_events(at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS activity_events_category_idx
        ON activity_events(category, id DESC);
      CREATE INDEX IF NOT EXISTS activity_events_workspace_idx
        ON activity_events(workspace_id, id DESC);
    `);
  }

  private runInTransaction<T>(mode: "deferred" | "immediate", operation: () => T): T {
    this.db.exec(mode === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors if the transaction is already inactive.
      }
      throw error;
    }
  }

  getClient(clientId: string): StoredOAuthClient | undefined {
    const row = this.db
      .prepare("SELECT client_json FROM oauth_clients WHERE client_id = ?")
      .get(clientId) as { client_json: string } | undefined;

    if (!row) return undefined;
    return JSON.parse(row.client_json) as StoredOAuthClient;
  }

  saveClient(client: StoredOAuthClient): StoredOAuthClient {
    const now = Math.floor(Date.now() / 1000);
    this.runInTransaction("immediate", () => {
      this.pruneExpiredTokensInternal(now);
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS count FROM oauth_clients")
        .get() as { count: number };

      if (countRow.count >= this.maxRegisteredClients) {
        // Evict oldest clients that hold neither valid access nor refresh tokens.
        const victims = this.db
          .prepare(`
            SELECT c.client_id
            FROM oauth_clients c
            WHERE NOT EXISTS (SELECT 1 FROM oauth_access_tokens a WHERE a.client_id = c.client_id)
              AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens r WHERE r.client_id = c.client_id)
            ORDER BY c.last_used_at ASC, c.issued_at ASC
            LIMIT ?
          `)
          .all(countRow.count - this.maxRegisteredClients + 1) as Array<{ client_id: string }>;

        const delStmt = this.db.prepare("DELETE FROM oauth_clients WHERE client_id = ?");
        for (const victim of victims) {
          delStmt.run(victim.client_id);
        }

        const remainingRow = this.db
          .prepare("SELECT COUNT(*) AS count FROM oauth_clients")
          .get() as { count: number };

        if (remainingRow.count >= this.maxRegisteredClients) {
          throw new ClientCapacityError("Maximum number of active OAuth clients reached.");
        }
      }

      this.db
        .prepare(
          `INSERT INTO oauth_clients (client_id, client_name, client_json, issued_at, last_used_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          client.client_id,
          client.client_name ?? null,
          JSON.stringify(client),
          client.client_id_issued_at,
          now,
        );
    });

    return client;
  }

  touchClient(clientId: string, nowSeconds = Math.floor(Date.now() / 1000)): void {
    this.db
      .prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?")
      .run(nowSeconds, clientId);
  }

  getAccessToken(tokenHash: string): PersistedTokenRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT client_id, scopes_json, expires_at, resource FROM oauth_access_tokens WHERE token_hash = ?",
      )
      .get(tokenHash) as
      | { client_id: string; scopes_json: string; expires_at: number; resource: string | null }
      | undefined;

    return row ? rowToTokenRecord(row) : undefined;
  }

  getRefreshToken(tokenHash: string): PersistedTokenRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT client_id, scopes_json, expires_at, resource FROM oauth_refresh_tokens WHERE token_hash = ?",
      )
      .get(tokenHash) as
      | { client_id: string; scopes_json: string; expires_at: number; resource: string | null }
      | undefined;

    return row ? rowToTokenRecord(row) : undefined;
  }

  saveTokenPair(pair: PersistedTokenPair, consumedRefreshTokenHash?: string): boolean {
    const now = Math.floor(Date.now() / 1000);
    return this.runInTransaction("immediate", () => {
      this.pruneExpiredTokensInternal(now);

      if (consumedRefreshTokenHash) {
        const result = this.refreshTokenGraceSeconds > 0
          ? this.db
              .prepare(
                "UPDATE oauth_refresh_tokens SET expires_at = min(expires_at, ?) WHERE token_hash = ? AND client_id = ? AND expires_at > ?",
              )
              .run(
                now + this.refreshTokenGraceSeconds,
                consumedRefreshTokenHash,
                pair.refreshToken.clientId,
                now,
              )
          : this.db
              .prepare(
                "DELETE FROM oauth_refresh_tokens WHERE token_hash = ? AND client_id = ?",
              )
              .run(consumedRefreshTokenHash, pair.refreshToken.clientId);

        if (Number(result.changes) !== 1) return false;
      }

      this.db
        .prepare(
          `INSERT INTO oauth_access_tokens (token_hash, client_id, scopes_json, expires_at, resource)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(token_hash) DO UPDATE SET
             client_id = excluded.client_id,
             scopes_json = excluded.scopes_json,
             expires_at = excluded.expires_at,
             resource = excluded.resource`,
        )
        .run(
          pair.accessTokenHash,
          pair.accessToken.clientId,
          JSON.stringify(pair.accessToken.scopes),
          pair.accessToken.expiresAt,
          pair.accessToken.resource ?? null,
        );

      this.db
        .prepare(
          `INSERT INTO oauth_refresh_tokens (token_hash, client_id, scopes_json, expires_at, resource)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(token_hash) DO UPDATE SET
             client_id = excluded.client_id,
             scopes_json = excluded.scopes_json,
             expires_at = excluded.expires_at,
             resource = excluded.resource`,
        )
        .run(
          pair.refreshTokenHash,
          pair.refreshToken.clientId,
          JSON.stringify(pair.refreshToken.scopes),
          pair.refreshToken.expiresAt,
          pair.refreshToken.resource ?? null,
        );

      this.touchClient(pair.accessToken.clientId, now);
      return true;
    });
  }

  /** RFC 7009 §2.1: revoke only tokens owned by the authenticated client. */
  revokeTokenForClient(clientId: string, tokenHash: string): number {
    return this.runInTransaction("immediate", () => {
      const accessChanges = Number(
        this.db
          .prepare("DELETE FROM oauth_access_tokens WHERE token_hash = ? AND client_id = ?")
          .run(tokenHash, clientId).changes,
      );
      const refreshChanges = Number(
        this.db
          .prepare("DELETE FROM oauth_refresh_tokens WHERE token_hash = ? AND client_id = ?")
          .run(tokenHash, clientId).changes,
      );
      return accessChanges + refreshChanges;
    });
  }

  pruneExpiredTokens(
    nowSeconds = Math.floor(Date.now() / 1000),
    force = false,
  ): TokenPruneResult {
    if (!force && nowSeconds - this.lastPrunedAtSeconds < PRUNE_INTERVAL_SECONDS) {
      return { accessTokensRemoved: 0, refreshTokensRemoved: 0 };
    }
    return this.runInTransaction("immediate", () =>
      this.pruneExpiredTokensInternal(nowSeconds, true),
    );
  }

  countExpiredTokens(nowSeconds = Math.floor(Date.now() / 1000)): TokenPruneResult {
    const accessRow = this.db
      .prepare("SELECT COUNT(*) AS count FROM oauth_access_tokens WHERE expires_at <= ?")
      .get(nowSeconds) as { count?: number } | undefined;
    const refreshRow = this.db
      .prepare("SELECT COUNT(*) AS count FROM oauth_refresh_tokens WHERE expires_at <= ?")
      .get(nowSeconds) as { count?: number } | undefined;
    return {
      accessTokensRemoved: Number(accessRow?.count ?? 0),
      refreshTokensRemoved: Number(refreshRow?.count ?? 0),
    };
  }

  private pruneExpiredTokensInternal(nowSeconds: number, force = false): TokenPruneResult {
    if (!force && nowSeconds - this.lastPrunedAtSeconds < PRUNE_INTERVAL_SECONDS) {
      return { accessTokensRemoved: 0, refreshTokensRemoved: 0 };
    }
    const accessRes = this.db
      .prepare("DELETE FROM oauth_access_tokens WHERE expires_at <= ?")
      .run(nowSeconds);
    const refreshRes = this.db
      .prepare("DELETE FROM oauth_refresh_tokens WHERE expires_at <= ?")
      .run(nowSeconds);
    this.lastPrunedAtSeconds = nowSeconds;
    return {
      accessTokensRemoved: Number(accessRes.changes),
      refreshTokensRemoved: Number(refreshRes.changes),
    };
  }

  // --- Workspace session persistence ---

  upsertWorkspaceSession(record: WorkspaceSessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO workspace_sessions (
           id, root, canonical_root, mode, source_root, base_ref, base_sha, status, created_at, last_used_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           root = excluded.root,
           canonical_root = excluded.canonical_root,
           mode = excluded.mode,
           source_root = excluded.source_root,
           base_ref = excluded.base_ref,
           base_sha = excluded.base_sha,
           status = excluded.status,
           last_used_at = excluded.last_used_at`,
      )
      .run(
        record.id,
        record.root,
        record.canonicalRoot,
        record.mode,
        record.sourceRoot ?? null,
        record.baseRef ?? null,
        record.baseSha ?? null,
        record.status,
        record.createdAt,
        record.lastUsedAt,
      );
  }

  getWorkspaceSession(id: string): WorkspaceSessionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, root, canonical_root, mode, source_root, base_ref, base_sha, status, created_at, last_used_at
         FROM workspace_sessions
         WHERE id = ?`,
      )
      .get(id) as WorkspaceSessionRow | undefined;

    return row ? rowToWorkspaceSession(row) : undefined;
  }

  findActiveCheckoutByCanonicalRoot(canonicalRoot: string): WorkspaceSessionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, root, canonical_root, mode, source_root, base_ref, base_sha, status, created_at, last_used_at
         FROM workspace_sessions
         WHERE canonical_root = ? AND mode = 'checkout' AND status = 'active'
         ORDER BY last_used_at DESC
         LIMIT 1`,
      )
      .get(canonicalRoot) as WorkspaceSessionRow | undefined;

    return row ? rowToWorkspaceSession(row) : undefined;
  }

  touchWorkspaceSession(id: string, nowIso = new Date().toISOString()): void {
    this.db
      .prepare("UPDATE workspace_sessions SET last_used_at = ? WHERE id = ?")
      .run(nowIso, id);
  }

  closeWorkspaceSession(id: string, nowIso = new Date().toISOString()): void {
    this.db
      .prepare("UPDATE workspace_sessions SET status = 'closed', last_used_at = ? WHERE id = ?")
      .run(nowIso, id);
  }

  listActiveWorkspaceSessions(mode?: WorkspaceMode): WorkspaceSessionRecord[] {
    const rows = mode
      ? (this.db
          .prepare(
            `SELECT id, root, canonical_root, mode, source_root, base_ref, base_sha, status, created_at, last_used_at
             FROM workspace_sessions
             WHERE status = 'active' AND mode = ?
             ORDER BY last_used_at DESC`,
          )
          .all(mode) as unknown as WorkspaceSessionRow[])
      : (this.db
          .prepare(
            `SELECT id, root, canonical_root, mode, source_root, base_ref, base_sha, status, created_at, last_used_at
             FROM workspace_sessions
             WHERE status = 'active'
             ORDER BY last_used_at DESC`,
          )
          .all() as unknown as WorkspaceSessionRow[]);

    return rows.map(rowToWorkspaceSession);
  }

  listStaleActiveWorktreeSessions(olderThanIso: string): WorkspaceSessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, root, canonical_root, mode, source_root, base_ref, base_sha, status, created_at, last_used_at
         FROM workspace_sessions
         WHERE status = 'active' AND mode = 'worktree' AND last_used_at <= ?
         ORDER BY last_used_at ASC`,
      )
      .all(olderThanIso) as unknown as WorkspaceSessionRow[];

    return rows.map(rowToWorkspaceSession);
  }

  listOAuthClients(nowSeconds = Math.floor(Date.now() / 1000)): OAuthClientSummary[] {
    const rows = this.db
      .prepare(`
        SELECT
          c.client_id,
          c.client_name,
          c.client_json,
          c.issued_at,
          c.last_used_at,
          (SELECT COUNT(*) FROM oauth_access_tokens a WHERE a.client_id = c.client_id AND a.expires_at > ?) AS active_access_tokens,
          (SELECT COUNT(*) FROM oauth_refresh_tokens r WHERE r.client_id = c.client_id AND r.expires_at > ?) AS active_refresh_tokens
        FROM oauth_clients c
        ORDER BY c.last_used_at DESC, c.issued_at DESC
      `)
      .all(nowSeconds, nowSeconds) as Array<{
        client_id: string;
        client_name: string | null;
        client_json: string;
        issued_at: number;
        last_used_at: number;
        active_access_tokens: number;
        active_refresh_tokens: number;
      }>;

    return rows.map((row) => {
      let authMethod = "none";
      try {
        const parsed = JSON.parse(row.client_json) as { token_endpoint_auth_method?: string };
        if (typeof parsed.token_endpoint_auth_method === "string") {
          authMethod = parsed.token_endpoint_auth_method;
        }
      } catch {
        // Ignore malformed JSON fallback.
      }
      return {
        clientId: row.client_id,
        ...(row.client_name ? { clientName: row.client_name } : {}),
        authMethod,
        issuedAt: Number(row.issued_at),
        lastUsedAt: Number(row.last_used_at),
        activeAccessTokens: Number(row.active_access_tokens),
        activeRefreshTokens: Number(row.active_refresh_tokens),
      };
    });
  }

  deleteClientAndTokens(clientId: string): ClientRevokeResult {
    return this.runInTransaction("immediate", () => {
      const accessTokensRemoved = Number(
        this.db.prepare("DELETE FROM oauth_access_tokens WHERE client_id = ?").run(clientId).changes,
      );
      const refreshTokensRemoved = Number(
        this.db.prepare("DELETE FROM oauth_refresh_tokens WHERE client_id = ?").run(clientId).changes,
      );
      const clientChanges = Number(
        this.db.prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(clientId).changes,
      );
      return {
        deleted: clientChanges > 0,
        accessTokensRemoved,
        refreshTokensRemoved,
      };
    });
  }

  listWorkspaceSessions(options: {
    status?: WorkspaceStatus;
    limit?: number;
  } = {}): WorkspaceSessionRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const rows = options.status
      ? (this.db
          .prepare(
            `SELECT id, root, canonical_root, mode, source_root, base_ref, base_sha, status, created_at, last_used_at
             FROM workspace_sessions
             WHERE status = ?
             ORDER BY last_used_at DESC
             LIMIT ?`,
          )
          .all(options.status, limit) as unknown as WorkspaceSessionRow[])
      : (this.db
          .prepare(
            `SELECT id, root, canonical_root, mode, source_root, base_ref, base_sha, status, created_at, last_used_at
             FROM workspace_sessions
             ORDER BY last_used_at DESC
             LIMIT ?`,
          )
          .all(limit) as unknown as WorkspaceSessionRow[]);

    return rows.map(rowToWorkspaceSession);
  }

  insertActivityEvent(input: NewActivityEvent): ActivityEventRecord {
    const detailsJson =
      input.details && Object.keys(input.details).length > 0
        ? JSON.stringify(input.details)
        : null;
    const res = this.db
      .prepare(
        `INSERT INTO activity_events (
           at, level, category, event, summary, workspace_id, tool, success, duration_ms, details_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.at,
        input.level,
        input.category,
        input.event,
        input.summary,
        input.workspaceId ?? null,
        input.tool ?? null,
        input.success === undefined ? null : input.success ? 1 : 0,
        input.durationMs ?? null,
        detailsJson,
      );

    return {
      id: Number(res.lastInsertRowid),
      ...input,
    };
  }

  listActivityEvents(query: ActivityQuery = {}): {
    items: ActivityEventRecord[];
    total: number;
    hasMore: boolean;
  } {
    const limit = Math.max(1, Math.min(query.limit ?? 50, 200));
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (query.category) {
      where.push("category = ?");
      params.push(query.category);
    }
    if (query.level) {
      where.push("level = ?");
      params.push(query.level);
    }
    if (query.workspaceId) {
      where.push("workspace_id = ?");
      params.push(query.workspaceId);
    }
    if (query.tool) {
      where.push("tool = ?");
      params.push(query.tool);
    }
    if (query.search) {
      const pattern = `%${escapeLikePattern(query.search)}%`;
      where.push(
        "(summary LIKE ? ESCAPE '\\' OR event LIKE ? ESCAPE '\\' OR COALESCE(tool, '') LIKE ? ESCAPE '\\' OR COALESCE(workspace_id, '') LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern, pattern);
    }

    const baseWhere = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM activity_events ${baseWhere}`)
      .get(...params) as { count?: number } | undefined;
    const total = Number(countRow?.count ?? 0);

    const pageWhere = [...where];
    const pageParams = [...params];
    if (query.beforeId !== undefined && Number.isInteger(query.beforeId)) {
      pageWhere.push("id < ?");
      pageParams.push(query.beforeId);
    }
    const pageClause = pageWhere.length > 0 ? `WHERE ${pageWhere.join(" AND ")}` : "";

    const rows = this.db
      .prepare(
        `SELECT id, at, level, category, event, summary, workspace_id, tool, success, duration_ms, details_json
         FROM activity_events
         ${pageClause}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(...pageParams, limit + 1) as unknown as ActivityEventRow[];

    const hasMore = rows.length > limit;
    const visible = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: visible.map(rowToActivityEvent),
      total,
      hasMore,
    };
  }

  pruneActivityEvents(options: { maxRows?: number; olderThanIso?: string } = {}): number {
    const maxRows = options.maxRows ?? 5_000;
    return this.runInTransaction("immediate", () => {
      let removed = 0;
      if (options.olderThanIso) {
        removed += Number(
          this.db.prepare("DELETE FROM activity_events WHERE at < ?").run(options.olderThanIso).changes,
        );
      }
      if (maxRows > 0) {
        const cutoff = this.db
          .prepare("SELECT id FROM activity_events ORDER BY id DESC LIMIT 1 OFFSET ?")
          .get(maxRows - 1) as { id?: number } | undefined;
        if (cutoff?.id !== undefined) {
          removed += Number(
            this.db.prepare("DELETE FROM activity_events WHERE id < ?").run(cutoff.id).changes,
          );
        }
      }
      return removed;
    });
  }

  countPrunableActivityEvents(options: { maxRows?: number; olderThanIso?: string } = {}): number {
    const maxRows = options.maxRows ?? 5_000;
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.olderThanIso) {
      clauses.push("at < ?");
      params.push(options.olderThanIso);
    }
    if (maxRows > 0) {
      const cutoff = this.db
        .prepare("SELECT id FROM activity_events ORDER BY id DESC LIMIT 1 OFFSET ?")
        .get(maxRows - 1) as { id?: number } | undefined;
      if (cutoff?.id !== undefined) {
        clauses.push("id < ?");
        params.push(cutoff.id);
      }
    }
    if (clauses.length === 0) return 0;
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM activity_events WHERE ${clauses.join(" OR ")}`)
      .get(...params) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  getStats(nowSeconds = Math.floor(Date.now() / 1000)): DatabaseStats {
    const clients = this.db
      .prepare("SELECT COUNT(*) AS count FROM oauth_clients")
      .get() as { count?: number } | undefined;
    const accessTokens = this.db
      .prepare("SELECT COUNT(*) AS count FROM oauth_access_tokens WHERE expires_at > ?")
      .get(nowSeconds) as { count?: number } | undefined;
    const refreshTokens = this.db
      .prepare("SELECT COUNT(*) AS count FROM oauth_refresh_tokens WHERE expires_at > ?")
      .get(nowSeconds) as { count?: number } | undefined;
    const activeWorkspaces = this.db
      .prepare("SELECT COUNT(*) AS count FROM workspace_sessions WHERE status = 'active'")
      .get() as { count?: number } | undefined;
    const activeWorktrees = this.db
      .prepare("SELECT COUNT(*) AS count FROM workspace_sessions WHERE status = 'active' AND mode = 'worktree'")
      .get() as { count?: number } | undefined;
    const closedWorkspaces = this.db
      .prepare("SELECT COUNT(*) AS count FROM workspace_sessions WHERE status = 'closed'")
      .get() as { count?: number } | undefined;
    const activityEvents = this.db
      .prepare("SELECT COUNT(*) AS count FROM activity_events")
      .get() as { count?: number } | undefined;

    return {
      oauthClients: Number(clients?.count ?? 0),
      maxRegisteredClients: this.maxRegisteredClients,
      activeAccessTokens: Number(accessTokens?.count ?? 0),
      activeRefreshTokens: Number(refreshTokens?.count ?? 0),
      activeWorkspaces: Number(activeWorkspaces?.count ?? 0),
      activeWorktrees: Number(activeWorktrees?.count ?? 0),
      closedWorkspaces: Number(closedWorkspaces?.count ?? 0),
      activityEvents: Number(activityEvents?.count ?? 0),
    };
  }

  close(): void {
    this.db.close();
  }
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

interface WorkspaceSessionRow {
  id: string;
  root: string;
  canonical_root: string;
  mode: string;
  source_root: string | null;
  base_ref: string | null;
  base_sha: string | null;
  status: string;
  created_at: string;
  last_used_at: string;
}

function rowToTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
}): PersistedTokenRecord {
  return {
    clientId: row.client_id,
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
  };
}

function rowToWorkspaceSession(row: WorkspaceSessionRow): WorkspaceSessionRecord {
  return {
    id: row.id,
    root: row.root,
    canonicalRoot: row.canonical_root,
    mode: row.mode === "worktree" ? "worktree" : "checkout",
    sourceRoot: row.source_root ?? undefined,
    baseRef: row.base_ref ?? undefined,
    baseSha: row.base_sha ?? undefined,
    status: row.status === "closed" ? "closed" : "active",
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

interface ActivityEventRow {
  id: number;
  at: string;
  level: string;
  category: string;
  event: string;
  summary: string;
  workspace_id: string | null;
  tool: string | null;
  success: number | null;
  duration_ms: number | null;
  details_json: string | null;
}

function rowToActivityEvent(row: ActivityEventRow): ActivityEventRecord {
  let details: Record<string, unknown> | undefined;
  if (row.details_json) {
    try {
      const parsed = JSON.parse(row.details_json) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        details = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore corrupted JSON in historical details.
    }
  }
  const category: ActivityCategory =
    row.category === "tool" ||
    row.category === "auth" ||
    row.category === "maintenance" ||
    row.category === "http" ||
    row.category === "system"
      ? row.category
      : "system";

  return {
    id: Number(row.id),
    at: row.at,
    level: row.level,
    category,
    event: row.event,
    summary: row.summary,
    ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
    ...(row.tool ? { tool: row.tool } : {}),
    ...(row.success !== null ? { success: row.success === 1 } : {}),
    ...(row.duration_ms !== null ? { durationMs: Number(row.duration_ms) } : {}),
    ...(details ? { details } : {}),
  };
}
