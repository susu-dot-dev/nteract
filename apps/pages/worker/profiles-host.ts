/**
 * `Profiles` Durable Object: single normative SQLite store for user, verified-agent,
 * and organization profiles, with Hibernatable WebSocket JSON delta sync.
 *
 * State ownership (every stored fact has one normative home):
 * - Normative profiles (`users`, `agents`, `organizations` in DO SQLite,
 *   versioned in `profiles_schema`): one row per subject with a strictly
 *   monotonic `version` integer. Both batched server-side HTTP reads and live
 *   WebSocket snapshots/updates query these exact tables.
 * - Active socket subscriptions (`profile_subscriptions` in DO SQLite): maps
 *   `(socket_id, subject_key) -> expires_at` for currently open WebSockets;
 *   deleted on close, pruned on alarm, and orphan-swept in one SQL query on
 *   cold wake.
 */
import type {
  DurableObjectState,
  ResponseInit as WorkerResponseInit,
  SqlStorageValue,
  WebSocket as WorkerSocket,
} from "@cloudflare/workers-types";
import { isIdentityProviderId, type IdentityProviderId } from "../identity-provider-id.ts";
import { identityProvider } from "../identity-provider.ts";
import { isAgentId, parseAgentId, type AgentId } from "../model/agent-id.ts";
import {
  MAX_CLIENT_FRAME_BYTES,
  agentProfileKey,
  isValidPictureUrl,
  orgProfileKey,
  parseProfileClientMessage,
  profileDisplayChanged,
  resolveProfileUpdate,
  userProfileKey,
  type ProfileRecord,
  type ProfileServerMessage,
  type ProfileSnapshot,
  type ProfileSubscribeMessage,
} from "../model/profile-subject.ts";
import { HttpError, json, logFailure, revalidateOidcSession, type PagesEnv } from "./auth.ts";
import {
  AuthsuConfigError,
  authsuIssuer,
  authsuPrincipal,
  authsuPrincipalNamespace,
} from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import {
  readAuthsuSyncProfile,
  type AuthsuSyncProfile,
  type AuthsuSyncSubject,
} from "./authsu-sync-source.ts";
import { ATTACHMENT_MAX_BYTES, OIDC_REAUTH_MS } from "./hibernation.ts";
import type { HostEnv } from "./host-env.ts";
import { migrateObjectSchema, type ObjectSchemaMigration } from "./object-sql-schema.ts";
import { organizationDirectory, organizationLeases } from "./organization-memberships.ts";
import { DEFAULT_PROFILE_SHARD, verifyProfileGrant } from "./profile-grants.ts";
import {
  PROFILES_IDENTITY_HEADER,
  PROFILES_INITIALIZE_PATH,
  PROFILES_LIST_AUTHSU_PATH,
  PROFILES_READ_PATH,
  PROFILES_REFRESH_AUTHSU_PATH,
  PROFILES_SYNC_PATH,
  PROFILES_UPSERT_PATH,
  type AuthsuExpectedIdentity,
  type AuthsuProfileCursor,
  type OrganizationProfile,
  type ProfilesOrgRef,
  type ProfilesSyncIdentity,
  type UserProfile,
  type VerifiedAgentProfile,
} from "./profiles-client.ts";
import { socketPair } from "./socket-upgrade.ts";
import { withPagesSecrets } from "./sts-secrets.ts";

type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
type PagesSessionCheck = import("../types/pages.d.ts").PagesSessionCheck;

export const PROFILES_SCHEMA_TABLE = "profiles_schema";
export const PROFILES_SCHEMA_MIGRATIONS: readonly ObjectSchemaMigration[] = Object.freeze([
  Object.freeze({
    version: 1,
    name: "profiles_versioned_sqlite",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS users (
        principal TEXT PRIMARY KEY NOT NULL,
        subject_key TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL DEFAULT 1,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY NOT NULL,
        subject_key TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL DEFAULT 1,
        owner_principal TEXT,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        updated_at INTEGER NOT NULL,
        CHECK (owner_principal IS NOT NULL OR removed = 1)
      )`,
      `CREATE TABLE IF NOT EXISTS organizations (
        provider TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        subject_key TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL DEFAULT 1,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, organization_id)
      )`,
      `CREATE TABLE IF NOT EXISTS profile_subscriptions (
        socket_id TEXT NOT NULL,
        subject_key TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (socket_id, subject_key)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_profile_subscriptions_subject
        ON profile_subscriptions (subject_key)`,
      `CREATE INDEX IF NOT EXISTS idx_profile_subscriptions_expires
        ON profile_subscriptions (expires_at)`,
    ]),
  }),
  Object.freeze({
    version: 2,
    name: "profiles_store_epoch",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS profiles_meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      )`,
    ]),
  }),
]);

export const MAX_GRANTS_PER_SOCKET = 2_048;
export const DEFAULT_SOCKET_SESSION_TTL_MS = 24 * 60 * 60 * 1_000;
// Cloudflare Durable Object SQLite caps bound parameters at 100 per query;
// keep IN-list chunks at 90 so queries with extra WHERE parameters stay strictly under 100.
const SQL_IN_CHUNK = 90;
const MAX_READ_ITEMS = 500;
const MAX_WRITE_ITEMS = 200;
const MAX_AUTHSU_INVENTORY_PAGE = 100;
const OIDC_REAUTH_CONCURRENCY = 8;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const textEncoder = new TextEncoder();

export type ProfileSubjectKey =
  | { kind: "user"; principal: string }
  | { kind: "agent"; agentId: AgentId }
  | { kind: "org"; provider: IdentityProviderId; organizationId: string };

export type AuthsuRefreshState =
  | "idle"
  | "fetching"
  | "fetching-dirty"
  | "committing"
  | "committing-dirty";

export type AuthsuRefreshEvent = "hint" | "fetched" | "failed" | "committed";

/**
 * Pure per-subject write state machine for unordered Authsu invalidation hints.
 *
 * Transitions guarantee at most one upstream fetch and one commit in flight per
 * subject, coalescing arbitrary bursts of hints into at most one follow-up fetch
 * after the active commit completes.
 */
export function authsuRefreshStep(
  state: AuthsuRefreshState,
  event: AuthsuRefreshEvent,
): AuthsuRefreshState {
  switch (state) {
    case "idle":
      return event === "hint" ? "fetching" : "idle";
    case "fetching":
      if (event === "hint") return "fetching-dirty";
      if (event === "fetched") return "committing";
      if (event === "failed") return "idle";
      return state;
    case "fetching-dirty":
      if (event === "fetched") return "committing-dirty";
      if (event === "failed") return "idle";
      return state;
    case "committing":
      if (event === "hint") return "committing-dirty";
      if (event === "committed" || event === "failed") return "idle";
      return state;
    case "committing-dirty":
      if (event === "committed") return "fetching";
      if (event === "failed") return "idle";
      return state;
  }
}

type StoredUserRow = {
  principal: string;
  subject_key: string;
  version: number;
  display_name: string | null;
  picture_url: string | null;
  removed: number;
  updated_at: number;
};

type StoredAgentRow = {
  agent_id: string;
  subject_key: string;
  version: number;
  owner_principal: string | null;
  display_name: string | null;
  picture_url: string | null;
  removed: number;
  updated_at: number;
};

type StoredOrgRow = {
  provider: string;
  organization_id: string;
  subject_key: string;
  version: number;
  display_name: string | null;
  picture_url: string | null;
  removed: number;
  updated_at: number;
};

type SocketAttachment = {
  v: 1;
  socketId: string;
  principal: string;
  orgs: ProfilesOrgRef[];
  auto?: boolean;
  sessionCheck?: PagesSessionCheck;
  reauthAt: number;
  expiresAt: number;
};

type LiveSocketEntry = {
  ws: WorkerSocket;
  attachment: SocketAttachment;
  hibernated: boolean;
};

type SubjectRefreshSlot = {
  state: AuthsuRefreshState;
  waiters: Array<{
    resolve: (result: { changed: boolean; removed: boolean; version?: number }) => void;
    reject: (error: unknown) => void;
    expectedIdentity?: AuthsuExpectedIdentity;
  }>;
};

export type ProfilesOptions = {
  shard?: string;
  fetcher?: typeof fetch;
  now?: () => number;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatePictureUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, "pictureUrl must be a string or null", "invalid_arguments");
  }
  if (value.length === 0) return null;
  if (!isValidPictureUrl(value)) {
    throw new HttpError(400, "Invalid pictureUrl", "invalid_arguments");
  }
  return value;
}

function normalizeDisplayFields(entry: Record<string, unknown>): {
  displayName: string | null;
  pictureUrl: string | null;
  removed: boolean;
} {
  if (
    entry.displayName !== undefined &&
    entry.displayName !== null &&
    typeof entry.displayName !== "string"
  ) {
    throw new HttpError(400, "displayName must be a string or null", "invalid_arguments");
  }
  if (entry.removed !== undefined && typeof entry.removed !== "boolean") {
    throw new HttpError(400, "removed must be a boolean", "invalid_arguments");
  }
  const trimmedName = typeof entry.displayName === "string" ? entry.displayName.trim() : "";
  const displayName = trimmedName.length > 0 ? trimmedName : null;
  const pictureUrl = validatePictureUrl(entry.pictureUrl);
  return {
    displayName,
    pictureUrl,
    removed: entry.removed === true,
  };
}

function parseReadRequest(body: unknown): {
  principals: string[];
  agentIds: AgentId[];
  organizations: Array<{ provider: IdentityProviderId; ids: string[] }>;
} {
  if (!isObject(body)) throw new HttpError(400, "Expected JSON object body", "invalid_arguments");
  const principals: string[] = [];
  if (body.principals !== undefined) {
    if (!Array.isArray(body.principals) || body.principals.length > MAX_READ_ITEMS) {
      throw new HttpError(400, "Invalid principals list", "invalid_arguments");
    }
    const seen = new Set<string>();
    for (const item of body.principals) {
      if (typeof item !== "string" || item.length === 0 || item.length > 512) {
        throw new HttpError(400, "Invalid principal", "invalid_arguments");
      }
      if (!seen.has(item)) {
        seen.add(item);
        principals.push(item);
      }
    }
  }

  const agentIds: AgentId[] = [];
  if (body.agentIds !== undefined) {
    if (!Array.isArray(body.agentIds) || body.agentIds.length > MAX_READ_ITEMS) {
      throw new HttpError(400, "Invalid agentIds list", "invalid_arguments");
    }
    const seen = new Set<AgentId>();
    for (const item of body.agentIds) {
      if (!isAgentId(item)) {
        throw new HttpError(400, "Invalid agentId", "invalid_arguments");
      }
      if (!seen.has(item)) {
        seen.add(item);
        agentIds.push(item);
      }
    }
  }

  const organizations: Array<{ provider: IdentityProviderId; ids: string[] }> = [];
  if (body.organizations !== undefined) {
    if (!Array.isArray(body.organizations)) {
      throw new HttpError(400, "Invalid organizations list", "invalid_arguments");
    }
    let total = 0;
    for (const group of body.organizations) {
      if (!isObject(group) || !isIdentityProviderId(group.provider) || !Array.isArray(group.ids)) {
        throw new HttpError(400, "Invalid organization query group", "invalid_arguments");
      }
      const seen = new Set<string>();
      const ids: string[] = [];
      for (const id of group.ids) {
        if (typeof id !== "string" || id.length === 0 || id.length > 256) {
          throw new HttpError(400, "Invalid organization id", "invalid_arguments");
        }
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
          total++;
          if (total > MAX_READ_ITEMS) {
            throw new HttpError(400, "Too many organization ids", "invalid_arguments");
          }
        }
      }
      if (ids.length > 0) organizations.push({ provider: group.provider, ids });
    }
  }

  return { principals, agentIds, organizations };
}

type ParsedWriteEntry = {
  key: ProfileSubjectKey;
  snapshot: ProfileSnapshot;
  hasDisplayName: boolean;
  hasPictureUrl: boolean;
  hasOwnerPrincipal: boolean;
};

function parseWriteBatch(body: unknown): ParsedWriteEntry[] {
  if (!isObject(body)) throw new HttpError(400, "Expected JSON object body", "invalid_arguments");
  const entries: ParsedWriteEntry[] = [];
  const checkCount = () => {
    if (entries.length > MAX_WRITE_ITEMS) {
      throw new HttpError(400, "Too many profile entries in batch", "invalid_arguments");
    }
  };

  if (body.users !== undefined) {
    if (!Array.isArray(body.users)) {
      throw new HttpError(400, "users must be an array", "invalid_arguments");
    }
    for (const item of body.users) {
      if (
        !isObject(item) ||
        typeof item.principal !== "string" ||
        item.principal.length === 0 ||
        item.principal.length > 512
      ) {
        throw new HttpError(400, "Invalid user entry", "invalid_arguments");
      }
      const fields = normalizeDisplayFields(item);
      if (!fields.displayName && !fields.pictureUrl && !fields.removed) continue;
      entries.push({
        key: { kind: "user", principal: item.principal },
        snapshot: fields,
        hasDisplayName: item.displayName !== undefined,
        hasPictureUrl: item.pictureUrl !== undefined,
        hasOwnerPrincipal: false,
      });
      checkCount();
    }
  }

  if (body.agents !== undefined) {
    if (!Array.isArray(body.agents)) {
      throw new HttpError(400, "agents must be an array", "invalid_arguments");
    }
    for (const item of body.agents) {
      if (!isObject(item) || !isAgentId(item.agentId)) {
        throw new HttpError(400, "Invalid agent entry", "invalid_arguments");
      }
      const fields = normalizeDisplayFields(item);
      if (
        item.ownerPrincipal !== undefined &&
        item.ownerPrincipal !== null &&
        (typeof item.ownerPrincipal !== "string" ||
          item.ownerPrincipal.length === 0 ||
          item.ownerPrincipal.length > 512)
      ) {
        throw new HttpError(400, "Invalid agent ownerPrincipal", "invalid_arguments");
      }
      const ownerPrincipal = typeof item.ownerPrincipal === "string" ? item.ownerPrincipal : null;
      if (!ownerPrincipal && !fields.removed) {
        throw new HttpError(400, "Active agent requires ownerPrincipal", "invalid_arguments");
      }
      if (!fields.displayName && !fields.pictureUrl && !fields.removed) continue;
      entries.push({
        key: { kind: "agent", agentId: item.agentId },
        snapshot: { ...fields, ownerPrincipal },
        hasDisplayName: item.displayName !== undefined,
        hasPictureUrl: item.pictureUrl !== undefined,
        hasOwnerPrincipal: item.ownerPrincipal !== undefined,
      });
      checkCount();
    }
  }

  if (body.organizations !== undefined) {
    if (!Array.isArray(body.organizations)) {
      throw new HttpError(400, "organizations must be an array", "invalid_arguments");
    }
    for (const item of body.organizations) {
      if (
        !isObject(item) ||
        !isIdentityProviderId(item.provider) ||
        typeof item.organizationId !== "string" ||
        item.organizationId.length === 0 ||
        item.organizationId.length > 256
      ) {
        throw new HttpError(400, "Invalid organization entry", "invalid_arguments");
      }
      const fields = normalizeDisplayFields(item);
      if (!fields.displayName && !fields.pictureUrl && !fields.removed) continue;
      entries.push({
        key: { kind: "org", provider: item.provider, organizationId: item.organizationId },
        snapshot: fields,
        hasDisplayName: item.displayName !== undefined,
        hasPictureUrl: item.pictureUrl !== undefined,
        hasOwnerPrincipal: false,
      });
      checkCount();
    }
  }

  return entries;
}

function parseAuthsuSubject(body: unknown): AuthsuSyncSubject {
  if (!isObject(body)) throw new HttpError(400, "Expected JSON object body", "invalid_arguments");
  const kind = body.kind;
  const id = body.id;
  if (kind !== "user" && kind !== "agent" && kind !== "org") {
    throw new HttpError(400, "Invalid Authsu subject kind", "invalid_arguments");
  }
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new HttpError(400, "Invalid Authsu subject id", "invalid_arguments");
  }
  return { kind, id };
}

function parseExpectedAuthsuIdentity(
  body: Record<string, unknown>,
): AuthsuExpectedIdentity | undefined {
  const value = body.expectedIdentity;
  if (value === undefined) return undefined;
  if (
    !isObject(value) ||
    typeof value.issuer !== "string" ||
    !value.issuer ||
    typeof value.namespace !== "string" ||
    !value.namespace
  ) {
    throw new HttpError(400, "Invalid expected Authsu identity", "invalid_arguments");
  }
  return { issuer: value.issuer, namespace: value.namespace };
}

function assertExpectedAuthsuIdentity(env: PagesEnv, expected: AuthsuExpectedIdentity): void {
  if (
    authsuIssuer(env) !== expected.issuer ||
    authsuPrincipalNamespace(env) !== expected.namespace
  ) {
    throw new HttpError(
      409,
      "Authsu identity does not match Profiles configuration",
      "authsu_identity_mismatch",
    );
  }
}

function parseSyncIdentityHeader(raw: string | null): ProfilesSyncIdentity {
  if (!raw) throw new HttpError(401, "Missing profile sync identity", "unauthorized");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Malformed profile sync identity", "invalid_arguments");
  }
  if (
    !isObject(parsed) ||
    typeof parsed.principal !== "string" ||
    parsed.principal.length === 0 ||
    parsed.principal.length > 512
  ) {
    throw new HttpError(400, "Invalid profile sync principal", "invalid_arguments");
  }
  const organizations: ProfilesOrgRef[] = [];
  if (parsed.organizations !== undefined) {
    if (!Array.isArray(parsed.organizations) || parsed.organizations.length > 128) {
      throw new HttpError(400, "Invalid profile sync organizations", "invalid_arguments");
    }
    for (const org of parsed.organizations) {
      if (
        !isObject(org) ||
        !isIdentityProviderId(org.provider) ||
        typeof org.id !== "string" ||
        org.id.length === 0 ||
        org.id.length > 256
      ) {
        throw new HttpError(400, "Invalid organization reference", "invalid_arguments");
      }
      let orgExpiresAt: number | undefined;
      if (org.expiresAt !== undefined) {
        if (typeof org.expiresAt !== "number" || !Number.isFinite(org.expiresAt)) {
          throw new HttpError(400, "Invalid organization expiresAt", "invalid_arguments");
        }
        orgExpiresAt = org.expiresAt;
      }
      organizations.push({
        provider: org.provider,
        id: org.id,
        ...(orgExpiresAt !== undefined && { expiresAt: orgExpiresAt }),
      });
    }
  }
  let sessionCheck: PagesSessionCheck | undefined;
  if (parsed.sessionCheck !== undefined) {
    if (
      !isObject(parsed.sessionCheck) ||
      typeof parsed.sessionCheck.origin !== "string" ||
      !Array.isArray(parsed.sessionCheck.entries) ||
      parsed.sessionCheck.entries.length === 0
    ) {
      throw new HttpError(400, "Invalid sessionCheck", "invalid_arguments");
    }
    sessionCheck = parsed.sessionCheck as unknown as PagesSessionCheck;
  }
  let expiresAt: number | undefined;
  if (parsed.expiresAt !== undefined) {
    if (typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt)) {
      throw new HttpError(400, "Invalid expiresAt", "invalid_arguments");
    }
    expiresAt = parsed.expiresAt;
  }
  return {
    principal: parsed.principal,
    ...(organizations.length > 0 && { organizations }),
    ...(sessionCheck && { sessionCheck }),
    ...(expiresAt !== undefined && { expiresAt }),
  };
}

function authsuSubjectKey(namespace: string, subject: AuthsuSyncSubject): ProfileSubjectKey {
  if (subject.kind === "user") {
    return { kind: "user", principal: `${namespace}:${subject.id}` };
  }
  if (subject.kind === "agent") {
    return { kind: "agent", agentId: `agent:authsu:${subject.id}` as AgentId };
  }
  return { kind: "org", provider: "authsu", organizationId: subject.id };
}

async function resolveSubjectKey(key: ProfileSubjectKey): Promise<string> {
  if (key.kind === "user") return userProfileKey(key.principal);
  if (key.kind === "agent") return agentProfileKey(key.agentId);
  return orgProfileKey(key.provider, key.organizationId);
}

function userRowToRecord(row: StoredUserRow): ProfileRecord {
  return {
    key: row.subject_key,
    kind: "user",
    version: row.version,
    displayName: row.display_name,
    pictureUrl: row.picture_url,
    removed: row.removed === 1,
  };
}

function agentRowToRecord(row: StoredAgentRow): ProfileRecord {
  return {
    key: row.subject_key,
    kind: "agent",
    version: row.version,
    ownerPrincipal: row.owner_principal,
    displayName: row.display_name,
    pictureUrl: row.picture_url,
    removed: row.removed === 1,
  };
}

function orgRowToRecord(row: StoredOrgRow): ProfileRecord {
  return {
    key: row.subject_key,
    kind: "org",
    version: row.version,
    displayName: row.display_name,
    pictureUrl: row.picture_url,
    removed: row.removed === 1,
  };
}

function isValidAttachment(value: unknown): value is SocketAttachment {
  return (
    isObject(value) &&
    value.v === 1 &&
    typeof value.socketId === "string" &&
    value.socketId.length > 0 &&
    typeof value.principal === "string" &&
    value.principal.length > 0 &&
    Array.isArray(value.orgs) &&
    (value.auto === undefined || typeof value.auto === "boolean") &&
    typeof value.reauthAt === "number" &&
    typeof value.expiresAt === "number"
  );
}

function sendFrame(ws: WorkerSocket, message: ProfileServerMessage): boolean {
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (index < items.length) {
        const current = items[index++]!;
        await worker(current);
      }
    }),
  );
}

export class Profiles {
  readonly ctx: DurableObjectState;
  readonly env: HostEnv;
  readonly shard: string;
  readonly ready: Promise<void>;

  #fetcher: typeof fetch;
  #now: () => number;
  #schemaReady = false;
  #rehydrated = false;
  #storeEpoch = "";
  #socketsById: Map<string, LiveSocketEntry> = new Map();
  #socketsByWs: Map<WorkerSocket, LiveSocketEntry> = new Map();
  #refreshSlots: Map<string, SubjectRefreshSlot> = new Map();

  constructor(ctx: DurableObjectState, env: HostEnv, options: ProfilesOptions = {}) {
    this.ctx = ctx;
    this.env = env;
    this.shard =
      options.shard ??
      (typeof ctx.id?.name === "string" && ctx.id.name.length > 0
        ? ctx.id.name
        : DEFAULT_PROFILE_SHARD);
    this.#fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? (() => Date.now());

    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.#ensureSchema();
      this.#ensureRehydrated();
    });
  }

  #ensureSchema(): void {
    if (this.#schemaReady) return;
    migrateObjectSchema(this.ctx.storage, {
      table: PROFILES_SCHEMA_TABLE,
      migrations: PROFILES_SCHEMA_MIGRATIONS,
    });
    const existingEpoch = this.ctx.storage.sql
      .exec<{ value: SqlStorageValue }>("SELECT value FROM profiles_meta WHERE key = 'store_epoch'")
      .toArray()[0]?.value;
    if (typeof existingEpoch === "string" && existingEpoch.length > 0) {
      this.#storeEpoch = existingEpoch;
    } else {
      const created = crypto.randomUUID();
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO profiles_meta (key, value) VALUES ('store_epoch', ?)",
        created,
      );
      const stored = this.ctx.storage.sql
        .exec<{ value: SqlStorageValue }>(
          "SELECT value FROM profiles_meta WHERE key = 'store_epoch'",
        )
        .toArray()[0]?.value;
      this.#storeEpoch = typeof stored === "string" && stored.length > 0 ? stored : created;
    }
    this.#schemaReady = true;
  }

  #ensureRehydrated(): void {
    this.#ensureSchema();
    if (this.#rehydrated) return;
    this.#rehydrated = true;

    const activeIds: string[] = [];
    if (typeof this.ctx.getWebSockets === "function") {
      for (const ws of this.ctx.getWebSockets()) {
        if (this.#socketsByWs.has(ws)) {
          activeIds.push(this.#socketsByWs.get(ws)!.attachment.socketId);
          continue;
        }
        let attachment: unknown = null;
        try {
          attachment = ws.deserializeAttachment();
        } catch {
          attachment = null;
        }
        if (!isValidAttachment(attachment)) {
          try {
            ws.close(1011, "invalid_attachment");
          } catch {
            /* ignore */
          }
          continue;
        }
        const entry: LiveSocketEntry = { ws, attachment, hibernated: true };
        this.#socketsByWs.set(ws, entry);
        this.#socketsById.set(attachment.socketId, entry);
        activeIds.push(attachment.socketId);
      }
    }

    // Single-pass orphan cleanup for sockets dropped during hibernation/eviction.
    if (activeIds.length === 0) {
      this.ctx.storage.sql.exec("DELETE FROM profile_subscriptions");
    } else {
      const liveSet = new Set(activeIds);
      const storedIds = this.ctx.storage.sql
        .exec<{ socket_id: string }>("SELECT DISTINCT socket_id FROM profile_subscriptions")
        .toArray();
      const stale = storedIds
        .map((row) => row.socket_id)
        .filter((socketId) => !liveSet.has(socketId));
      for (let i = 0; i < stale.length; i += SQL_IN_CHUNK) {
        const chunk = stale.slice(i, i + SQL_IN_CHUNK);
        const placeholders = chunk.map(() => "?").join(", ");
        this.ctx.storage.sql.exec(
          `DELETE FROM profile_subscriptions WHERE socket_id IN (${placeholders})`,
          ...chunk,
        );
      }
    }
  }

  #readCurrentRow(key: ProfileSubjectKey): {
    snapshot: ProfileSnapshot;
    version: number;
    subjectKey: string;
  } | null {
    if (key.kind === "user") {
      const rows = this.ctx.storage.sql
        .exec<StoredUserRow>(
          "SELECT principal, subject_key, version, display_name, picture_url, removed, updated_at FROM users WHERE principal = ?",
          key.principal,
        )
        .toArray();
      const row = rows[0];
      if (!row) return null;
      return {
        subjectKey: row.subject_key,
        version: row.version,
        snapshot: {
          displayName: row.display_name,
          pictureUrl: row.picture_url,
          removed: row.removed === 1,
        },
      };
    }
    if (key.kind === "agent") {
      const rows = this.ctx.storage.sql
        .exec<StoredAgentRow>(
          "SELECT agent_id, subject_key, version, owner_principal, display_name, picture_url, removed, updated_at FROM agents WHERE agent_id = ?",
          key.agentId,
        )
        .toArray();
      const row = rows[0];
      if (!row) return null;
      return {
        subjectKey: row.subject_key,
        version: row.version,
        snapshot: {
          ownerPrincipal: row.owner_principal,
          displayName: row.display_name,
          pictureUrl: row.picture_url,
          removed: row.removed === 1,
        },
      };
    }
    const rows = this.ctx.storage.sql
      .exec<StoredOrgRow>(
        "SELECT provider, organization_id, subject_key, version, display_name, picture_url, removed, updated_at FROM organizations WHERE provider = ? AND organization_id = ?",
        key.provider,
        key.organizationId,
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
    return {
      subjectKey: row.subject_key,
      version: row.version,
      snapshot: {
        displayName: row.display_name,
        pictureUrl: row.picture_url,
        removed: row.removed === 1,
      },
    };
  }

  #commitRowInTx(
    key: ProfileSubjectKey,
    subjectKey: string,
    incoming: ProfileSnapshot,
    mode: "initialize" | "upsert" | "authoritative",
    now: number,
    presence?: { hasDisplayName: boolean; hasPictureUrl: boolean; hasOwnerPrincipal: boolean },
  ): { changed: boolean; record: ProfileRecord | null } {
    const isAgent = key.kind === "agent";
    const existing = this.#readCurrentRow(key);
    if (mode === "initialize" && existing !== null) {
      return { changed: false, record: null };
    }
    // Sign-in upserts never overwrite an already-tombstoned row.
    if (mode === "upsert" && existing?.snapshot.removed) {
      return { changed: false, record: null };
    }
    // Partial sign-in upserts preserve omitted fields from existing rows.
    const effectiveIncoming: ProfileSnapshot =
      mode === "upsert" && existing && presence
        ? {
            displayName: presence.hasDisplayName
              ? incoming.displayName
              : existing.snapshot.displayName,
            pictureUrl: presence.hasPictureUrl ? incoming.pictureUrl : existing.snapshot.pictureUrl,
            removed: incoming.removed || existing.snapshot.removed,
            ...(isAgent && {
              ownerPrincipal: presence.hasOwnerPrincipal
                ? (incoming.ownerPrincipal ?? null)
                : (existing.snapshot.ownerPrincipal ?? null),
            }),
          }
        : incoming;

    if (existing && !profileDisplayChanged(existing.snapshot, effectiveIncoming, isAgent)) {
      return { changed: false, record: null };
    }

    const resolved = resolveProfileUpdate(existing?.snapshot ?? null, effectiveIncoming, isAgent);
    const nextVersion = (existing?.version ?? 0) + 1;
    const removedInt = resolved.removed ? 1 : 0;

    if (key.kind === "user") {
      this.ctx.storage.sql.exec(
        `INSERT INTO users (principal, subject_key, version, display_name, picture_url, removed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (principal) DO UPDATE SET
           subject_key = excluded.subject_key,
           version = excluded.version,
           display_name = excluded.display_name,
           picture_url = excluded.picture_url,
           removed = excluded.removed,
           updated_at = excluded.updated_at`,
        key.principal,
        subjectKey,
        nextVersion,
        resolved.displayName,
        resolved.pictureUrl,
        removedInt,
        now,
      );
      return {
        changed: true,
        record: {
          key: subjectKey,
          kind: "user",
          version: nextVersion,
          displayName: resolved.displayName,
          pictureUrl: resolved.pictureUrl,
          removed: resolved.removed,
        },
      };
    }

    if (key.kind === "agent") {
      const ownerPrincipal = resolved.ownerPrincipal ?? null;
      this.ctx.storage.sql.exec(
        `INSERT INTO agents (agent_id, subject_key, version, owner_principal, display_name, picture_url, removed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (agent_id) DO UPDATE SET
           subject_key = excluded.subject_key,
           version = excluded.version,
           owner_principal = excluded.owner_principal,
           display_name = excluded.display_name,
           picture_url = excluded.picture_url,
           removed = excluded.removed,
           updated_at = excluded.updated_at`,
        key.agentId,
        subjectKey,
        nextVersion,
        ownerPrincipal,
        resolved.displayName,
        resolved.pictureUrl,
        removedInt,
        now,
      );
      return {
        changed: true,
        record: {
          key: subjectKey,
          kind: "agent",
          version: nextVersion,
          ownerPrincipal,
          displayName: resolved.displayName,
          pictureUrl: resolved.pictureUrl,
          removed: resolved.removed,
        },
      };
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO organizations (provider, organization_id, subject_key, version, display_name, picture_url, removed, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, organization_id) DO UPDATE SET
         subject_key = excluded.subject_key,
         version = excluded.version,
         display_name = excluded.display_name,
         picture_url = excluded.picture_url,
         removed = excluded.removed,
         updated_at = excluded.updated_at`,
      key.provider,
      key.organizationId,
      subjectKey,
      nextVersion,
      resolved.displayName,
      resolved.pictureUrl,
      removedInt,
      now,
    );
    return {
      changed: true,
      record: {
        key: subjectKey,
        kind: "org",
        version: nextVersion,
        displayName: resolved.displayName,
        pictureUrl: resolved.pictureUrl,
        removed: resolved.removed,
      },
    };
  }

  #commitRow(
    key: ProfileSubjectKey,
    subjectKey: string,
    incoming: ProfileSnapshot,
    mode: "initialize" | "upsert" | "authoritative",
    presence?: { hasDisplayName: boolean; hasPictureUrl: boolean; hasOwnerPrincipal: boolean },
  ): { changed: boolean; record: ProfileRecord | null } {
    const now = this.#now();
    return this.ctx.storage.transactionSync(() =>
      this.#commitRowInTx(key, subjectKey, incoming, mode, now, presence),
    );
  }

  #readRecordsByKeys(keys: readonly string[]): Map<string, ProfileRecord> {
    const out = new Map<string, ProfileRecord>();
    if (keys.length === 0) return out;
    for (let i = 0; i < keys.length; i += SQL_IN_CHUNK) {
      const chunk = keys.slice(i, i + SQL_IN_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      for (const row of this.ctx.storage.sql
        .exec<StoredUserRow>(
          `SELECT principal, subject_key, version, display_name, picture_url, removed, updated_at
           FROM users WHERE subject_key IN (${placeholders})`,
          ...chunk,
        )
        .toArray()) {
        out.set(row.subject_key, userRowToRecord(row));
      }
      for (const row of this.ctx.storage.sql
        .exec<StoredAgentRow>(
          `SELECT agent_id, subject_key, version, owner_principal, display_name, picture_url, removed, updated_at
           FROM agents WHERE subject_key IN (${placeholders})`,
          ...chunk,
        )
        .toArray()) {
        out.set(row.subject_key, agentRowToRecord(row));
      }
      for (const row of this.ctx.storage.sql
        .exec<StoredOrgRow>(
          `SELECT provider, organization_id, subject_key, version, display_name, picture_url, removed, updated_at
           FROM organizations WHERE subject_key IN (${placeholders})`,
          ...chunk,
        )
        .toArray()) {
        out.set(row.subject_key, orgRowToRecord(row));
      }
    }
    return out;
  }

  #broadcastUpdates(records: readonly ProfileRecord[]): void {
    if (records.length === 0) return;
    this.#ensureRehydrated();
    if (this.#socketsById.size === 0) return;

    const now = this.#now();
    const bySocket = new Map<string, ProfileRecord[]>();
    const byKey = new Map<string, ProfileRecord>();
    for (const record of records) byKey.set(record.key, record);
    const keys = [...byKey.keys()];

    for (let i = 0; i < keys.length; i += SQL_IN_CHUNK) {
      const chunk = keys.slice(i, i + SQL_IN_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.ctx.storage.sql
        .exec<{ socket_id: string; subject_key: string }>(
          `SELECT socket_id, subject_key FROM profile_subscriptions
           WHERE subject_key IN (${placeholders}) AND expires_at > ?`,
          ...chunk,
          now,
        )
        .toArray();
      for (const row of rows) {
        const record = byKey.get(row.subject_key);
        if (!record) continue;
        let list = bySocket.get(row.socket_id);
        if (!list) {
          list = [];
          bySocket.set(row.socket_id, list);
        }
        list.push(record);
      }
    }

    let removedDead = false;
    for (const [socketId, list] of bySocket) {
      const entry = this.#socketsById.get(socketId);
      if (!entry) continue;
      if (entry.attachment.expiresAt <= now) continue;
      if (!sendFrame(entry.ws, { type: "update", profiles: list })) {
        this.#removeSocket(entry.ws);
        removedDead = true;
      }
    }
    if (removedDead) {
      void this.#scheduleAlarm().catch(() => {});
    }
  }

  async #scheduleAlarm(): Promise<void> {
    if (this.#socketsById.size === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    let nextAt = Infinity;
    for (const entry of this.#socketsById.values()) {
      if (entry.attachment.expiresAt < nextAt) nextAt = entry.attachment.expiresAt;
      if (entry.attachment.sessionCheck && entry.attachment.reauthAt < nextAt) {
        nextAt = entry.attachment.reauthAt;
      }
    }
    const minSub = this.ctx.storage.sql
      .exec<{ min_exp: SqlStorageValue }>(
        "SELECT MIN(expires_at) AS min_exp FROM profile_subscriptions",
      )
      .toArray()[0]?.min_exp;
    if (typeof minSub === "number" && Number.isFinite(minSub) && minSub < nextAt) {
      nextAt = minSub;
    }
    if (!Number.isFinite(nextAt)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const target = Math.max(this.#now() + 1, nextAt);
    await this.ctx.storage.setAlarm(target);
  }

  #removeSocket(ws: WorkerSocket): void {
    const entry = this.#socketsByWs.get(ws);
    if (!entry) return;
    this.#socketsByWs.delete(ws);
    this.#socketsById.delete(entry.attachment.socketId);
    this.ctx.storage.sql.exec(
      "DELETE FROM profile_subscriptions WHERE socket_id = ?",
      entry.attachment.socketId,
    );
  }

  /**
   * Test-only / direct upsert helper executing the exact same atomic SQLite
   * commit and WebSocket broadcast path as production writes.
   */
  async upsertProfile(
    key: ProfileSubjectKey,
    patch: {
      displayName?: string | null;
      pictureUrl?: string | null;
      removed?: boolean;
      ownerPrincipal?: string | null;
    } = {},
  ): Promise<ProfileSnapshot & { version: number }> {
    await this.ready;
    const subjectKey = await resolveSubjectKey(key);
    this.#ensureRehydrated();
    const now = this.#now();

    const outcome = this.ctx.storage.transactionSync(() => {
      const existing = this.#readCurrentRow(key);
      const displayName =
        patch.displayName !== undefined
          ? typeof patch.displayName === "string" && patch.displayName.trim().length > 0
            ? patch.displayName.trim()
            : null
          : (existing?.snapshot.displayName ?? null);
      const pictureUrl =
        patch.pictureUrl !== undefined
          ? validatePictureUrl(patch.pictureUrl)
          : (existing?.snapshot.pictureUrl ?? null);
      const incoming: ProfileSnapshot = {
        displayName,
        pictureUrl,
        removed: patch.removed ?? existing?.snapshot.removed ?? false,
        ...(key.kind === "agent" && {
          ownerPrincipal:
            patch.ownerPrincipal !== undefined
              ? patch.ownerPrincipal
              : (existing?.snapshot.ownerPrincipal ?? null),
        }),
      };
      if (key.kind === "agent" && !incoming.ownerPrincipal && !incoming.removed) {
        throw new HttpError(400, "Active agent requires ownerPrincipal", "invalid_arguments");
      }
      const { changed, record } = this.#commitRowInTx(
        key,
        subjectKey,
        incoming,
        "authoritative",
        now,
      );
      if (changed && record) {
        return {
          record,
          snapshot: {
            displayName: record.displayName,
            pictureUrl: record.pictureUrl,
            removed: record.removed,
            ...(key.kind === "agent" && { ownerPrincipal: record.ownerPrincipal ?? null }),
            version: record.version,
          },
        };
      }
      const resolved =
        existing?.snapshot ?? resolveProfileUpdate(null, incoming, key.kind === "agent");
      return { record: null, snapshot: { ...resolved, version: existing?.version ?? 0 } };
    });

    if (outcome.record) this.#broadcastUpdates([outcome.record]);
    return outcome.snapshot;
  }

  #handleRead(body: unknown): Response {
    const query = parseReadRequest(body);
    const users: Record<string, UserProfile> = {};
    for (let i = 0; i < query.principals.length; i += SQL_IN_CHUNK) {
      const chunk = query.principals.slice(i, i + SQL_IN_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      for (const row of this.ctx.storage.sql
        .exec<StoredUserRow>(
          `SELECT principal, subject_key, version, display_name, picture_url, removed, updated_at
           FROM users WHERE principal IN (${placeholders})`,
          ...chunk,
        )
        .toArray()) {
        users[row.principal] = {
          principal: row.principal,
          displayName: row.display_name,
          pictureUrl: row.picture_url,
          removed: row.removed === 1,
        };
      }
    }

    const agents: Record<string, VerifiedAgentProfile> = {};
    for (let i = 0; i < query.agentIds.length; i += SQL_IN_CHUNK) {
      const chunk = query.agentIds.slice(i, i + SQL_IN_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      for (const row of this.ctx.storage.sql
        .exec<StoredAgentRow>(
          `SELECT agent_id, subject_key, version, owner_principal, display_name, picture_url, removed, updated_at
           FROM agents WHERE agent_id IN (${placeholders})`,
          ...chunk,
        )
        .toArray()) {
        agents[row.agent_id] = {
          agentId: row.agent_id as AgentId,
          ownerPrincipal: row.owner_principal,
          displayName: row.display_name,
          pictureUrl: row.picture_url,
          removed: row.removed === 1,
        };
      }
    }

    const organizations: Record<string, OrganizationProfile> = {};
    for (const group of query.organizations) {
      for (let i = 0; i < group.ids.length; i += SQL_IN_CHUNK) {
        const chunk = group.ids.slice(i, i + SQL_IN_CHUNK);
        const placeholders = chunk.map(() => "?").join(", ");
        for (const row of this.ctx.storage.sql
          .exec<StoredOrgRow>(
            `SELECT provider, organization_id, subject_key, version, display_name, picture_url, removed, updated_at
             FROM organizations WHERE provider = ? AND organization_id IN (${placeholders})`,
            group.provider,
            ...chunk,
          )
          .toArray()) {
          organizations[`${row.provider}\0${row.organization_id}`] = {
            provider: row.provider as IdentityProviderId,
            organizationId: row.organization_id,
            displayName: row.display_name,
            pictureUrl: row.picture_url,
            removed: row.removed === 1,
          };
        }
      }
    }

    return json({ users, agents, organizations });
  }

  async #handleWriteBatch(body: unknown, mode: "initialize" | "upsert"): Promise<Response> {
    const entries = parseWriteBatch(body);
    const counts = { users: 0, agents: 0, organizations: 0 };
    if (entries.length === 0) return json(counts);

    const resolvedEntries = await Promise.all(
      entries.map(async (entry) => ({
        ...entry,
        subjectKey: await resolveSubjectKey(entry.key),
      })),
    );

    this.#ensureRehydrated();
    const now = this.#now();
    const updates: ProfileRecord[] = [];
    this.ctx.storage.transactionSync(() => {
      for (const {
        key,
        snapshot,
        subjectKey,
        hasDisplayName,
        hasPictureUrl,
        hasOwnerPrincipal,
      } of resolvedEntries) {
        const { changed, record } = this.#commitRowInTx(key, subjectKey, snapshot, mode, now, {
          hasDisplayName,
          hasPictureUrl,
          hasOwnerPrincipal,
        });
        if (!changed || !record) continue;
        updates.push(record);
        if (key.kind === "user") counts.users++;
        else if (key.kind === "agent") counts.agents++;
        else counts.organizations++;
      }
    });

    if (updates.length > 0) this.#broadcastUpdates(updates);
    return json(counts);
  }

  #commitAuthsuProfile(
    namespace: string,
    subject: AuthsuSyncSubject,
    subjectKey: string,
    profile: AuthsuSyncProfile | null,
  ): { changed: boolean; removed: boolean; version?: number } {
    const key = authsuSubjectKey(namespace, subject);
    if (profile !== null && profile.kind !== key.kind) {
      throw new AuthsuProtocolError("authsu profile kind mismatch");
    }
    this.#ensureRehydrated();
    const incoming: ProfileSnapshot = {
      displayName: profile?.displayName ?? null,
      pictureUrl: profile?.pictureUrl ?? null,
      removed: profile === null || profile.removed,
      ...(key.kind === "agent" && {
        ownerPrincipal:
          profile && profile.kind === "agent" ? authsuPrincipal(namespace, profile.ownerId) : null,
      }),
    };
    const { changed, record } = this.#commitRow(key, subjectKey, incoming, "authoritative");
    if (changed && record) {
      this.#broadcastUpdates([record]);
      return { changed: true, removed: record.removed, version: record.version };
    }
    const existing = this.#readCurrentRow(key);
    return {
      changed: false,
      removed: existing?.snapshot.removed ?? incoming.removed,
      ...(existing && { version: existing.version }),
    };
  }

  async #driveAuthsuRefresh(
    env: PagesEnv,
    namespace: string,
    subject: AuthsuSyncSubject,
    slotKey: string,
    expectedIdentity?: AuthsuExpectedIdentity,
  ): Promise<{ changed: boolean; removed: boolean; version?: number }> {
    const subjectKey = await resolveSubjectKey(authsuSubjectKey(namespace, subject));

    let slot = this.#refreshSlots.get(slotKey);
    if (!slot) {
      slot = { state: "idle", waiters: [] };
      this.#refreshSlots.set(slotKey, slot);
    }

    const promise = new Promise<{ changed: boolean; removed: boolean; version?: number }>(
      (resolve, reject) => {
        slot!.waiters.push({ resolve, reject, expectedIdentity });
      },
    );

    const prevState = slot.state;
    slot.state = authsuRefreshStep(slot.state, "hint");
    if (prevState !== "idle") return promise;

    const runLoop = async () => {
      try {
        while (slot && (slot.state === "fetching" || slot.state === "fetching-dirty")) {
          const batchWaiters = slot.waiters.splice(0, slot.waiters.length);
          const expectedIdentities = batchWaiters.flatMap((waiter) =>
            waiter.expectedIdentity ? [waiter.expectedIdentity] : [],
          );
          const checkExpectedIdentities = (currentEnv: PagesEnv) => {
            for (const identity of expectedIdentities) {
              assertExpectedAuthsuIdentity(env, identity);
              assertExpectedAuthsuIdentity(currentEnv, identity);
              if (namespace !== identity.namespace) {
                throw new HttpError(
                  409,
                  "Authsu identity does not match Profiles configuration",
                  "authsu_identity_mismatch",
                );
              }
            }
          };
          let fetched: AuthsuSyncProfile | null;
          try {
            if (expectedIdentities.length) {
              checkExpectedIdentities((await withPagesSecrets(this.env)) as PagesEnv);
            }
            fetched = await readAuthsuSyncProfile(env, subject, this.#fetcher);
          } catch (error) {
            slot.state = authsuRefreshStep(slot.state, "failed");
            for (const w of batchWaiters) w.reject(error);
            const remaining = slot.waiters.splice(0, slot.waiters.length);
            for (const w of remaining) w.reject(error);
            return;
          }

          slot.state = authsuRefreshStep(slot.state, "fetched");

          let result: { changed: boolean; removed: boolean; version?: number };
          try {
            if (expectedIdentities.length) {
              checkExpectedIdentities((await withPagesSecrets(this.env)) as PagesEnv);
            }
            result = this.#commitAuthsuProfile(namespace, subject, subjectKey, fetched);
          } catch (error) {
            slot.state = authsuRefreshStep(slot.state, "failed");
            for (const w of batchWaiters) w.reject(error);
            const remaining = slot.waiters.splice(0, slot.waiters.length);
            for (const w of remaining) w.reject(error);
            return;
          }

          slot.state = authsuRefreshStep(slot.state, "committed");
          for (const w of batchWaiters) w.resolve(result);
        }
      } finally {
        if (this.#refreshSlots.get(slotKey) === slot && slot.state === "idle") {
          this.#refreshSlots.delete(slotKey);
        }
      }
    };

    void runLoop();
    return promise;
  }

  async #handleRefreshAuthsu(body: unknown): Promise<Response> {
    const subject = parseAuthsuSubject(body);
    const expectedIdentity = parseExpectedAuthsuIdentity(body as Record<string, unknown>);
    const securedEnv = (await withPagesSecrets(this.env)) as PagesEnv;
    if (expectedIdentity) assertExpectedAuthsuIdentity(securedEnv, expectedIdentity);
    const namespace = authsuPrincipalNamespace(securedEnv);
    const slotKey = `${subject.kind}:${subject.id}`;
    try {
      const result = await this.#driveAuthsuRefresh(
        securedEnv,
        namespace,
        subject,
        slotKey,
        expectedIdentity,
      );
      return json(result);
    } catch (error) {
      if (error instanceof AuthsuConfigError) {
        return json({ error: error.message, code: "server_misconfigured", retryable: false }, 500);
      }
      if (error instanceof AuthsuUnavailable) {
        return json({ error: error.message, code: "upstream_unavailable", retryable: true }, 503);
      }
      if (error instanceof AuthsuProtocolError) {
        return json(
          { error: error.message, code: "upstream_protocol_error", retryable: true },
          502,
        );
      }
      throw error;
    }
  }

  async #handleListAuthsu(body: unknown): Promise<Response> {
    if (!isObject(body)) throw new HttpError(400, "Expected JSON object body", "invalid_arguments");
    const limit = body.limit ?? MAX_AUTHSU_INVENTORY_PAGE;
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_AUTHSU_INVENTORY_PAGE
    ) {
      throw new HttpError(400, "Invalid inventory limit", "invalid_arguments");
    }
    let cursor: AuthsuProfileCursor = { kind: "user", after: null };
    if (body.cursor !== undefined && body.cursor !== null) {
      const value = body.cursor;
      if (
        !isObject(value) ||
        (value.kind !== "user" && value.kind !== "agent" && value.kind !== "org") ||
        (value.after !== null && (typeof value.after !== "string" || value.after.length > 512))
      ) {
        throw new HttpError(400, "Invalid inventory cursor", "invalid_arguments");
      }
      cursor = { kind: value.kind, after: value.after };
    }

    const securedEnv = (await withPagesSecrets(this.env)) as PagesEnv;
    const expectedIdentity = parseExpectedAuthsuIdentity(body);
    if (expectedIdentity) assertExpectedAuthsuIdentity(securedEnv, expectedIdentity);
    const namespace = authsuPrincipalNamespace(securedEnv);
    const prefix = cursor.kind === "user" ? `${namespace}:` : "agent:authsu:";
    let rows: { id: string }[];
    if (cursor.kind === "org") {
      rows = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT organization_id AS id FROM organizations
         WHERE provider = ? AND organization_id > ? ORDER BY organization_id LIMIT ?`,
          "authsu",
          cursor.after ?? "",
          limit,
        )
        .toArray();
    } else {
      if (cursor.after !== null && !cursor.after.startsWith(prefix)) {
        throw new HttpError(400, "Invalid inventory cursor", "invalid_arguments");
      }
      const table = cursor.kind === "user" ? "users" : "agents";
      const column = cursor.kind === "user" ? "principal" : "agent_id";
      // UUIDs start with 0-9 or a-f; range bounds do not interpret namespace wildcards.
      rows = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT ${column} AS id FROM ${table}
         WHERE ${column} > ? AND ${column} < ? ORDER BY ${column} LIMIT ?`,
          cursor.after ?? prefix,
          `${prefix}g`,
          limit,
        )
        .toArray();
    }
    const subjects: AuthsuSyncSubject[] = [];
    for (const row of rows) {
      const id =
        cursor.kind === "org"
          ? row.id
          : cursor.kind === "user"
            ? row.id.slice(prefix.length)
            : parseAgentId(row.id)?.providerAgentId;
      if (typeof id === "string" && UUID_PATTERN.test(id)) subjects.push({ kind: cursor.kind, id });
    }
    const nextKind = cursor.kind === "user" ? "agent" : cursor.kind === "agent" ? "org" : null;
    const nextCursor: AuthsuProfileCursor | null =
      rows.length === limit
        ? { kind: cursor.kind, after: rows[rows.length - 1]!.id }
        : nextKind
          ? { kind: nextKind, after: null }
          : null;
    return json({ subjects, nextCursor });
  }

  async #handleSyncUpgrade(request: Request): Promise<Response> {
    const upgrade = request.headers.get("upgrade")?.toLowerCase();
    if (upgrade !== "websocket") {
      return json({ error: "Expected WebSocket upgrade", code: "upgrade_required" }, 426);
    }
    const identity = parseSyncIdentityHeader(request.headers.get(PROFILES_IDENTITY_HEADER));
    const now = this.#now();
    const expiresAt =
      identity.expiresAt !== undefined
        ? Math.min(identity.expiresAt, now + DEFAULT_SOCKET_SESSION_TTL_MS)
        : now + DEFAULT_SOCKET_SESSION_TTL_MS;
    if (expiresAt <= now) {
      return json({ error: "Session expired", code: "session_expired" }, 401);
    }

    const attachment: SocketAttachment = {
      v: 1,
      socketId: crypto.randomUUID(),
      principal: identity.principal,
      orgs: identity.organizations ? [...identity.organizations] : [],
      ...(identity.sessionCheck && { sessionCheck: identity.sessionCheck }),
      reauthAt: now + OIDC_REAUTH_MS,
      expiresAt,
    };

    const encodedAttachment = textEncoder.encode(JSON.stringify(attachment));
    const pair = socketPair();
    const client = pair[0];
    const server = pair[1];
    // Hibernatable WebSocket attachments are capped at ATTACHMENT_MAX_BYTES;
    // oversized identities fall back to resident mode just like Page hosts do.
    const hibernated =
      typeof this.ctx.acceptWebSocket === "function" &&
      encodedAttachment.byteLength <= ATTACHMENT_MAX_BYTES;
    if (hibernated) {
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(attachment);
    } else {
      server.accept();
      server.addEventListener("message", (event) => {
        void this.webSocketMessage(server, event.data as string | ArrayBuffer);
      });
      server.addEventListener("close", (event) => {
        void this.webSocketClose(server, event.code, event.reason);
      });
      server.addEventListener("error", () => {
        void this.webSocketError(server);
      });
    }

    const entry: LiveSocketEntry = { ws: server, attachment, hibernated };
    this.#socketsByWs.set(server, entry);
    this.#socketsById.set(attachment.socketId, entry);
    await this.#scheduleAlarm();

    const init = { status: 101, webSocket: client } satisfies WorkerResponseInit;
    return new Response(null, init as unknown as ResponseInit);
  }

  #persistAttachment(entry: LiveSocketEntry): boolean {
    if (!entry.hibernated || !this.#socketsByWs.has(entry.ws)) return true;
    const encoded = textEncoder.encode(JSON.stringify(entry.attachment));
    if (encoded.byteLength > ATTACHMENT_MAX_BYTES) {
      // Attachment outgrew the Hibernatable WebSocket limit; ask the client to
      // reconnect cleanly so `#handleSyncUpgrade` can place it in resident mode.
      try {
        entry.ws.close(4000, "resync_identity");
      } catch {
        /* ignore */
      }
      this.#removeSocket(entry.ws);
      return false;
    }
    try {
      entry.ws.serializeAttachment(entry.attachment);
      return true;
    } catch {
      return false;
    }
  }

  async #readFreshOrgRefs(
    securedEnv: PagesEnv,
    principal: string,
    expiresAt: number,
    now: number,
  ): Promise<ProfilesOrgRef[] | null> {
    if (!securedEnv.DB) return null;
    const directory = organizationDirectory(securedEnv);
    if (!directory || !principal.startsWith(`${directory.namespace}:`)) return null;
    const leases = await organizationLeases(
      securedEnv,
      {
        principal,
        namespace: directory.namespace,
        expiresAt,
      } as PagesIdentity,
      now,
    );
    const provider = identityProvider(securedEnv).id;
    return leases.map((lease) => ({
      provider,
      id: lease.id,
      expiresAt: lease.expiresAt,
    }));
  }

  async #handleSubscribe(entry: LiveSocketEntry, msg: ProfileSubscribeMessage): Promise<void> {
    const now = this.#now();
    if (entry.attachment.expiresAt <= now) {
      try {
        entry.ws.close(4401, "session_expired");
      } catch {
        /* ignore */
      }
      this.#removeSocket(entry.ws);
      await this.#scheduleAlarm();
      return;
    }

    const toGrant = new Map<string, number>();
    const addKey = (key: string, exp: number) => {
      const prev = toGrant.get(key);
      if (prev === undefined || exp > prev) toGrant.set(key, exp);
    };

    const needsEnv = Boolean(msg.auto || (msg.grants && msg.grants.length > 0));
    const securedEnv = needsEnv ? await withPagesSecrets(this.env) : null;
    const pagesEnv = securedEnv as PagesEnv | null;

    let effectiveExpiresAt = entry.attachment.expiresAt;
    let nextAttachment: SocketAttachment | null = null;
    const removedOrgKeys: string[] = [];

    if (msg.auto) {
      if (entry.attachment.sessionCheck && pagesEnv?.DB) {
        try {
          const checked = await revalidateOidcSession(entry.attachment.sessionCheck, pagesEnv, now);
          if (checked.principal !== entry.attachment.principal || checked.expiresAt <= now) {
            try {
              entry.ws.close(
                4401,
                checked.principal !== entry.attachment.principal
                  ? "session_revoked"
                  : "session_expired",
              );
            } catch {
              /* ignore */
            }
            this.#removeSocket(entry.ws);
            await this.#scheduleAlarm();
            return;
          }
          effectiveExpiresAt = Math.min(checked.expiresAt, now + DEFAULT_SOCKET_SESSION_TTL_MS);
        } catch (error) {
          if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
            try {
              entry.ws.close(4401, "session_revoked");
            } catch {
              /* ignore */
            }
            this.#removeSocket(entry.ws);
            await this.#scheduleAlarm();
            return;
          }
          logFailure(error, "profiles");
        }
      }

      let freshOrgs: ProfilesOrgRef[] | null = null;
      if (pagesEnv) {
        try {
          freshOrgs = await this.#readFreshOrgRefs(
            pagesEnv,
            entry.attachment.principal,
            effectiveExpiresAt,
            now,
          );
        } catch (error) {
          logFailure(error, "profiles");
        }
      }

      const prevOrgs = entry.attachment.orgs;
      const effectiveOrgs = freshOrgs ?? prevOrgs;
      if (freshOrgs !== null) {
        const freshIds = new Set(freshOrgs.map((o) => `${o.provider}\0${o.id}`));
        for (const oldOrg of prevOrgs) {
          if (!freshIds.has(`${oldOrg.provider}\0${oldOrg.id}`)) {
            removedOrgKeys.push(await orgProfileKey(oldOrg.provider, oldOrg.id));
          }
        }
      }
      nextAttachment = {
        ...entry.attachment,
        auto: true,
        expiresAt: effectiveExpiresAt,
        ...(freshOrgs !== null && { orgs: freshOrgs }),
      };

      const selfKey = await userProfileKey(entry.attachment.principal);
      addKey(selfKey, effectiveExpiresAt);
      for (const org of effectiveOrgs) {
        const orgExp =
          typeof org.expiresAt === "number" && Number.isFinite(org.expiresAt)
            ? Math.min(org.expiresAt, effectiveExpiresAt)
            : effectiveExpiresAt;
        if (orgExp <= now) continue;
        addKey(await orgProfileKey(org.provider, org.id), orgExp);
      }
    }

    const rejectedGrants: string[] = [];
    if (msg.grants && msg.grants.length > 0 && securedEnv) {
      for (const token of msg.grants) {
        const claims = await verifyProfileGrant(
          securedEnv,
          token,
          entry.attachment.principal,
          now,
          this.shard,
        );
        if (!claims) {
          rejectedGrants.push(token);
          continue;
        }
        for (const key of claims.docs) {
          addKey(key, Math.min(claims.exp, effectiveExpiresAt));
        }
      }
    }

    // Re-check socket liveness and expiry after async grant/key work so a
    // socket that closed mid-subscribe never leaves orphaned SQLite rows.
    const socketId = entry.attachment.socketId;
    if (this.#socketsById.get(socketId) !== entry) return;
    const commitNow = this.#now();
    if (effectiveExpiresAt <= commitNow) {
      try {
        entry.ws.close(4401, "session_expired");
      } catch {
        /* ignore */
      }
      this.#removeSocket(entry.ws);
      await this.#scheduleAlarm();
      return;
    }

    if (nextAttachment) {
      entry.attachment = nextAttachment;
      if (!this.#persistAttachment(entry)) {
        await this.#scheduleAlarm();
        return;
      }
    }

    for (const [key, exp] of toGrant) {
      if (exp <= commitNow) toGrant.delete(key);
    }
    const keys = [...toGrant.keys()];
    const keysToDelete = removedOrgKeys.filter((k) => !toGrant.has(k));

    if (keys.length > 0 || keysToDelete.length > 0) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "DELETE FROM profile_subscriptions WHERE socket_id = ? AND expires_at <= ?",
          socketId,
          commitNow,
        );
        for (let i = 0; i < keysToDelete.length; i += SQL_IN_CHUNK) {
          const chunk = keysToDelete.slice(i, i + SQL_IN_CHUNK);
          const placeholders = chunk.map(() => "?").join(", ");
          this.ctx.storage.sql.exec(
            `DELETE FROM profile_subscriptions WHERE socket_id = ? AND subject_key IN (${placeholders})`,
            socketId,
            ...chunk,
          );
        }
        for (const [subjectKey, exp] of toGrant) {
          this.ctx.storage.sql.exec(
            `INSERT INTO profile_subscriptions (socket_id, subject_key, expires_at)
             VALUES (?, ?, ?)
             ON CONFLICT (socket_id, subject_key) DO UPDATE SET
               expires_at = MAX(profile_subscriptions.expires_at, excluded.expires_at)`,
            socketId,
            subjectKey,
            exp,
          );
        }
        const count =
          this.ctx.storage.sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM profile_subscriptions WHERE socket_id = ?",
              socketId,
            )
            .toArray()[0]?.n ?? 0;
        if (count > MAX_GRANTS_PER_SOCKET) {
          throw new Error("grant_limit_exceeded");
        }
      });
    }

    // Only honor `known` version deltas when the client proves it holds the
    // current store epoch; missing or mismatched epochs force a full snapshot.
    const epochMatches = typeof msg.epoch === "string" && msg.epoch === this.#storeEpoch;
    const known = epochMatches ? (msg.known ?? {}) : {};
    const stored = this.#readRecordsByKeys(keys);
    const profiles: ProfileRecord[] = [];
    const missing: string[] = [];

    for (const key of keys) {
      const record = stored.get(key);
      if (!record) {
        missing.push(key);
        continue;
      }
      const knownVersion = known[key] ?? 0;
      // Send whenever the normative version differs (forward update OR store rollback/reset).
      if (record.version !== knownVersion) {
        profiles.push(record);
      }
    }

    sendFrame(entry.ws, {
      type: "snapshot",
      epoch: this.#storeEpoch,
      profiles,
      ...(missing.length > 0 && { missing }),
      ...(rejectedGrants.length > 0 && { rejectedGrants }),
    });

    await this.#scheduleAlarm();
  }

  async webSocketMessage(ws: WorkerSocket, data: string | ArrayBuffer): Promise<void> {
    await this.ready;
    this.#ensureRehydrated();
    const entry = this.#socketsByWs.get(ws);
    if (!entry) return;

    if (typeof data !== "string" && data.byteLength > MAX_CLIENT_FRAME_BYTES) {
      sendFrame(ws, {
        type: "error",
        code: "invalid_message",
        message: "Malformed profile sync message",
      });
      return;
    }
    const text =
      typeof data === "string"
        ? data
        : new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    const msg = parseProfileClientMessage(text);
    if (!msg) {
      sendFrame(ws, {
        type: "error",
        code: "invalid_message",
        message: "Malformed profile sync message",
      });
      return;
    }

    if (msg.type === "unsubscribe") {
      const socketId = entry.attachment.socketId;
      for (let i = 0; i < msg.keys.length; i += SQL_IN_CHUNK) {
        const chunk = msg.keys.slice(i, i + SQL_IN_CHUNK);
        const placeholders = chunk.map(() => "?").join(", ");
        this.ctx.storage.sql.exec(
          `DELETE FROM profile_subscriptions WHERE socket_id = ? AND subject_key IN (${placeholders})`,
          socketId,
          ...chunk,
        );
      }
      return;
    }

    try {
      await this.#handleSubscribe(entry, msg);
    } catch (error) {
      if (error instanceof Error && error.message === "grant_limit_exceeded") {
        sendFrame(ws, {
          type: "error",
          code: "grant_limit_exceeded",
          message: `Socket exceeded maximum of ${MAX_GRANTS_PER_SOCKET} active profile subscriptions`,
        });
        return;
      }
      logFailure(error, "profiles");
      sendFrame(ws, {
        type: "error",
        code: "subscribe_failed",
        message: "Failed to process profile subscription",
      });
    }
  }

  async webSocketClose(ws: WorkerSocket, _code?: number, _reason?: string): Promise<void> {
    await this.ready;
    this.#ensureRehydrated();
    this.#removeSocket(ws);
    await this.#scheduleAlarm();
  }

  async webSocketError(ws: WorkerSocket): Promise<void> {
    await this.ready;
    this.#ensureRehydrated();
    this.#removeSocket(ws);
    await this.#scheduleAlarm();
  }

  async alarm(): Promise<void> {
    await this.ready;
    this.#ensureRehydrated();
    const now = this.#now();

    // Prune expired subject subscriptions in one SQL statement.
    this.ctx.storage.sql.exec("DELETE FROM profile_subscriptions WHERE expires_at <= ?", now);

    // Close expired sockets and collect due OIDC session revalidations.
    const dueEntries: LiveSocketEntry[] = [];
    for (const entry of Array.from(this.#socketsByWs.values())) {
      if (entry.attachment.expiresAt <= now) {
        try {
          entry.ws.close(4401, "session_expired");
        } catch {
          /* ignore */
        }
        this.#removeSocket(entry.ws);
        continue;
      }
      if (entry.attachment.sessionCheck && entry.attachment.reauthAt <= now) {
        dueEntries.push(entry);
      }
    }

    if (dueEntries.length > 0) {
      let securedEnv: PagesEnv | null = null;
      try {
        securedEnv = (await withPagesSecrets(this.env)) as PagesEnv;
      } catch (error) {
        logFailure(error, "profiles");
      }
      const byCheckKey = new Map<
        string,
        { check: PagesSessionCheck; entries: LiveSocketEntry[] }
      >();
      for (const entry of dueEntries) {
        const check = entry.attachment.sessionCheck!;
        const first = check.entries[0]!;
        const key = `${first.kid}:${first.id}:${check.origin}`;
        let bucket = byCheckKey.get(key);
        if (!bucket) {
          bucket = { check, entries: [] };
          byCheckKey.set(key, bucket);
        }
        bucket.entries.push(entry);
      }

      const outcomes = new Map<
        string,
        | { status: "valid"; principal: string; expiresAt: number }
        | { status: "invalid" }
        | { status: "error" }
      >();
      if (securedEnv) {
        await runWithConcurrency(
          [...byCheckKey.entries()],
          OIDC_REAUTH_CONCURRENCY,
          async ([key, { check }]) => {
            try {
              const result = await revalidateOidcSession(check, securedEnv, now);
              outcomes.set(key, {
                status: "valid",
                principal: result.principal,
                expiresAt: result.expiresAt,
              });
            } catch (error) {
              if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
                outcomes.set(key, { status: "invalid" });
              } else {
                logFailure(error, "profiles");
                outcomes.set(key, { status: "error" });
              }
            }
          },
        );
      }

      const postNow = this.#now();
      const orgResults = new Map<string, ProfilesOrgRef[] | null>();
      if (securedEnv?.DB) {
        const uniqueOrgChecks = new Map<string, { principal: string; expiresAt: number }>();
        for (const [key] of byCheckKey) {
          const outcome = outcomes.get(key);
          if (outcome?.status !== "valid" || outcome.expiresAt <= postNow) continue;
          const nextExpiresAt = Math.min(
            outcome.expiresAt,
            postNow + DEFAULT_SOCKET_SESSION_TTL_MS,
          );
          const orgKey = `${outcome.principal}\0${nextExpiresAt}`;
          if (!uniqueOrgChecks.has(orgKey)) {
            uniqueOrgChecks.set(orgKey, { principal: outcome.principal, expiresAt: nextExpiresAt });
          }
        }
        await runWithConcurrency(
          [...uniqueOrgChecks.entries()],
          OIDC_REAUTH_CONCURRENCY,
          async ([orgKey, { principal, expiresAt }]) => {
            try {
              orgResults.set(
                orgKey,
                await this.#readFreshOrgRefs(securedEnv, principal, expiresAt, postNow),
              );
            } catch (error) {
              logFailure(error, "profiles");
              orgResults.set(orgKey, null);
            }
          },
        );
      }

      for (const [key, { entries }] of byCheckKey) {
        const outcome = outcomes.get(key) ?? { status: "error" as const };
        for (const entry of entries) {
          if (!this.#socketsByWs.has(entry.ws)) continue;
          if (
            outcome.status === "invalid" ||
            (outcome.status === "valid" && outcome.principal !== entry.attachment.principal)
          ) {
            try {
              entry.ws.close(4401, "session_revoked");
            } catch {
              /* ignore */
            }
            this.#removeSocket(entry.ws);
          } else if (outcome.status === "valid" && outcome.expiresAt <= postNow) {
            try {
              entry.ws.close(4401, "session_expired");
            } catch {
              /* ignore */
            }
            this.#removeSocket(entry.ws);
          } else {
            // On "valid" or transient "error", defer next check by OIDC_REAUTH_MS.
            const prevExpiresAt = entry.attachment.expiresAt;
            const prevOrgs = entry.attachment.orgs;
            const nextExpiresAt =
              outcome.status === "valid"
                ? Math.min(outcome.expiresAt, postNow + DEFAULT_SOCKET_SESSION_TTL_MS)
                : prevExpiresAt;
            const freshOrgs =
              outcome.status === "valid"
                ? (orgResults.get(`${outcome.principal}\0${nextExpiresAt}`) ?? null)
                : null;
            entry.attachment = {
              ...entry.attachment,
              reauthAt: postNow + OIDC_REAUTH_MS,
              expiresAt: nextExpiresAt,
              ...(freshOrgs !== null && { orgs: freshOrgs }),
            };
            if (!this.#persistAttachment(entry)) continue;

            if (outcome.status === "valid" && nextExpiresAt > prevExpiresAt) {
              const selfKey = await userProfileKey(entry.attachment.principal);
              if (this.#socketsByWs.has(entry.ws)) {
                this.ctx.storage.sql.exec(
                  `UPDATE profile_subscriptions
                   SET expires_at = MAX(expires_at, ?)
                   WHERE socket_id = ? AND subject_key = ?`,
                  nextExpiresAt,
                  entry.attachment.socketId,
                  selfKey,
                );
              }
            }

            if (freshOrgs !== null && this.#socketsByWs.has(entry.ws)) {
              const socketId = entry.attachment.socketId;
              const freshIds = new Set(freshOrgs.map((o) => `${o.provider}\0${o.id}`));
              const removedOrgKeys: string[] = [];
              for (const oldOrg of prevOrgs) {
                if (!freshIds.has(`${oldOrg.provider}\0${oldOrg.id}`)) {
                  removedOrgKeys.push(await orgProfileKey(oldOrg.provider, oldOrg.id));
                }
              }
              const activeOrgs: Array<{ key: string; exp: number }> = [];
              for (const org of freshOrgs) {
                const orgExp =
                  typeof org.expiresAt === "number" && Number.isFinite(org.expiresAt)
                    ? Math.min(org.expiresAt, nextExpiresAt)
                    : nextExpiresAt;
                if (orgExp <= postNow) continue;
                activeOrgs.push({ key: await orgProfileKey(org.provider, org.id), exp: orgExp });
              }
              if (!this.#socketsByWs.has(entry.ws)) continue;

              const newlySubscribedKeys: string[] = [];
              this.ctx.storage.transactionSync(() => {
                for (let i = 0; i < removedOrgKeys.length; i += SQL_IN_CHUNK) {
                  const chunk = removedOrgKeys.slice(i, i + SQL_IN_CHUNK);
                  const placeholders = chunk.map(() => "?").join(", ");
                  this.ctx.storage.sql.exec(
                    `DELETE FROM profile_subscriptions WHERE socket_id = ? AND subject_key IN (${placeholders})`,
                    socketId,
                    ...chunk,
                  );
                }
                if (activeOrgs.length === 0) return;

                if (entry.attachment.auto) {
                  const existingSet = new Set<string>();
                  const activeKeys = activeOrgs.map((o) => o.key);
                  for (let i = 0; i < activeKeys.length; i += SQL_IN_CHUNK) {
                    const chunk = activeKeys.slice(i, i + SQL_IN_CHUNK);
                    const placeholders = chunk.map(() => "?").join(", ");
                    for (const row of this.ctx.storage.sql
                      .exec<{ subject_key: string }>(
                        `SELECT subject_key FROM profile_subscriptions
                         WHERE socket_id = ? AND subject_key IN (${placeholders})`,
                        socketId,
                        ...chunk,
                      )
                      .toArray()) {
                      existingSet.add(row.subject_key);
                    }
                  }
                  let currentCount =
                    this.ctx.storage.sql
                      .exec<{ n: number }>(
                        "SELECT COUNT(*) AS n FROM profile_subscriptions WHERE socket_id = ?",
                        socketId,
                      )
                      .toArray()[0]?.n ?? 0;
                  for (const { key: orgKey, exp: orgExp } of activeOrgs) {
                    if (existingSet.has(orgKey)) {
                      this.ctx.storage.sql.exec(
                        `UPDATE profile_subscriptions
                         SET expires_at = MAX(expires_at, ?)
                         WHERE socket_id = ? AND subject_key = ?`,
                        orgExp,
                        socketId,
                        orgKey,
                      );
                    } else if (currentCount < MAX_GRANTS_PER_SOCKET) {
                      this.ctx.storage.sql.exec(
                        `INSERT INTO profile_subscriptions (socket_id, subject_key, expires_at)
                         VALUES (?, ?, ?)
                         ON CONFLICT (socket_id, subject_key) DO UPDATE SET
                           expires_at = MAX(profile_subscriptions.expires_at, excluded.expires_at)`,
                        socketId,
                        orgKey,
                        orgExp,
                      );
                      currentCount++;
                      newlySubscribedKeys.push(orgKey);
                    }
                  }
                } else {
                  for (const { key: orgKey, exp: orgExp } of activeOrgs) {
                    this.ctx.storage.sql.exec(
                      `UPDATE profile_subscriptions
                       SET expires_at = MAX(expires_at, ?)
                       WHERE socket_id = ? AND subject_key = ?`,
                      orgExp,
                      socketId,
                      orgKey,
                    );
                  }
                }
              });

              if (newlySubscribedKeys.length > 0 && this.#socketsByWs.has(entry.ws)) {
                const stored = this.#readRecordsByKeys(newlySubscribedKeys);
                const profiles = [...stored.values()];
                if (profiles.length > 0) {
                  if (!sendFrame(entry.ws, { type: "update", profiles })) {
                    this.#removeSocket(entry.ws);
                  }
                }
              }
            }
          }
        }
      }
    }

    await this.#scheduleAlarm();
  }

  async close(): Promise<void> {
    for (const entry of Array.from(this.#socketsByWs.values())) {
      try {
        entry.ws.close(1000, "shutdown");
      } catch {
        /* ignore */
      }
      this.#removeSocket(entry.ws);
    }
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;
    this.#ensureRehydrated();
    const url = new URL(request.url);
    try {
      if (url.pathname === PROFILES_READ_PATH && request.method === "POST") {
        const body = await request.json().catch(() => null);
        return this.#handleRead(body);
      }
      if (url.pathname === PROFILES_INITIALIZE_PATH && request.method === "POST") {
        const body = await request.json().catch(() => null);
        return await this.#handleWriteBatch(body, "initialize");
      }
      if (url.pathname === PROFILES_UPSERT_PATH && request.method === "POST") {
        const body = await request.json().catch(() => null);
        return await this.#handleWriteBatch(body, "upsert");
      }
      if (url.pathname === PROFILES_REFRESH_AUTHSU_PATH && request.method === "POST") {
        const body = await request.json().catch(() => null);
        return await this.#handleRefreshAuthsu(body);
      }
      if (url.pathname === PROFILES_LIST_AUTHSU_PATH && request.method === "POST") {
        const body = await request.json().catch(() => null);
        return await this.#handleListAuthsu(body);
      }
      if (url.pathname === PROFILES_SYNC_PATH && request.method === "GET") {
        return await this.#handleSyncUpgrade(request);
      }
      return json({ error: "Not found", code: "not_found" }, 404);
    } catch (error) {
      if (error instanceof HttpError) {
        return json({ error: error.message, code: error.code }, error.status);
      }
      logFailure(error, "profiles");
      return json({ error: "Internal profile service error", code: "internal_error" }, 500);
    }
  }
}
