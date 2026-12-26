/**
 * Gateway routes for browser profile capability minting and WebSocket sync:
 *
 * - `POST /api/pages/:id/profile-grants`: Page-host subject admission + 15-minute HMAC read capability
 * - `POST /api/inbox/profile-grants`: Catalog inbox subject admission + 15-minute HMAC read capability
 * - `GET  /api/profiles/sync`: OIDC WebSocket upgrade to the `Profiles` Durable Object
 *   (subscriptions and signed read grants are sent in-band as JSON `subscribe` frames)
 *
 * Every route requires an active browser OIDC session (matching the same-origin
 * and CSRF defenses used by other browser API routes in `gateway.ts`).
 */
import { identityProvider } from "../identity-provider.ts";
import { normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
import { agentProfileKey, userProfileKey } from "../model/profile-subject.ts";
import { isMap } from "../model/view-record.ts";
import { agentPictureKey, agentProfileSlug } from "../shared/agent-avatars.ts";
import { lookupAgentAvatars } from "./agent-profiles-store.ts";
import {
  authenticate,
  extractOidcSessionCheck,
  HttpError,
  json,
  logFailure,
  readJson,
  requireSameOrigin,
  type AuthenticatedPagesIdentity,
  type PagesEnv,
} from "./auth.ts";
import { INBOX_SUBJECT_PROFILES_PATH } from "./catalog-lanes.ts";
import { forwarded } from "./gateway-forward.ts";
import {
  actorPairKey,
  parseSubjectProfileRequest,
  PROFILE_READ_TIMEOUT_MS,
} from "./profile-display.ts";
import { DEFAULT_PROFILE_SHARD, signProfileGrant, type ProfileGrantEnv } from "./profile-grants.ts";
import {
  openProfilesSync,
  profilesStub,
  readProfiles,
  type ProfilesEnv,
} from "./profiles-client.ts";
import { validPageId } from "./registration.ts";

type NamedDurableObjectNamespace = import("./project-access.ts").NamedDurableObjectNamespace;

export type ProfileRoutesEnv = PagesEnv &
  ProfilesEnv &
  ProfileGrantEnv & {
    PAGES: NamedDurableObjectNamespace;
    CATALOGS?: NamedDurableObjectNamespace;
    DB?: import("../types/pages.d.ts").PagesD1Database;
  };

const PAGE_PROFILE_GRANTS_ROUTE = /^\/api\/pages\/([^/]+)\/profile-grants$/;
export const INBOX_PROFILE_GRANTS_PATH = "/api/inbox/profile-grants";
export const INBOX_PROFILE_GRANT_SCOPE = "inbox";
const EXPECTED_PRINCIPAL_MAX_LENGTH = 512;

function profilesUnavailableResponse(): Response {
  return json(
    {
      error: "Profile service is temporarily unavailable",
      code: "profile_unavailable",
      retryable: true,
    },
    503,
  );
}

async function requireOidcSession(
  request: Request,
  env: ProfileRoutesEnv,
): Promise<AuthenticatedPagesIdentity> {
  const identity = await authenticate(request, env);
  if (identity.credentialKind !== "oidc") {
    throw new HttpError(403, "A signed-in browser session is required");
  }
  return identity;
}

function parseProfileShard(value: unknown): string {
  const shard = value === undefined ? DEFAULT_PROFILE_SHARD : value;
  if (shard !== DEFAULT_PROFILE_SHARD) {
    throw new HttpError(400, "Invalid shard", "invalid_arguments");
  }
  return shard;
}

/**
 * Shared capability-minting flow for Page-scoped (`POST /api/pages/:id/profile-grants`)
 * and Inbox-scoped (`POST /api/inbox/profile-grants`) profile grants.
 *
 * Verifies subject admission via the owning DO (`admit`), strictly verifies
 * agent ownership against `Profiles` DO (`!profile || profile.ownerPrincipal !== actor.principal`),
 * resolves unverified registered `agentAvatars`, derives opaque subject keys,
 * and signs a 15-minute `ppg1` read capability grant.
 */
async function mintSubjectProfileGrants({
  request,
  env,
  grantScopeId,
  allowUsersAlias = false,
  admit,
}: {
  request: Request;
  env: ProfileRoutesEnv;
  grantScopeId: string;
  allowUsersAlias?: boolean;
  admit: (
    identity: AuthenticatedPagesIdentity,
    internalRequest: {
      principals: string[];
      actors: Array<{ principal: string; actorId: string }>;
      agents?: Array<{ principal: string; agent: string }>;
    },
  ) => Promise<Response | null>;
}): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  const identity = await requireOidcSession(request, env);

  const body = await readJson(request);
  if (
    isMap(body) &&
    body.expectedPrincipal !== undefined &&
    (typeof body.expectedPrincipal !== "string" ||
      body.expectedPrincipal.trim().length === 0 ||
      body.expectedPrincipal.length > EXPECTED_PRINCIPAL_MAX_LENGTH)
  ) {
    throw new HttpError(400, "Invalid expectedPrincipal", "invalid_arguments");
  }
  if (
    isMap(body) &&
    body.expectedPrincipal !== undefined &&
    body.expectedPrincipal !== identity.principal
  ) {
    return json(
      { error: "Signed-in account does not match expectedPrincipal", code: "reader_changed" },
      409,
    );
  }
  const shard = parseProfileShard(isMap(body) ? body.shard : undefined);
  if (allowUsersAlias && isMap(body) && body.principals !== undefined && body.users !== undefined) {
    throw new HttpError(400, "Provide either principals or users, not both", "invalid_arguments");
  }
  const rawPrincipals = isMap(body)
    ? allowUsersAlias
      ? (body.principals ?? body.users ?? [])
      : (body.principals ?? [])
    : undefined;
  const parsed = parseSubjectProfileRequest(
    isMap(body)
      ? {
          principals: rawPrincipals,
          actors: body.actors ?? [],
          ...(body.agents !== undefined && { agents: body.agents }),
        }
      : body,
  );
  const internalRequest = {
    principals: parsed.principals,
    actors: parsed.actors,
    ...(parsed.agents.length > 0 && { agents: parsed.agents }),
  };

  if (!profilesStub(env, shard)) return profilesUnavailableResponse();

  let admitted: Response | null;
  try {
    admitted = await admit(identity, internalRequest);
  } catch (error) {
    logFailure(error, "gateway");
    return profilesUnavailableResponse();
  }
  if (!admitted) return profilesUnavailableResponse();
  if (!admitted.ok) {
    if (admitted.status === 401 || admitted.status === 403 || admitted.status === 404) {
      return admitted;
    }
    return profilesUnavailableResponse();
  }

  let result: unknown;
  try {
    result = await admitted.json();
  } catch {
    return profilesUnavailableResponse();
  }
  if (
    !isMap(result) ||
    !Array.isArray(result.principals) ||
    !Array.isArray(result.actors) ||
    !result.principals.every((p: unknown): p is string => typeof p === "string") ||
    !result.actors.every(
      (a: unknown): a is { principal: string; actorId: string } =>
        isMap(a) && typeof a.principal === "string" && typeof a.actorId === "string",
    ) ||
    (result.agents !== undefined &&
      (!Array.isArray(result.agents) ||
        !result.agents.every(
          (a: unknown): a is { principal: string; agent: string } =>
            isMap(a) && typeof a.principal === "string" && typeof a.agent === "string",
        )))
  ) {
    return profilesUnavailableResponse();
  }

  const requestedUsers = [...new Set(parsed.principals)].sort();
  const requestedActors = new Map<string, { principal: string; actorId: string }>();
  for (const a of parsed.actors) {
    const normalized = normalizeReadAgentId(a.actorId) ?? a.actorId;
    requestedActors.set(`${a.principal}\0${normalized}`, {
      principal: a.principal,
      actorId: normalized,
    });
  }
  const actors = [...requestedActors.values()].sort(
    (a, b) =>
      (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
      (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0),
  );

  const requestedAgents = new Map<string, { principal: string; agent: string }>();
  for (const a of parsed.agents) {
    const slug = agentProfileSlug(a.agent);
    const key = slug ? agentPictureKey(a.principal, slug) : null;
    if (slug && key) requestedAgents.set(key, { principal: a.principal, agent: slug });
  }
  const sortedRequestedAgents = [...requestedAgents.values()].sort(
    (a, b) =>
      (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
      (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0),
  );
  const admittedAgentKeys = new Set<string>();
  for (const a of result.agents ?? []) {
    const slug = agentProfileSlug(a.agent);
    const key = slug ? agentPictureKey(a.principal, slug) : null;
    if (key) admittedAgentKeys.add(key);
  }
  const admittedAgents: Array<{ principal: string; agent: string }> = [];
  const notAdmittedAgents: Array<{ principal: string; agent: string }> = [];
  for (const a of sortedRequestedAgents) {
    const key = agentPictureKey(a.principal, a.agent);
    if (key && admittedAgentKeys.has(key)) admittedAgents.push(a);
    else notAdmittedAgents.push(a);
  }
  const agentAvatars =
    admittedAgents.length > 0
      ? Object.fromEntries(await lookupAgentAvatars(env.DB, admittedAgents))
      : {};

  const admittedUsers = new Set(result.principals);
  const admittedPairs = new Set<string>();
  for (const a of result.actors) {
    const normalized = normalizeReadAgentId(a.actorId);
    if (normalized) admittedPairs.add(actorPairKey(a.principal, normalized));
  }

  const users = requestedUsers.filter((p) => admittedUsers.has(p));
  let admittedActors: Array<{ principal: string; actorId: AgentId }> = [];
  const notAdmittedActors: Array<{ principal: string; actorId: string }> = [];
  for (const a of actors) {
    const actorId = normalizeReadAgentId(a.actorId);
    if (actorId && admittedPairs.has(actorPairKey(a.principal, actorId))) {
      admittedActors.push({ principal: a.principal, actorId });
    } else {
      notAdmittedActors.push(a);
    }
  }

  // Verify agent ownership against Profiles DO before minting read grants.
  if (admittedActors.length > 0 && profilesStub(env, shard)) {
    let agentProfiles: Awaited<ReturnType<typeof readProfiles>>["agents"];
    try {
      const read = await readProfiles(
        env,
        {
          agentIds: [...new Set(admittedActors.map((a) => a.actorId))],
        },
        { timeoutMs: PROFILE_READ_TIMEOUT_MS },
      );
      agentProfiles = read.agents;
    } catch (error) {
      logFailure(error, "gateway");
      return profilesUnavailableResponse();
    }
    const verifiedActors: Array<{ principal: string; actorId: AgentId }> = [];
    for (const actor of admittedActors) {
      const profile = agentProfiles.get(actor.actorId);
      if (!profile || profile.ownerPrincipal !== actor.principal) {
        notAdmittedActors.push(actor);
        continue;
      }
      verifiedActors.push(actor);
    }
    admittedActors = verifiedActors;
  }

  const userKeys = await Promise.all(
    users.map(async (principal) => [principal, await userProfileKey(principal)] as const),
  );
  const actorKeys = await Promise.all(
    admittedActors.map(
      async ({ principal, actorId }) =>
        [actorPairKey(principal, actorId), await agentProfileKey(actorId)] as const,
    ),
  );

  const keys = {
    users: Object.fromEntries(userKeys),
    agentPairs: Object.fromEntries(actorKeys),
  };
  const grantKeys = [
    ...new Set([...userKeys.map(([, key]) => key), ...actorKeys.map(([, key]) => key)]),
  ];

  let grant: string | null = null;
  let exp: number | null = null;
  let expiresInMs: number | null = null;
  if (grantKeys.length > 0) {
    try {
      const now = Date.now();
      const signed = await signProfileGrant(
        env,
        { reader: identity.principal, pageId: grantScopeId, shard, docs: grantKeys },
        now,
      );
      grant = signed.token;
      exp = signed.exp;
      expiresInMs = signed.exp - now;
    } catch (error) {
      logFailure(error, "gateway");
      return profilesUnavailableResponse();
    }
  }

  return json({
    shard,
    grant,
    exp,
    // A browser clock can be wrong, so the client times the grant by this.
    expiresInMs,
    keys,
    readerPrincipal: identity.principal,
    admittedActors,
    ...(sortedRequestedAgents.length > 0 && {
      admittedAgents,
      agentAvatars,
    }),
    notAdmitted: {
      principals: requestedUsers.filter((p) => !admittedUsers.has(p)),
      actors: notAdmittedActors,
      ...(sortedRequestedAgents.length > 0 && { agents: notAdmittedAgents }),
    },
  });
}

/**
 * `POST /api/pages/:id/profile-grants`
 */
async function handlePageProfileGrants(
  request: Request,
  env: ProfileRoutesEnv,
  pageId: string,
): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  if (!validPageId(pageId)) throw new HttpError(400, "Invalid page id", "invalid_page_id");
  return mintSubjectProfileGrants({
    request,
    env,
    grantScopeId: pageId,
    admit: (_identity, internalRequest) =>
      env.PAGES.getByName(pageId).fetch(
        forwarded(request, "/internal/subject-profiles", internalRequest),
      ),
  });
}

/**
 * `POST /api/inbox/profile-grants`
 */
async function handleInboxProfileGrants(
  request: Request,
  env: ProfileRoutesEnv,
): Promise<Response> {
  return mintSubjectProfileGrants({
    request,
    env,
    grantScopeId: INBOX_PROFILE_GRANT_SCOPE,
    allowUsersAlias: true,
    admit: async (identity, internalRequest) => {
      if (!env.CATALOGS) return null;
      return env.CATALOGS.getByName(identity.principal).fetch(
        forwarded(request, INBOX_SUBJECT_PROFILES_PATH, internalRequest),
      );
    },
  });
}

/**
 * `GET /api/profiles/sync`
 *
 * Authenticates the browser OIDC session, verifies same-origin WebSocket
 * upgrade headers, and forwards the upgrade to the `Profiles` DO.
 */
async function handleProfilesSync(
  request: Request,
  env: ProfileRoutesEnv,
  url: URL,
): Promise<Response> {
  if (request.method !== "GET") throw new HttpError(405, "Use GET");
  requireSameOrigin(request, env);
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    throw new HttpError(426, "WebSocket upgrade required");
  }
  const identity = await requireOidcSession(request, env);

  const shard = parseProfileShard(url.searchParams.get("shard") ?? undefined);
  if (!profilesStub(env, shard)) return profilesUnavailableResponse();

  const sessionCheck = await extractOidcSessionCheck(request, env);
  const provider = identityProvider(env).id;
  const now = Date.now();
  const organizations = (identity.organizations ?? [])
    .filter(
      (org) =>
        typeof org?.id === "string" &&
        org.id.length > 0 &&
        !(
          typeof org.expiresAt === "number" &&
          Number.isFinite(org.expiresAt) &&
          org.expiresAt <= now
        ),
    )
    .map((org) => ({
      provider,
      id: org.id,
      ...(typeof org.expiresAt === "number" &&
        Number.isFinite(org.expiresAt) && { expiresAt: org.expiresAt }),
    }));

  try {
    const response = await openProfilesSync(
      env,
      {
        principal: identity.principal,
        ...(organizations.length > 0 && { organizations }),
        ...(sessionCheck && { sessionCheck }),
        ...(identity.expiresAt !== undefined && { expiresAt: identity.expiresAt }),
      },
      { request, shard },
    );
    if (response.status >= 500) {
      await response.body?.cancel();
      return profilesUnavailableResponse();
    }
    return response;
  } catch (error) {
    logFailure(error, "gateway");
    return profilesUnavailableResponse();
  }
}

/** Dispatch `/api/pages/:id/profile-grants`, `/api/inbox/profile-grants`, and `/api/profiles/sync`. */
export async function handleProfileRoutes(
  request: Request,
  env: ProfileRoutesEnv,
  url: URL,
): Promise<Response | null> {
  const pageMatch = PAGE_PROFILE_GRANTS_ROUTE.exec(url.pathname);
  if (pageMatch) {
    const pageId = decodeURIComponent(pageMatch[1]!);
    return handlePageProfileGrants(request, env, pageId);
  }
  if (url.pathname === INBOX_PROFILE_GRANTS_PATH) return handleInboxProfileGrants(request, env);
  if (url.pathname === "/api/profiles/sync") return handleProfilesSync(request, env, url);
  return null;
}
