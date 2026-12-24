/**
 * Typed internal RPC client for the `Profiles` Durable Object (`env.PROFILES`).
 *
 * Sharding seam: every caller routes through `profileShardFor()`, which
 * currently returns `DEFAULT_PROFILE_SHARD` ("default"). Splitting profiles
 * across multiple shards later only changes the routing function and grant
 * shard assignment.
 */
import { isIdentityProviderId, type IdentityProviderId } from "../identity-provider-id.ts";
import { isAgentId, type AgentId } from "../model/agent-id.ts";
import {
  orgProfileTreeId,
  userProfileTreeId,
  type OrganizationProfile,
  type ProfileInitBatch,
  type UserProfile,
  type VerifiedAgentProfile,
} from "../model/profile-doc.ts";
import type { AuthsuSyncSubject } from "./authsu-sync-source.ts";
import { DEFAULT_PROFILE_SHARD } from "./profile-grants.ts";

export { DEFAULT_PROFILE_SHARD } from "./profile-grants.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesDurableObjectNamespace = import("../types/pages.d.ts").PagesDurableObjectNamespace;
export type PagesDurableObjectStub = import("../types/pages.d.ts").PagesDurableObjectStub;
export type PagesSessionCheck = import("../types/pages.d.ts").PagesSessionCheck;
export type NamedDurableObjectNamespace = import("./project-access.ts").NamedDurableObjectNamespace;

export type ProfilesNamespace = NamedDurableObjectNamespace | PagesDurableObjectNamespace;
export type ProfilesEnv = PagesEnv & {
  PROFILES?: ProfilesNamespace;
};

export const PROFILES_READ_PATH = "/internal/profiles/read";
export const PROFILES_INITIALIZE_PATH = "/internal/profiles/initialize";
export const PROFILES_REFRESH_AUTHSU_PATH = "/internal/profiles/refresh-authsu";
export const PROFILES_SYNC_PATH = "/internal/profiles/sync";
export const PROFILES_GRANTS_PATH = "/internal/profiles/grants";

/** Internal header carrying forwarded browser identity onto `GET /internal/profiles/sync`. */
export const PROFILES_IDENTITY_HEADER = "x-pages-profiles-identity";
/** Internal header echoed on WebSocket upgrade responses with the socket's assigned `senderId`. */
export const PROFILES_SENDER_HEADER = "x-pages-profiles-sender";

const PROFILES_INTERNAL_ORIGIN = "https://profiles.internal";

/** Single-provider or multi-provider organization lookup query. */
export type OrganizationProfileQuery =
  | { provider: IdentityProviderId; ids: readonly string[] }
  | readonly { provider: IdentityProviderId; organizationId: string }[];

export type ProfileReadQuery = {
  principals?: readonly string[];
  agentIds?: readonly string[];
  organizations?: OrganizationProfileQuery;
};

export type ProfileReadResult = {
  users: Map<string, UserProfile>;
  agents: Map<string, VerifiedAgentProfile>;
  organizations: Map<string, OrganizationProfile>;
};

export type ProfileInitResult = {
  users: number;
  agents: number;
  organizations: number;
};

export type RefreshAuthsuResult = {
  changed: boolean;
  docId: string;
};

export type ProfilesOrgRef = {
  provider: IdentityProviderId;
  id: string;
};

export type ProfilesSyncIdentity = {
  principal: string;
  organizations?: readonly ProfilesOrgRef[];
  sessionCheck?: PagesSessionCheck | null;
  expiresAt?: number;
  senderId?: string;
  grants?: readonly string[];
};

export type ProfilesAutoDocs = {
  selfDocId: string;
  orgDocIds: Record<string, string>;
  autoDocs: string[];
};

export type ProfilesGrantsRequest = {
  senderId: string;
  principal: string;
  grant?: string;
  grants?: readonly string[];
};

export type ProfilesGrantsResponse = {
  ok: true;
  granted: string[];
  exp: number;
};

type WireReadResponse = {
  users?: Record<string, UserProfile>;
  agents?: Record<string, VerifiedAgentProfile>;
  organizations?: Record<string, OrganizationProfile>;
};

/** Composite map key for multi-provider organization profile lookups. */
export function organizationProfileMapKey(
  provider: IdentityProviderId,
  organizationId: string,
): string {
  return `${provider}\0${organizationId}`;
}

/** Shard selection seam for a profile document ID. */
export function profileShardFor(_docId?: string): string {
  return DEFAULT_PROFILE_SHARD;
}

/** Resolve the `Profiles` Durable Object stub for `shard`, or `null` when unbound. */
export function profilesStub(
  env: ProfilesEnv | null | undefined,
  shard: string = DEFAULT_PROFILE_SHARD,
): PagesDurableObjectStub | null {
  const namespace = env?.PROFILES;
  if (!namespace || typeof namespace !== "object") return null;
  if ("getByName" in namespace && typeof namespace.getByName === "function") {
    return namespace.getByName(shard);
  }
  if (
    "idFromName" in namespace &&
    typeof namespace.idFromName === "function" &&
    "get" in namespace &&
    typeof namespace.get === "function"
  ) {
    return namespace.get(namespace.idFromName(shard));
  }
  return null;
}

async function postProfilesJson<T>(
  stub: PagesDurableObjectStub,
  path: string,
  body: unknown,
): Promise<T> {
  const response = await stub.fetch(
    new Request(`${PROFILES_INTERNAL_ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  if (!response.ok) {
    let message = `Profiles request failed (${response.status})`;
    let code: string | undefined;
    try {
      const payload = (await response.json()) as { error?: unknown; code?: unknown };
      if (typeof payload?.error === "string" && payload.error) message = payload.error;
      if (typeof payload?.code === "string" && payload.code) code = payload.code;
    } catch {
      /* Ignore non-JSON error bodies. */
    }
    throw Object.assign(new Error(message), {
      status: response.status,
      ...(code && { code }),
    });
  }
  return (await response.json()) as T;
}

function normalizeOrganizationQuery(query: OrganizationProfileQuery | undefined): {
  singleProvider: boolean;
  groups: Array<{ provider: IdentityProviderId; ids: string[] }>;
} {
  if (!query) return { singleProvider: false, groups: [] };
  if (!Array.isArray(query)) {
    const single = query as { provider: IdentityProviderId; ids: readonly string[] };
    const ids = [...new Set(single.ids.filter((id) => typeof id === "string" && id.length > 0))];
    return {
      singleProvider: true,
      groups:
        ids.length > 0 && isIdentityProviderId(single.provider)
          ? [{ provider: single.provider, ids }]
          : [],
    };
  }
  const byProvider = new Map<IdentityProviderId, Set<string>>();
  for (const item of query) {
    if (!item || !isIdentityProviderId(item.provider) || !item.organizationId) continue;
    let set = byProvider.get(item.provider);
    if (!set) {
      set = new Set();
      byProvider.set(item.provider, set);
    }
    set.add(item.organizationId);
  }
  return {
    singleProvider: false,
    groups: [...byProvider.entries()].map(([provider, set]) => ({
      provider,
      ids: [...set],
    })),
  };
}

/**
 * Batch-read user, verified agent, and organization profiles from the `Profiles`
 * Durable Object's co-located SQLite tables without loading Automerge handles.
 *
 * When `query.organizations` uses the single-provider form `{ provider, ids }`,
 * the returned `organizations` Map is keyed by `organizationId`. When it uses
 * the multi-provider array form, the Map is keyed by `${provider}\0${organizationId}`.
 */
export async function readProfiles(
  env: ProfilesEnv | null | undefined,
  query: ProfileReadQuery,
): Promise<ProfileReadResult> {
  const empty = (): ProfileReadResult => ({
    users: new Map(),
    agents: new Map(),
    organizations: new Map(),
  });
  const stub = profilesStub(env, profileShardFor());
  if (!stub) return empty();

  const principals = [
    ...new Set((query.principals ?? []).filter((p) => typeof p === "string" && p.length > 0)),
  ];
  const agentIds = [
    ...new Set((query.agentIds ?? []).filter((id): id is AgentId => isAgentId(id))),
  ];
  const { singleProvider, groups } = normalizeOrganizationQuery(query.organizations);

  if (principals.length === 0 && agentIds.length === 0 && groups.length === 0) return empty();

  const payload = await postProfilesJson<WireReadResponse>(stub, PROFILES_READ_PATH, {
    ...(principals.length > 0 && { principals }),
    ...(agentIds.length > 0 && { agentIds }),
    ...(groups.length > 0 && { organizations: groups }),
  });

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

/** Alias for `readProfiles` for batch callers migrating from D1. */
export const readProfileBatch = readProfiles;

/** Convenience helper: read one user profile, or `null` if absent/unbound. */
export async function getUserProfile(
  env: ProfilesEnv | null | undefined,
  principal: string,
): Promise<UserProfile | null> {
  if (!principal) return null;
  const { users } = await readProfiles(env, { principals: [principal] });
  return users.get(principal) ?? null;
}

/** Convenience helper: read user profiles as an array (matching D1 store shape). */
export async function getUserProfiles(
  env: ProfilesEnv | null | undefined,
  principals: readonly string[],
): Promise<UserProfile[]> {
  if (principals.length === 0) return [];
  const { users } = await readProfiles(env, { principals });
  return [...users.values()];
}

/** Convenience helper: read verified agent profiles as an array (matching D1 store shape). */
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
  if (!stub) return zero;
  if (
    !(batch.users && batch.users.length > 0) &&
    !(batch.agents && batch.agents.length > 0) &&
    !(batch.organizations && batch.organizations.length > 0)
  ) {
    return zero;
  }
  return postProfilesJson<ProfileInitResult>(stub, PROFILES_INITIALIZE_PATH, batch);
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
 * Derive a reader's automatic profile document IDs (their own user profile
 * plus their current organizations). Pure and deterministic: callers do not
 * need to wake the `Profiles` Durable Object just to compute these IDs.
 */
export async function profileAutoDocs(
  principal: string,
  organizations: readonly ProfilesOrgRef[] = [],
): Promise<ProfilesAutoDocs> {
  const selfDocId = await userProfileTreeId(principal);
  const orgDocIds: Record<string, string> = {};
  const autoDocs = new Set<string>([selfDocId]);
  for (const org of organizations) {
    const docId = await orgProfileTreeId(org.provider, org.id);
    orgDocIds[org.id] = docId;
    autoDocs.add(docId);
  }
  return { selfDocId, orgDocIds, autoDocs: [...autoDocs] };
}

/**
 * Trigger an authoritative Authsu profile refresh on the `Profiles` Durable
 * Object. Throws when `env.PROFILES` is unbound or the DO returns a non-2xx
 * response so the queue consumer retries.
 */
export async function refreshAuthsuSubject(
  env: ProfilesEnv | null | undefined,
  subject: AuthsuSyncSubject,
): Promise<RefreshAuthsuResult> {
  const stub = requireProfilesStub(env, profileShardFor());
  return postProfilesJson<RefreshAuthsuResult>(stub, PROFILES_REFRESH_AUTHSU_PATH, {
    kind: subject.kind,
    id: subject.id,
  });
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

/** Apply one or more signed profile read grants to an active profile sync socket. */
export async function applyProfileGrants(
  env: ProfilesEnv | null | undefined,
  input: ProfilesGrantsRequest,
  shard: string = profileShardFor(),
): Promise<ProfilesGrantsResponse> {
  const stub = requireProfilesStub(env, shard);
  return postProfilesJson<ProfilesGrantsResponse>(stub, PROFILES_GRANTS_PATH, input);
}
