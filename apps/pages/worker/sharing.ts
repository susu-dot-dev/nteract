import { identityProvider } from "../identity-provider.ts";
import {
  agentPolicyToPreset,
  isAgentPolicy,
  isAgentPolicyPresetId,
  isAgentRoleOverride,
  isPagePeopleRole,
  isPeopleRole,
  peopleRoleToLinkRole,
  presetToAgentPolicy,
  resolveAgentPolicy,
  type PeopleRole,
} from "../shared/agent-policy.ts";
import { MEMBER_ROLES, pageAccess } from "./access.ts";
import { NO_ACTOR_CHAIN, decide, principalOf, projectObject } from "./authz.ts";
import { HttpError } from "./auth.ts";
import { fingerprint, operationKey } from "./mutations.ts";
import { organizationLeases, organizationProof } from "./organization-memberships.ts";
import { configuredOrganizationAccess } from "./organization-access.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type AccessMetadata = import("./access.ts").AccessMetadata;
export type PageAcl = import("./access.ts").PageAcl;
export type StoredInvite = import("./access.ts").StoredInvite;
export type StoredMemberGrant = import("./access.ts").StoredMemberGrant;
export type LinkRole = import("./authz.ts").LinkRole;
export type DomainIdentity = Partial<import("../types/pages.d.ts").PagesIdentity> & {
  principal: string;
  namespace?: string;
  credentialKind?: string;
};
export type SharingIdentity = DomainIdentity & {
  canWrite?: boolean;
  accountDisplayName?: string | null;
  canShare?: boolean;
};
export type SharingMutationArgs = {
  action?: unknown;
  nonce?: unknown;
  expected_revision?: unknown;
  role?: unknown;
  organization_id?: unknown;
  [key: string]: unknown;
};

const roleValid = (role: unknown): role is LinkRole =>
  typeof role === "string" && MEMBER_ROLES.includes(role as LinkRole);
/**
 * The owner's organization sharing state for a Page or Project record
 * (`acl.organizationAccess` on either): the organizations `identity` proves
 * membership in now, the proof state of each and of the stored grant, the
 * stored grant, and whether the owner can prove it now.
 */
export async function organizationSharing(
  metadata: AccessMetadata,
  identity: SharingIdentity,
  env: PagesEnv = {},
  now: number = Date.now(),
  { isProject = false }: { isProject?: boolean } = {},
) {
  const provider = identityProvider(env);
  const allOrganizationOptions = (
    await organizationLeases(env, identity as import("../types/pages.d.ts").PagesIdentity, now)
  ).map(({ id, name }: { id: string; name: string }) => ({ id, name }));
  const organizationOptions = isProject ? allOrganizationOptions : [];
  const organization = configuredOrganizationAccess(metadata, env);
  const proof = (await organizationProof(
    env,
    identity as import("../types/pages.d.ts").PagesIdentity,
    [
      ...new Set([
        ...organizationOptions.map(({ id }: { id: string }) => id),
        ...(organization ? [organization.id] : []),
      ]),
    ],
    now,
  )) as Record<string, "verified" | "expired" | "missing">;
  // Standalone Pages have no Project agent policy (agents are uncapped unless
  // an explicit per-Page override is set). Pages inside a Project inherit the
  // Project's policy; Projects fall back to the provider's default preset.
  const projectAgentPolicy = isProject
    ? (resolveAgentPolicy(metadata.acl?.agentPolicy, metadata.acl?.agentDefaultRole) ??
      (provider.defaultAgentPolicyPreset
        ? presetToAgentPolicy(provider.defaultAgentPolicyPreset)
        : null))
    : metadata.projectAccess
      ? resolveAgentPolicy(
          metadata.projectAccess.agent_policy,
          metadata.projectAccess.agent_default_role,
        )
      : null;
  const presetId = projectAgentPolicy ? agentPolicyToPreset(projectAgentPolicy) : null;
  const projectOrg = !isProject ? metadata.projectAccess?.organizationAccess : null;
  const projectOrganizationAccess =
    projectOrg && typeof projectOrg.id === "string" && projectOrg.id && roleValid(projectOrg.role)
      ? {
          id: projectOrg.id,
          name:
            typeof projectOrg.name === "string" && projectOrg.name
              ? projectOrg.name
              : projectOrg.id,
          role: projectOrg.role,
        }
      : null;
  const canManageProject =
    !isProject &&
    Boolean(
      metadata.projectAccess &&
      decide(
        principalOf(identity),
        NO_ACTOR_CHAIN,
        {
          type: "project",
          id: metadata.projectAccess.id ?? null,
          revision: metadata.projectAccess.revision ?? 0,
          lifecycle: "active",
          relations: metadata.projectAccess.relations,
          container: null,
          ...(metadata.projectAccess.agent_policy
            ? { agent_policy: metadata.projectAccess.agent_policy }
            : {}),
          ...(metadata.projectAccess.people_default_role
            ? { people_default_role: metadata.projectAccess.people_default_role }
            : {}),
        },
        now,
      ).capabilities.includes("share"),
    );
  const projectPeopleRole: PeopleRole | null = projectOrganizationAccess
    ? isPeopleRole(metadata.projectAccess?.people_default_role)
      ? metadata.projectAccess!.people_default_role!
      : (projectOrganizationAccess.role as PeopleRole)
    : null;
  return {
    emailInvitationsClaimable: false,
    individualSharing: false,
    standaloneSharing: false,
    ...(!isProject && metadata.projectAccess?.id ? { projectId: metadata.projectAccess.id } : {}),
    ...(!isProject && metadata.projectAccess
      ? { projectOrganizationAccess, projectPeopleRole, canManageProject }
      : {}),
    ...(!isProject && isPeopleRole(metadata.acl?.peopleRoleOverride)
      ? { peopleRoleOverride: metadata.acl!.peopleRoleOverride }
      : {}),
    ...(projectAgentPolicy ? { agentPolicy: projectAgentPolicy } : {}),
    ...(presetId ? { agentPolicyPreset: presetId } : {}),
    ...(metadata.acl?.agentRoleOverride
      ? { agentRoleOverride: metadata.acl.agentRoleOverride }
      : {}),
    organizationOptions,
    organizationProof: proof,
    memberSearch: false,
    organizationAccess: organization
      ? { id: organization.id, name: organization.name, role: organization.role }
      : null,
    ...(organization && {
      organizationAccessOwnerVerified: proof[organization.id] === "verified",
    }),
  };
}

export async function sharingProjection(
  metadata: AccessMetadata,
  identity: SharingIdentity,
  env: PagesEnv = {},
  now: number = Date.now(),
) {
  const access = pageAccess(metadata, identity, { now });
  if (!access.canRead) throw new HttpError(403, "You no longer have access to this Page");
  if (!access.canManageAccess) return { access };

  const acl: PageAcl = metadata.acl ?? {};
  const creatorPrincipal =
    typeof metadata.creator?.principal === "string" && metadata.creator.principal.length > 0
      ? metadata.creator.principal
      : metadata.owner;
  return {
    access,
    owner: { principal: creatorPrincipal, displayName: null },
    ...(await organizationSharing(metadata, identity, env, now)),
    members: Object.entries(acl.members ?? {})
      .filter(([, member]) => roleValid(member.role))
      .map(([principal, member]) => ({ principal, ...member })),
    invites: Object.values(acl.invites ?? {}).filter((invite) => invite.expiresAt > now),
  };
}
const isAsciiHandle = (name: string): boolean => /^[a-z0-9._-]+$/i.test(name);

const isEmailLocalPart = (name: string, email: unknown): boolean => {
  if (typeof email !== "string" || !email.includes("@")) return false;
  const localPart = email.trim().split("@")[0]?.toLowerCase();
  return !!localPart && name.toLowerCase() === localPart;
};

/**
 * An explicit open can fill the authenticated recipient's active, bare grant,
 * or upgrade a stored ASCII handle / email local-part fallback to a multi-word
 * full name from the host's identity provider. ACL revision and member
 * generation fence changes to access, which this observation preserves.
 */
export function observeDirectMemberName<T extends AccessMetadata>(
  record: T,
  identity: SharingIdentity,
): T | null {
  const principal = identity.principal;
  const member = record.acl?.members?.[principal];
  const storedName = typeof member?.displayName === "string" && member.displayName.trim();
  const name =
    typeof identity.accountDisplayName === "string" && identity.accountDisplayName.trim();
  if (
    !member ||
    !roleValid(member.role) ||
    !name ||
    name === principal ||
    name.length > 128 ||
    /[@＠\p{Cc}\p{Cf}]/u.test(name) ||
    storedName === name
  )
    return null;
  const isBareGrant = (!storedName || storedName === principal) && !member.email;
  const upgradesUsernameFallback =
    !!storedName &&
    storedName !== principal &&
    /\s/u.test(name) &&
    (isAsciiHandle(storedName) || isEmailLocalPart(storedName, member.email));
  if (!isBareGrant && !upgradesUsernameFallback) return null;
  return {
    ...record,
    acl: {
      ...record.acl,
      members: { ...record.acl?.members, [principal]: { ...member, displayName: name } },
    },
  };
}

/**
 * Both hosts call this on their admission queue. Losing an optional label
 * cannot fail the recipient's read. A later open can fill it again.
 */
export async function rememberDirectMemberName<T extends AccessMetadata>(
  storage: PagesDurableObjectStorage,
  key: string,
  record: T,
  identity: SharingIdentity,
): Promise<T> {
  const named = observeDirectMemberName(record, identity);
  if (!named) return record;
  try {
    await storage.put(key, named);
    if (typeof storage.sync !== "function") throw new TypeError("Storage does not support sync()");
    await storage.sync();
    return named;
  } catch {
    return record;
  }
}

/**
 * The organization grant `set_organization_access` asks for, or null to
 * withdraw it. Choosing an organization, or a new role for the one already
 * set, needs the caller's own current membership in it; withdrawing needs
 * nothing, so an owner can always stop sharing.
 */
async function organizationGrant(
  _acl: PageAcl,
  identity: SharingIdentity,
  args: SharingMutationArgs,
  env: PagesEnv,
  now: number,
): Promise<{ id: string; name: string; namespace: string; role: LinkRole } | null> {
  const id = args.organization_id;
  if (id === null) return null;
  if (typeof id !== "string" || !id) throw new HttpError(400, "Choose an organization");
  if (!roleValid(args.role)) throw new HttpError(400, "Choose Can view, Can comment or Can edit");
  const lease = (
    await organizationLeases(env, identity as import("../types/pages.d.ts").PagesIdentity, now)
  ).find((value: { id: string; name: string; namespace: string }) => value.id === id);
  if (!lease) {
    const proofByOrg = (await organizationProof(
      env,
      identity as import("../types/pages.d.ts").PagesIdentity,
      [id],
      now,
    )) as Record<string, "verified" | "expired" | "missing">;
    const proof = proofByOrg[id];
    throw new HttpError(
      403,
      proof === "expired"
        ? "Your organization membership was last confirmed too long ago. Sign in again with the same account to share with this organization"
        : "Share only with an organization you belong to",
      "organization_proof_required",
    );
  }
  return { id, name: lease.name, namespace: lease.namespace, role: args.role };
}

/**
 * The receipt key `args` records under on a Page.
 */
const pageReceiptKey = async (
  args: SharingMutationArgs,
  identity: SharingIdentity,
): Promise<string> =>
  (await operationKey(args, identity, "page-access")).replace("host/operation/", "");

/**
 * One sharing change to a Page or Project record.
 */
export async function proposeSharingMutation<T extends AccessMetadata>(
  metadata: T,
  identity: SharingIdentity,
  args: SharingMutationArgs,
  now: number = Date.now(),
  env: PagesEnv = {},
  { isProject = false }: { isProject?: boolean } = {},
): Promise<{
  metadata: T;
  receipt: { revision: number; [key: string]: unknown };
  replay: boolean;
}> {
  const canManage = isProject
    ? decide(
        principalOf(identity),
        NO_ACTOR_CHAIN,
        projectObject(metadata),
        now,
      ).capabilities.includes("share")
    : pageAccess(metadata, identity, { now }).canManageAccess;
  if (!canManage) throw new HttpError(403, "Only the owner can manage sharing");
  const key = await pageReceiptKey(args, identity);
  const digest = await fingerprint("page_access", args, identity);
  const previous = metadata.acl?.receipts?.[key];
  if (previous) {
    if (previous.fingerprint !== digest)
      throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
    return { metadata, receipt: previous.receipt, replay: true };
  }
  if (!isProject && args.action === "set_organization_access" && args.organization_id !== null) {
    throw new HttpError(
      403,
      "Standalone Pages are private; move this Page into a Project to share it",
      "standalone_sharing_disabled",
    );
  }
  if (
    typeof args.expected_revision !== "number" ||
    !Number.isSafeInteger(args.expected_revision) ||
    args.expected_revision !== (metadata.acl?.revision ?? 0)
  )
    throw new HttpError(409, "Sharing changed; reload access before editing");

  let acl: PageAcl & {
    revision: number;
    members: Record<string, StoredMemberGrant>;
    invites: Record<string, StoredInvite>;
  } = structuredClone({
    revision: 0,
    members: {},
    invites: {},
    ...metadata.acl,
  });
  acl.invites = Object.fromEntries(
    Object.entries(acl.invites ?? {}).filter(([, invite]) => invite.expiresAt > now),
  );
  if (args.action === "set_organization_access") {
    const currentOrgId = metadata.acl?.organizationAccess?.id ?? null;
    if (
      isProject &&
      args.organization_id !== null &&
      currentOrgId !== null &&
      args.organization_id !== currentOrgId &&
      identity.principal !== metadata.owner
    ) {
      throw new HttpError(403, "Only the Project owner can change the shared organization");
    }
    if (isProject && args.organization_id !== null && isPeopleRole(args.role)) {
      acl.organizationAccess = await organizationGrant(
        acl,
        identity,
        { ...args, role: peopleRoleToLinkRole(args.role) },
        env,
        now,
      );
      if (args.role === "contractor") acl.peopleDefaultRole = "contractor";
      else delete acl.peopleDefaultRole;
    } else {
      acl.organizationAccess = await organizationGrant(acl, identity, args, env, now);
      delete acl.peopleDefaultRole;
    }
    acl.revision++;
  } else if (args.action === "set_agent_policy") {
    if (!isProject) throw new HttpError(400, "Agent policy can only be set on a Project");
    const rawPreset = args.preset;
    const rawPolicy = args.policy;
    if (isAgentPolicyPresetId(rawPreset)) {
      acl.agentPolicy = presetToAgentPolicy(rawPreset);
    } else if (isAgentPolicy(rawPolicy)) {
      acl.agentPolicy = { ...rawPolicy };
    } else {
      throw new HttpError(400, "Choose a valid agent policy preset or policy object");
    }
    delete acl.agentDefaultRole;
    acl.revision++;
  } else if (args.action === "set_agent_default_role") {
    if (!isProject) throw new HttpError(400, "Agent default role can only be set on a Project");
    if (!roleValid(args.role)) throw new HttpError(400, "Choose Read, Read + Comment or Edit");
    const mapped = resolveAgentPolicy(null, args.role);
    if (!mapped) throw new HttpError(400, "Choose Read, Read + Comment or Edit");
    acl.agentPolicy = mapped;
    delete acl.agentDefaultRole;
    acl.revision++;
  } else if (args.action === "set_agent_role_override") {
    if (isProject) throw new HttpError(400, "Use set_agent_policy on a Project");
    const override =
      args.role === null ? null : args.preset !== undefined ? args.preset : args.role;
    if (override !== null && !isAgentRoleOverride(override))
      throw new HttpError(
        400,
        "Choose Reader, Reviewer, Contractor, Co-author, Editor or Project default",
      );
    if (override === null) delete acl.agentRoleOverride;
    else acl.agentRoleOverride = override;
    acl.revision++;
  } else if (args.action === "set_people_role_override") {
    if (isProject) throw new HttpError(400, "Use set_organization_access on a Project");
    if (args.role !== null && !metadata.projectAccess)
      throw new HttpError(400, "Move this Page into a Project before setting a People role");
    const hasProjectPeople = Boolean(
      metadata.projectAccess?.organizationAccess ||
      metadata.projectAccess?.relations?.editor?.length ||
      metadata.projectAccess?.relations?.commenter?.length ||
      metadata.projectAccess?.relations?.viewer?.length,
    );
    if (args.role !== null && !hasProjectPeople)
      throw new HttpError(400, "Share this Project before setting a Page People override");
    if (args.role !== null && !isPagePeopleRole(args.role))
      throw new HttpError(400, "Choose Reader, Reviewer, Editor or Project default");
    if (args.role === null) delete acl.peopleRoleOverride;
    else acl.peopleRoleOverride = args.role;
    acl.revision++;
  } else throw new HttpError(400, "Unknown sharing action");
  acl.invites = Object.fromEntries(
    Object.entries(acl.invites ?? {}).filter(([, invite]) => invite.expiresAt > now),
  );
  const receipt = { revision: acl.revision };
  // A bounded retry window must never prevent the owner from revoking access.
  // Evicted requests still carry an old expected_revision and cannot reapply.

  const receipts: Record<string, import("./access.ts").SharingReceiptRecord> = {
    ...acl.receipts,
    [key]: { fingerprint: digest, receipt },
  };
  const oldestFirst = Object.keys(receipts).sort(
    (a, b) => receipts[a].receipt.revision - receipts[b].receipt.revision,
  );
  for (const oldKey of oldestFirst.slice(0, Math.max(0, oldestFirst.length - 256)))
    delete receipts[oldKey];
  acl = { ...acl, receipts };
  return { metadata: { ...metadata, acl }, receipt, replay: false };
}
