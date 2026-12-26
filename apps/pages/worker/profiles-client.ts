/**
 * Typed client for the `Profiles` Durable Object (`env.PROFILES`).
 *
 * Wraps the DO's internal HTTP endpoints:
 * - `POST /internal/profiles/read` — batched SQLite reads for HTTP/MCP callers
 * - `POST /internal/profiles/initialize` — one-shot insert-if-absent seeding
 * - `POST /internal/profiles/upsert` — authoritative insert/update for providers without push feeds
 * - `POST /internal/profiles/refresh-authsu` — authoritative Authsu queue refresh
 * - `POST /internal/profiles/list-authsu` — bounded internal reconciliation inventory
 * - `GET  /internal/profiles/sync` — Hibernatable WebSocket upgrade (in-band JSON protocol)
 *
 * Reads return empty Maps and `initializeProfiles`/`upsertProfiles` return zero
 * counts when `env.PROFILES` is unbound so tests without a `Profiles` DO keep
 * working without special-casing. `refreshAuthsuSubject` and `openProfilesSync`
 * fail loudly when `env.PROFILES` is unbound.
 */
import type { IdentityProviderId } from "../identity-provider-id.ts";
import { isAgentId, type AgentId } from "../model/agent-id.ts";
import {
  orgProfileKey,
  userProfileKey,
  type OrganizationProfile as BaseOrganizationProfile,
  type UserProfile as BaseUserProfile,
  type VerifiedAgentProfile as BaseVerifiedAgentProfile,
} from "../model/profile-subject.ts";
import type { AuthsuSyncSubject } from "./authsu-sync-source.ts";
import { DEFAULT_PROFILE_SHARD } from "./profile-grants.ts";

type PagesDurableObjectNamespace = import("../types/pages.d.ts").PagesDurableObjectNamespace;
type PagesDurableObjectStub = import("../types/pages.d.ts").PagesDurableObjectStub;
type PagesSessionCheck = import("../types/pages.d.ts").PagesSessionCheck;

export type ProfilesEnv = {
  PROFILES?: PagesDurableObjectNamespace;
};

export const PROFILES_INTERNAL_ORIGIN = "https://profiles.internal";
export const PROFILES_READ_PATH = "/internal/profiles/read";
export const PROFILES_INITIALIZE_PATH = "/internal/profiles/initialize";
export const PROFILES_UPSERT_PATH = "/internal/profiles/upsert";
export const PROFILES_REFRESH_AUTHSU_PATH = "/internal/profiles/refresh-authsu";
export const PROFILES_LIST_AUTHSU_PATH = "/internal/profiles/list-authsu";
export const PROFILES_SYNC_PATH = "/internal/profiles/sync";
/** Bounds each JSON call to the Profiles object. Presentation reads use a shorter bound. */
export const PROFILES_CALL_TIMEOUT_MS = 20_000;
export const PROFILES_IDENTITY_HEADER = "x-pages-profiles-identity";

export type UserProfile = BaseUserProfile & {
  principal: string;
  version?: number;
};

export type VerifiedAgentProfile = BaseVerifiedAgentProfile & {
  agentId: AgentId;
  version?: number;
};

export type OrganizationProfile = BaseOrganizationProfile & {
  provider: IdentityProviderId;
  organizationId: string;
  version?: number;
};

export type OrganizationQuery =
  | { provider: IdentityProviderId; ids: readonly string[] }
  | readonly { provider: IdentityProviderId; id: string }[];

export type ProfileReadQuery = {
  principals?: readonly string[];
  agentIds?: readonly string[];
  organizations?: OrganizationQuery;
};

export type ProfileReadResult = {
  users: Map<string, UserProfile>;
  agents: Map<string, VerifiedAgentProfile>;
  organizations: Map<string, OrganizationProfile>;
};

export type UserProfileWriteInput = {
  principal: string;
  displayName?: string | null;
  pictureUrl?: string | null;
  removed?: boolean;
};

export type VerifiedAgentProfileWriteInput = {
  agentId: string;
  ownerPrincipal?: string | null;
  displayName?: string | null;
  pictureUrl?: string | null;
  removed?: boolean;
};

export type OrganizationProfileWriteInput = {
  provider: IdentityProviderId;
  organizationId: string;
  displayName?: string | null;
  pictureUrl?: string | null;
  removed?: boolean;
};

export type ProfileWriteBatch = {
  users?: readonly UserProfileWriteInput[];
  agents?: readonly VerifiedAgentProfileWriteInput[];
  organizations?: readonly OrganizationProfileWriteInput[];
};

export type ProfileWriteResult = {
  users: number;
  agents: number;
  organizations: number;
};

// Backwards-compatible type aliases for callers using initialize semantics.
export type UserProfileInitInput = UserProfileWriteInput;
export type VerifiedAgentProfileInitInput = VerifiedAgentProfileWriteInput;
export type OrganizationProfileInitInput = OrganizationProfileWriteInput;
export type ProfileInitBatch = ProfileWriteBatch;
export type ProfileInitResult = ProfileWriteResult;

export type RefreshAuthsuResult = {
  changed: boolean;
  removed: boolean;
  version?: number;
};

export type AuthsuExpectedIdentity = {
  issuer: string;
  namespace: string;
};

export type AuthsuProfileCursor = {
  kind: AuthsuSyncSubject["kind"];
  after: string | null;
};

export type AuthsuProfilePage = {
  subjects: AuthsuSyncSubject[];
  nextCursor: AuthsuProfileCursor | null;
};

export type ProfilesOrgRef = {
  provider: IdentityProviderId;
  id: string;
  /** Membership lease expiry in epoch ms; caps org profile subscription lifetime. */
  expiresAt?: number;
};

export type ProfilesSyncIdentity = {
  principal: string;
  organizations?: readonly ProfilesOrgRef[];
  sessionCheck?: PagesSessionCheck;
  expiresAt?: number;
};

export type ProfilesAutoKeys = {
  selfKey: string;
  orgKeys: Record<string, string>;
  autoKeys: string[];
};

type WireOrganizationGroup = {
  provider: IdentityProviderId;
  ids: string[];
};

type WireReadResponse = {
  users?: Record<string, UserProfile>;
  agents?: Record<string, VerifiedAgentProfile>;
  organizations?: Record<string, OrganizationProfile>;
};

/**
 * Single shard routing seam. Stage 1 routes all subjects to `"default"`; Stage 3
 * can map subjects to per-organization shards without changing callers.
 */
export function profileShardFor(_subjectKey?: string): string {
  return DEFAULT_PROFILE_SHARD;
}

/** Resolve the `Profiles` DO stub for `shard`, or `null` when `PROFILES` is unbound. */
export function profilesStub(
  env: ProfilesEnv | null | undefined,
  shard: string = DEFAULT_PROFILE_SHARD,
): PagesDurableObjectStub | null {
  const binding = env?.PROFILES;
  if (!binding) return null;
  if (typeof binding.getByName === "function") return binding.getByName(shard);
  if (typeof binding.get === "function" && typeof binding.idFromName === "function") {
    return binding.get(binding.idFromName(shard));
  }
  return null;
}

export function emptyProfileReadResult(): ProfileReadResult {
  return {
    users: new Map(),
    agents: new Map(),
    organizations: new Map(),
  };
}

function normalizeOrganizationQuery(query: OrganizationQuery | undefined): {
  singleProvider: IdentityProviderId | null;
  groups: WireOrganizationGroup[];
} {
  if (!query) return { singleProvider: null, groups: [] };
  if (!Array.isArray(query)) {
    const single = query as { provider: IdentityProviderId; ids: readonly string[] };
    const ids = [...new Set(single.ids.filter((id) => typeof id === "string" && id.length > 0))];
    return {
      singleProvider: single.provider,
      groups: ids.length > 0 ? [{ provider: single.provider, ids }] : [],
    };
  }
  const byProvider = new Map<IdentityProviderId, Set<string>>();
  for (const item of query) {
    if (!item || typeof item.id !== "string" || item.id.length === 0) continue;
    let set = byProvider.get(item.provider);
    if (!set) {
      set = new Set();
      byProvider.set(item.provider, set);
    }
    set.add(item.id);
  }
  const groups: WireOrganizationGroup[] = [];
  for (const [provider, ids] of byProvider) {
    if (ids.size > 0) groups.push({ provider, ids: [...ids] });
  }
  return { singleProvider: null, groups };
}

type PostProfilesOptions = {
  timeoutMs?: number;
  abortOnTimeout?: boolean;
};

function noop(): void {}

function postProfilesJson<T>(
  stub: PagesDurableObjectStub,
  path: string,
  body: unknown,
  options?: PostProfilesOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? PROFILES_CALL_TIMEOUT_MS;
  const controller = options?.abortOnTimeout ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(
        Object.assign(new Error(`Profiles DO ${path} timed out`), {
          status: 503,
          code: "profile_unavailable",
          retryable: true,
        }),
      );
    }, timeoutMs);
  });
  // For writes, the deadline stops the wait, not the call: a write may still
  // land after it. For read-only calls (`abortOnTimeout`), aborting releases
  // the subrequest promptly. Silence late rejections from the losing branch.
  const request = sendProfilesJson<T>(stub, path, body, controller?.signal);
  request.then(noop, noop);
  return Promise.race([request, deadline]).finally(() => clearTimeout(timer));
}

async function sendProfilesJson<T>(
  stub: PagesDurableObjectStub,
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await stub.fetch(
    new Request(`${PROFILES_INTERNAL_ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal && { signal }),
    }),
  );
  if (!response.ok) {
    let detail: { error?: string; code?: string; retryable?: boolean } | null = null;
    try {
      detail = (await response.json()) as { error?: string; code?: string; retryable?: boolean };
    } catch {
      /* Non-JSON error response; fall back to status text. */
    }
    const message = detail?.error || `Profiles DO ${path} failed (${response.status})`;
    const error = Object.assign(new Error(message), {
      status: response.status,
      code: detail?.code,
      retryable: detail?.retryable === true || response.status >= 500 || response.status === 429,
    });
    throw error;
  }
  return (await response.json()) as T;
}

function hasWriteEntries(batch: ProfileWriteBatch): boolean {
  return Boolean(
    (batch.users && batch.users.length > 0) ||
    (batch.agents && batch.agents.length > 0) ||
    (batch.organizations && batch.organizations.length > 0),
  );
}

/**
 * Batch-read user, verified agent, and organization profiles directly from the
 * `Profiles` Durable Object's SQLite tables.
 *
 * When `query.organizations` uses the single-provider form `{ provider, ids }`,
 * the returned `organizations` Map is keyed by `organizationId`. When it uses
 * the multi-provider array form, the Map is keyed by `${provider}\0${organizationId}`.
 */
export type ReadProfilesOptions = {
  timeoutMs?: number;
};

export async function readProfiles(
  env: ProfilesEnv | null | undefined,
  query: ProfileReadQuery,
  options?: ReadProfilesOptions,
): Promise<ProfileReadResult> {
  const stub = profilesStub(env, profileShardFor());
  if (!stub) return emptyProfileReadResult();

  const principals = [
    ...new Set((query.principals ?? []).filter((p) => typeof p === "string" && p.length > 0)),
  ];
  const agentIds = [
    ...new Set((query.agentIds ?? []).filter((id): id is AgentId => isAgentId(id))),
  ];
  const { singleProvider, groups } = normalizeOrganizationQuery(query.organizations);

  if (principals.length === 0 && agentIds.length === 0 && groups.length === 0)
    return emptyProfileReadResult();

  const payload = await postProfilesJson<WireReadResponse>(
    stub,
    PROFILES_READ_PATH,
    {
      ...(principals.length > 0 && { principals }),
      ...(agentIds.length > 0 && { agentIds }),
      ...(groups.length > 0 && { organizations: groups }),
    },
    { timeoutMs: options?.timeoutMs, abortOnTimeout: true },
  );

  const users = new Map<string, UserProfile>();
  for (const [principal, profile] of Object.entries(payload.users ?? {})) {
    users.set(principal, profile);
  }

  const agents = new Map<string, VerifiedAgentProfile>();
  for (const [agentId, profile] of Object.entries(payload.agents ?? {})) {
    agents.set(agentId, profile);
  }

  const organizations = new Map<string, OrganizationProfile>();
  for (const [wireKey, profile] of Object.entries(payload.organizations ?? {})) {
    const key = singleProvider ? profile.organizationId : wireKey;
    organizations.set(key, profile);
  }

  return { users, agents, organizations };
}

/** Convenience helper: read one user profile, or `null` if absent/unbound. */
export async function getUserProfile(
  env: ProfilesEnv | null | undefined,
  principal: string,
): Promise<UserProfile | null> {
  if (!principal) return null;
  const { users } = await readProfiles(env, { principals: [principal] });
  return users.get(principal) ?? null;
}

/** Convenience helper: read user profiles as an array. */
export async function getUserProfiles(
  env: ProfilesEnv | null | undefined,
  principals: readonly string[],
): Promise<UserProfile[]> {
  if (principals.length === 0) return [];
  const { users } = await readProfiles(env, { principals });
  return [...users.values()];
}

/** Convenience helper: read verified agent profiles as an array. */
export async function getVerifiedAgentProfiles(
  env: ProfilesEnv | null | undefined,
  agentIds: readonly string[],
): Promise<VerifiedAgentProfile[]> {
  if (agentIds.length === 0) return [];
  const { agents } = await readProfiles(env, { agentIds });
  return [...agents.values()];
}

/** Convenience helper: read organization profiles for one provider as an array. */
export async function getOrganizationProfiles(
  env: ProfilesEnv | null | undefined,
  provider: IdentityProviderId,
  ids: readonly string[],
): Promise<OrganizationProfile[]> {
  if (ids.length === 0) return [];
  const { organizations } = await readProfiles(env, {
    organizations: { provider, ids },
  });
  return [...organizations.values()];
}

/**
 * One-shot insert-if-absent batch initialization of observed user, verified
 * agent, and organization profiles. Never overwrites existing rows or tombstones.
 */
export async function initializeProfiles(
  env: ProfilesEnv | null | undefined,
  batch: ProfileInitBatch,
): Promise<ProfileInitResult> {
  const zero: ProfileInitResult = { users: 0, agents: 0, organizations: 0 };
  const stub = profilesStub(env, profileShardFor());
  if (!stub || !hasWriteEntries(batch)) return zero;
  return postProfilesJson<ProfileInitResult>(stub, PROFILES_INITIALIZE_PATH, batch);
}

/**
 * Authoritative insert-or-update batch for identity providers without an
 * out-of-band push feed (Kilo, Tailscale, generic OIDC).
 *
 * Updates non-removed rows when display fields change, incrementing `version`
 * and pushing live JSON updates to subscribed WebSockets.
 */
export async function upsertProfiles(
  env: ProfilesEnv | null | undefined,
  batch: ProfileWriteBatch,
): Promise<ProfileWriteResult> {
  const zero: ProfileWriteResult = { users: 0, agents: 0, organizations: 0 };
  const stub = profilesStub(env, profileShardFor());
  if (!stub || !hasWriteEntries(batch)) return zero;
  return postProfilesJson<ProfileWriteResult>(stub, PROFILES_UPSERT_PATH, batch);
}

function requireProfilesStub(
  env: ProfilesEnv | null | undefined,
  shard: string = profileShardFor(),
): PagesDurableObjectStub {
  const stub = profilesStub(env, shard);
  if (!stub) {
    throw Object.assign(new Error("Profiles Durable Object is not configured"), {
      status: 500,
      code: "server_misconfigured",
    });
  }
  return stub;
}

/**
 * Derive a reader's automatic profile subject keys (their own user profile
 * plus their current organizations). Pure and deterministic.
 */
export async function profileAutoKeys(
  principal: string,
  organizations: readonly ProfilesOrgRef[] = [],
): Promise<ProfilesAutoKeys> {
  const selfKey = await userProfileKey(principal);
  const orgKeys: Record<string, string> = {};
  const autoKeys = new Set<string>([selfKey]);
  for (const org of organizations) {
    const key = await orgProfileKey(org.provider, org.id);
    orgKeys[org.id] = key;
    autoKeys.add(key);
  }
  return { selfKey, orgKeys, autoKeys: [...autoKeys] };
}

/**
 * Trigger an authoritative Authsu profile refresh on the `Profiles` Durable
 * Object. Throws when `env.PROFILES` is unbound or the DO returns a non-2xx
 * response so the queue consumer retries.
 */
export async function refreshAuthsuSubject(
  env: ProfilesEnv | null | undefined,
  subject: AuthsuSyncSubject,
  expectedIdentity?: AuthsuExpectedIdentity,
): Promise<RefreshAuthsuResult> {
  const stub = requireProfilesStub(env, profileShardFor());
  return postProfilesJson<RefreshAuthsuResult>(stub, PROFILES_REFRESH_AUTHSU_PATH, {
    kind: subject.kind,
    id: subject.id,
    ...(expectedIdentity !== undefined && { expectedIdentity }),
  });
}

/**
 * Internal reconciliation inventory ordered by kind then stored ID. Empty pages
 * can still have a next cursor. This is a live keyset scan, not a snapshot.
 */
export async function listAuthsuProfileSubjects(
  env: ProfilesEnv | null | undefined,
  options: {
    cursor?: AuthsuProfileCursor | null;
    limit?: number;
    expectedIdentity?: AuthsuExpectedIdentity;
  } = {},
): Promise<AuthsuProfilePage> {
  const stub = requireProfilesStub(env, profileShardFor());
  return postProfilesJson<AuthsuProfilePage>(stub, PROFILES_LIST_AUTHSU_PATH, options);
}

/**
 * Forward an authenticated WebSocket upgrade to the `Profiles` Durable Object.
 * Builds a fresh internal request so untrusted client headers can never spoof
 * `x-pages-profiles-identity`.
 */
export async function openProfilesSync(
  env: ProfilesEnv | null | undefined,
  identity: ProfilesSyncIdentity,
  { request, shard = profileShardFor() }: { request?: Request; shard?: string } = {},
): Promise<Response> {
  const stub = requireProfilesStub(env, shard);
  const upgrade = request ? (request.headers.get("upgrade") ?? "") : "websocket";
  const headers = new Headers();
  if (upgrade) headers.set("upgrade", upgrade);
  headers.set(PROFILES_IDENTITY_HEADER, JSON.stringify(identity));
  return stub.fetch(
    new Request(`${PROFILES_INTERNAL_ORIGIN}${PROFILES_SYNC_PATH}`, {
      method: "GET",
      headers,
    }),
  );
}
