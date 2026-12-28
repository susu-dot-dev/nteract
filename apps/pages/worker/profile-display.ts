import { identityProvider } from "../identity-provider.ts";
import { actorPairKey, ACTOR_ID_LIMIT, type AgentId } from "../model/agent-id.ts";
import type { ProfileValues, UserProfile } from "../model/profile-subject.ts";
import { isMap } from "../model/view-record.ts";
import { agentProfileSlug } from "../shared/agent-avatars.ts";
import { HttpError, json, logFailure } from "./auth.ts";
import {
  emptyProfileReadResult,
  profilesStub,
  readProfiles,
  type ProfileReadQuery,
  type ProfileReadResult,
  type ProfilesEnv,
} from "./profiles-client.ts";

type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type { ProfilesEnv } from "./profiles-client.ts";
export type SubjectActorRef = { principal: string; actorId: string };
export type SubjectRegisteredAgentRef = { principal: string; agent: string };
export const PROFILE_READ_TIMEOUT_MS = 2_500;
export const SUBJECT_PROFILE_LIMIT = 50;
const SUBJECT_PRINCIPAL_LIMIT = 512;

export { actorPairKey };

/** Validate the request payload shared by `/api/pages/:id/profile-grants` and `/internal/subject-profiles`. */
export function parseSubjectProfileRequest(body: unknown): {
  principals: string[];
  actors: SubjectActorRef[];
  agents: SubjectRegisteredAgentRef[];
} {
  if (
    !isMap(body) ||
    !Array.isArray(body.principals) ||
    body.principals.length > SUBJECT_PROFILE_LIMIT ||
    !body.principals.every(
      (p: unknown) => typeof p === "string" && p.length > 0 && p.length <= SUBJECT_PRINCIPAL_LIMIT,
    ) ||
    !Array.isArray(body.actors) ||
    body.actors.length > SUBJECT_PROFILE_LIMIT ||
    !body.actors.every(
      (a: unknown) =>
        isMap(a) &&
        typeof a.principal === "string" &&
        a.principal.length > 0 &&
        a.principal.length <= SUBJECT_PRINCIPAL_LIMIT &&
        typeof a.actorId === "string" &&
        a.actorId.length > 0 &&
        a.actorId.length <= ACTOR_ID_LIMIT,
    ) ||
    (body.agents !== undefined &&
      (!Array.isArray(body.agents) ||
        body.agents.length > SUBJECT_PROFILE_LIMIT ||
        !body.agents.every(
          (a: unknown) =>
            isMap(a) &&
            typeof a.principal === "string" &&
            a.principal.length > 0 &&
            a.principal.length <= SUBJECT_PRINCIPAL_LIMIT &&
            typeof a.agent === "string" &&
            a.agent.length > 0 &&
            a.agent.length <= ACTOR_ID_LIMIT,
        )))
  ) {
    throw new HttpError(
      400,
      `Provide up to ${SUBJECT_PROFILE_LIMIT} principals and ${SUBJECT_PROFILE_LIMIT} actors`,
      "invalid_arguments",
    );
  }
  const agents: SubjectRegisteredAgentRef[] = [];
  if (Array.isArray(body.agents)) {
    for (const entry of body.agents as SubjectRegisteredAgentRef[]) {
      const slug = agentProfileSlug(entry.agent);
      if (slug) agents.push({ principal: entry.principal, agent: slug });
    }
  }
  return {
    principals: body.principals as string[],
    actors: body.actors as SubjectActorRef[],
    agents,
  };
}

function noop(): void {}

/** A presentation read must not indefinitely delay an otherwise usable request. */
export function withProfileRead<T>(work: Promise<T>): Promise<T> {
  // Silence a late rejection if the timeout branch settles the race first.
  work.then(noop, noop);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Profile read timed out")),
        PROFILE_READ_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function boundedReadProfiles(
  env: ProfilesEnv | null | undefined,
  query: ProfileReadQuery,
): Promise<ProfileReadResult> {
  return readProfiles(env, query, { timeoutMs: PROFILE_READ_TIMEOUT_MS });
}

function hasProfileReadTargets(query: ProfileReadQuery): boolean {
  if ((query.principals?.length ?? 0) > 0 || (query.agentIds?.length ?? 0) > 0) return true;
  if (!query.organizations) return false;
  return "ids" in query.organizations
    ? query.organizations.ids.length > 0
    : query.organizations.length > 0;
}

/**
 * Best-effort bounded batch profile read for presentation paths.
 * Returns empty Maps without arming a timer when `PROFILES` is unbound or the
 * query has no targets, and degrades to empty Maps on timeout or storage error.
 */
export async function tryReadProfiles(
  env: ProfilesEnv | null | undefined,
  query: ProfileReadQuery,
): Promise<ProfileReadResult> {
  if (!profilesStub(env) || !hasProfileReadTargets(query)) return emptyProfileReadResult();
  return boundedReadProfiles(env, query).catch((error) => {
    logFailure(error, "profiles");
    return emptyProfileReadResult();
  });
}

/** Best-effort bounded single-user profile read for presentation paths. */
export async function tryReadUserProfile(
  env: ProfilesEnv | null | undefined,
  principal: string,
): Promise<UserProfile | null> {
  if (!principal) return null;
  return (await tryReadProfiles(env, { principals: [principal] })).users.get(principal) ?? null;
}

/** Call only with identities already admitted by the owning host. */
export async function resolveProfileDisplays(
  env: ProfilesEnv | null | undefined,
  input: {
    principals: readonly string[];
    agentIds?: readonly AgentId[];
    actors?: readonly { principal: string; actorId: AgentId }[];
  },
): Promise<{
  users: Record<string, ProfileValues>;
  agents: Record<string, ProfileValues>;
  agentPairs?: Record<string, ProfileValues>;
}> {
  const directAgentIds = input.agentIds ?? [];
  const actorRefs = input.actors ?? [];
  const requestedAgentIds = [
    ...new Set([...directAgentIds, ...actorRefs.map((entry) => entry.actorId)]),
  ];
  if (!profilesStub(env) || (!input.principals.length && !requestedAgentIds.length)) {
    return actorRefs.length ? { users: {}, agents: {}, agentPairs: {} } : { users: {}, agents: {} };
  }
  const { users, agents } = await boundedReadProfiles(env, {
    principals: input.principals,
    agentIds: requestedAgentIds,
  });
  const display = ({ displayName, pictureUrl, removed }: ProfileValues): ProfileValues => ({
    displayName,
    pictureUrl,
    removed,
  });
  const verifiedAgents: Record<string, ProfileValues> = {};
  for (const agentId of directAgentIds) {
    const profile = agents.get(agentId);
    if (profile) verifiedAgents[agentId] = display(profile);
  }
  if (!actorRefs.length) {
    return {
      users: Object.fromEntries(Array.from(users, ([principal, p]) => [principal, display(p)])),
      agents: verifiedAgents,
    };
  }
  const agentPairs: Record<string, ProfileValues> = {};
  for (const { principal, actorId } of actorRefs) {
    const profile = agents.get(actorId);
    if (!profile || profile.ownerPrincipal !== principal) continue;
    const shown = display(profile);
    agentPairs[actorPairKey(principal, actorId)] = shown;
    verifiedAgents[actorId] = shown;
  }
  return {
    users: Object.fromEntries(Array.from(users, ([principal, p]) => [principal, display(p)])),
    agents: verifiedAgents,
    agentPairs,
  };
}

/**
 * Whether a member row may be shown with its live profile. A bare grant names
 * only a principal the owner typed, so it doesn't reveal who that is until the
 * row records a name or address the host learned for it.
 */
export function memberProfileDisclosed(member: unknown): boolean {
  if (!isMap(member)) return false;
  return [member.displayName, member.display_name, member.email].some(
    (value) => typeof value === "string" && value.trim().length > 0,
  );
}

/** Replace display snapshots only after a host has authorized a sharing or deletion-preview response. */
export async function enrichAccessProfiles(
  env: (PagesEnv & ProfilesEnv) | undefined,
  response: Response,
): Promise<Response> {
  if (!response.ok) return response;
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(text, response);
  }
  if (!isMap(body)) return new Response(text, response);
  const owner = isMap(body.owner) ? body.owner : null;
  const members = Array.isArray(body.members) ? body.members : null;
  const memberMap = !members && isMap(body.members) ? body.members : null;
  const collaborators = Array.isArray(body.collaborators) ? body.collaborators : null;
  const principals = [
    ...new Set([
      ...(typeof owner?.principal === "string" ? [owner.principal] : []),
      ...(members ?? []).flatMap((member) =>
        isMap(member) && memberProfileDisclosed(member) && typeof member.principal === "string"
          ? [member.principal]
          : [],
      ),
      ...Object.entries(memberMap ?? {}).flatMap(([principal, member]) =>
        isMap(member) && memberProfileDisclosed(member) ? [principal] : [],
      ),
      ...(collaborators ?? []).flatMap((member) =>
        isMap(member) && memberProfileDisclosed(member) && typeof member.principal === "string"
          ? [member.principal]
          : [],
      ),
    ]),
  ];
  const options = Array.isArray(body.organizationOptions) ? body.organizationOptions : [];
  const organization = isMap(body.organizationAccess) ? body.organizationAccess : null;
  const organizationAccess = isMap(body.organization_access) ? body.organization_access : null;
  const projectOrganizationAccess = isMap(body.projectOrganizationAccess)
    ? body.projectOrganizationAccess
    : null;
  const inheritedFrom = Array.isArray(body.inheritedFrom) ? body.inheritedFrom : null;
  const ids = [
    ...new Set([
      ...options.flatMap((option) =>
        isMap(option) && typeof option.id === "string" && option.id.length > 0 ? [option.id] : [],
      ),
      ...(typeof organization?.id === "string" && organization.id.length > 0
        ? [organization.id]
        : []),
      ...(typeof organizationAccess?.id === "string" && organizationAccess.id.length > 0
        ? [organizationAccess.id]
        : []),
      ...(typeof projectOrganizationAccess?.id === "string" &&
      projectOrganizationAccess.id.length > 0
        ? [projectOrganizationAccess.id]
        : []),
      ...(inheritedFrom ?? []).flatMap((source) =>
        isMap(source) &&
        isMap(source.organizationAccess) &&
        typeof source.organizationAccess.id === "string" &&
        source.organizationAccess.id.length > 0
          ? [source.organizationAccess.id]
          : [],
      ),
    ]),
  ];
  let userProfiles: ProfileReadResult["users"];
  let orgProfiles: ProfileReadResult["organizations"];
  const query: ProfileReadQuery = env
    ? {
        principals,
        organizations: { provider: identityProvider(env).id, ids },
      }
    : {};
  if (env && profilesStub(env) && hasProfileReadTargets(query)) {
    try {
      const result = await boundedReadProfiles(env, query);
      userProfiles = result.users;
      orgProfiles = result.organizations;
    } catch (error) {
      logFailure(error, "gateway");
      return json(
        {
          error: "Profile service temporarily unavailable",
          code: "profile_unavailable",
          retryable: true,
        },
        503,
      );
    }
  } else {
    const empty = emptyProfileReadResult();
    userProfiles = empty.users;
    orgProfiles = empty.organizations;
  }
  const person = (value: Record<string, unknown>, principal: string, disclose: boolean) => {
    const { displayName: _name, imageUrl: _image, pictureUrl: _picture, ...rest } = value;
    const profile = disclose ? userProfiles.get(principal) : undefined;
    return {
      ...rest,
      displayName: profile?.displayName?.trim() || null,
      ...(profile?.pictureUrl && { imageUrl: profile.pictureUrl }),
    };
  };
  const org = (value: Record<string, unknown>) => ({
    ...value,
    name:
      typeof value.id === "string"
        ? orgProfiles.get(value.id)?.displayName?.trim() || "Organization"
        : "Organization",
  });
  if (owner && typeof owner.principal === "string")
    body.owner = person(owner, owner.principal, true);
  if (members)
    body.members = members.map((member) =>
      isMap(member) && typeof member.principal === "string"
        ? person(member, member.principal, memberProfileDisclosed(member))
        : member,
    );
  if (memberMap)
    body.members = Object.fromEntries(
      Object.entries(memberMap).map(([principal, member]) => [
        principal,
        isMap(member) ? person(member, principal, memberProfileDisclosed(member)) : member,
      ]),
    );
  if (collaborators)
    body.collaborators = collaborators.map((member) => {
      if (!isMap(member) || typeof member.principal !== "string") return member;
      const { display_name: _name, ...rest } = member;
      const liveName = memberProfileDisclosed(member)
        ? userProfiles.get(member.principal)?.displayName?.trim()
        : undefined;
      return liveName ? { ...rest, display_name: liveName } : rest;
    });
  if (Array.isArray(body.organizationOptions))
    body.organizationOptions = options.map((option) => (isMap(option) ? org(option) : option));
  if (organization) body.organizationAccess = org(organization);
  if (organizationAccess) body.organization_access = org(organizationAccess);
  if (projectOrganizationAccess) body.projectOrganizationAccess = org(projectOrganizationAccess);
  if (inheritedFrom)
    body.inheritedFrom = inheritedFrom.map((source) =>
      isMap(source) && isMap(source.organizationAccess)
        ? { ...source, organizationAccess: org(source.organizationAccess) }
        : source,
    );
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(body), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
