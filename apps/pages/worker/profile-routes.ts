/**
 * Gateway HTTP and WebSocket routes for per-subject Automerge profile sync:
 * - `POST /api/pages/:id/profile-grants`: Page-host admission -> signed HMAC read grant
 * - `GET /api/profiles/sync`: OIDC WebSocket upgrade to the `Profiles` Durable Object
 * - `POST /api/profiles/grants`: attach signed read grants to an active profile sync socket
 */
import { identityProvider } from "../identity-provider.ts";
import { normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
import { agentProfileTreeId, userProfileTreeId } from "../model/profile-doc.ts";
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
import { forwarded } from "./gateway-forward.ts";
import { actorPairKey, parseSubjectProfileRequest, withProfileRead } from "./profile-display.ts";
import { DEFAULT_PROFILE_SHARD, signProfileGrant, type ProfileGrantEnv } from "./profile-grants.ts";
import {
  applyProfileGrants,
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
    DB?: import("../types/pages.d.ts").PagesD1Database;
  };

const PAGE_PROFILE_GRANTS_ROUTE = /^\/api\/pages\/([^/]+)\/profile-grants$/;
const PROFILE_SENDER_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const PROFILE_GRANTS_MAX_TOKENS = 32;
const EXPECTED_PRINCIPAL_MAX_LENGTH = 512;

const ALLOWED_GRANT_ERROR_CODES = new Set([
  "invalid_arguments",
  "credential_expired",
  "invalid_profile_grant",
  "socket_not_found",
  "grant_limit_exceeded",
]);

function profilesUnavailableResponse(): Response {
  return json(
    {
      error: "Profile service is temporarily unavailable",
      code: "profiles_unavailable",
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

function parseProfileSenderId(value: unknown, field: "sender" | "senderId"): string {
  if (typeof value !== "string" || !PROFILE_SENDER_ID_PATTERN.test(value)) {
    throw new HttpError(400, `Invalid ${field}`, "invalid_arguments");
  }
  return value;
}

function parseGrantList(body: Record<string, unknown>): string[] {
  const grants: string[] = [];
  if (body.grant !== undefined) {
    if (typeof body.grant !== "string" || body.grant.length === 0) {
      throw new HttpError(400, "grant must be a non-empty string", "invalid_arguments");
    }
    grants.push(body.grant);
  }
  if (body.grants !== undefined) {
    if (
      !Array.isArray(body.grants) ||
      !body.grants.every((token): token is string => typeof token === "string" && token.length > 0)
    ) {
      throw new HttpError(400, "grants must be an array of non-empty strings", "invalid_arguments");
    }
    grants.push(...body.grants);
  }
  if (grants.length < 1 || grants.length > PROFILE_GRANTS_MAX_TOKENS) {
    throw new HttpError(
      400,
      `Provide 1 to ${PROFILE_GRANTS_MAX_TOKENS} grant tokens`,
      "invalid_arguments",
    );
  }
  return grants;
}

async function handlePageProfileGrants(
  request: Request,
  env: ProfileRoutesEnv,
  pageId: string,
): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  const identity = await requireOidcSession(request, env);
  if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");

  const body = await readJson(request);
  if (isMap(body) && Object.hasOwn(body, "expectedPrincipal")) {
    if (
      typeof body.expectedPrincipal !== "string" ||
      !body.expectedPrincipal.trim() ||
      body.expectedPrincipal.length > EXPECTED_PRINCIPAL_MAX_LENGTH
    ) {
      throw new HttpError(400, "Invalid expectedPrincipal", "invalid_arguments");
    }
    if (body.expectedPrincipal !== identity.principal) {
      return json(
        { error: "Browser session principal does not match", code: "reader_changed" },
        409,
      );
    }
  }

  const parsed = parseSubjectProfileRequest(
    isMap(body)
      ? {
          ...body,
          principals: body.principals === undefined ? [] : body.principals,
          actors: body.actors === undefined ? [] : body.actors,
        }
      : body,
  );
  const internalRequest = {
    principals: parsed.principals,
    actors: parsed.actors,
    ...(parsed.agents.length > 0 && { agents: parsed.agents }),
  };

  if (!profilesStub(env, DEFAULT_PROFILE_SHARD)) return profilesUnavailableResponse();

  let admitted: Response;
  try {
    admitted = await env.PAGES.getByName(pageId).fetch(
      forwarded(request, "/internal/subject-profiles", internalRequest),
    );
  } catch (error) {
    logFailure(error, "gateway");
    return profilesUnavailableResponse();
  }
  if (admitted.status >= 500) {
    await admitted.body?.cancel();
    return profilesUnavailableResponse();
  }
  if (!admitted.ok) return admitted;

  let result: unknown;
  try {
    result = await admitted.json();
  } catch (error) {
    logFailure(error, "gateway");
    return profilesUnavailableResponse();
  }
  if (
    !isMap(result) ||
    !Array.isArray(result.principals) ||
    !result.principals.every((p: unknown): p is string => typeof p === "string") ||
    !Array.isArray(result.actors) ||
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
    const actorId = normalizeReadAgentId(a.actorId) ?? a.actorId;
    requestedActors.set(JSON.stringify([a.principal, actorId]), {
      principal: a.principal,
      actorId,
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
    const actorId = normalizeReadAgentId(a.actorId);
    if (actorId) admittedPairs.add(actorPairKey(a.principal, actorId));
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

  // Verify agent ownership against Profiles DO before minting read grants so a
  // mismatched (principal, actorId) pair never receives a grant for another
  // principal's agent profile doc.
  if (admittedActors.length > 0 && profilesStub(env)) {
    let agentProfiles: Awaited<ReturnType<typeof readProfiles>>["agents"];
    try {
      const read = await withProfileRead(
        readProfiles(env, {
          agentIds: [...new Set(admittedActors.map((a) => a.actorId))],
        }),
      );
      agentProfiles = read.agents;
    } catch (error) {
      logFailure(error, "gateway");
      return profilesUnavailableResponse();
    }
    const verifiedActors: Array<{ principal: string; actorId: AgentId }> = [];
    for (const actor of admittedActors) {
      const profile = agentProfiles.get(actor.actorId);
      if (profile && profile.ownerPrincipal !== actor.principal) {
        notAdmittedActors.push(actor);
        continue;
      }
      verifiedActors.push(actor);
    }
    admittedActors = verifiedActors;
  }

  const userDocIds = await Promise.all(
    users.map(async (principal) => [principal, await userProfileTreeId(principal)] as const),
  );
  const agentDocIds = await Promise.all(
    admittedActors.map(
      async ({ principal, actorId }) =>
        [`${principal}\0${actorId}`, await agentProfileTreeId(actorId)] as const,
    ),
  );
  const docs = {
    users: Object.fromEntries(userDocIds),
    agents: Object.fromEntries(agentDocIds),
  };
  const uniqueDocIds = [
    ...new Set([...userDocIds.map(([, docId]) => docId), ...agentDocIds.map(([, docId]) => docId)]),
  ];

  let grant: string | null = null;
  let exp: number | null = null;
  if (uniqueDocIds.length > 0) {
    try {
      const signed = await signProfileGrant(env, {
        reader: identity.principal,
        pageId,
        shard: DEFAULT_PROFILE_SHARD,
        docs: uniqueDocIds,
      });
      grant = signed.token;
      exp = signed.exp;
    } catch (error) {
      logFailure(error, "gateway");
      return profilesUnavailableResponse();
    }
  }

  return json({
    shard: DEFAULT_PROFILE_SHARD,
    grant,
    exp,
    docs,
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

  const rawSender = url.searchParams.get("sender");
  const senderId =
    rawSender === null ? crypto.randomUUID() : parseProfileSenderId(rawSender, "sender");
  const shard = parseProfileShard(url.searchParams.get("shard") ?? undefined);
  if (!profilesStub(env, shard)) return profilesUnavailableResponse();

  const sessionCheck = await extractOidcSessionCheck(request, env);
  const provider = identityProvider(env).id;
  const organizations = (identity.organizations ?? [])
    .filter((org) => typeof org?.id === "string" && org.id.length > 0)
    .map((org) => ({ provider, id: org.id }));

  try {
    const response = await openProfilesSync(
      env,
      {
        principal: identity.principal,
        senderId,
        organizations,
        sessionCheck,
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

async function handleProfilesGrants(request: Request, env: ProfileRoutesEnv): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  const identity = await requireOidcSession(request, env);

  const body = await readJson(request);
  if (!isMap(body)) throw new HttpError(400, "Invalid grant payload", "invalid_arguments");
  const senderId = parseProfileSenderId(body.senderId, "senderId");
  const shard = parseProfileShard(body.shard);
  const grants = parseGrantList(body);

  if (!profilesStub(env, shard)) return profilesUnavailableResponse();

  try {
    const applied = await applyProfileGrants(
      env,
      { principal: identity.principal, senderId, grants },
      shard,
    );
    return json(applied);
  } catch (error) {
    const err = error as { status?: unknown; code?: unknown; message?: unknown } | null;
    if (typeof err?.status === "number" && err.status >= 400 && err.status < 500) {
      const code =
        typeof err.code === "string" && ALLOWED_GRANT_ERROR_CODES.has(err.code)
          ? err.code
          : undefined;
      return json(
        {
          error: typeof err.message === "string" && err.message ? err.message : "Request rejected",
          ...(code && { code }),
        },
        err.status,
      );
    }
    logFailure(error, "gateway");
    return profilesUnavailableResponse();
  }
}

/** Dispatch `/api/pages/:id/profile-grants`, `/api/profiles/sync`, and `/api/profiles/grants`. */
export async function handleProfileRoutes(
  request: Request,
  env: ProfileRoutesEnv,
  url: URL,
): Promise<Response | null> {
  const pageGrants = PAGE_PROFILE_GRANTS_ROUTE.exec(url.pathname);
  if (pageGrants) return handlePageProfileGrants(request, env, pageGrants[1]!);
  if (url.pathname === "/api/profiles/sync") return handleProfilesSync(request, env, url);
  if (url.pathname === "/api/profiles/grants") return handleProfilesGrants(request, env);
  return null;
}
