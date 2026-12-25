/**
 * `Profiles` Durable Object: normative per-subject Automerge profile engine
 * with co-located SQLite current-value tables and hibernating WebSocket sync.
 *
 * State ownership (every stored fact has one normative home):
 * - Normative Automerge history (`profiles_bytes` SQLite table via
 *   `ProfilesSqlByteStore` + `SyncHost` `DocStore`): one small `ProfileDoc` per
 *   subject (user, verified agent, or organization), keyed by its deterministic
 *   32-hex-char tree ID.
 * - Co-located SQLite projection (`users_current`, `agents_current`,
 *   `organizations_current`, versioned in `profiles_schema`): updated atomically
 *   inside the same `transactionSync` as each Automerge manifest commit for fast
 *   batched server-side reads without loading Automerge WASM handles.
 * - Active socket subscription & grant records (`profiles/socket/<senderId>`):
 *   normative in this DO while the WebSocket is open; deleted on close and
 *   orphan-swept on cold wake.
 */
import * as A from "@automerge/automerge";
import type {
  DurableObjectState,
  DurableObjectStorage,
  ResponseInit as WorkerResponseInit,
  SqlStorageValue,
  WebSocket as WorkerSocket,
} from "@cloudflare/workers-types";
import { SESSION_KEYRING_MAX_KEYS } from "@nteract/session";
import { IDENTITY_PROVIDER, isIdentityProviderId } from "../identity-provider-id.ts";
import { formatAgentId, isAgentId, type AgentId } from "../model/agent-id.ts";
import {
  applyProfileValues,
  profileDisplayChanged,
  profileDocUuid,
  profileGenesis,
  profileWriteStep,
  readProfileDoc,
  resolveProfileUpdate,
  type OrganizationProfile,
  type ProfileDoc,
  type ProfileInitBatch,
  type ProfileKind,
  type ProfilePatch,
  type ProfileSnapshot,
  type ProfileSubjectKey,
  type ProfileWriteState,
  type UserProfile,
  type VerifiedAgentProfile,
} from "../model/profile-doc.ts";
import { cbor } from "../shared/cbor.ts";
import {
  concat,
  type ByteStore,
  type ByteStoreEntry,
  type ObjectDescriptor,
} from "../sync/doc-store.ts";
import {
  Refusal,
  SyncHost,
  type HostAutomergeDoc,
  type HostConnection,
  type HostDocument,
} from "../sync/host.ts";
import {
  hibernatingSocketTransport,
  socketTransport,
  type HibernatingTransportController,
  type WireSocket,
  type WireTransport,
} from "../sync/wire.ts";
import { admissionCloseCode, admissionCode } from "./admission-reasons.ts";
import { HttpError, errorResponse, json, logFailure, revalidateOidcSession } from "./auth.ts";
import { AuthsuConfigError, authsuPrincipal, authsuPrincipalNamespace } from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import {
  readAuthsuSyncProfile,
  type AuthsuSyncProfile,
  type AuthsuSyncSubject,
} from "./authsu-sync-source.ts";
import { ATTACHMENT_MAX_BYTES, OIDC_REAUTH_MS } from "./hibernation.ts";
import type { HostEnv } from "./host-env.ts";
import { migrateObjectSchema, type ObjectSchemaMigration } from "./object-sql-schema.ts";
import { DEFAULT_PROFILE_SHARD, verifyProfileGrant } from "./profile-grants.ts";
import {
  PROFILES_GRANTS_PATH,
  PROFILES_IDENTITY_HEADER,
  PROFILES_INITIALIZE_PATH,
  PROFILES_READ_PATH,
  PROFILES_REFRESH_AUTHSU_PATH,
  PROFILES_SENDER_HEADER,
  PROFILES_SYNC_PATH,
  organizationProfileMapKey,
  profileAutoDocs,
  type ProfilesOrgRef,
  type ProfilesSyncIdentity,
  type RefreshAuthsuResult,
} from "./profiles-client.ts";
import { socketPair } from "./socket-upgrade.ts";
import { withPagesSecrets } from "./sts-secrets.ts";

type PagesSessionCheck = import("../types/pages.d.ts").PagesSessionCheck;

export const PROFILES_SCHEMA_TABLE = "profiles_schema";
export const PROFILES_SCHEMA_MIGRATIONS: readonly ObjectSchemaMigration[] = Object.freeze([
  Object.freeze({
    version: 1,
    name: "profiles_current",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS users_current (
        principal TEXT PRIMARY KEY NOT NULL,
        doc_id TEXT NOT NULL UNIQUE,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
      )`,
      `CREATE TABLE IF NOT EXISTS agents_current (
        agent_id TEXT PRIMARY KEY NOT NULL,
        doc_id TEXT NOT NULL UNIQUE,
        owner_principal TEXT,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        CHECK (owner_principal IS NOT NULL OR removed = 1)
      )`,
      `CREATE TABLE IF NOT EXISTS organizations_current (
        provider TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        doc_id TEXT NOT NULL UNIQUE,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        PRIMARY KEY (provider, organization_id)
      )`,
    ]),
  }),
  Object.freeze({
    version: 2,
    name: "profiles_bytes",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS profiles_bytes (
        key TEXT PRIMARY KEY NOT NULL,
        value BLOB NOT NULL
      )`,
    ]),
  }),
]);

export const PROFILE_SOCKET_PREFIX = "profiles/socket/";
const PROFILE_ATTACHMENT_VERSION = 1;
const MAX_SQL_PARAMS = 90;
const MAX_STORED_LIST = 2_048;
const MAX_GRANT_TOKENS_PER_REQUEST = 32;
const DELETE_BATCH_KEYS = 128;
const DOC_ID_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/;
const MANIFEST_KEY_PATTERN = /^sync\/([0-9a-f]{32}|[0-9a-f]{64})\/m2?$/;
const SENDER_ID_PATTERN = /^[A-Za-z0-9._-]{4,80}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const textEncoder = new TextEncoder();

export const profileSocketKey = (senderId: string): string => `${PROFILE_SOCKET_PREFIX}${senderId}`;

function toSqlBlob(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function fromSqlBlob(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  return undefined;
}

function prefixUpperBound(prefix: string): string | null {
  for (let i = prefix.length - 1; i >= 0; i--) {
    const code = prefix.charCodeAt(i);
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return null;
}

type StoredManifestRaw = {
  version?: number;
  seq: number;
  snapshot?: ObjectDescriptor | null;
  chunks?: ObjectDescriptor[];
};

/**
 * SQLite-backed `ByteStore` for `Profiles` DO. Storing Automerge document bytes
 * in `profiles_bytes` allows each manifest commit and its derived `*_current`
 * row upsert to execute inside one `transactionSync`, eliminating split-brain
 * between normative Automerge history and SQLite read tables.
 */
class ProfilesSqlByteStore implements ByteStore {
  #storage: DurableObjectStorage;
  #stagedCommits: Map<string, () => void> = new Map();

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  stageCommit(docId: string, onCommit: () => void): void {
    this.#stagedCommits.set(docId, onCommit);
  }

  clearStagedCommit(docId: string): void {
    this.#stagedCommits.delete(docId);
  }

  #loadSync(key: string): Uint8Array | undefined {
    const rows = this.#storage.sql
      .exec<{ value: SqlStorageValue }>("SELECT value FROM profiles_bytes WHERE key = ?", key)
      .toArray();
    return fromSqlBlob(rows[0]?.value);
  }

  #readObjectSync(docId: string, object: ObjectDescriptor): Uint8Array {
    const parts: Uint8Array[] = [];
    for (let part = 0; part < object.parts; part++) {
      const bytes = this.#loadSync(`sync/${docId}/o/${object.seq}/${part}`);
      if (!bytes) throw new Error(`Missing stored object ${docId}/${object.seq}`);
      parts.push(bytes);
    }
    return concat(parts);
  }

  /**
   * Synchronously reconstruct the current `ProfileSnapshot` from committed
   * `profiles_bytes` rows (safe to call inside an active `transactionSync`).
   */
  readProfileSnapshotSync(docId: string): ProfileSnapshot | null {
    const manifestBytes = this.#loadSync(`sync/${docId}/m2`) ?? this.#loadSync(`sync/${docId}/m`);
    if (!manifestBytes) return null;
    const manifest = cbor.decode(manifestBytes) as StoredManifestRaw;
    const parts: Uint8Array[] = [];
    if (manifest.snapshot) {
      parts.push(this.#readObjectSync(docId, manifest.snapshot));
    }
    if (manifest.version === 2) {
      const start = (manifest.snapshot?.seq ?? 0) + 1;
      for (let seq = start; seq <= manifest.seq; seq++) {
        const chunkBytes = this.#loadSync(`sync/${docId}/c/${seq}`);
        if (!chunkBytes) throw new Error(`Missing stored chunk descriptor ${docId}/${seq}`);
        const chunk = cbor.decode(chunkBytes) as ObjectDescriptor;
        if (chunk.seq !== seq) throw new Error(`Invalid stored chunk descriptor ${docId}/${seq}`);
        parts.push(this.#readObjectSync(docId, chunk));
      }
    } else if (Array.isArray(manifest.chunks)) {
      for (const chunk of manifest.chunks) {
        parts.push(this.#readObjectSync(docId, chunk));
      }
    }
    const loaded = A.load(concat(parts));
    try {
      return readProfileDoc(loaded);
    } finally {
      safeFree(loaded);
    }
  }

  load(key: string): Promise<Uint8Array | undefined> {
    return Promise.resolve(this.#loadSync(key));
  }

  saveMany(entries: ReadonlyArray<ByteStoreEntry>): Promise<void> {
    if (entries.length === 0) return Promise.resolve();
    this.#storage.transactionSync(() => {
      for (const [key, value] of entries) {
        this.#storage.sql.exec(
          `INSERT INTO profiles_bytes (key, value)
           VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          key,
          toSqlBlob(value),
        );
      }
      for (const [key] of entries) {
        const match = MANIFEST_KEY_PATTERN.exec(key);
        if (!match) continue;
        const onCommit = this.#stagedCommits.get(match[1]!);
        if (onCommit) onCommit();
      }
    });
    return Promise.resolve();
  }

  remove(key: string): Promise<void> {
    this.#storage.sql.exec("DELETE FROM profiles_bytes WHERE key = ?", key);
    return Promise.resolve();
  }

  list(prefix: string): Promise<string[]> {
    if (prefix.length === 0) {
      const rows = this.#storage.sql
        .exec<{ key: string }>("SELECT key FROM profiles_bytes ORDER BY key")
        .toArray();
      return Promise.resolve(rows.map((row) => row.key));
    }
    const upper = prefixUpperBound(prefix);
    const rows =
      upper !== null
        ? this.#storage.sql
            .exec<{ key: string }>(
              "SELECT key FROM profiles_bytes WHERE key >= ? AND key < ? ORDER BY key",
              prefix,
              upper,
            )
            .toArray()
        : this.#storage.sql
            .exec<{ key: string }>(
              "SELECT key FROM profiles_bytes WHERE key >= ? ORDER BY key",
              prefix,
            )
            .toArray();
    return Promise.resolve(rows.map((row) => row.key));
  }
}

function safeFree(doc: A.Doc<unknown> | null): void {
  if (!doc) return;
  try {
    A.free(doc);
  } catch {
    /* Already freed. */
  }
}

function closeDetachedSocket(ws: WorkerSocket, code: number, reason: string): void {
  try {
    ws.serializeAttachment?.(null);
  } catch {
    /* Socket already detached. */
  }
  try {
    ws.close(code, reason);
  } catch {
    /* Socket already closed. */
  }
}

type ProfileSocketAttachment = {
  v: 1;
  senderId: string;
  principal: string;
  started: number;
  reauthAt?: number;
  expiresAt?: number;
  sessionCheck?: PagesSessionCheck;
};

type StoredProfileSocket = {
  autoDocs: string[];
  grants: Record<string, number>;
  joined: string[];
};

type SocketEntry = {
  ws: WorkerSocket;
  conn: HostConnection;
  transport: WireTransport;
  controller: HibernatingTransportController | null;
  hibernated: boolean;
  senderId: string;
  principal: string;
  started: number;
  reauthAt?: number;
  expiresAt?: number;
  sessionCheck?: PagesSessionCheck;
  autoDocs: Set<string>;
  grants: Map<string, number>;
  joined: Set<string>;
  persistTail: Promise<void>;
};

type RefreshWaiter = {
  resolve: (result: RefreshAuthsuResult) => void;
  reject: (error: unknown) => void;
};

type SubjectRefreshSlot = {
  state: ProfileWriteState;
  currentWaiters: RefreshWaiter[];
  nextWaiters: RefreshWaiter[];
};

type PreparedInitEntry = {
  key: ProfileSubjectKey;
  snapshot: ProfileSnapshot;
};

export type ProfilesHostOptions = {
  fetcher?: typeof fetch;
  now?: () => number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidDocId(value: unknown): value is string {
  return typeof value === "string" && DOC_ID_PATTERN.test(value);
}

function parseSessionCheck(raw: unknown): PagesSessionCheck | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) return undefined;
  if (
    !Array.isArray(raw.entries) ||
    raw.entries.length < 1 ||
    raw.entries.length > SESSION_KEYRING_MAX_KEYS ||
    typeof raw.origin !== "string" ||
    raw.origin.length === 0
  ) {
    return undefined;
  }
  const entries: Array<{ kid: string; id: string }> = [];
  for (const item of raw.entries) {
    if (
      !isRecord(item) ||
      typeof item.kid !== "string" ||
      item.kid.length === 0 ||
      typeof item.id !== "string" ||
      item.id.length === 0
    ) {
      return undefined;
    }
    entries.push({ kid: item.kid, id: item.id });
  }
  return { entries, origin: raw.origin };
}

function encodeProfileAttachment(input: ProfileSocketAttachment): ProfileSocketAttachment | null {
  const payload: ProfileSocketAttachment = {
    v: PROFILE_ATTACHMENT_VERSION,
    senderId: input.senderId,
    principal: input.principal,
    started: input.started,
    ...(typeof input.reauthAt === "number" &&
      Number.isFinite(input.reauthAt) && { reauthAt: input.reauthAt }),
    ...(typeof input.expiresAt === "number" &&
      Number.isFinite(input.expiresAt) && { expiresAt: input.expiresAt }),
    ...(input.sessionCheck && { sessionCheck: input.sessionCheck }),
  };
  if (textEncoder.encode(JSON.stringify(payload)).byteLength > ATTACHMENT_MAX_BYTES) return null;
  return payload;
}

function parseProfileAttachment(raw: unknown): ProfileSocketAttachment | null {
  if (!isRecord(raw)) return null;
  if (raw.v !== PROFILE_ATTACHMENT_VERSION) return null;
  if (typeof raw.senderId !== "string" || !SENDER_ID_PATTERN.test(raw.senderId)) return null;
  if (!isNonEmptyString(raw.principal)) return null;
  const started =
    typeof raw.started === "number" && Number.isSafeInteger(raw.started) ? raw.started : Date.now();
  const reauthAt =
    typeof raw.reauthAt === "number" && Number.isFinite(raw.reauthAt) ? raw.reauthAt : undefined;
  const expiresAt =
    typeof raw.expiresAt === "number" && Number.isFinite(raw.expiresAt) ? raw.expiresAt : undefined;
  let sessionCheck: PagesSessionCheck | undefined;
  if (raw.sessionCheck !== undefined) {
    sessionCheck = parseSessionCheck(raw.sessionCheck);
    if (!sessionCheck) return null;
  }
  return {
    v: PROFILE_ATTACHMENT_VERSION,
    senderId: raw.senderId,
    principal: raw.principal,
    started,
    ...(reauthAt !== undefined && { reauthAt }),
    ...(expiresAt !== undefined && { expiresAt }),
    ...(sessionCheck && { sessionCheck }),
  };
}

function parseStoredSocket(raw: unknown): StoredProfileSocket | null {
  if (!isRecord(raw)) return null;
  if (
    !Array.isArray(raw.autoDocs) ||
    raw.autoDocs.length > MAX_STORED_LIST ||
    !raw.autoDocs.every(isValidDocId)
  ) {
    return null;
  }
  if (
    !Array.isArray(raw.joined) ||
    raw.joined.length > MAX_STORED_LIST ||
    !raw.joined.every(isValidDocId)
  ) {
    return null;
  }
  if (!isRecord(raw.grants)) return null;
  const grants: Record<string, number> = {};
  let grantCount = 0;
  for (const [docId, exp] of Object.entries(raw.grants)) {
    if (!isValidDocId(docId) || typeof exp !== "number" || !Number.isFinite(exp)) return null;
    grants[docId] = exp;
    grantCount++;
    if (grantCount > MAX_STORED_LIST) return null;
  }
  return {
    autoDocs: [...new Set(raw.autoDocs)],
    grants,
    joined: [...new Set(raw.joined)],
  };
}

function parseOrgRefs(raw: unknown): ProfilesOrgRef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "organizations must be an array", "invalid_arguments");
  }
  const seen = new Set<string>();
  const out: ProfilesOrgRef[] = [];
  for (const item of raw) {
    if (!isRecord(item) || !isIdentityProviderId(item.provider) || !isNonEmptyString(item.id)) {
      throw new HttpError(400, "Invalid organization reference", "invalid_arguments");
    }
    const key = organizationProfileMapKey(item.provider, item.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: item.provider, id: item.id });
  }
  return out;
}

function parseSenderId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !SENDER_ID_PATTERN.test(raw)) {
    throw new HttpError(400, "Invalid senderId", "invalid_arguments");
  }
  return raw;
}

function parseGrantTokens(single: unknown, list: unknown): string[] {
  const tokens: string[] = [];
  if (single !== undefined) {
    if (typeof single !== "string" || !single) {
      throw new HttpError(400, "grant must be a non-empty string", "invalid_arguments");
    }
    tokens.push(single);
  }
  if (list !== undefined) {
    if (!Array.isArray(list) || !list.every((t) => typeof t === "string" && t.length > 0)) {
      throw new HttpError(400, "grants must be an array of non-empty strings", "invalid_arguments");
    }
    tokens.push(...list);
  }
  if (tokens.length > MAX_GRANT_TOKENS_PER_REQUEST) {
    throw new HttpError(
      400,
      `At most ${MAX_GRANT_TOKENS_PER_REQUEST} grant tokens per request`,
      "invalid_arguments",
    );
  }
  return tokens;
}

function parseAuthsuSubject(body: unknown): AuthsuSyncSubject {
  if (!isRecord(body)) {
    throw new HttpError(400, "Subject body must be an object", "invalid_arguments");
  }
  const { kind, id } = body;
  if (
    (kind !== "user" && kind !== "agent" && kind !== "org") ||
    typeof id !== "string" ||
    !UUID_PATTERN.test(id)
  ) {
    throw new HttpError(400, "Invalid Authsu subject", "invalid_arguments");
  }
  return { kind, id };
}

const MAX_PICTURE_URL_LENGTH = 2048;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const BUILTIN_PICTURE_TOKEN = /^(?:sprite|monogram):[a-zA-Z0-9:_-]{1,256}$/u;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function validatePictureUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, "pictureUrl must be a string or null", "invalid_arguments");
  }
  if (value.length === 0) return null;
  if (value.length > MAX_PICTURE_URL_LENGTH || CONTROL_CHARS.test(value)) {
    throw new HttpError(400, "Invalid pictureUrl", "invalid_arguments");
  }
  if (BUILTIN_PICTURE_TOKEN.test(value)) return value;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new HttpError(400, "Invalid pictureUrl", "invalid_arguments");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "Invalid pictureUrl", "invalid_arguments");
  }
  const safeProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()));
  if (!safeProtocol) {
    throw new HttpError(400, "Invalid pictureUrl", "invalid_arguments");
  }
  return value;
}

function normalizeInitDisplayFields(entry: Record<string, unknown>): {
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

function prepareInitBatch(body: unknown): PreparedInitEntry[] {
  if (!isRecord(body)) {
    throw new HttpError(400, "Initialization batch must be an object", "invalid_arguments");
  }
  const batch = body as ProfileInitBatch & Record<string, unknown>;
  const prepared: PreparedInitEntry[] = [];

  if (batch.users !== undefined) {
    if (!Array.isArray(batch.users)) {
      throw new HttpError(400, "users must be an array", "invalid_arguments");
    }
    for (const raw of batch.users) {
      if (!isRecord(raw) || typeof raw.principal !== "string" || raw.principal.length === 0) {
        throw new HttpError(400, "Invalid user profile entry", "invalid_arguments");
      }
      const fields = normalizeInitDisplayFields(raw);
      if (fields.displayName === null && fields.pictureUrl === null) continue;
      prepared.push({
        key: { kind: "user", principal: raw.principal },
        snapshot: fields,
      });
    }
  }

  if (batch.agents !== undefined) {
    if (!Array.isArray(batch.agents)) {
      throw new HttpError(400, "agents must be an array", "invalid_arguments");
    }
    for (const raw of batch.agents) {
      if (!isRecord(raw) || !isAgentId(raw.agentId)) {
        throw new HttpError(400, "Invalid verified agent profile entry", "invalid_arguments");
      }
      const fields = normalizeInitDisplayFields(raw);
      const ownerPrincipal = raw.ownerPrincipal === undefined ? null : raw.ownerPrincipal;
      if (
        ownerPrincipal !== null &&
        (typeof ownerPrincipal !== "string" || ownerPrincipal.length === 0)
      ) {
        throw new HttpError(
          400,
          "Agent ownerPrincipal must be a non-empty string or null",
          "invalid_arguments",
        );
      }
      if (ownerPrincipal === null && !fields.removed) {
        throw new HttpError(
          400,
          "Agent profile requires ownerPrincipal unless removed is true",
          "invalid_arguments",
        );
      }
      if (fields.displayName === null && fields.pictureUrl === null) continue;
      prepared.push({
        key: { kind: "agent", agentId: raw.agentId },
        snapshot: { ...fields, ownerPrincipal },
      });
    }
  }

  if (batch.organizations !== undefined) {
    if (!Array.isArray(batch.organizations)) {
      throw new HttpError(400, "organizations must be an array", "invalid_arguments");
    }
    for (const raw of batch.organizations) {
      if (
        !isRecord(raw) ||
        !isIdentityProviderId(raw.provider) ||
        typeof raw.organizationId !== "string" ||
        raw.organizationId.length === 0
      ) {
        throw new HttpError(400, "Invalid organization profile entry", "invalid_arguments");
      }
      const fields = normalizeInitDisplayFields(raw);
      if (fields.displayName === null && fields.pictureUrl === null) continue;
      prepared.push({
        key: { kind: "org", provider: raw.provider, organizationId: raw.organizationId },
        snapshot: fields,
      });
    }
  }

  return prepared;
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Invalid JSON body", "invalid_arguments");
  }
}

function upgradeResponse(socket: WorkerSocket, senderId: string): Response {
  const init = {
    status: 101,
    webSocket: socket,
    headers: { [PROFILES_SENDER_HEADER]: senderId },
  } satisfies WorkerResponseInit;
  return new Response(null, init);
}

/**
 * Durable Object hosting normative Automerge profile documents, their
 * co-located SQLite current-value tables, and hibernating read-only browser
 * sync sockets.
 */
export class Profiles {
  readonly ctx: DurableObjectState;
  env: HostEnv;
  readonly shard: string;
  readonly host: SyncHost;
  readonly ready: Promise<void>;

  #bytes: ProfilesSqlByteStore;
  #fetcher: typeof fetch;
  #now: () => number;
  #hostActorPrefix: string | undefined;
  #hostActor: string | undefined;

  #docCommitTails: Map<string, Promise<void>> = new Map();
  #refreshSlots: Map<string, SubjectRefreshSlot> = new Map();

  #socketsByWs: Map<WorkerSocket, SocketEntry> = new Map();
  #socketsByConn: Map<HostConnection, SocketEntry> = new Map();
  #socketsBySender: Map<string, SocketEntry> = new Map();

  #rehydrated: boolean = false;
  #rehydrating: Promise<void> | null = null;
  #scheduledAlarmAt: number | null | undefined = undefined;

  constructor(ctx: DurableObjectState, env: HostEnv, options: ProfilesHostOptions = {}) {
    this.ctx = ctx;
    this.env = env;
    this.shard =
      typeof ctx?.id?.name === "string" && ctx.id.name.length > 0
        ? ctx.id.name
        : DEFAULT_PROFILE_SHARD;
    this.#fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? (() => Date.now());
    this.#bytes = new ProfilesSqlByteStore(ctx.storage);

    this.host = new SyncHost({
      bytes: this.#bytes,
      hostId: "profiles-host",
      now: () => this.#now(),
      policy: {
        denied: (conn, now) => {
          if (conn.expiresAt !== undefined && conn.expiresAt <= now) {
            return new Refusal("expired", "The connection's session has expired", {
              fatal: true,
              close: { code: 4401, reason: "credential_expired" },
            });
          }
          return null;
        },
        canRead: (conn, doc) => this.#canConnRead(conn, doc.id),
        canWrite: () => false,
        ephemeral: () => false,
        joined: (conn, doc) => this.#recordJoined(conn, doc),
      },
    });

    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      migrateObjectSchema(this.ctx.storage, {
        table: PROFILES_SCHEMA_TABLE,
        migrations: PROFILES_SCHEMA_MIGRATIONS,
      });
      const savedPrefix = await this.#bytes.load("host-actor-prefix");
      this.#hostActorPrefix = savedPrefix
        ? (cbor.decode(savedPrefix) as string)
        : Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("");
      if (!savedPrefix) {
        await this.#bytes.saveMany([["host-actor-prefix", cbor.encode(this.#hostActorPrefix)]]);
      }
      this.#hostActor = `${this.#hostActorPrefix}0000000000000000`;
      this.host.hostActorPrefix = this.#hostActorPrefix;
      await this.host.load();
    });
  }

  /** Inspect a subject's current refresh state machine phase (useful for tests). */
  writeState(docId: string): ProfileWriteState {
    return this.#refreshSlots.get(docId)?.state ?? "idle";
  }

  /** Close live transports and release in-memory Automerge handles. */
  async close(): Promise<void> {
    await this.host.close();
  }

  async fetch(request: Request): Promise<Response> {
    try {
      await this.ready;
      this.env = await withPagesSecrets(this.env);
      const url = new URL(request.url);
      if (url.pathname === PROFILES_READ_PATH && request.method === "POST") {
        return json(this.#handleRead(await readJsonBody(request)));
      }
      if (url.pathname === PROFILES_INITIALIZE_PATH && request.method === "POST") {
        return json(await this.#handleInitialize(await readJsonBody(request)));
      }
      if (url.pathname === PROFILES_REFRESH_AUTHSU_PATH && request.method === "POST") {
        return await this.#handleRefreshAuthsu(await readJsonBody(request));
      }
      if (url.pathname === PROFILES_GRANTS_PATH && request.method === "POST") {
        return json(await this.#handleGrants(await readJsonBody(request)));
      }
      if (url.pathname === PROFILES_SYNC_PATH && request.method === "GET") {
        return await this.#handleSync(request, url);
      }
      return json({ error: "Not found", code: "not_found" }, 404);
    } catch (error) {
      if (error instanceof HttpError) {
        return json(
          { error: error.message, ...(error.code && { code: error.code }) },
          error.status,
        );
      }
      logFailure(error, "profiles");
      return errorResponse(error, "profiles");
    }
  }

  async webSocketMessage(ws: WorkerSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ready;
    this.env = await withPagesSecrets(this.env);
    await this.#ensureRehydrated();
    const entry = this.#socketsByWs.get(ws);
    if (!entry || !entry.controller) {
      try {
        ws.close(4503, "temporarily_unavailable");
      } catch {
        /* Already closed. */
      }
      return;
    }
    if (ws.readyState !== 1) return;
    const frame = entry.controller.deliverMessage(message);
    if (frame?.t === "sync") {
      await this.host.settled(frame.doc);
    }
    await entry.persistTail;
    await this.#scheduleNextAlarm();
  }

  async webSocketClose(ws: WorkerSocket, code: number, reason: string): Promise<void> {
    await this.ready;
    const entry = this.#socketsByWs.get(ws);
    if (entry?.controller) {
      entry.controller.deliverClose(code, reason);
      await entry.persistTail;
      await this.#scheduleNextAlarm();
      return;
    }
    // Cold socket close before rehydration: delete stored socket state directly.
    let att: ProfileSocketAttachment | null = null;
    try {
      att = parseProfileAttachment(ws.deserializeAttachment?.());
    } catch {
      att = null;
    }
    try {
      ws.serializeAttachment?.(null);
    } catch {
      /* Already detached. */
    }
    if (att && !this.#socketsBySender.has(att.senderId)) {
      await this.ctx.storage.delete(profileSocketKey(att.senderId)).catch(() => {});
    }
    if (!this.#hasOpenSockets()) {
      this.#scheduledAlarmAt = undefined;
      await this.#scheduleNextAlarm();
    }
  }

  async webSocketError(ws: WorkerSocket): Promise<void> {
    await this.ready;
    const entry = this.#socketsByWs.get(ws);
    if (entry?.controller) {
      entry.controller.deliverError();
      await entry.persistTail;
      await this.#scheduleNextAlarm();
      return;
    }
    await this.webSocketClose(ws, 1006, "error");
  }

  async alarm(): Promise<void> {
    this.#scheduledAlarmAt = undefined;
    await this.ready;
    this.env = await withPagesSecrets(this.env);
    if (!this.#hasOpenSockets()) return;
    await this.#ensureRehydrated();

    const now = this.#now();
    const closedEntries: SocketEntry[] = [];

    // 1. Periodic 60 s OIDC session revalidation (deduplicated per session lookup).
    type CheckedSession = Awaited<ReturnType<typeof revalidateOidcSession>>;
    const oidcChecks = new Map<
      string,
      Promise<{ ok: true; result: CheckedSession } | { ok: false; error: unknown }>
    >();

    for (const entry of Array.from(this.#socketsByWs.values())) {
      if (
        entry.conn.closed ||
        !entry.sessionCheck ||
        entry.reauthAt === undefined ||
        entry.reauthAt > now
      ) {
        continue;
      }
      const first = entry.sessionCheck.entries[0]!;
      const key = `${first.kid}:${first.id}:${entry.sessionCheck.origin}`;
      if (!oidcChecks.has(key)) {
        oidcChecks.set(
          key,
          revalidateOidcSession(entry.sessionCheck, this.env, now).then(
            (result) => ({ ok: true as const, result }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
        );
      }
      const outcome = await oidcChecks.get(key)!;
      if (entry.conn.closed) continue;
      if (!outcome.ok) {
        entry.transport.close(admissionCloseCode(outcome.error), admissionCode(outcome.error));
        closedEntries.push(entry);
        continue;
      }
      const checked = outcome.result;
      if (checked.principal !== entry.principal) {
        entry.transport.close(4403, "permission_denied");
        closedEntries.push(entry);
        continue;
      }
      entry.expiresAt = checked.expiresAt;
      entry.conn.expiresAt = checked.expiresAt;
      entry.reauthAt = now + OIDC_REAUTH_MS;
      this.#persistAttachment(entry);
    }

    // 2. Fail-closed expiry enforcement for open sockets.
    const checkAt = this.#now();
    for (const entry of Array.from(this.#socketsByWs.values())) {
      if (entry.conn.closed) continue;
      if (entry.expiresAt !== undefined && entry.expiresAt <= checkAt) {
        entry.transport.close(4401, "credential_expired");
        closedEntries.push(entry);
      }
    }

    // 3. Prune expired capability grants, detach from expired docs, and unload idle docs.
    const maybeIdleDocs = new Set<string>();
    for (const entry of Array.from(this.#socketsByWs.values())) {
      if (entry.conn.closed) continue;
      if (this.#pruneExpiredGrants(entry, checkAt, maybeIdleDocs)) {
        await this.#persistSocketState(entry);
      }
    }
    for (const entry of closedEntries) {
      await entry.persistTail;
    }
    for (const docId of maybeIdleDocs) {
      await this.host.unload(docId);
    }

    // 4. Arm the next alarm or delete it when no deadlines remain.
    await this.#scheduleNextAlarm({ throwOnError: true });
  }

  // ---------------------------------------------------------------------------
  // SQLite reads & writes (co-located current-value projection)
  // ---------------------------------------------------------------------------

  #sqlExec<Row extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): Row[] {
    return this.ctx.storage.sql.exec<Row>(query, ...bindings).toArray();
  }

  #readCurrentRow(key: ProfileSubjectKey): ProfileSnapshot | null {
    switch (key.kind) {
      case "user": {
        const rows = this.#sqlExec<{
          display_name: string | null;
          picture_url: string | null;
          removed: number;
        }>(
          "SELECT display_name, picture_url, removed FROM users_current WHERE principal = ?",
          key.principal,
        );
        const row = rows[0];
        if (!row) return null;
        return {
          displayName: row.display_name,
          pictureUrl: row.picture_url,
          removed: row.removed === 1,
        };
      }
      case "agent": {
        const rows = this.#sqlExec<{
          owner_principal: string | null;
          display_name: string | null;
          picture_url: string | null;
          removed: number;
        }>(
          "SELECT owner_principal, display_name, picture_url, removed FROM agents_current WHERE agent_id = ?",
          key.agentId,
        );
        const row = rows[0];
        if (!row) return null;
        return {
          ownerPrincipal: row.owner_principal,
          displayName: row.display_name,
          pictureUrl: row.picture_url,
          removed: row.removed === 1,
        };
      }
      case "org": {
        const rows = this.#sqlExec<{
          display_name: string | null;
          picture_url: string | null;
          removed: number;
        }>(
          "SELECT display_name, picture_url, removed FROM organizations_current WHERE provider = ? AND organization_id = ?",
          key.provider,
          key.organizationId,
        );
        const row = rows[0];
        if (!row) return null;
        return {
          displayName: row.display_name,
          pictureUrl: row.picture_url,
          removed: row.removed === 1,
        };
      }
    }
  }

  #upsertCurrentRow(key: ProfileSubjectKey, docId: string, resolved: ProfileSnapshot): void {
    const removed = resolved.removed ? 1 : 0;
    switch (key.kind) {
      case "user":
        this.ctx.storage.sql.exec(
          `INSERT INTO users_current (principal, doc_id, display_name, picture_url, removed)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (principal) DO UPDATE SET
             doc_id = excluded.doc_id,
             display_name = excluded.display_name,
             picture_url = excluded.picture_url,
             removed = excluded.removed`,
          key.principal,
          docId,
          resolved.displayName,
          resolved.pictureUrl,
          removed,
        );
        return;
      case "agent":
        this.ctx.storage.sql.exec(
          `INSERT INTO agents_current (agent_id, doc_id, owner_principal, display_name, picture_url, removed)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (agent_id) DO UPDATE SET
             doc_id = excluded.doc_id,
             owner_principal = excluded.owner_principal,
             display_name = excluded.display_name,
             picture_url = excluded.picture_url,
             removed = excluded.removed`,
          key.agentId,
          docId,
          resolved.ownerPrincipal ?? null,
          resolved.displayName,
          resolved.pictureUrl,
          removed,
        );
        return;
      case "org":
        this.ctx.storage.sql.exec(
          `INSERT INTO organizations_current (provider, organization_id, doc_id, display_name, picture_url, removed)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (provider, organization_id) DO UPDATE SET
             doc_id = excluded.doc_id,
             display_name = excluded.display_name,
             picture_url = excluded.picture_url,
             removed = excluded.removed`,
          key.provider,
          key.organizationId,
          docId,
          resolved.displayName,
          resolved.pictureUrl,
          removed,
        );
        return;
    }
  }

  #handleRead(body: unknown): {
    users: Record<string, UserProfile>;
    agents: Record<string, VerifiedAgentProfile>;
    organizations: Record<string, OrganizationProfile>;
  } {
    if (!isRecord(body)) {
      throw new HttpError(400, "Read query must be an object", "invalid_arguments");
    }

    const users: Record<string, UserProfile> = {};
    if (body.principals !== undefined) {
      if (!Array.isArray(body.principals)) {
        throw new HttpError(400, "principals must be an array", "invalid_arguments");
      }
      const unique = [
        ...new Set(
          body.principals.filter((p): p is string => typeof p === "string" && p.length > 0),
        ),
      ];
      for (let i = 0; i < unique.length; i += MAX_SQL_PARAMS) {
        const chunk = unique.slice(i, i + MAX_SQL_PARAMS);
        const placeholders = chunk.map(() => "?").join(",");
        const rows = this.#sqlExec<{
          principal: string;
          display_name: string | null;
          picture_url: string | null;
          removed: number;
        }>(
          `SELECT principal, display_name, picture_url, removed FROM users_current WHERE principal IN (${placeholders})`,
          ...chunk,
        );
        for (const row of rows) {
          users[row.principal] = {
            principal: row.principal,
            displayName: row.display_name,
            pictureUrl: row.picture_url,
            removed: row.removed === 1,
          };
        }
      }
    }

    const agents: Record<string, VerifiedAgentProfile> = {};
    if (body.agentIds !== undefined) {
      if (!Array.isArray(body.agentIds)) {
        throw new HttpError(400, "agentIds must be an array", "invalid_arguments");
      }
      const unique = [...new Set(body.agentIds.filter((id): id is AgentId => isAgentId(id)))];
      for (let i = 0; i < unique.length; i += MAX_SQL_PARAMS) {
        const chunk = unique.slice(i, i + MAX_SQL_PARAMS);
        const placeholders = chunk.map(() => "?").join(",");
        const rows = this.#sqlExec<{
          agent_id: string;
          owner_principal: string | null;
          display_name: string | null;
          picture_url: string | null;
          removed: number;
        }>(
          `SELECT agent_id, owner_principal, display_name, picture_url, removed FROM agents_current WHERE agent_id IN (${placeholders})`,
          ...chunk,
        );
        for (const row of rows) {
          if (!isAgentId(row.agent_id)) continue;
          agents[row.agent_id] = {
            agentId: row.agent_id,
            ownerPrincipal: row.owner_principal,
            displayName: row.display_name,
            pictureUrl: row.picture_url,
            removed: row.removed === 1,
          };
        }
      }
    }

    const organizations: Record<string, OrganizationProfile> = {};
    if (body.organizations !== undefined) {
      if (!Array.isArray(body.organizations)) {
        throw new HttpError(400, "organizations must be an array", "invalid_arguments");
      }
      const chunkLimit = MAX_SQL_PARAMS - 1;
      for (const group of body.organizations) {
        if (
          !isRecord(group) ||
          !isIdentityProviderId(group.provider) ||
          !Array.isArray(group.ids)
        ) {
          throw new HttpError(400, "Invalid organization query group", "invalid_arguments");
        }
        const unique = [
          ...new Set(
            group.ids.filter((id): id is string => typeof id === "string" && id.length > 0),
          ),
        ];
        for (let i = 0; i < unique.length; i += chunkLimit) {
          const chunk = unique.slice(i, i + chunkLimit);
          const placeholders = chunk.map(() => "?").join(",");
          const rows = this.#sqlExec<{
            provider: string;
            organization_id: string;
            display_name: string | null;
            picture_url: string | null;
            removed: number;
          }>(
            `SELECT provider, organization_id, display_name, picture_url, removed
             FROM organizations_current
             WHERE provider = ? AND organization_id IN (${placeholders})`,
            group.provider,
            ...chunk,
          );
          for (const row of rows) {
            if (!isIdentityProviderId(row.provider)) continue;
            const key = organizationProfileMapKey(row.provider, row.organization_id);
            organizations[key] = {
              provider: row.provider,
              organizationId: row.organization_id,
              displayName: row.display_name,
              pictureUrl: row.picture_url,
              removed: row.removed === 1,
            };
          }
        }
      }
    }

    return { users, agents, organizations };
  }

  // ---------------------------------------------------------------------------
  // Normative Automerge commits + per-docId serialization & state machine
  // ---------------------------------------------------------------------------

  #enqueueDocCommit<T>(docId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#docCommitTails.get(docId) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(
      () => {},
      () => {},
    );
    this.#docCommitTails.set(docId, tail);
    void tail.finally(() => {
      if (this.#docCommitTails.get(docId) === tail) {
        this.#docCommitTails.delete(docId);
      }
    });
    return run;
  }

  async #writeAutomergeDoc(
    docId: string,
    uuid: string,
    kind: ProfileKind,
    resolved: ProfileSnapshot,
  ): Promise<void> {
    const actor = this.#hostActor;
    if (!actor) throw new Error("Profiles host actor is not initialized");
    const existing = await this.host.store.open(docId);
    if (!existing) {
      const genesis = profileGenesis(kind, uuid);
      let cloned: A.Doc<ProfileDoc> | null = null;
      let initial: A.Doc<ProfileDoc> | null = null;
      try {
        cloned = A.clone(genesis, { actor });
        initial = A.change(cloned, (draft) => applyProfileValues(draft, resolved));
        cloned = null;
        await this.host.seed(docId, "profile", initial as unknown as HostAutomergeDoc);
      } finally {
        safeFree(genesis);
        safeFree(cloned);
        safeFree(initial);
      }
    } else {
      this.host.register(docId, "profile");
      await this.host.mutate(
        docId,
        (draft) => applyProfileValues(draft as unknown as ProfileDoc, resolved),
        { actor },
      );
    }
  }

  #readOrRecoverCurrentRow(key: ProfileSubjectKey, docId: string): ProfileSnapshot | null {
    const existing = this.#readCurrentRow(key);
    if (existing !== null) return existing;
    // Rebuild a missing SQLite projection row from normative `profiles_bytes`.
    const storedSnapshot = this.#bytes.readProfileSnapshotSync(docId);
    if (storedSnapshot) {
      this.#upsertCurrentRow(key, docId, storedSnapshot);
      return storedSnapshot;
    }
    return null;
  }

  async #commitResolvedProfile(
    docId: string,
    uuid: string,
    key: ProfileSubjectKey,
    resolved: ProfileSnapshot,
  ): Promise<void> {
    // Project from the exact Automerge bytes committed inside `saveMany`'s
    // `transactionSync` so `profiles_bytes` and `*_current` succeed or roll
    // back together (including across `SyncHost` pending retries).
    this.#bytes.stageCommit(docId, () => {
      const committed = this.#bytes.readProfileSnapshotSync(docId);
      if (!committed) {
        throw new Error(`Committed profile document ${docId} is unreadable`);
      }
      this.#upsertCurrentRow(key, docId, committed);
    });
    try {
      await this.#writeAutomergeDoc(docId, uuid, key.kind, resolved);
    } finally {
      this.#bytes.clearStagedCommit(docId);
      await this.host.unload(docId).catch(() => {});
    }
  }

  /**
   * Direct in-process profile insert/update (for tests; never exposed over HTTP).
   * Commits to both the normative Automerge `ProfileDoc` and SQLite `*_current`
   * through the same per-subject commit queue as production writes.
   */
  async upsertProfile(
    key: ProfileSubjectKey,
    patch: ProfilePatch & { ownerPrincipal?: string | null } = {},
  ): Promise<UserProfile | VerifiedAgentProfile | OrganizationProfile> {
    await this.ready;
    const uuid = await profileDocUuid(key);
    const docId = uuid.replaceAll("-", "");
    const isAgent = key.kind === "agent";
    const resolved = await this.#enqueueDocCommit(docId, async () => {
      await this.#ensureRehydrated();
      const existing = this.#readOrRecoverCurrentRow(key, docId);
      const displayName =
        patch.displayName !== undefined
          ? typeof patch.displayName === "string" && patch.displayName.trim().length > 0
            ? patch.displayName.trim()
            : null
          : (existing?.displayName ?? null);
      const pictureUrl =
        patch.pictureUrl !== undefined
          ? validatePictureUrl(patch.pictureUrl)
          : (existing?.pictureUrl ?? null);
      const incoming: ProfileSnapshot = {
        displayName,
        pictureUrl,
        removed:
          patch.removed !== undefined ? Boolean(patch.removed) : (existing?.removed ?? false),
        ...(isAgent && {
          ownerPrincipal:
            patch.ownerPrincipal !== undefined
              ? patch.ownerPrincipal
              : (existing?.ownerPrincipal ?? null),
        }),
      };
      const next = resolveProfileUpdate(existing, incoming, isAgent);
      if (profileDisplayChanged(existing, incoming, isAgent)) {
        await this.#commitResolvedProfile(docId, uuid, key, next);
      }
      return next;
    });
    if (key.kind === "user") {
      return {
        principal: key.principal,
        displayName: resolved.displayName,
        pictureUrl: resolved.pictureUrl,
        removed: resolved.removed,
      };
    }
    if (key.kind === "agent") {
      return {
        agentId: key.agentId,
        ownerPrincipal: resolved.ownerPrincipal ?? null,
        displayName: resolved.displayName,
        pictureUrl: resolved.pictureUrl,
        removed: resolved.removed,
      };
    }
    return {
      provider: key.provider,
      organizationId: key.organizationId,
      displayName: resolved.displayName,
      pictureUrl: resolved.pictureUrl,
      removed: resolved.removed,
    };
  }

  async #handleInitialize(
    body: unknown,
  ): Promise<{ users: number; agents: number; organizations: number }> {
    const prepared = prepareInitBatch(body);
    if (prepared.length === 0) return { users: 0, agents: 0, organizations: 0 };

    const resolvedEntries = await Promise.all(
      prepared.map(async (entry) => {
        const uuid = await profileDocUuid(entry.key);
        const docId = uuid.replaceAll("-", "");
        return { ...entry, uuid, docId };
      }),
    );

    const counts = { users: 0, agents: 0, organizations: 0 };
    await Promise.all(
      resolvedEntries.map(async ({ key, snapshot, uuid, docId }) => {
        const inserted = await this.#enqueueDocCommit(docId, async () => {
          await this.#ensureRehydrated();
          if (this.#readOrRecoverCurrentRow(key, docId) !== null) return false;
          const resolved = resolveProfileUpdate(null, snapshot, key.kind === "agent");
          await this.#commitResolvedProfile(docId, uuid, key, resolved);
          return true;
        });
        if (!inserted) return;
        if (key.kind === "user") counts.users++;
        else if (key.kind === "agent") counts.agents++;
        else counts.organizations++;
      }),
    );

    return counts;
  }

  #authsuSubjectKey(subject: AuthsuSyncSubject): ProfileSubjectKey {
    const namespace = authsuPrincipalNamespace(this.env);
    switch (subject.kind) {
      case "user":
        return { kind: "user", principal: authsuPrincipal(namespace, subject.id) };
      case "agent":
        return { kind: "agent", agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, subject.id) };
      case "org":
        return { kind: "org", provider: IDENTITY_PROVIDER.AUTHSU, organizationId: subject.id };
    }
  }

  async #commitAuthsuProfile(
    docId: string,
    uuid: string,
    key: ProfileSubjectKey,
    profile: AuthsuSyncProfile | null,
  ): Promise<boolean> {
    if (profile !== null && profile.kind !== key.kind) {
      throw new AuthsuProtocolError("authsu profile kind mismatch");
    }
    const isAgent = key.kind === "agent";
    const incoming: ProfileSnapshot = {
      displayName: profile?.displayName ?? null,
      pictureUrl: profile?.pictureUrl ?? null,
      removed: profile === null || profile.removed,
      ...(isAgent && {
        ownerPrincipal:
          profile && profile.kind === "agent"
            ? authsuPrincipal(authsuPrincipalNamespace(this.env), profile.ownerId)
            : null,
      }),
    };
    const previous = this.#readOrRecoverCurrentRow(key, docId);
    if (!profileDisplayChanged(previous, incoming, isAgent)) return false;
    const resolved = resolveProfileUpdate(previous, incoming, isAgent);
    await this.#commitResolvedProfile(docId, uuid, key, resolved);
    return true;
  }

  async #runAuthsuRefresh(
    docId: string,
    uuid: string,
    key: ProfileSubjectKey,
    subject: AuthsuSyncSubject,
  ): Promise<RefreshAuthsuResult> {
    let slot = this.#refreshSlots.get(docId);
    if (!slot) {
      slot = { state: "idle", currentWaiters: [], nextWaiters: [] };
      this.#refreshSlots.set(docId, slot);
    }

    const wasIdle = slot.state === "idle";
    slot.state = profileWriteStep(slot.state, "hint");

    return new Promise<RefreshAuthsuResult>((resolve, reject) => {
      const waiter: RefreshWaiter = { resolve, reject };
      if (wasIdle) {
        slot.currentWaiters.push(waiter);
        void this.#driveRefreshLoop(slot, docId, uuid, key, subject);
      } else {
        slot.nextWaiters.push(waiter);
      }
    });
  }

  async #driveRefreshLoop(
    slot: SubjectRefreshSlot,
    docId: string,
    uuid: string,
    key: ProfileSubjectKey,
    subject: AuthsuSyncSubject,
  ): Promise<void> {
    const rejectAll = (error: unknown) => {
      slot.state = profileWriteStep(slot.state, "failed");
      const all = [...slot.currentWaiters.splice(0), ...slot.nextWaiters.splice(0)];
      if (this.#refreshSlots.get(docId) === slot) this.#refreshSlots.delete(docId);
      for (const waiter of all) waiter.reject(error);
    };

    while (slot.state === "fetching" || slot.state === "fetching-dirty") {
      let profile: AuthsuSyncProfile | null;
      try {
        profile = await readAuthsuSyncProfile(this.env, subject, this.#fetcher);
      } catch (error) {
        rejectAll(error);
        return;
      }

      slot.state = profileWriteStep(slot.state, "fetched");

      let changed: boolean;
      try {
        changed = await this.#enqueueDocCommit(docId, async () => {
          await this.#ensureRehydrated();
          return this.#commitAuthsuProfile(docId, uuid, key, profile);
        });
      } catch (error) {
        rejectAll(error);
        return;
      }

      const settled = slot.currentWaiters.splice(0);
      slot.state = profileWriteStep(slot.state, "committed");
      for (const waiter of settled) waiter.resolve({ changed, docId });

      if (slot.state === "fetching") {
        slot.currentWaiters.push(...slot.nextWaiters.splice(0));
      } else {
        if (this.#refreshSlots.get(docId) === slot) this.#refreshSlots.delete(docId);
        return;
      }
    }
  }

  async #handleRefreshAuthsu(body: unknown): Promise<Response> {
    const subject = parseAuthsuSubject(body);
    const key = this.#authsuSubjectKey(subject);
    const uuid = await profileDocUuid(key);
    const docId = uuid.replaceAll("-", "");

    try {
      const result = await this.#runAuthsuRefresh(docId, uuid, key, subject);
      return json(result);
    } catch (error) {
      if (error instanceof AuthsuUnavailable) {
        return json(
          {
            error: "Upstream identity provider is temporarily unavailable",
            code: "upstream_unavailable",
          },
          502,
        );
      }
      if (error instanceof AuthsuProtocolError) {
        return json(
          {
            error: "Upstream identity provider returned an invalid response",
            code: "upstream_protocol_error",
          },
          502,
        );
      }
      if (error instanceof AuthsuConfigError) {
        return json(
          { error: "Authsu profile sync is not configured", code: "server_misconfigured" },
          500,
        );
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Grants, WebSocket Sync & Hibernation
  // ---------------------------------------------------------------------------

  async #verifyGrants(
    tokens: readonly string[],
    principal: string,
    now: number,
  ): Promise<{ grants: Map<string, number>; granted: string[]; maxExp: number }> {
    const grants = new Map<string, number>();
    let maxExp = 0;
    for (const token of tokens) {
      const claims = await verifyProfileGrant(this.env, token, principal, now, this.shard);
      if (!claims) {
        throw new HttpError(403, "Invalid or expired profile read grant", "invalid_profile_grant");
      }
      if (claims.exp > maxExp) maxExp = claims.exp;
      for (const docId of claims.docs) {
        const prev = grants.get(docId) ?? 0;
        if (claims.exp > prev) grants.set(docId, claims.exp);
      }
    }
    return { grants, granted: [...grants.keys()], maxExp };
  }

  #pruneExpiredGrants(entry: SocketEntry, now: number, maybeIdleDocs: Set<string>): boolean {
    const expiredDocs: string[] = [];
    for (const [docId, exp] of entry.grants) {
      if (exp <= now) expiredDocs.push(docId);
    }
    if (expiredDocs.length === 0) return false;
    for (const docId of expiredDocs) {
      entry.grants.delete(docId);
      if (!entry.autoDocs.has(docId)) {
        this.host.leave(entry.conn, docId);
        entry.joined.delete(docId);
        maybeIdleDocs.add(docId);
      }
    }
    return true;
  }

  async #handleGrants(body: unknown) {
    if (!isRecord(body)) {
      throw new HttpError(400, "Grant request must be an object", "invalid_arguments");
    }
    const senderId = parseSenderId(body.senderId);
    if (!senderId) {
      throw new HttpError(400, "senderId is required", "invalid_arguments");
    }
    if (!isNonEmptyString(body.principal)) {
      throw new HttpError(400, "principal is required", "invalid_arguments");
    }
    const tokens = parseGrantTokens(body.grant, body.grants);
    if (tokens.length === 0) {
      throw new HttpError(400, "Provide grant or grants", "invalid_arguments");
    }

    await this.#ensureRehydrated();
    const entry = this.#socketsBySender.get(senderId);
    if (!entry || entry.conn.closed || entry.principal !== body.principal) {
      throw new HttpError(404, "Profile sync socket not found", "socket_not_found");
    }

    const now = this.#now();
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
      throw new HttpError(401, "Session has expired", "credential_expired");
    }

    const {
      grants: verified,
      granted,
      maxExp,
    } = await this.#verifyGrants(tokens, body.principal, now);

    if (entry.conn.closed || this.#socketsBySender.get(senderId) !== entry) {
      throw new HttpError(404, "Profile sync socket not found", "socket_not_found");
    }

    const mergeAt = this.#now();
    const maybeIdleDocs = new Set<string>();
    this.#pruneExpiredGrants(entry, mergeAt, maybeIdleDocs);

    // Enforce the stored grant ceiling before mutating so a socket never
    // persists more grants than `parseStoredSocket` can rehydrate.
    let newDocs = 0;
    for (const docId of verified.keys()) {
      if (!entry.grants.has(docId)) newDocs++;
    }
    if (entry.grants.size + newDocs > MAX_STORED_LIST) {
      throw new HttpError(
        429,
        "Too many active profile grants on this socket",
        "grant_limit_exceeded",
      );
    }

    for (const [docId, exp] of verified) {
      const existing = entry.grants.get(docId) ?? 0;
      if (exp > existing) entry.grants.set(docId, exp);
    }

    await this.#persistSocketState(entry);
    for (const docId of maybeIdleDocs) {
      await this.host.unload(docId);
    }
    await this.#scheduleNextAlarm();

    return { ok: true as const, granted, exp: maxExp };
  }

  #parseSyncIdentityHeader(request: Request, url: URL): ProfilesSyncIdentity {
    const rawHeader = request.headers.get(PROFILES_IDENTITY_HEADER);
    if (!rawHeader) {
      throw new HttpError(401, "Missing forwarded profile identity", "auth_required");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawHeader);
    } catch {
      throw new HttpError(400, "Invalid forwarded profile identity", "invalid_arguments");
    }
    if (!isRecord(parsed) || !isNonEmptyString(parsed.principal)) {
      throw new HttpError(400, "principal is required", "invalid_arguments");
    }
    const organizations = parseOrgRefs(parsed.organizations);
    const senderId = parseSenderId(parsed.senderId ?? url.searchParams.get("sender"));
    let expiresAt: number | undefined;
    if (parsed.expiresAt !== undefined && parsed.expiresAt !== null) {
      if (typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt)) {
        throw new HttpError(400, "Invalid expiresAt", "invalid_arguments");
      }
      expiresAt = parsed.expiresAt;
    }
    let sessionCheck: PagesSessionCheck | undefined;
    if (parsed.sessionCheck !== undefined && parsed.sessionCheck !== null) {
      sessionCheck = parseSessionCheck(parsed.sessionCheck);
      if (!sessionCheck) {
        throw new HttpError(400, "Invalid sessionCheck", "invalid_arguments");
      }
    }
    const grants = parseGrantTokens(undefined, parsed.grants);
    return {
      principal: parsed.principal,
      organizations,
      ...(senderId && { senderId }),
      ...(expiresAt !== undefined && { expiresAt }),
      ...(sessionCheck && { sessionCheck }),
      ...(grants.length > 0 && { grants }),
    };
  }

  async #handleSync(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      throw new HttpError(426, "WebSocket upgrade required");
    }
    const identity = this.#parseSyncIdentityHeader(request, url);
    const now = this.#now();
    if (identity.expiresAt !== undefined && identity.expiresAt <= now) {
      throw new HttpError(401, "Session has expired", "credential_expired");
    }

    await this.#ensureRehydrated();

    const [{ autoDocs }, { grants }] = await Promise.all([
      profileAutoDocs(identity.principal, identity.organizations ?? []),
      this.#verifyGrants(identity.grants ?? [], identity.principal, now),
    ]);

    if (autoDocs.length > MAX_STORED_LIST || grants.size > MAX_STORED_LIST) {
      throw new HttpError(400, "Too many initial profile subscriptions", "invalid_arguments");
    }

    // Reuse senderId only when free or owned by the same principal; never let
    // another principal collide with or displace an existing tab.
    let senderId = identity.senderId ?? `p-${crypto.randomUUID()}`;
    const existing = this.#socketsBySender.get(senderId);
    let replacing: SocketEntry | undefined;
    if (existing && !existing.conn.closed) {
      if (existing.principal === identity.principal) {
        replacing = existing;
      } else {
        senderId = `p-${crypto.randomUUID()}`;
      }
    }

    const pair = socketPair();
    const client = pair[0];
    const server = pair[1];
    const started = now;
    const reauthAt = identity.sessionCheck ? started + OIDC_REAUTH_MS : undefined;
    const attachment = this.#supportsHibernation()
      ? encodeProfileAttachment({
          v: PROFILE_ATTACHMENT_VERSION,
          senderId,
          principal: identity.principal,
          started,
          ...(reauthAt !== undefined && { reauthAt }),
          ...(identity.expiresAt !== undefined && { expiresAt: identity.expiresAt }),
          ...(identity.sessionCheck && { sessionCheck: identity.sessionCheck }),
        })
      : null;

    if (replacing) {
      replacing.transport.close(4409, "session_replaced");
    }

    const hibernated = attachment !== null;
    if (hibernated) {
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(attachment);
      this.#rehydrated = true;
    } else {
      // Resident fallback when the runtime lacks WebSocket hibernation or the
      // attachment exceeds Cloudflare's 2 KiB cap.
      server.accept();
    }

    const entry = this.#attachSocket({
      ws: server,
      hibernated,
      senderId,
      principal: identity.principal,
      started,
      reauthAt,
      expiresAt: identity.expiresAt,
      sessionCheck: identity.sessionCheck ?? undefined,
      autoDocs,
      grants,
      joined: [],
      rehydrated: false,
    });

    if (replacing) {
      await replacing.persistTail;
    }
    await this.#persistSocketState(entry);
    if (hibernated) {
      await this.#scheduleNextAlarm();
    }
    return upgradeResponse(client, senderId);
  }

  #supportsHibernation(): boolean {
    return (
      typeof this.ctx?.acceptWebSocket === "function" &&
      typeof this.ctx?.getWebSockets === "function" &&
      typeof this.ctx?.storage?.setAlarm === "function"
    );
  }

  #hasOpenSockets(): boolean {
    if (this.#socketsByWs.size > 0) return true;
    if (typeof this.ctx?.getWebSockets !== "function") return false;
    return this.ctx.getWebSockets().some((ws) => ws.readyState === 1);
  }

  #canEntryRead(entry: SocketEntry, docId: string, now: number = this.#now()): boolean {
    if (entry.conn.closed) return false;
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) return false;
    if (entry.autoDocs.has(docId)) return true;
    const exp = entry.grants.get(docId);
    return typeof exp === "number" && exp > now;
  }

  #canConnRead(conn: HostConnection, docId: string): boolean {
    const entry = this.#socketsByConn.get(conn);
    if (!entry) return false;
    return this.#canEntryRead(entry, docId);
  }

  #recordJoined(conn: HostConnection, doc: HostDocument): void {
    const entry = this.#socketsByConn.get(conn);
    if (!entry || entry.joined.has(doc.id)) return;
    entry.joined.add(doc.id);
    this.#queuePersistSocketState(entry);
  }

  #serializeSocketState(entry: SocketEntry): StoredProfileSocket {
    const now = this.#now();
    const grants: Record<string, number> = {};
    for (const [docId, exp] of entry.grants) {
      if (exp > now) grants[docId] = exp;
    }
    return {
      autoDocs: [...entry.autoDocs],
      grants,
      joined: [...entry.joined],
    };
  }

  #queuePersistSocketState(entry: SocketEntry): Promise<void> {
    const run = entry.persistTail
      .catch(() => {})
      .then(async () => {
        if (entry.conn.closed) return;
        await this.ctx.storage.put(
          profileSocketKey(entry.senderId),
          this.#serializeSocketState(entry),
        );
      });
    entry.persistTail = run.catch(() => {});
    if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(entry.persistTail);
    return run;
  }

  async #persistSocketState(entry: SocketEntry): Promise<void> {
    await this.#queuePersistSocketState(entry);
  }

  #persistAttachment(entry: SocketEntry): void {
    if (!entry.hibernated || entry.conn.closed) return;
    const attachment = encodeProfileAttachment({
      v: PROFILE_ATTACHMENT_VERSION,
      senderId: entry.senderId,
      principal: entry.principal,
      started: entry.started,
      ...(entry.reauthAt !== undefined && { reauthAt: entry.reauthAt }),
      ...(entry.expiresAt !== undefined && { expiresAt: entry.expiresAt }),
      ...(entry.sessionCheck && { sessionCheck: entry.sessionCheck }),
    });
    if (!attachment) {
      entry.transport.close(4503, "temporarily_unavailable");
      return;
    }
    try {
      entry.ws.serializeAttachment(attachment);
    } catch {
      /* Socket already closed or detached. */
    }
  }

  #attachSocket({
    ws,
    hibernated,
    senderId,
    principal,
    started,
    reauthAt,
    expiresAt,
    sessionCheck,
    autoDocs,
    grants,
    joined,
    rehydrated,
  }: {
    ws: WorkerSocket;
    hibernated: boolean;
    senderId: string;
    principal: string;
    started: number;
    reauthAt?: number;
    expiresAt?: number;
    sessionCheck?: PagesSessionCheck;
    autoDocs: Iterable<string>;
    grants: Map<string, number>;
    joined: Iterable<string>;
    rehydrated: boolean;
  }): SocketEntry {
    const controller = hibernated ? hibernatingSocketTransport(ws) : null;
    const transport = controller
      ? controller.transport
      : socketTransport(ws as unknown as WireSocket);

    // Lazily register authorized profile docs before SyncHost.#onFrame sees the
    // frame so uninitialized docs open cleanly as empty Automerge docs (A.init())
    // and later merge seamlessly with deterministic profileGenesis + updates.
    let entryRef: SocketEntry | null = null;
    transport.onMessage((frame) => {
      if (frame.t === "sync" && entryRef && this.#canEntryRead(entryRef, frame.doc)) {
        this.host.register(frame.doc, "profile");
      }
    });

    const conn = this.host.accept(transport, {
      principal,
      senderId,
      ...(expiresAt !== undefined && { expiresAt }),
      ephemeral: false,
    });

    const entry: SocketEntry = {
      ws,
      conn,
      transport,
      controller,
      hibernated,
      senderId,
      principal,
      started,
      reauthAt,
      expiresAt,
      sessionCheck,
      autoDocs: new Set(autoDocs),
      grants: new Map(grants),
      joined: new Set(joined),
      persistTail: Promise.resolve(),
    };
    entryRef = entry;

    this.#socketsByWs.set(ws, entry);
    this.#socketsByConn.set(conn, entry);
    this.#socketsBySender.set(senderId, entry);

    if (rehydrated && entry.joined.size > 0) {
      for (const docId of entry.joined) {
        if (this.#canEntryRead(entry, docId)) {
          this.host.register(docId, "profile");
        }
      }
      this.host.rejoin(conn, entry.joined);
    }

    transport.onClose(() => {
      this.#socketsByWs.delete(ws);
      this.#socketsByConn.delete(conn);
      if (this.#socketsBySender.get(senderId) === entry) {
        this.#socketsBySender.delete(senderId);
      }
      try {
        ws.serializeAttachment?.(null);
      } catch {
        /* Socket already detached. */
      }
      const docsToUnload = [...entry.joined];
      const cleanup = entry.persistTail
        .catch(() => {})
        .then(async () => {
          // Only delete stored state when no replacement socket owns this senderId.
          if (!this.#socketsBySender.has(senderId)) {
            await this.ctx.storage.delete(profileSocketKey(senderId)).catch(() => {});
          }
          for (const docId of docsToUnload) {
            await this.host.unload(docId).catch(() => {});
          }
        });
      entry.persistTail = cleanup;
      if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(cleanup);
    });

    return entry;
  }

  #ensureRehydrated(): Promise<void> {
    if (this.#rehydrated || typeof this.ctx?.getWebSockets !== "function") {
      return Promise.resolve();
    }
    if (this.#rehydrating) return this.#rehydrating;

    const run = (async () => {
      const sockets = this.ctx.getWebSockets();
      const now = this.#now();
      const activeSenders = new Set<string>();

      for (const ws of sockets) {
        if (ws.readyState !== 1) continue;
        const already = this.#socketsByWs.get(ws);
        if (already) {
          activeSenders.add(already.senderId);
          continue;
        }
        let rawAtt: unknown = null;
        try {
          rawAtt = ws.deserializeAttachment?.();
        } catch {
          rawAtt = null;
        }
        const att = parseProfileAttachment(rawAtt);
        if (!att) {
          closeDetachedSocket(ws, 4503, "temporarily_unavailable");
          continue;
        }
        if (att.expiresAt !== undefined && att.expiresAt <= now) {
          closeDetachedSocket(ws, 4401, "credential_expired");
          await this.ctx.storage.delete(profileSocketKey(att.senderId)).catch(() => {});
          continue;
        }

        const stored = parseStoredSocket(
          await this.ctx.storage.get(profileSocketKey(att.senderId)).catch(() => null),
        );
        if (ws.readyState !== 1) continue;
        if (!stored) {
          closeDetachedSocket(ws, 4503, "temporarily_unavailable");
          continue;
        }

        const autoDocs = new Set(stored.autoDocs);
        const grants = new Map<string, number>();
        let pruned = false;
        for (const [docId, exp] of Object.entries(stored.grants)) {
          if (exp > now) grants.set(docId, exp);
          else pruned = true;
        }
        const joined: string[] = [];
        for (const docId of stored.joined) {
          if (autoDocs.has(docId) || grants.has(docId)) joined.push(docId);
          else pruned = true;
        }

        const entry = this.#attachSocket({
          ws,
          hibernated: true,
          senderId: att.senderId,
          principal: att.principal,
          started: att.started,
          reauthAt: att.reauthAt,
          expiresAt: att.expiresAt,
          sessionCheck: att.sessionCheck,
          autoDocs,
          grants,
          joined,
          rehydrated: true,
        });
        activeSenders.add(att.senderId);
        if (pruned) {
          await this.#persistSocketState(entry);
        }
      }

      // Sweep orphaned `profiles/socket/*` records whose sockets closed without a callback.
      for (const senderId of this.#socketsBySender.keys()) activeSenders.add(senderId);
      const storedMap = await this.ctx.storage
        .list({ prefix: PROFILE_SOCKET_PREFIX })
        .catch(() => new Map<string, unknown>());
      const orphans = [...storedMap.keys()].filter(
        (key) => !activeSenders.has(key.slice(PROFILE_SOCKET_PREFIX.length)),
      );
      for (let i = 0; i < orphans.length; i += DELETE_BATCH_KEYS) {
        await this.ctx.storage.delete(orphans.slice(i, i + DELETE_BATCH_KEYS)).catch(() => {});
      }

      this.#rehydrated = true;
      await this.#scheduleNextAlarm();
    })();

    this.#rehydrating = run;
    const clear = () => {
      if (this.#rehydrating === run) this.#rehydrating = null;
    };
    void run.then(clear, clear);
    return run;
  }

  #nextAlarmDeadline(now: number): number | null {
    let earliest = Infinity;
    const consider = (at: number | undefined) => {
      if (typeof at === "number" && Number.isFinite(at) && at < earliest) earliest = at;
    };
    for (const entry of this.#socketsByWs.values()) {
      if (entry.conn.closed || !entry.hibernated) continue;
      if (entry.sessionCheck) consider(entry.reauthAt);
      consider(entry.expiresAt);
      for (const exp of entry.grants.values()) consider(exp);
    }
    if (!Number.isFinite(earliest)) return null;
    return Math.max(now, earliest);
  }

  async #scheduleNextAlarm({
    throwOnError = false,
  }: { throwOnError?: boolean } = {}): Promise<void> {
    if (!this.#supportsHibernation()) return;
    const target = this.#nextAlarmDeadline(this.#now());
    if (target === null) {
      if (this.#scheduledAlarmAt !== null) {
        this.#scheduledAlarmAt = null;
        try {
          await this.ctx.storage.deleteAlarm?.();
        } catch (error) {
          this.#scheduledAlarmAt = undefined;
          if (throwOnError) throw error;
        }
      }
      return;
    }
    if (target !== this.#scheduledAlarmAt) {
      this.#scheduledAlarmAt = target;
      try {
        await this.ctx.storage.setAlarm(target);
      } catch (error) {
        this.#scheduledAlarmAt = undefined;
        if (throwOnError) throw error;
      }
    }
  }
}
