import { isMap } from "../model/view-record.ts";
import { HttpError } from "./auth.ts";
import { memberRow, projectObject, type OrganizationAccessRecord } from "./authz.ts";
import { forwarded } from "./gateway-forward.ts";
import { projectPolicyUnavailable } from "./policy.ts";
import {
  invitationMatches,
  type SharingIdentity,
  type StoredInvite,
  type StoredMemberGrant,
} from "./sharing.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesDurableObjectStub = import("../types/pages.d.ts").PagesDurableObjectStub;
export type AuthzObject = import("./authz.ts").AuthzObject;
export type AclRecord = import("./authz.ts").AclRecord;
export type PageMetadataRecord = import("./authz.ts").PageMetadataRecord;
export type ProjectRecord = import("./authz.ts").ProjectRecord;
export type NamedDurableObjectNamespace = { getByName(name: string): PagesDurableObjectStub };
export type ProjectAccessEnv = PagesEnv & {
  CATALOGS?: NamedDurableObjectNamespace;
  PROJECTS?: NamedDurableObjectNamespace;
};
export type ProjectAccessSnapshot = ReturnType<typeof projectObject> & {
  location: string;
  content?: boolean;
  scan?: string;
  organizationAccess?: OrganizationAccessRecord | null;
  members: Record<string, unknown> | undefined;
  invites?: Record<string, StoredInvite> | undefined;
  valid_until: number;
};
export type InheritedAccessSnapshot = {
  project: ProjectAccessSnapshot | null;
  scan?: string;
};
export type ProjectAccessFence = {
  owner: string;
  id: string | null;
  location: string;
  revision: number;
};
export type ProjectAccessState = {
  name: "available" | "unavailable";
  snapshot: ProjectAccessSnapshot | null;
  fence: ProjectAccessFence | null;
};
export type CatalogLocation = {
  complete?: boolean;
  state?: string;
  space_id?: string | null;
  [key: string]: unknown;
};

// Leases are transient and never stored in a Page record. Revocations and Page
// moves push `/internal/project-access-changed` best-effort, after the change
// answers; this 60 s lease is the fail-closed bound when a push is missed. A failed refresh
// grants nothing inherited to its caller and leaves the host's snapshot as it
// was; direct grants remain independently effective.
export const PROJECT_ACCESS_LEASE_MS = 60_000;

export const PROJECT_ACCESS_EMPTY: Readonly<ProjectAccessState> = Object.freeze({
  name: "unavailable",
  snapshot: null,
  fence: null,
});

/** Whether an ACL grants any non-owner access (member, active invite, or link audience). */
export function aclHasSharedAccess(
  acl: AclRecord | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!acl) return false;
  if (acl.domainView || acl.organizationAccess) return true;
  if (acl.members) {
    for (const principal of Object.keys(acl.members)) {
      const row = memberRow(acl.members, principal);
      if (row && row.role !== "none") return true;
    }
  }
  if (acl.invites) {
    for (const invite of Object.values(acl.invites)) {
      const exp = (invite as { expiresAt?: unknown } | null)?.expiresAt;
      if (typeof exp !== "number" || exp > now) return true;
    }
  }
  return false;
}

/**
 * ACL revisions belong to one owner's Project. An unavailable snapshot keeps
 * its revision fence, but never keeps its grant. Other placements supersede
 * only the state observed when their resolution started.
 */
export function projectAccessStep(
  state: ProjectAccessState,
  {
    observed,
    owner,
    snapshot,
  }: {
    observed: ProjectAccessState;
    owner: string;
    snapshot: ProjectAccessSnapshot | null;
  },
): ProjectAccessState {
  const snapshotRevision = snapshot?.revision ?? 0;
  const sameProject = Boolean(
    snapshot && state.fence?.owner === owner && state.fence.id === snapshot.id,
  );
  const sameLocation = Boolean(
    sameProject && snapshot && state.fence && state.fence.location === snapshot.location,
  );
  if (sameProject && state.fence && snapshotRevision < state.fence.revision) return state;
  if (
    state !== observed &&
    (!sameLocation ||
      state.name === "unavailable" ||
      (state.fence !== null && snapshotRevision <= state.fence.revision))
  )
    return state;
  return {
    name: snapshot ? "available" : "unavailable",
    snapshot,
    fence: snapshot
      ? { owner, id: snapshot.id, location: snapshot.location, revision: snapshotRevision }
      : state.fence,
  };
}

/**
 * The Page's Project snapshot, resolved against a double-placement fence on
 * the owner's Catalog. Pages outside a Project return `{ project: null }` with
 * zero policy hops. Sub-pages do not inherit or affect permissions, so parent
 * changes within the same Project do not affect access. A failed placement or
 * Project read, or a Project change mid-read, throws
 * `project_policy_unavailable` so the caller fails closed.
 */
export async function resolveInheritedAccess(
  env: ProjectAccessEnv,
  metadata: PageMetadataRecord | null | undefined,
  now: number = Date.now(),
): Promise<InheritedAccessSnapshot> {
  if (!metadata?.owner || !env.CATALOGS || !env.PROJECTS) return { project: null };
  const owner = metadata.owner;
  const { location, stamp } = await placement(env, metadata);
  if (!location.complete || (location.state && location.state !== "active"))
    return { project: null };
  const spaceId =
    typeof location.space_id === "string" && location.space_id ? location.space_id : null;
  if (!spaceId) {
    return {
      project: null,
      ...(stamp &&
        location.state === "active" &&
        location.page_id === metadata.pageId && { scan: stamp }),
    };
  }
  const projectPolicy = await readProjectPolicy(env.PROJECTS, owner, spaceId, now);
  // A move out of a Project can precede a new membership. Never combine an old
  // placement with a newly granted ACL.
  const { location: current, stamp: after } = await placement(env, metadata);
  const currentSpace =
    typeof current.space_id === "string" && current.space_id ? current.space_id : null;
  if (
    !current.complete ||
    (current.state && current.state !== "active") ||
    currentSpace !== spaceId
  )
    throw projectPolicyUnavailable();
  const serialized = JSON.stringify({ space_id: spaceId, content: current.content === true });
  const scan =
    stamp && stamp === after && current.state === "active" && current.page_id === metadata.pageId
      ? stamp
      : undefined;
  const project: ProjectAccessSnapshot | null = projectPolicy
    ? {
        ...projectPolicy,
        location: serialized,
        ...(scan && { scan }),
        ...(current.content === true && { content: true }),
      }
    : null;
  return {
    project,
    ...(scan && { scan }),
  };
}

/**
 * The Page's Project snapshot, or null when the Page settles outside any
 * Project the owner holds: Your items, a broken parent chain, or a Project
 * that is gone. A read that could not finish, or a placement that changed
 * while it was read, is no answer: it throws project_policy_unavailable, and
 * the caller grants nothing inherited and says to try again.
 */
export async function resolveProjectAccess(
  env: ProjectAccessEnv,
  metadata: PageMetadataRecord | null | undefined,
  now: number = Date.now(),
): Promise<ProjectAccessSnapshot | null> {
  return (await resolveInheritedAccess(env, metadata, now)).project;
}

/** The caller must check the owner's placement before and after this read. */
export async function readProjectPolicy(
  projects: NamedDurableObjectNamespace,
  owner: string,
  spaceId: string,
  now = Date.now(),
) {
  const policy = await read(() =>
    projects.getByName(spaceId).fetch(
      new Request("https://pages.internal/internal/space/policy", {
        method: "POST",
        body: JSON.stringify({ space_id: spaceId, owner }),
      }),
    ),
  );
  // The Project answers 404 for one that is deleted or isn't this owner's.
  if (policy.status === 404) return null;
  if (!policy.ok) throw projectPolicyUnavailable();
  const record = (await policy.json()) as ProjectRecord;
  if (record.owner !== owner || record.space_id !== spaceId) return null;
  return {
    ...projectObject(record),
    organizationAccess: record.acl?.organizationAccess,
    members: record.acl?.members,
    invites: record.acl?.invites as Record<string, StoredInvite> | undefined,
    valid_until: now + PROJECT_ACCESS_LEASE_MS,
  };
}

/**
 * Who a Page placed in `spaceId` would be shared with by Project inheritance.
 * A credential that may not share (`maySharePages`) may put a Page only where
 * this answers `private`. The owner's Catalog holds an entry for the Project
 * named, so a host that answers "not found" leaves its sharing unknown
 * (`unavailable`), not absent.
 */
export async function inheritedAudience(
  env: ProjectAccessEnv,
  owner: string,
  { spaceId }: { spaceId: string | null },
): Promise<"private" | "project" | "unavailable"> {
  const { PROJECTS: projects } = env;
  if (spaceId && !projects) return "unavailable";
  if (!spaceId || !projects) return "private";
  try {
    const project = await readProjectPolicy(projects, owner, spaceId);
    if (
      project &&
      aclHasSharedAccess({
        members: project.members,
        invites: project.invites,
        organizationAccess: project.organizationAccess,
      } as AclRecord)
    )
      return "project";
    return !project ? "unavailable" : "private";
  } catch {
    return "unavailable";
  }
}

export const LOCATION_SCAN_HEADER = "x-pages-location-scan";
export const CHILD_PROJECT_HEADER = "x-pages-children-project";
export const LISTING_HEADER = "x-pages-catalog-listing";

/** Only the caller's member row and link audience rules travel to a
 * candidate. Each Page evaluates them against its own authenticated identity.
 * Never forward other members or invitations. */
export type ListingProject = {
  scan: string;
  owner: string;
  principal: string;
  space_id: string | null;
  revision: number;
  member: ReturnType<typeof memberRow>;
  organizationAccess?: OrganizationAccessRecord | null;
  agentPolicy?: import("../shared/agent-policy.ts").AgentPolicy | null;
  agentDefaultRole?: "viewer" | "commenter" | "editor" | null;
  peopleDefaultRole?: import("../shared/agent-policy.ts").PeopleRole | null;
  valid_until: number;
};

export function listingProject(
  snapshot: Omit<ProjectAccessSnapshot, "location"> | null,
  principal: string,
  options?: {
    scan?: string;
    owner?: string;
    validUntil?: number;
  },
): ListingProject | undefined {
  const scan = snapshot?.scan ?? options?.scan;
  const owner = snapshot?.relations?.owner?.[0]?.id ?? options?.owner;
  if (!owner || !scan) return;
  if (snapshot) {
    if (
      !snapshot.id ||
      snapshot.content ||
      (snapshot.invites && Object.keys(snapshot.invites).length)
    )
      return;
  }
  const validUntil = snapshot?.valid_until ?? options?.validUntil;
  if (typeof validUntil !== "number" || validUntil <= Date.now()) return;
  return {
    scan,
    owner,
    principal,
    space_id: snapshot?.id ?? null,
    revision: snapshot?.revision ?? 0,
    member: snapshot ? memberRow(snapshot.members, principal) : null,
    ...(snapshot && { organizationAccess: snapshot.organizationAccess }),
    ...(snapshot?.agent_policy && { agentPolicy: snapshot.agent_policy }),
    ...(snapshot?.agent_default_role && { agentDefaultRole: snapshot.agent_default_role }),
    ...(snapshot?.people_default_role && { peopleDefaultRole: snapshot.people_default_role }),
    valid_until: validUntil,
  };
}

/** Only a Catalog creates this body, on the host-only catalog check.
 * A stale or mismatched check goes through ordinary resolution. */
export function listingSnapshot(
  body: unknown,
  metadata: PageMetadataRecord,
  principal: string,
  fence: ProjectAccessFence | null | undefined,
): { project: ProjectAccessSnapshot | null } | undefined {
  if (!isMap(body) || body.page_id !== metadata.pageId || !isMap(body.project)) return;
  const project = body.project;
  if (
    !metadata.owner ||
    project.owner !== metadata.owner ||
    project.principal !== principal ||
    typeof project.scan !== "string" ||
    !project.scan ||
    typeof project.valid_until !== "number" ||
    project.valid_until <= Date.now() ||
    typeof project.revision !== "number" ||
    !Number.isSafeInteger(project.revision) ||
    project.revision < 0 ||
    (fence &&
      (fence.owner !== metadata.owner ||
        fence.id !== project.space_id ||
        fence.revision > project.revision))
  )
    return;
  if (project.space_id === null) return { project: null };
  if (typeof project.space_id !== "string" || !project.space_id) return;
  const members = project.member ? { [principal]: project.member } : {};
  return {
    project: {
      ...projectObject({
        owner: metadata.owner,
        space_id: project.space_id,
        acl: {
          revision: project.revision,
          members,
          organizationAccess: isMap(project.organizationAccess) ? project.organizationAccess : null,
          ...(isMap(project.agentPolicy)
            ? {
                agentPolicy:
                  project.agentPolicy as unknown as import("../shared/agent-policy.ts").AgentPolicy,
              }
            : {}),
          ...(typeof project.agentDefaultRole === "string"
            ? { agentDefaultRole: project.agentDefaultRole as import("./authz.ts").LinkRole }
            : {}),
          ...(typeof project.peopleDefaultRole === "string"
            ? {
                peopleDefaultRole:
                  project.peopleDefaultRole as import("../shared/agent-policy.ts").PeopleRole,
              }
            : {}),
        },
      }),
      members,
      location: project.scan,
      valid_until: project.valid_until,
    },
  };
}

/**
 * Whether `snapshot` carries a pending Project invitation that `identity` can
 * claim when opening a child Page. Project content documents (`snapshot.content`)
 * never claim invitations, matching `/internal/space/read` with `claim: false`.
 * Mirrors `claimInvitation`'s matching and revision guards so callers without a
 * matching invite never trigger a Project read.
 */
export async function hasClaimableProjectInvitation(
  snapshot: ProjectAccessSnapshot | null | undefined,
  identity: SharingIdentity,
  env: PagesEnv,
  now: number = Date.now(),
): Promise<boolean> {
  if (
    !snapshot?.id ||
    snapshot.content ||
    !snapshot.invites ||
    snapshot.relations?.owner?.some((subject) => subject.id === identity.principal)
  )
    return false;
  for (const invite of Object.values(snapshot.invites)) {
    if (!(await invitationMatches(identity, invite, env, now))) continue;
    const previous = snapshot.members?.[identity.principal] as StoredMemberGrant | undefined;
    if (
      typeof previous?.changedAtRevision === "number" &&
      previous.changedAtRevision > (invite.issuedRevision ?? 0)
    )
      continue;
    return true;
  }
  return false;
}

/**
 * Ask the Project host to claim a matching invitation for `identity` via its
 * authoritative `/internal/space/read` path. Returns true when the Project
 * answered OK so the caller can refresh its Project access snapshot.
 */
export async function claimProjectInvitation(
  env: ProjectAccessEnv,
  request: Request,
  snapshot: ProjectAccessSnapshot | null | undefined,
  identity: SharingIdentity,
): Promise<boolean> {
  if (!env.PROJECTS || !snapshot?.id) return false;
  if (!request.headers.has("authorization") && !request.headers.has("cookie")) return false;
  if (!(await hasClaimableProjectInvitation(snapshot, identity, env))) return false;
  const internal = forwarded(request, "/internal/space/read", { space_id: snapshot.id });
  // The inbound request already passed authentication/origin checks (including
  // cookie-authenticated GETs like /api/connect that carry no Origin header).
  if (!internal.headers.has("origin")) {
    const publicOrigin =
      typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
    internal.headers.set("origin", new URL(publicOrigin || request.url).origin);
  }
  const response = await env.PROJECTS.getByName(snapshot.id).fetch(internal);
  if (response.ok) {
    await response.body?.cancel();
    return true;
  }
  if (response.status === 404 || response.status === 403) {
    await response.body?.cancel();
    return false;
  }
  const body: unknown = await response.json().catch(() => undefined);
  throw new HttpError(
    response.status,
    isMap(body) && typeof body.error === "string"
      ? body.error
      : "Project is temporarily unavailable",
    isMap(body) && typeof body.code === "string" ? body.code : undefined,
  );
}

/**
 * The owner Catalog's location answer for the Page. A Page the Catalog has
 * no entry for (404) is in no Project.
 */
async function placement(
  env: ProjectAccessEnv,
  metadata: PageMetadataRecord,
): Promise<{ location: CatalogLocation; stamp?: string | null }> {
  const catalogs = env.CATALOGS;
  const owner = metadata.owner;
  if (!catalogs || !owner) throw projectPolicyUnavailable();
  const response = await read(() =>
    catalogs.getByName(owner).fetch(
      new Request("https://pages.internal/internal/location", {
        method: "POST",
        body: JSON.stringify({ page_id: metadata.pageId }),
      }),
    ),
  );
  if (response.status === 404) return { location: { complete: true, space_id: null } };
  if (!response.ok) throw projectPolicyUnavailable();

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw projectPolicyUnavailable();
  }
  return {
    location: payload as CatalogLocation,
    stamp: response.headers.get(LOCATION_SCAN_HEADER),
  };
}

/**
 * One internal fetch; a thrown fetch is an unfinished read.
 */
async function read(fetch: () => Promise<Response>): Promise<Response> {
  try {
    return await fetch();
  } catch {
    throw projectPolicyUnavailable();
  }
}
