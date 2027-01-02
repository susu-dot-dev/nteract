/**
 * The authorization seam.
 *
 *   decide(principal, actorChain, object, now)
 *     -> { capabilities, valid_until, revision, authority_token, basis }
 *
 * decide() is pure and synchronous. It reads only the relation snapshot the
 * item host already holds: the item's own ACL, a copy of its project's ACL,
 * and the item's lifecycle. Policy hooks call it per frame, so it never
 * awaits, fetches or reads a clock. The host resolves the Project copy from
 * authoritative Catalog placement and bounds it with a transient lease.
 *
 * Three steps, in this order:
 *
 *  1. Relations. The paths through `object.relations` and `object.container`
 *     that reach the principal, per authz/schema.zed.
 *  2. Lifecycle overlay. nteract owns lifecycle. A trashed item keeps only
 *     read, restore and purge, and only for principals who may restore it; a
 *     deleted or missing item grants nothing. No relation can reopen a
 *     trashed item, because this runs after every relation.
 *  3. Credential ceiling. A credential without write keeps only read.
 *
 * `revision` is nteract's own increasing ACL revision, the fence that writes
 * compare. `authority_token` is an opaque consistency token from a host's
 * relationship service (a SpiceDB ZedToken, for example). The built-in
 * implementation has none and returns null; nothing stores or round-trips it
 * yet, and nothing may compare it for ordering.
 *
 * `basis` explains the decision for nteract's own labels: the strongest
 * relation that survived the lifecycle overlay (owner, org_admin, editor,
 * commenter, viewer) and the
 * path that supplied it (direct, project, organization, group). It names the
 * role a credential holds even when the ceiling removed every write.
 */

import {
  agentRoleOverrideToPreset,
  classifyPageAuthor,
  isAgentRoleOverride,
  isPeopleRole,
  presetToAgentPolicy,
  resolveAgentPolicy,
  type AgentPolicy,
  type AgentRoleOverride,
  type PeopleRole,
} from "../shared/agent-policy.ts";
import { normalizeOrgId } from "./quota-rule-match.ts";

export type Capability =
  | "read"
  | "comment"
  | "edit"
  | "share"
  | "administer"
  | "trash"
  | "restore"
  | "purge"
  | "create_items"
  | "manage_members"
  | "move_within"
  | "move_out";
export type ObjectType = "page" | "project";
export type Relation = "owner" | "org_admin" | "editor" | "commenter" | "viewer";
export type HeldRelation = Relation | "none";
export type MemberRole = "viewer" | "commenter" | "editor" | "none";
export type LinkRole = "viewer" | "commenter" | "editor";
export type Via = "direct" | "project" | "group" | "organization";
export type PageLifecycle = "active" | "trashed" | "deleted" | "missing";
export type Subject = { type: string; id: string | null | undefined };
export type Membership = { type: string; id: string; expires_at: number };
export type AuthzPrincipal = {
  id: string | undefined;
  expires_at: number | undefined;
  can_write?: boolean;
  memberships?: readonly Membership[];
  agent_id?: string | null;
};
export type AuthzRelations = {
  owner?: readonly Subject[];
  org_admin?: readonly Subject[];
  project?: readonly Subject[];
  editor?: readonly Subject[];
  commenter?: readonly Subject[];
  viewer?: readonly Subject[];
  removed?: readonly Subject[];
};
export type AuthzContainer = {
  type: "project";
  id: string | null | undefined;
  org_id?: string | null;
  org_namespace?: string | null;
  content?: boolean;
  revision?: number;
  relations?: AuthzRelations;
  valid_until?: number;
  members?: Record<string, unknown>;
  organizationAccess?: (OrganizationAccessRecord & { name?: string }) | null;
  agent_policy?: AgentPolicy | null;
  agent_default_role?: LinkRole | null;
  people_default_role?: PeopleRole | null;
};
export type AuthzObject = {
  type: ObjectType;
  id: string | null;
  org_id?: string | null;
  org_namespace?: string | null;
  revision?: number;
  lifecycle: PageLifecycle | string;
  relations?: AuthzRelations;
  container?: AuthzContainer | null;
  owner?: string | null;
  creator_principal?: string | null;
  creator_agent_id?: string | null;
  agent_policy?: AgentPolicy | null;
  agent_default_role?: LinkRole | null;
  agent_role_override?: AgentRoleOverride | null;
  people_default_role?: PeopleRole | null;
  people_role_override?: PeopleRole | null;
};
export type DecisionBasis = { relation: Relation | null; via: Via | null };
export type AuthzDecision = {
  capabilities: Capability[];
  valid_until: number | null;
  revision: number;
  authority_token: null;
  basis: Readonly<DecisionBasis>;
};
export type ReachPath = { via: Via; until: number };
export type RelationPath = {
  relation: Relation;
  grants: readonly Capability[];
  via: Via;
  /** Underlying reach kind on the Project when `via === "project"` (direct member vs org/group). */
  projectVia?: Via;
  until: number;
};
export type MemberRow = { role: MemberRole; generation: number };
export type OrganizationAccessRecord = { id?: string; namespace?: string; role?: unknown };
export type AclRecord = {
  revision?: number;
  members?: Record<string, unknown>;
  invites?: Record<string, unknown>;
  organizationAccess?: OrganizationAccessRecord | null;
  agentPolicy?: AgentPolicy | null;
  agentDefaultRole?: LinkRole | null;
  agentRoleOverride?: AgentRoleOverride | null;
  peopleDefaultRole?: PeopleRole | null;
  peopleRoleOverride?: PeopleRole | null;
};
export type PageMetadataRecord = {
  pageId?: string | null;
  owner?: string;
  agentId?: string | null;
  orgId?: string | null;
  creator?: { principal?: string; agentId?: string | null } | null;
  deleted?: boolean;
  trash?: unknown;
  purged?: unknown;
  acl?: AclRecord | null;
  projectAccess?: AuthzContainer | null;
};
export type ProjectRecord = {
  space_id?: string | null;
  org_id?: string | null;
  org_namespace?: string | null;
  visibility?: "private" | "organization" | null;
  owner?: string;
  acl?: AclRecord | null;
};
export type PagesCompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;

/**
 * Every capability decide() can return. Execute is out of scope for Pages.
 */
export const CAPABILITIES: readonly Capability[] = Object.freeze([
  "read",
  "comment",
  "edit",
  "share",
  "administer",
  "trash",
  "restore",
  "purge",
  "create_items",
  "manage_members",
  "move_within",
  "move_out",
]);

const PAGE_CAPABILITIES: readonly Capability[] = [
  "read",
  "comment",
  "edit",
  "share",
  "administer",
  "trash",
  "restore",
  "purge",
  "create_items",
  "move_within",
  "move_out",
];

// Non-owner Page creators in editable Projects may manage their own Page's
// lifecycle (trash/restore/purge) without gaining cross-owner move rights.
const NON_OWNER_CREATOR_CAPABILITIES: readonly Capability[] = Object.freeze([
  "read",
  "comment",
  "edit",
  "share",
  "trash",
  "restore",
  "purge",
]);

// Org-hosted Page owners in editable org-shared Projects may move their own
// Pages within `OrgCatalog` (`move_within`), never out to personal storage.
const ORG_PAGE_OWNER_CAPABILITIES: readonly Capability[] = Object.freeze([
  "read",
  "comment",
  "edit",
  "share",
  "trash",
  "restore",
  "purge",
  "move_within",
]);

const PROJECT_CAPABILITIES: readonly Capability[] = [
  "read",
  "edit",
  "share",
  "administer",
  "trash",
  "restore",
  "purge",
  "create_items",
  "manage_members",
  "move_within",
  "move_out",
];

/**
 * Capabilities per object type; each is a permission of that definition in schema.zed.
 */
export const OBJECT_CAPABILITIES: Readonly<Record<ObjectType, readonly Capability[]>> =
  Object.freeze({
    page: Object.freeze(PAGE_CAPABILITIES),
    project: Object.freeze(PROJECT_CAPABILITIES),
  });

/**
 * What each relation grants on its own object. Mirrors schema.zed.
 */
const GRANTS: Record<ObjectType, Record<Relation, readonly Capability[]>> = {
  page: {
    owner: PAGE_CAPABILITIES,
    org_admin: PAGE_CAPABILITIES,
    editor: ["read", "comment", "edit"],
    commenter: ["read", "comment"],
    viewer: ["read"],
  },
  project: {
    owner: PROJECT_CAPABILITIES,
    org_admin: PROJECT_CAPABILITIES,
    editor: ["read", "create_items"],
    commenter: ["read"],
    viewer: ["read"],
  },
};

/**
 * What a project relation grants on an item the project holds: the
 * `project->` arrows in schema.zed's page definition.
 */
const INHERITED: Record<Relation, readonly Capability[]> = {
  owner: PAGE_CAPABILITIES,
  org_admin: PAGE_CAPABILITIES,
  editor: ["read", "comment", "edit", "create_items"],
  commenter: ["read", "comment"],
  viewer: ["read"],
};

/**
 * A trashed item keeps these, for principals who may restore it.
 */
const TRASHED_KEEP: ReadonlySet<Capability> = new Set(["read", "administer", "restore", "purge"]);

const RANK: Record<Relation, number> = {
  owner: 5,
  org_admin: 4,
  editor: 3,
  commenter: 2,
  viewer: 1,
};

const VIA_PREFERENCE: Record<Via, number> = {
  direct: 0,
  project: 1,
  group: 2,
  organization: 3,
};

const NO_BASIS: Readonly<DecisionBasis> = Object.freeze({ relation: null, via: null });

const subjects = <T>(value: readonly T[] | null | undefined): readonly T[] =>
  Array.isArray(value) ? value : [];

const user = (id: string | undefined): { type: "user"; id: string | undefined } => ({
  type: "user",
  id,
});

/**
 * A leased membership counts only while its lease is current. Built-in
 * company view memberships always carry the email-domain lease's expiry, and
 * organization memberships the organization lease's.
 */
function membershipUntil(principal: AuthzPrincipal, subject: Subject, now: number): number | null {
  for (const membership of subjects(principal.memberships)) {
    if (
      membership?.type === subject.type &&
      membership.id === subject.id &&
      Number.isFinite(membership.expires_at) &&
      membership.expires_at > now
    )
      return membership.expires_at;
  }
  return null;
}

/**
 * Paths from one relation's subjects to the principal: [{ via, until }].
 */
function reach(
  principal: AuthzPrincipal,
  relation: readonly Subject[] | undefined,
  now: number,
  { exclude = false }: { exclude?: boolean } = {},
): ReachPath[] {
  if (exclude) return [];

  const found: ReachPath[] = [];
  for (const subject of subjects(relation)) {
    if (subject?.type === "user") {
      if (subject.id === principal.id) found.push({ via: "direct", until: Infinity });
    } else if (subject?.type === "organization" || subject?.type === "group") {
      const until = membershipUntil(principal, subject, now);
      if (until !== null) found.push({ via: subject.type, until });
    } else if (subject?.type === "organization-admin") {
      const until = membershipUntil(principal, subject, now);
      if (until !== null) found.push({ via: "organization", until });
    }
  }
  return found;
}

/**
 * The leased copy of the item's project, when it matches and is current.
 */
function containerFor(object: AuthzObject, now: number): AuthzContainer | null {
  const project = subjects(object.relations?.project)[0];
  const container = object.container;
  if (!project || container?.type !== "project" || container.id !== project.id) return null;
  if (container.valid_until !== undefined && !(container.valid_until > now)) return null;
  return container;
}

/**
 * Step 1: every relation path that reaches the principal.
 */
function relationPaths(
  principal: AuthzPrincipal,
  object: AuthzObject,
  now: number,
): RelationPath[] {
  const relations = object.relations ?? {};

  const paths: RelationPath[] = [];

  const add = (relation: Relation, grants: readonly Capability[], found: readonly ReachPath[]) => {
    for (const path of found) paths.push({ relation, grants, ...path });
  };
  if (object.type === "project") {
    const orgId = normalizeOrgId(object.org_id);
    const orgNs =
      typeof object.org_namespace === "string" && object.org_namespace.length > 0
        ? object.org_namespace
        : null;
    const ownerOrgKey = orgId && orgNs ? accountOrganization(orgNs, orgId) : null;
    const ownerOrgUntil = orgId
      ? ownerOrgKey
        ? membershipUntil(principal, { type: "organization", id: ownerOrgKey }, now)
        : null
      : Infinity;
    for (const relation of ["owner", "org_admin", "editor", "commenter", "viewer"] as const) {
      if (relation === "owner" && orgId) {
        if (ownerOrgUntil === null) continue;
        add(
          relation,
          GRANTS.project[relation],
          reach(principal, relations[relation], now).map((path) => ({
            ...path,
            until: Math.min(path.until, ownerOrgUntil),
          })),
        );
        continue;
      }
      add(relation, GRANTS.project[relation], reach(principal, relations[relation], now));
    }
    return paths;
  }
  // An item has a project or an owner, never both. Fail closed on both.
  const owned = subjects(relations.owner).length > 0;
  const placed = subjects(relations.project).length > 0;
  if (owned && placed) return paths;
  const removed = subjects(relations.removed).some(
    (subject) => subject?.type === "user" && subject.id === principal.id,
  );
  // A removed principal holds no direct row in these relations, so excluding
  // them drops only the paths through an organization.
  add("owner", GRANTS.page.owner, reach(principal, relations.owner, now));
  add("editor", GRANTS.page.editor, reach(principal, relations.editor, now, { exclude: removed }));
  add(
    "commenter",
    GRANTS.page.commenter,
    reach(principal, relations.commenter, now, { exclude: removed }),
  );
  add("viewer", GRANTS.page.viewer, reach(principal, relations.viewer, now, { exclude: removed }));
  const container = placed ? containerFor(object, now) : null;
  if (container) {
    const until = container.valid_until ?? Infinity;
    const pageOrgId = normalizeOrgId(object.org_id) ?? normalizeOrgId(container.org_id);
    const containerOrgNs =
      typeof container.org_namespace === "string" && container.org_namespace.length > 0
        ? container.org_namespace
        : typeof object.org_namespace === "string" && object.org_namespace.length > 0
          ? object.org_namespace
          : null;
    const ownerOrgKey =
      pageOrgId && containerOrgNs ? accountOrganization(containerOrgNs, pageOrgId) : null;
    const ownerOrgUntil = pageOrgId
      ? ownerOrgKey
        ? membershipUntil(principal, { type: "organization", id: ownerOrgKey }, now)
        : null
      : Infinity;
    for (const relation of ["owner", "org_admin", "editor", "commenter", "viewer"] as const) {
      if (relation === "owner" && pageOrgId && ownerOrgUntil === null) continue;
      for (const path of reach(principal, container.relations?.[relation], now))
        paths.push({
          relation,
          grants: INHERITED[relation],
          via: "project",
          projectVia: path.via,
          until:
            relation === "owner" && pageOrgId
              ? Math.min(until, path.until, ownerOrgUntil as number)
              : Math.min(until, path.until),
        });
    }
  }
  return paths;
}

const AGENT_CAP_KEEP: Readonly<Record<LinkRole, ReadonlySet<Capability>>> = {
  viewer: new Set(["read"]),
  commenter: new Set(["read", "comment"]),
  editor: new Set(CAPABILITIES),
};

/**
 * Resolve the effective linked-actor agent role cap for `principal` on
 * `object`, or null when no agent cap applies (human caller or unconfigured
 * deployment). One-way rule: this only ever narrows capabilities.
 *
 * Precedence:
 *  1. Page override (`agent_role_override`) replaces Project policy bucket.
 *  2. Project live policy (`agent_policy`, mapped from legacy
 *     `agent_default_role` when absent) looked up by `classifyPageAuthor`:
 *     `self` -> `other_agent` -> `own_user` -> `other_user`.
 */
export function effectiveAgentCap(
  principal: AuthzPrincipal,
  object: AuthzObject,
): { role: LinkRole; canCreate: boolean } | null {
  const agentId = typeof principal.agent_id === "string" ? principal.agent_id : "";
  if (!agentId) return null;
  const policy = resolveAgentPolicy(object.agent_policy, object.agent_default_role);
  const override = object.agent_role_override;
  if (override && isAgentRoleOverride(override)) {
    const presetId = agentRoleOverrideToPreset(override);
    if (presetId === "read") return { role: "viewer", canCreate: false };
    if (presetId === "comment") return { role: "commenter", canCreate: false };
    if (presetId === "edit") return { role: "editor", canCreate: policy ? policy.create : true };
    if (presetId) {
      const overridePolicy = presetToAgentPolicy(presetId);
      if (object.type === "project") {
        return {
          role: overridePolicy.create ? "editor" : overridePolicy.other_user,
          canCreate: overridePolicy.create,
        };
      }
      const bucket = classifyPageAuthor(principal.id, agentId, object);
      return { role: overridePolicy[bucket], canCreate: overridePolicy.create };
    }
  }
  if (!policy) return null;
  if (object.type === "project") {
    return {
      role: policy.create ? "editor" : policy.other_user,
      canCreate: policy.create,
    };
  }
  const bucket = classifyPageAuthor(principal.id, agentId, object);
  return { role: policy[bucket], canCreate: policy.create };
}

/** Effective People role configured on a Project container, or null when unshared. */
function projectEffectivePeopleRole(container: AuthzContainer): PeopleRole | null {
  if (isPeopleRole(container.people_default_role)) return container.people_default_role;
  const orgRole = container.organizationAccess?.role;
  if (typeof orgRole === "string" && LINK_ROLES.has(orgRole)) return orgRole as PeopleRole;
  for (const role of ["editor", "commenter", "viewer"] as const) {
    if (container.relations?.[role]?.some((subject) => subject.type === "organization"))
      return role;
  }
  return null;
}

/** Whether a Project grants visibility to anyone other than its owner. */
function projectHasNonOwnerAccess(container: AuthzContainer): boolean {
  if (projectEffectivePeopleRole(container) !== null) return true;
  const relations = container.relations;
  return Boolean(
    relations?.editor?.length || relations?.commenter?.length || relations?.viewer?.length,
  );
}

function effectivePagePaths(
  paths: readonly RelationPath[],
  object: AuthzObject,
  principal: AuthzPrincipal,
): { paths: readonly RelationPath[]; creatorCapabilities: readonly Capability[] | null } {
  if (
    object.type !== "page" ||
    (object.lifecycle !== "active" && object.lifecycle !== "trashed") ||
    paths.length === 0
  )
    return { paths, creatorCapabilities: null };
  const container = object.container;
  if (!container) return { paths, creatorCapabilities: null };
  const creatorPrincipal = object.creator_principal ?? null;
  const isOrgHosted = Boolean(object.org_id);
  if (creatorPrincipal !== null && principal.id === creatorPrincipal) {
    if (!isOrgHosted && principal.id === object.owner)
      return { paths, creatorCapabilities: PAGE_CAPABILITIES };
    if (
      isOrgHosted &&
      paths.some(
        (path) =>
          path.via === "project" &&
          (path.relation === "org_admin" ||
            (path.relation === "owner" &&
              (!projectHasNonOwnerAccess(container) ||
                (container.content === true &&
                  paths.some(
                    (other) => other.via === "project" && other.projectVia === "organization",
                  ))))),
      )
    )
      return { paths, creatorCapabilities: PAGE_CAPABILITIES };
    // Non-owner creator (and org-hosted Page owner on a shared org Project)
    // gets own-Page edit, share, and lifecycle rights only while their Project
    // path grants own-Page editing (direct editor on legacy Projects, or org
    // editor / org contractor). Under Reader/Reviewer Projects, creators
    // follow the Project role (and any Page peopleRoleOverride) unless they
    // are a human org_admin.
    const creatorCanEditOwn = paths.some(
      (path) =>
        path.via === "project" &&
        (!isOrgHosted || path.projectVia === "organization") &&
        (path.relation === "editor" ||
          (path.projectVia === "organization" && container.people_default_role === "contractor")),
    );
    if (creatorCanEditOwn)
      return {
        paths: isOrgHosted
          ? paths.filter((path) => !(path.via === "project" && path.relation === "owner"))
          : paths,
        creatorCapabilities: isOrgHosted
          ? ORG_PAGE_OWNER_CAPABILITIES
          : NON_OWNER_CREATOR_CAPABILITIES,
      };
  }
  // On private Projects, the Project owner keeps full authority over Pages in
  // the Project. On org-shared Projects, the Project creator is neutral on
  // individual Pages created by teammates (unless they hold a human org_admin
  // membership), while keeping ownership of the Project's own content document
  // while still in the org.
  const projectOwnerKeepsAdmin =
    creatorPrincipal !== null &&
    (isOrgHosted
      ? paths.some(
          (path) =>
            path.via === "project" &&
            path.relation === "owner" &&
            (!projectHasNonOwnerAccess(container) ||
              (container.content === true &&
                paths.some(
                  (other) => other.via === "project" && other.projectVia === "organization",
                ))),
        )
      : principal.id === object.owner && !projectHasNonOwnerAccess(container));
  if (projectOwnerKeepsAdmin) return { paths, creatorCapabilities: PAGE_CAPABILITIES };

  const hasOtherProjectPath = paths.some(
    (path) => path.via === "project" && path.relation !== "owner",
  );
  const projectPeopleRole = projectEffectivePeopleRole(container);
  const orgFallbackRole: LinkRole | null = projectPeopleRole
    ? projectPeopleRole === "contractor"
      ? "commenter"
      : projectPeopleRole
    : null;
  let adjusted: RelationPath[] = paths.flatMap((path): RelationPath[] => {
    if (path.via !== "project" || path.relation !== "owner" || creatorPrincipal === null)
      return [path];
    // Project ownership grants Project visibility only, not Page ownership,
    // on individual Pages created by teammates in a shared Project. Never
    // promote above the Project's org role if the owner's org lease expired.
    if (hasOtherProjectPath || isOrgHosted) return [];
    const fallbackRole = orgFallbackRole ?? "editor";
    return [{ ...path, relation: fallbackRole, grants: INHERITED[fallbackRole] }];
  });
  const peopleOverride = object.people_role_override;
  if (peopleOverride && isPeopleRole(peopleOverride)) {
    const mapped: LinkRole = peopleOverride === "contractor" ? "commenter" : peopleOverride;
    adjusted = adjusted.map((path) => {
      // Human org_admin paths are evaluated after peopleRoleOverride and are
      // never downgraded by a per-Page override.
      if (path.via !== "project" || path.relation === "org_admin") return path;
      const grants =
        mapped === "editor"
          ? path.grants.includes("create_items")
            ? INHERITED.editor
            : GRANTS.page.editor
          : GRANTS.page[mapped];
      return { ...path, relation: mapped, grants };
    });
  }
  return { paths: adjusted, creatorCapabilities: null };
}

/**
 * Steps 2, 3 and 4 over a set of paths. Returns capabilities and the basis.
 */
function evaluate(
  paths: readonly RelationPath[],
  object: AuthzObject,
  principal: AuthzPrincipal,
): { capabilities: Capability[]; basis: Readonly<DecisionBasis> } {
  const { paths: effectivePaths, creatorCapabilities } = effectivePagePaths(
    paths,
    object,
    principal,
  );
  let capabilities: Set<Capability> = new Set([
    ...effectivePaths.flatMap((path) => path.grants),
    ...(creatorCapabilities ?? []),
  ]);
  if (
    object.type === "project" &&
    object.lifecycle === "active" &&
    object.people_default_role === "contractor" &&
    effectivePaths.some((path) => path.via === "organization")
  ) {
    capabilities.add("create_items");
  }
  let basisPaths: readonly RelationPath[] = effectivePaths;
  if (object.lifecycle === "trashed") {
    // Org-wide Trash ACL: scoped strictly to org-shared OrgCatalog Projects
    // AND strictly to callers whose own path reaches the Project via the
    // organization grant (never external direct viewers/commenters, never
    // legacy Space Projects). Purge stays restricted to Page owner + human
    // org_admin (the latter already carries restore + purge via INHERITED).
    const isOrgSharedProject =
      object.type === "page" &&
      Boolean(object.org_id) &&
      Boolean(object.org_namespace) &&
      object.container?.org_id === object.org_id &&
      object.container?.org_namespace === object.org_namespace &&
      object.container?.organizationAccess?.id === object.org_id &&
      object.container?.organizationAccess?.namespace === object.org_namespace;
    const orgGrantTrashPaths = isOrgSharedProject
      ? effectivePaths.filter(
          (path) => path.via === "project" && path.projectVia === "organization",
        )
      : [];
    if (isOrgSharedProject && orgGrantTrashPaths.length > 0) {
      capabilities.add("read");
      capabilities.add("restore");
      if (principal.id === object.owner) capabilities.add("purge");
    }
    if (!capabilities.has("restore")) capabilities = new Set();
    else capabilities = new Set([...capabilities].filter((name) => TRASHED_KEEP.has(name)));
    basisPaths = capabilities.size
      ? effectivePaths.filter(
          (path) =>
            path.grants.includes("restore") ||
            (isOrgSharedProject && path.via === "project" && path.projectVia === "organization"),
        )
      : [];
  } else if (object.lifecycle !== "active") {
    capabilities = new Set();
    basisPaths = [];
  }
  const basis = creatorCapabilities
    ? ({ relation: "owner", via: "direct" } as const)
    : basisPaths.reduce(
        (best, path) =>
          !best.relation ||
          !best.via ||
          RANK[path.relation] > RANK[best.relation] ||
          (RANK[path.relation] === RANK[best.relation] &&
            VIA_PREFERENCE[path.via] < VIA_PREFERENCE[best.via])
            ? { relation: path.relation, via: path.via }
            : best,
        NO_BASIS,
      );
  const agentCap = effectiveAgentCap(principal, object);
  if (agentCap !== null) {
    const keep = AGENT_CAP_KEEP[agentCap.role];
    // Administrative access/policy mutations are gated separately at the
    // credential scope layer (`pages:share` for sharing, `pages:policy` for
    // agent policy), so owner/creator-scoped administrative capabilities remain
    // reachable for explicitly authorized agents while content and destructive
    // capabilities (`edit`, `comment`, `create_items`, `trash`, `restore`,
    // `purge`, `move_*`) are strictly capped by `agentCap`.
    const ownerAdmin =
      basis.relation === "owner" && principal.id === object.owner
        ? new Set<Capability>(["share", "manage_members", "administer"])
        : null;
    capabilities = new Set(
      [...capabilities].filter((name) => keep.has(name) || ownerAdmin?.has(name)),
    );
    if (!agentCap.canCreate) capabilities.delete("create_items");
  }
  if (principal.can_write !== true)
    capabilities = new Set([...capabilities].filter((name) => name === "read"));
  const order = OBJECT_CAPABILITIES[object.type];
  return { capabilities: order.filter((name) => capabilities.has(name)), basis };
}

const sameSet = (a: readonly Capability[], b: readonly Capability[]): boolean =>
  a.length === b.length && a.every((name, index) => name === b[index]);

/**
 * The built-in decision. See the module comment for the contract. `actorChain`
 * is carried for attribution; built-in decisions never depend on it, and a
 * verified chain may only narrow a person's capabilities.
 */
export function decide(
  principal: AuthzPrincipal | null | undefined,
  actorChain: readonly unknown[],
  object: AuthzObject | null | undefined,
  now: number,
): AuthzDecision {
  const revision =
    typeof object?.revision === "number" && Number.isSafeInteger(object.revision)
      ? object.revision
      : 0;

  const denied: AuthzDecision = {
    capabilities: [],
    valid_until: null,
    revision,
    authority_token: null,
    basis: NO_BASIS,
  };
  if (!object || !OBJECT_CAPABILITIES[object.type]) return denied;
  const expiresAt = principal?.expires_at;
  if (
    !principal ||
    typeof principal.id !== "string" ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    !(expiresAt > now)
  )
    return denied;
  const paths = relationPaths(principal, object, now);
  const { capabilities, basis } = evaluate(paths, object, principal);
  if (!capabilities.length) return { ...denied, basis };
  // The decision holds until the credential expires or the first lease whose
  // loss would change the capabilities, whichever comes first.
  let validUntil = expiresAt;
  for (const until of [...new Set(paths.map((path) => path.until))].sort((a, b) => a - b)) {
    if (!(until < validUntil)) break;
    const remaining = evaluate(
      paths.filter((path) => path.until > until),
      object,
      principal,
    ).capabilities;
    if (!sameSet(remaining, capabilities)) {
      validUntil = until;
      break;
    }
  }
  return { capabilities, valid_until: validUntil, revision, authority_token: null, basis };
}

/**
 * The strongest relation a principal holds on an object through direct,
 * project or parent grants, ignoring lifecycle, credentials and leased memberships.
 * Disclosure of a trashed or deleted item asks this question: the lifecycle
 * overlay removes every capability, but the owner and current grant holders
 * may still learn what happened to it.
 */
export function heldRelation(
  object: AuthzObject | null | undefined,
  principal: string | null | undefined,
): HeldRelation {
  if (typeof principal !== "string" || !object) return "none";
  const paths = relationPaths(
    { id: principal, expires_at: Infinity, memberships: [] },
    { ...object, lifecycle: "active" },
    -Infinity,
  );
  return paths.reduce(
    (best: HeldRelation, path) =>
      RANK[path.relation] > (best === "none" ? 0 : RANK[best]) ? path.relation : best,
    "none" as HeldRelation,
  );
}

// ---------------------------------------------------------------------------
// Adapters from today's host records. They build decide()'s input; they never
// decide anything themselves.

/**
 * Host lifecycle state of a Page record.
 *
 * A trashed record keeps `deleted: true` so builds that predate Trash treat it
 * as unavailable to every caller. It is distinguished from a permanent
 * deletion by its `trash` entry and the absence of `purged`. Records deleted
 * before Trash existed have neither field and remain permanently deleted.
 */
export function pageState(metadata: PageMetadataRecord | null | undefined): PageLifecycle {
  if (!metadata) return "missing";
  if (!metadata.deleted) return "active";
  return metadata.trash && !metadata.purged ? "trashed" : "deleted";
}

const roles: ReadonlySet<string> = new Set(["viewer", "commenter", "editor", "none"]);

function readRow(member: unknown): MemberRow | null {
  if (!member || typeof member !== "object") return null;
  const row = member as { role?: unknown; generation?: unknown };
  if (
    typeof row.role !== "string" ||
    !roles.has(row.role) ||
    typeof row.generation !== "number" ||
    !Number.isSafeInteger(row.generation) ||
    row.generation < 1
  )
    return null;
  return { role: row.role as MemberRole, generation: row.generation };
}

/**
 * A stored member row, or null when the row is absent or unreadable. Role
 * "none" is a removal tombstone: it keeps the generation so a regrant cannot
 * revive an earlier signing key. One lookup, whatever the ACL's size.
 */
export function memberRow(
  members: Record<string, unknown> | null | undefined,
  principal: string,
): MemberRow | null {
  return members && Object.hasOwn(members, principal) ? readRow(members[principal]) : null;
}

/**
 * A company domain as an organization subject. Built-in mode has no tenants: a
 * Page's company audience and a credential's verified email-domain lease
 * name the same organization when namespace and domain both match. Both sides
 * are host-written strings.
 */
/**
 * A provider-reported organization as an organization subject: a Page's
 * organization grant and a credential's organization lease name the same one
 * when namespace and id both match.
 */
const accountOrganization = (namespace: unknown, id: unknown): string | null =>
  typeof namespace === "string" && typeof id === "string" && id
    ? JSON.stringify(["organization", namespace, id])
    : null;

const LINK_ROLES: ReadonlySet<string> = new Set(["viewer", "commenter", "editor"]);

function scopedPageRelations(
  acl: AclRecord | null | undefined,
  principal: string | null | undefined,
): {
  editor: Subject[];
  commenter: Subject[];
  viewer: Subject[];
  removed: Subject[];
} {
  const editor: Subject[] = [];
  const commenter: Subject[] = [];
  const viewer: Subject[] = [];
  const removed: Subject[] = [];
  const members = acl?.members;
  if (typeof principal === "string" && members && Object.hasOwn(members, principal)) {
    const row = readRow(members[principal]);
    if (row?.role === "editor") editor.push(user(principal));
    else if (row?.role === "commenter") commenter.push(user(principal));
    else if (row?.role === "viewer") viewer.push(user(principal));
    else removed.push(user(principal));
  }
  const byRole: Record<LinkRole, Subject[]> = { editor, commenter, viewer };
  const shared = acl?.organizationAccess;
  const sharedRole =
    typeof shared?.role === "string" && LINK_ROLES.has(shared.role)
      ? (shared.role as LinkRole)
      : null;
  const organization = sharedRole && accountOrganization(shared?.namespace, shared?.id);
  if (organization && sharedRole)
    byRole[sharedRole].push({ type: "organization", id: organization });
  return { editor, commenter, viewer, removed };
}

/**
 * Whether `principal` (with `hasActor` indicating a linked agent) holds
 * unconditional Page ownership without needing Project access resolved.
 * Any agent must resolve Project access (so Project `agentPolicy` applies
 * uniformly), and a Project owner who did not create a delegated Page must
 * resolve Project access so creator ownership and `peopleRoleOverride` apply
 * consistently across cold and warm reads.
 */
export function isUnconditionalPageOwner(
  metadata: PageMetadataRecord | null | undefined,
  principal: string | null | undefined,
  hasActor = false,
): boolean {
  if (!metadata || typeof principal !== "string" || principal !== metadata.owner) return false;
  if (normalizeOrgId(metadata.orgId) !== null) return false;
  if (hasActor) return false;
  const creatorPrincipal =
    typeof metadata.creator?.principal === "string" && metadata.creator.principal.length > 0
      ? metadata.creator.principal
      : null;
  return !creatorPrincipal || creatorPrincipal === metadata.owner;
}

/**
 * decide()'s object for a Page record, scoped to one principal.
 *
 * The relations hold the owner, the company domain grant and the
 * organization grant each in the relation its role names, and only the
 * principal's own member row, so building one costs a single member lookup
 * however many grants and tombstones the ACL has collected. A viewer,
 * commenter or editor row grants. Any other row (a removal tombstone or an
 * unreadable row) becomes `removed`, which blocks the company domain and
 * organization grants at every role, not Project grants. The optional
 * transient projectAccess comes only from the owner's Catalog placement.
 * Sub-pages never inherit or affect permissions. The immutable Page owner
 * retains direct authority even when leases expire.
 */
export function pageObject(
  metadata: PageMetadataRecord | null | undefined,
  principal: string | null | undefined,
): AuthzObject {
  const lifecycle = pageState(metadata);
  const { editor, commenter, viewer, removed } = scopedPageRelations(metadata?.acl, principal);
  const orgId = normalizeOrgId(metadata?.orgId);
  const creatorPrincipal = orgId
    ? typeof metadata?.owner === "string" && metadata.owner.length > 0
      ? metadata.owner
      : null
    : typeof metadata?.creator?.principal === "string" && metadata.creator.principal.length > 0
      ? metadata.creator.principal
      : null;
  const isOwner = isUnconditionalPageOwner(metadata, principal, false);
  const container = isOwner ? null : metadata?.projectAccess;
  const agentPolicy = resolveAgentPolicy(
    metadata?.projectAccess?.agent_policy,
    metadata?.projectAccess?.agent_default_role,
  );
  const rawAgentOverride = metadata?.acl?.agentRoleOverride ?? null;
  const agentRoleOverride = isAgentRoleOverride(rawAgentOverride) ? rawAgentOverride : null;
  const rawPeopleOverride = metadata?.acl?.peopleRoleOverride ?? null;
  const peopleRoleOverride = isPeopleRole(rawPeopleOverride) ? rawPeopleOverride : null;
  const creatorAgentId =
    typeof metadata?.agentId === "string" && metadata.agentId.length > 0
      ? metadata.agentId
      : typeof metadata?.creator?.agentId === "string" && metadata.creator.agentId.length > 0
        ? metadata.creator.agentId
        : null;
  const orgNamespace =
    orgId &&
    container?.org_id === orgId &&
    typeof container.org_namespace === "string" &&
    container.org_namespace.length > 0
      ? container.org_namespace
      : null;
  return {
    type: "page",
    id: metadata?.pageId ?? null,
    ...(orgId ? { org_id: orgId } : {}),
    ...(orgNamespace ? { org_namespace: orgNamespace } : {}),
    revision: metadata?.acl?.revision ?? 0,
    lifecycle,
    relations: {
      // Org-hosted Pages never fall back to unconditional direct owner,
      // even if container resolution returned null.
      owner: orgId || container ? [] : [user(metadata?.owner)],
      project: container ? [{ type: "project", id: container.id }] : [],
      editor,
      commenter,
      viewer,
      removed,
    },
    container: container ?? null,
    ...(metadata?.owner ? { owner: metadata.owner } : {}),
    ...(creatorPrincipal ? { creator_principal: creatorPrincipal } : {}),
    ...(creatorAgentId ? { creator_agent_id: creatorAgentId } : {}),
    ...(agentPolicy ? { agent_policy: agentPolicy } : {}),
    ...(agentRoleOverride ? { agent_role_override: agentRoleOverride } : {}),
    ...(peopleRoleOverride ? { people_role_override: peopleRoleOverride } : {}),
  };
}

/**
 * decide()'s object for the authoritative Project record: the owner, each
 * member row in the relation its role names, and the organization grant in
 * the relation its role names. A Page in the Project reaches all of them
 * through its `project` container. Projects have no removal tombstone, so a
 * member row and the organization grant combine and the higher role wins.
 */
export function projectObject(
  record: ProjectRecord | null | undefined,
): AuthzObject & { type: "project" } {
  const orgId = normalizeOrgId(record?.org_id);
  const orgNamespace =
    typeof record?.org_namespace === "string" && record.org_namespace.length > 0
      ? record.org_namespace
      : null;
  const shared = record?.acl?.organizationAccess;
  const sharedRole =
    typeof shared?.role === "string" && LINK_ROLES.has(shared.role)
      ? (shared.role as LinkRole)
      : null;
  // For org-hosted Projects, require both `id` and `namespace` to match the
  // Project's owning `(org_id, org_namespace)`. Legacy Space Projects have no
  // `org_id` and keep existing behavior.
  const sharedMatchesOrg =
    !orgId ||
    Boolean(orgNamespace && shared && shared.id === orgId && shared.namespace === orgNamespace);
  const organization =
    sharedRole && sharedMatchesOrg && accountOrganization(shared?.namespace, shared?.id);
  // OrgCatalog Projects claiming shared visibility with a missing or corrupt
  // `organizationAccess` grant fail closed (no `relations.owner` or `org_admin`)
  // so corruption can never escalate to owner. Valid org-shared OrgCatalog
  // Projects keep Project-level `relations.owner` for the creator (while
  // `effectivePagePaths` keeps the creator neutral on individual Pages).
  const isCorruptSharedOrgProject = Boolean(
    orgId &&
    ((shared !== undefined && shared !== null && !(organization && sharedRole)) ||
      (record?.visibility === "organization" && !(organization && sharedRole))),
  );
  const relations: {
    owner: Subject[];
    org_admin: Subject[];
    editor: Subject[];
    commenter: Subject[];
    viewer: Subject[];
  } = {
    owner: record && !isCorruptSharedOrgProject ? [user(record.owner)] : [],
    org_admin: [],
    editor: [],
    commenter: [],
    viewer: [],
  };
  const members = record?.acl?.members;
  for (const principal of Object.keys(members ?? {})) {
    const row = memberRow(members, principal);
    if (row && row.role !== "none") relations[row.role].push(user(principal));
  }
  if (organization && sharedRole) {
    relations[sharedRole].push({ type: "organization", id: organization });
    relations.org_admin.push({ type: "organization-admin", id: organization });
  } else if (orgId && orgNamespace && !shared && record?.visibility !== "organization") {
    const privateOrg = accountOrganization(orgNamespace, orgId);
    if (privateOrg) relations.org_admin.push({ type: "organization-admin", id: privateOrg });
  }
  const agentPolicy = resolveAgentPolicy(record?.acl?.agentPolicy, record?.acl?.agentDefaultRole);
  const peopleDefaultRole = isPeopleRole(record?.acl?.peopleDefaultRole)
    ? record.acl.peopleDefaultRole
    : null;
  return {
    type: "project",
    id: record?.space_id ?? null,
    ...(orgId ? { org_id: orgId } : {}),
    ...(orgId && orgNamespace ? { org_namespace: orgNamespace } : {}),
    revision: record?.acl?.revision ?? 0,
    lifecycle: record ? "active" : "missing",
    relations,
    container: null,
    ...(agentPolicy ? { agent_policy: agentPolicy } : {}),
    ...(peopleDefaultRole ? { people_default_role: peopleDefaultRole } : {}),
  };
}

/**
 * decide()'s principal for an authenticated identity. The credential's write
 * scope is its ceiling. Its memberships are one lease per organization the
 * provider reported, each counting only when issued for the identity's own
 * namespace.
 */
export function principalOf(
  identity: Partial<PagesCompactIdentity> | null | undefined,
): AuthzPrincipal {
  const rawActor = (identity as { actor?: { id?: unknown } | null } | null | undefined)?.actor;
  const agentId = typeof rawActor?.id === "string" && rawActor.id.length > 0 ? rawActor.id : null;
  const memberships: Membership[] = [];
  for (const lease of subjects(identity?.organizations)) {
    const leaseExpiresAt = lease?.expiresAt;
    const organization =
      identity?.namespace === lease?.namespace &&
      typeof leaseExpiresAt === "number" &&
      Number.isFinite(leaseExpiresAt) &&
      accountOrganization(lease.namespace, lease.id);
    if (organization && typeof leaseExpiresAt === "number") {
      memberships.push({ type: "organization", id: organization, expires_at: leaseExpiresAt });
      // Human-only in v1: agents never receive organization-admin membership.
      if (!agentId && lease?.role === "admin") {
        memberships.push({
          type: "organization-admin",
          id: organization,
          expires_at: leaseExpiresAt,
        });
      }
    }
  }
  return {
    id: identity?.principal,
    expires_at: identity?.expiresAt,
    can_write: !!identity?.canWrite,
    memberships,
    ...(agentId ? { agent_id: agentId } : {}),
  };
}

/**
 * Whether `identity` holds a current lease for the Page's organization
 * grant: what tells a role held through it from one held through company
 * view, which reach the principal by the same `organization` path.
 */
export function holdsOrganizationGrant(
  metadata: PageMetadataRecord | null | undefined,
  identity: Partial<PagesCompactIdentity> | null | undefined,
  now: number,
): boolean {
  const shared = metadata?.acl?.organizationAccess;
  const id = shared && accountOrganization(shared.namespace, shared.id);
  return !!id && membershipUntil(principalOf(identity), { type: "organization", id }, now) !== null;
}

/**
 * No verified delegation exists in this build. Driver labels (`x-operator`,
 * `x-pages-driver`) are attribution only and never enter the chain.
 */
export const NO_ACTOR_CHAIN: readonly unknown[] = Object.freeze([]);
