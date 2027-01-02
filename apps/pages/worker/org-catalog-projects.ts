/**
 * Organization-hosted Project lifecycle & access operations executed inside the
 * `OrgCatalog` Durable Object (PR 2).
 *
 * Zero dual-writing to legacy personal `Catalog` or `Space` Durable Objects:
 * every Project lives solely in `OrgCatalog(org_id)` SQLite storage plus its
 * content `Page` Durable Object and normative D1 routing
 * (`pages_catalog_org_project_routes`).
 */
import { identityProvider } from "../identity-provider.ts";
import { titleLengthWarning } from "../model/title-length-warning.ts";
import { presetToAgentPolicy } from "../shared/agent-policy.ts";
import type { PagesD1Database, PagesDurableObjectStorage } from "../types/pages.d.ts";
import {
  type AuthenticatedPagesIdentity,
  HttpError,
  errorResponse,
  json,
  logFailure,
  requireAccessActionScope,
  requireAccessInspection,
  requireWrite,
} from "./auth.ts";
import {
  type AclRecord,
  type Capability,
  NO_ACTOR_CHAIN,
  decide,
  principalOf,
  projectObject,
} from "./authz.ts";
import {
  type CatalogEnv,
  SHORT_CURSOR_MAX_LENGTH,
  openCursor,
  sealCursor,
} from "./catalog-index.ts";
import { forwarded } from "./gateway-forward.ts";
import { CONTENT_IMPACT_PATH, refusalOf } from "./host-support.ts";
import { fingerprint, operationKey } from "./mutations.ts";
import {
  type OrgCatalogStorage,
  type OrgOperationRow,
  type OrgProjectRow,
  deleteOperation,
  hasProjectRow,
  listActiveProjects,
  listProjectPageIds,
  orgProjectVisibility,
  parseOrgProjectAcl,
  projectHasPages,
  readOperation,
  readProjectPageCount,
  readProjectPageCounts,
  readProjectRow,
  readQuotaState,
  writeOperation,
} from "./org-catalog-sql.ts";
import { registerOrgProjectRoute, tombstoneOrgProjectRoute } from "./org-project-routes.ts";
import {
  type ForwardedOrgQuota,
  parseForwardedOrgQuota,
  quotaUnavailableError,
} from "./org-quota.ts";
import { quotaError } from "./page-quota.ts";
import { SPACE_DELETION_HEADER } from "./project-access.ts";
import { normalizeOrgId } from "./quota-rule-match.ts";
import { type SharingIdentity, organizationSharing, proposeSharingMutation } from "./sharing.ts";
import { PROJECT_NOT_EMPTY } from "./space-lifecycle.ts";
import {
  type NamedNamespace,
  type PageAcl,
  type ProjectAccessInput,
  newSpaceId,
  projectContentMarkdown,
  publicProjectAccess,
  publicSpace,
  requireSpaceIdArgument,
  spaceNotFound,
  validateSpaceDeletion,
  validateSpaceInput,
} from "./spaces.ts";
import {
  bindingOf,
  checkPreviewToken,
  collaboratorsOf,
  issuePreviewToken,
  pendingInvitations,
} from "./trash.ts";

/** Internal response header marking whether a `project_id` belongs to `OrgCatalog`. */
export const PROJECT_HOME_HEADER = "x-pages-project-home";

export type OrgProjectsHostContext = {
  env: {
    DB?: PagesD1Database;
    PAGES?: NamedNamespace;
    [key: string]: unknown;
  };
  storage: OrgCatalogStorage & { sync?(): Promise<void> };
  orgId: string;
  now: () => number;
  waitUntil(promise: Promise<unknown>): void;
  scheduleSweep(): Promise<void>;
  scheduleQuotaSync(orgId: string): void;
};

export type OrgProjectRecord = {
  space_id: string;
  org_id: string;
  org_namespace: string;
  owner: string;
  agent_id: string | null;
  visibility: "private" | "organization";
  title: string;
  description: string;
  document_id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  content_updated_at: string | null;
  acl: PageAcl;
};

type CreateIntent = {
  projectId: string;
  documentId: string;
  title: string;
  description: string;
  visibility: "private" | "organization";
  owner: string;
  agentId: string | null;
  orgNamespace: string;
  createdAt: string;
  routeRegistered?: boolean;
};

type UpdateIntent = {
  spaceId: string;
  documentId: string;
  expectedRevision: number;
  title?: string;
  description?: string;
  previousTitle: string;
  receipt: Record<string, unknown>;
};

type DeleteIntent = {
  spaceId: string;
  documentId: string;
  deletionId: string;
  previewToken: string;
  trashKey: string;
  phase: "reserved" | "deleting" | "content_trashed" | "content_purged";
  contentRevision?: number;
  heads?: string[] | null;
  commentHeads?: string[] | null;
  purge?: { key: string; token: string };
  deletedAt?: string;
};

/** Attach `x-pages-project-home: hit | miss` without touching status or body. */
export function withProjectHome(response: Response, hit: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set(PROJECT_HOME_HEADER, hit ? "hit" : "miss");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function orgLeaseFor(identity: AuthenticatedPagesIdentity, orgId: string, now: number) {
  const leases = identity.organizations;
  if (!Array.isArray(leases)) return null;
  for (const lease of leases) {
    if (
      lease?.namespace === identity.namespace &&
      normalizeOrgId(lease.id) === orgId &&
      typeof lease.expiresAt === "number" &&
      Number.isFinite(lease.expiresAt) &&
      lease.expiresAt > now
    ) {
      return lease;
    }
  }
  return null;
}

export function hasLiveOrgLease(
  identity: AuthenticatedPagesIdentity,
  orgId: string,
  now: number,
): boolean {
  return orgLeaseFor(identity, orgId, now) !== null;
}

export function sqlPreviewStorage(storage: OrgCatalogStorage): PagesDurableObjectStorage {
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const rows = storage.sql
        .exec<{ value: ArrayBuffer }>("SELECT value FROM org_catalog_secrets WHERE name = ?", key)
        .toArray();
      if (rows.length === 0) return undefined;
      const raw = rows[0].value as unknown;
      const bytes =
        raw instanceof Uint8Array
          ? new Uint8Array(raw)
          : raw instanceof ArrayBuffer
            ? new Uint8Array(raw.slice(0))
            : undefined;
      return bytes as unknown as T;
    },
    async put(key: string, value: unknown): Promise<void> {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array();
      storage.sql.exec(
        `INSERT INTO org_catalog_secrets (name, value) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
        key,
        bytes,
      );
    },
  } as PagesDurableObjectStorage;
}

export function rawProjectAcl(row: OrgProjectRow, orgId: string): PageAcl {
  return parseOrgProjectAcl(row.acl_json, orgId, row.org_namespace) as PageAcl;
}

export function orgProjectRecord(
  row: OrgProjectRow,
  orgId: string,
  env: OrgProjectsHostContext["env"],
): OrgProjectRecord {
  const storedAcl = rawProjectAcl(row, orgId);
  const preset =
    storedAcl.agentPolicy || storedAcl.agentDefaultRole
      ? null
      : identityProvider(env).defaultAgentPolicyPreset;
  const acl: PageAcl = preset
    ? { ...storedAcl, agentPolicy: presetToAgentPolicy(preset) }
    : storedAcl;
  return {
    space_id: row.project_id,
    org_id: orgId,
    org_namespace: row.org_namespace,
    owner: row.owner,
    agent_id: row.agent_id,
    visibility: orgProjectVisibility(storedAcl as AclRecord),
    title: row.title,
    description: row.description ?? "",
    document_id: row.document_id,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    content_updated_at: row.content_updated_at,
    acl,
  };
}

export function projectDecision(
  record: OrgProjectRecord,
  identity: AuthenticatedPagesIdentity,
  now: number,
) {
  return decide(principalOf(identity), NO_ACTOR_CHAIN, projectObject(record), now);
}

export function projectCan(
  record: OrgProjectRecord,
  identity: AuthenticatedPagesIdentity,
  capability: Capability,
  now: number,
): boolean {
  return projectDecision(record, identity, now).capabilities.includes(capability);
}

export function publicOrgProject(
  record: OrgProjectRecord,
  identity: AuthenticatedPagesIdentity,
  pageCount: number,
  now: number,
) {
  const decision = decide(principalOf(identity), NO_ACTOR_CHAIN, projectObject(record), now);
  const base = publicSpace(record, identity);
  return {
    ...base,
    role: decision.basis.relation ?? "none",
    can_manage_access: decision.capabilities.includes("share"),
    can_delete: decision.capabilities.includes("trash"),
    can_create_pages: decision.capabilities.includes("create_items"),
    visibility: record.visibility,
    content_updated_at: record.content_updated_at ?? null,
    page_count: pageCount,
    legacy: false,
  };
}

export function requireOrgQuotaRoom(
  orgQuota: ForwardedOrgQuota | null,
  localActiveCount = 0,
): void {
  if (!orgQuota || orgQuota.unavailable) throw quotaUnavailableError();
  const effectiveCount = Math.max(orgQuota.active_count, localActiveCount);
  if (effectiveCount >= orgQuota.limit) {
    throw quotaError("page/", { limit: orgQuota.limit, count: effectiveCount });
  }
}

function normalizeStoredAclForSql(acl: PageAcl): PageAcl {
  const { receipts: _receipts, ...clean } = acl;
  return {
    revision: clean.revision ?? 0,
    members: clean.members ?? {},
    invites: clean.invites ?? {},
    organizationAccess: clean.organizationAccess ?? null,
    ...(clean.agentPolicy ? { agentPolicy: clean.agentPolicy } : {}),
    ...(clean.agentDefaultRole ? { agentDefaultRole: clean.agentDefaultRole } : {}),
    ...(clean.peopleDefaultRole ? { peopleDefaultRole: clean.peopleDefaultRole } : {}),
  };
}

/** Direct best-effort fanout notifying the Project's content doc and every non-deleted Page in it. */
function notifyOrgProjectAccessChanged(
  host: OrgProjectsHostContext,
  projectId: string,
  documentId: string,
): void {
  const pages = host.env.PAGES;
  if (!pages) return;
  const targets = new Set<string>([documentId, ...listProjectPageIds(host.storage, projectId)]);
  const work = Promise.allSettled(
    [...targets].map((pageId) =>
      pages.getByName(pageId).fetch(
        new Request("https://pages.internal/internal/project-access-changed", {
          method: "POST",
          signal: AbortSignal.timeout(5_000),
        }),
      ),
    ),
  );
  host.waitUntil(work);
}

/** Read-only internal content mapping (`POST /internal/project-content`). */
export function handleProjectContent(
  host: OrgProjectsHostContext,
  body: Record<string, unknown>,
): Response {
  const projectId = requireSpaceIdArgument(body.project_id ?? body.space_id);
  const row = readProjectRow(host.storage, projectId);
  if (!row) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);
  if (row.state !== "active")
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  return withProjectHome(
    json({
      found: true,
      org_id: host.orgId,
      project_id: row.project_id,
      document_id: row.document_id,
      owner: row.owner,
      state: row.state,
    }),
    true,
  );
}

/** Read-only `get_space` (`get_project`). Always sets `x-pages-project-home`. */
export function handleOrgGetSpace(
  host: OrgProjectsHostContext,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
): Response {
  const spaceId = requireSpaceIdArgument(args.space_id);
  if (Object.keys(args).some((name) => name !== "space_id" && name !== "include_capabilities"))
    throw new HttpError(400, "get_project takes only project_id");
  const row = readProjectRow(host.storage, spaceId);
  if (!row) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);
  if (row.state === "pending") {
    return withProjectHome(
      json(
        {
          error:
            "This Project is still being created. Retry create_project with the same nonce and arguments.",
          code: "project_pending",
        },
        409,
      ),
      true,
    );
  }
  if (row.state !== "active")
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  const now = host.now();
  const record = orgProjectRecord(row, host.orgId, host.env);
  if (!hasLiveOrgLease(identity, host.orgId, now) || !projectCan(record, identity, "read", now)) {
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  }
  const body = publicOrgProject(record, identity, readProjectPageCount(host.storage, spaceId), now);
  return withProjectHome(
    json(
      args.include_capabilities === true
        ? { ...body, can_edit: projectCan(record, identity, "edit", now) }
        : body,
    ),
    true,
  );
}

/** Read-only `list_spaces` (`list_projects`). Returns `legacy: false` and exact `page_count`. */
export async function handleOrgListSpaces(
  host: OrgProjectsHostContext,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
): Promise<Response> {
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw new HttpError(400, "Invalid list arguments", "invalid_list_arguments");
  const limit = args.limit ?? 50;
  if (
    typeof limit !== "number" ||
    (args.limit !== undefined && args.limit !== null && !Number.isSafeInteger(args.limit)) ||
    limit < 1 ||
    limit > 100
  )
    throw new HttpError(400, "limit must be an integer from 1 to 100", "invalid_list_arguments");
  if (args.cursor !== undefined && args.cursor !== null && typeof args.cursor !== "string")
    throw new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
  const now = host.now();
  if (!hasLiveOrgLease(identity, host.orgId, now)) {
    return json({ spaces: [], limit, next_cursor: null, principal: identity.principal });
  }
  const context = {
    principal: identity.principal,
    needle: null,
    inTrash: false,
    scope: "org-spaces",
  };
  const after = args.cursor
    ? await openCursor(host.env as CatalogEnv, context, args.cursor, undefined, {
        maxLength: SHORT_CURSOR_MAX_LENGTH,
      })
    : null;
  const rows = listActiveProjects(host.storage);
  const pageCounts = readProjectPageCounts(host.storage);
  const visible = rows
    .map((row) => orgProjectRecord(row, host.orgId, host.env))
    .filter((record) => projectCan(record, identity, "read", now))
    .filter(
      (record) =>
        !after ||
        record.updated_at < after.updated_at ||
        (record.updated_at === after.updated_at && record.space_id < after.page_id),
    );
  const page = visible
    .slice(0, limit)
    .map((record) => publicOrgProject(record, identity, pageCounts.get(record.space_id) ?? 0, now));
  const last = visible[limit - 1];
  return json({
    spaces: page,
    limit,
    next_cursor:
      visible.length > limit
        ? await sealCursor(host.env as CatalogEnv, context, {
            updated_at: last.updated_at,
            page_id: last.space_id,
          })
        : null,
    principal: identity.principal,
  });
}

/** Read-only `get_project_access`. Always sets `x-pages-project-home`. */
export async function handleOrgGetProjectAccess(
  host: OrgProjectsHostContext,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
): Promise<Response> {
  requireAccessInspection(identity);
  const spaceId = requireSpaceIdArgument(args.space_id);
  const row = readProjectRow(host.storage, spaceId);
  if (!row) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);
  if (row.state !== "active")
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  const now = host.now();
  const record = orgProjectRecord(row, host.orgId, host.env);
  if (!hasLiveOrgLease(identity, host.orgId, now) || !projectCan(record, identity, "read", now)) {
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  }
  if (!projectCan(record, identity, "share", now)) {
    return withProjectHome(
      errorResponse(new HttpError(403, "Only the Project owner can manage access"), "org-catalog"),
      true,
    );
  }
  const roster = publicProjectAccess(record as ProjectAccessInput);
  const sharing = await organizationSharing(
    { ...record, pageId: record.space_id },
    identity as unknown as SharingIdentity,
    host.env,
    now,
    { isProject: true },
  );
  return withProjectHome(
    json({
      ...roster,
      ...sharing,
      organizationAccess: roster.organizationAccess,
      can_make_private: record.visibility !== "organization",
    }),
    true,
  );
}

/** Write-queued `create_space` (`create_project`). Zero dual-writes to legacy DOs. */
export async function handleOrgCreateSpace(
  host: OrgProjectsHostContext,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
  rawOrgQuota: unknown,
): Promise<Response> {
  requireWrite(identity);
  const { title, description } = validateSpaceInput(args, { creating: true });
  const rawVisibility = args.visibility;
  if (
    rawVisibility !== undefined &&
    rawVisibility !== "private" &&
    rawVisibility !== "organization"
  )
    throw new HttpError(400, "Choose private or organization visibility");
  const provider = identityProvider(host.env);
  if (rawVisibility === "organization" && !provider.organizations) {
    throw new HttpError(
      400,
      "This deployment does not support organization sharing",
      "invalid_arguments",
    );
  }
  const key = await operationKey(args, identity, "org-catalog");
  const digest = await fingerprint("create_space", args, identity);
  const existingOp = readOperation(host.storage, key);
  if (existingOp) {
    if (existingOp.fingerprint !== digest)
      throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
    if (existingOp.state === "completed" || existingOp.state === "superseded") {
      return json(JSON.parse(existingOp.result_json!));
    }
  }

  let intent: CreateIntent;
  const now = host.now();
  if (!host.env.DB) {
    throw new HttpError(503, "Project routing database is unavailable");
  }
  const pages = host.env.PAGES;
  if (!pages) throw new HttpError(503, "Page service is unavailable");
  if (existingOp) {
    intent = JSON.parse(existingOp.result_json!) as CreateIntent;
  } else {
    const lease = orgLeaseFor(identity, host.orgId, now);
    if (!lease) {
      throw new HttpError(
        403,
        "Sign in again to verify your organization membership before creating a Project",
        "organization_proof_required",
      );
    }
    if (!lease.namespace) {
      throw new HttpError(
        403,
        "Sign in again to verify your organization namespace before creating a Project",
        "organization_proof_required",
      );
    }
    const orgQuota = parseForwardedOrgQuota(rawOrgQuota);
    requireOrgQuotaRoom(orgQuota, readQuotaState(host.storage).active_count);

    const shareWithOrg =
      rawVisibility === "organization" ||
      (rawVisibility === undefined && provider.defaultOrganizationShare !== null);
    const visibility: "private" | "organization" = shareWithOrg ? "organization" : "private";
    const createdAt = new Date(now).toISOString();
    const projectId = newSpaceId();
    const documentId = crypto.randomUUID();
    const agentId =
      typeof identity.actor?.id === "string" && identity.actor.id ? identity.actor.id : null;
    const acl: PageAcl = normalizeStoredAclForSql({
      revision: 0,
      members: {},
      invites: {},
      organizationAccess: shareWithOrg
        ? {
            id: host.orgId,
            name: lease.name,
            namespace: lease.namespace,
            role: provider.defaultOrganizationShare ?? "editor",
          }
        : null,
      ...(provider.defaultAgentPolicyPreset
        ? { agentPolicy: presetToAgentPolicy(provider.defaultAgentPolicyPreset) }
        : {}),
    });

    intent = {
      projectId,
      documentId,
      title: title as string,
      description: description ?? "",
      visibility,
      owner: identity.principal,
      agentId,
      orgNamespace: lease.namespace,
      createdAt,
    };

    host.storage.transactionSync(() => {
      host.storage.sql.exec(
        `INSERT INTO projects
           (project_id, document_id, title, description, owner, agent_id, org_namespace,
            revision, acl_json, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'pending', ?, ?)`,
        projectId,
        documentId,
        intent.title,
        intent.description,
        intent.owner,
        intent.agentId,
        intent.orgNamespace,
        JSON.stringify(acl),
        createdAt,
        createdAt,
      );
      writeOperation(host.storage, {
        op_key: key,
        op_type: "create_space",
        fingerprint: digest,
        state: "reserved",
        result_json: JSON.stringify(intent),
        created_at: createdAt,
        updated_at: createdAt,
      });
    });
  }

  // Step 1: Create the content Page DO first (calls back to /internal/creation-check
  // on the read lane) so a `before-intent` rejection never leaves an orphan D1 route.
  if (!intent.routeRegistered) {
    const createPageRes = await pages.getByName(intent.documentId).fetch(
      forwarded(request, "/internal/create", {
        page_id: intent.documentId,
        org_id: host.orgId,
        title: intent.title,
        markdown: projectContentMarkdown(intent.description),
      }),
    );
    if (!createPageRes.ok) {
      if (createPageRes.headers.get("x-pages-create-rejected") === "before-intent") {
        host.storage.transactionSync(() => {
          host.storage.sql.exec(
            "DELETE FROM projects WHERE project_id = ? AND state = 'pending'",
            intent.projectId,
          );
          deleteOperation(host.storage, key);
        });
        host.scheduleQuotaSync(host.orgId);
      }
      return createPageRes;
    }
    await createPageRes.body?.cancel();

    // Step 2: Register immutable D1 route only after the content Page DO succeeded,
    // before activating.
    await registerOrgProjectRoute(host.env.DB, {
      projectId: intent.projectId,
      orgId: host.orgId,
      createdAt: intent.createdAt,
    });
    intent.routeRegistered = true;
    writeOperation(host.storage, {
      op_key: key,
      op_type: "create_space",
      fingerprint: digest,
      state: "forwarded",
      result_json: JSON.stringify(intent),
      created_at: existingOp?.created_at ?? intent.createdAt,
      updated_at: new Date(host.now()).toISOString(),
    });
  }

  // Step 3: Flip pending -> active and record completed receipt atomically.
  const settledAt = new Date(host.now()).toISOString();
  const receipt = host.storage.transactionSync(() => {
    host.storage.sql.exec(
      "UPDATE projects SET state = 'active' WHERE project_id = ? AND state = 'pending'",
      intent.projectId,
    );
    const activeRow = readProjectRow(host.storage, intent.projectId);
    if (!activeRow || activeRow.state !== "active") {
      throw new HttpError(500, "Failed to activate created Project");
    }
    const record = orgProjectRecord(activeRow, host.orgId, host.env);
    const tooLong = titleLengthWarning(intent.title, "project");
    const body = {
      ...publicOrgProject(record, identity, 0, host.now()),
      ...(tooLong && { warnings: [tooLong] }),
    };
    writeOperation(host.storage, {
      op_key: key,
      op_type: "create_space",
      fingerprint: digest,
      state: "completed",
      result_json: JSON.stringify(body),
      created_at: intent.createdAt,
      updated_at: settledAt,
    });
    return body;
  });
  host.scheduleQuotaSync(host.orgId);
  return json(receipt);
}

/** Write-queued `update_space` (`update_project`). Fences `projects.revision` only. */
export async function handleOrgUpdateSpace(
  host: OrgProjectsHostContext,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
): Promise<Response> {
  requireWrite(identity);
  const { title, description } = validateSpaceInput(args, { creating: false });
  const spaceId = requireSpaceIdArgument(args.space_id);
  const row = readProjectRow(host.storage, spaceId);
  if (!row) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);

  const key = await operationKey(args, identity, "org-catalog");
  const digest = await fingerprint(
    "update_space",
    { space_id: spaceId, title, description, expected_revision: args.expected_revision },
    identity,
  );
  const existingOp = readOperation(host.storage, key);
  if (existingOp) {
    if (existingOp.fingerprint !== digest)
      return withProjectHome(
        errorResponse(
          new HttpError(409, "This nonce was used for a different request", "nonce_conflict"),
          "org-catalog",
        ),
        true,
      );
    if (existingOp.state === "completed" || existingOp.state === "superseded") {
      return withProjectHome(json(JSON.parse(existingOp.result_json!)), true);
    }
  }

  let intent: UpdateIntent;
  const resumed = existingOp !== null;
  let opCreatedAt = existingOp?.created_at ?? "";
  if (existingOp) {
    if (row.state !== "active")
      return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
    const now = host.now();
    const record = orgProjectRecord(row, host.orgId, host.env);
    if (!hasLiveOrgLease(identity, host.orgId, now) || !projectCan(record, identity, "read", now)) {
      return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
    }
    if (!projectCan(record, identity, "edit", now)) {
      return withProjectHome(
        errorResponse(new HttpError(403, "Only the Project owner can update it"), "org-catalog"),
        true,
      );
    }
    intent = JSON.parse(existingOp.result_json!) as UpdateIntent;
  } else {
    if (row.state !== "active")
      return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
    const now = host.now();
    const record = orgProjectRecord(row, host.orgId, host.env);
    if (!hasLiveOrgLease(identity, host.orgId, now) || !projectCan(record, identity, "read", now)) {
      return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
    }
    if (!projectCan(record, identity, "edit", now)) {
      return withProjectHome(
        errorResponse(new HttpError(403, "Only the Project owner can update it"), "org-catalog"),
        true,
      );
    }
    if (args.expected_revision !== row.revision) {
      return withProjectHome(
        errorResponse(
          new HttpError(
            409,
            "Project changed; get_project again and retry with its revision",
            "project_revision_conflict",
          ),
          "org-catalog",
        ),
        true,
      );
    }

    const updatedAt = new Date(now).toISOString();
    opCreatedAt = updatedAt;
    const previousTitle = row.title;
    intent = host.storage.transactionSync(() => {
      const nextTitle = title !== undefined ? title : row.title;
      const nextDescription = description !== undefined ? description : (row.description ?? "");
      host.storage.sql.exec(
        `UPDATE projects
         SET title = ?, description = ?, revision = revision + 1, updated_at = ?
         WHERE project_id = ? AND revision = ? AND state = 'active'`,
        nextTitle,
        nextDescription,
        updatedAt,
        spaceId,
        row.revision,
      );
      const nextRow = readProjectRow(host.storage, spaceId);
      if (!nextRow || nextRow.revision !== row.revision + 1) {
        throw new HttpError(
          409,
          "Project changed; get_project again and retry with its revision",
          "project_revision_conflict",
        );
      }
      const nextRecord = orgProjectRecord(nextRow, host.orgId, host.env);
      const pageCount = readProjectPageCount(host.storage, spaceId);
      const tooLong =
        nextRow.title !== previousTitle
          ? titleLengthWarning(nextRow.title, "project_update")
          : null;
      const receipt = {
        ...publicOrgProject(nextRecord, identity, pageCount, now),
        ...(tooLong && { warnings: [tooLong] }),
      };
      const stored: UpdateIntent = {
        spaceId,
        documentId: nextRow.document_id,
        expectedRevision: args.expected_revision as number,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        previousTitle,
        receipt,
      };
      writeOperation(host.storage, {
        op_key: key,
        op_type: "update_space",
        fingerprint: digest,
        state: title !== undefined ? "forwarded" : "completed",
        result_json: JSON.stringify(title !== undefined ? stored : receipt),
        created_at: updatedAt,
        updated_at: updatedAt,
      });
      return stored;
    });
  }

  let receipt = intent.receipt;
  if (intent.title !== undefined) {
    const warning = await retitleOrgContent(host, request, intent, resumed);
    if (warning) {
      const priorWarnings = Array.isArray(receipt.warnings) ? receipt.warnings : [];
      receipt = { ...receipt, warnings: [...priorWarnings, warning] };
    }
    writeOperation(host.storage, {
      op_key: key,
      op_type: "update_space",
      fingerprint: digest,
      state: "completed",
      result_json: JSON.stringify(receipt),
      created_at: opCreatedAt || new Date(host.now()).toISOString(),
      updated_at: new Date(host.now()).toISOString(),
    });
  }
  return withProjectHome(json(receipt), true);
}

const RETITLE_ATTEMPTS = 3;

async function retitleOrgContent(
  host: OrgProjectsHostContext,
  request: Request,
  intent: UpdateIntent,
  resumed: boolean,
): Promise<Record<string, unknown> | undefined> {
  const pages = host.env.PAGES;
  const title = intent.receipt.title;
  if (!pages || typeof title !== "string") return;
  const currentRow = readProjectRow(host.storage, intent.spaceId);
  if (!currentRow || currentRow.state !== "active") return;
  if (resumed && currentRow.revision !== intent.receipt.revision) return;

  const page = pages.getByName(intent.documentId);
  const tool = (operation: string, toolArgs: Record<string, unknown>) =>
    page.fetch(
      forwarded(request, "/internal/tool", {
        operation,
        arguments: { page_id: intent.documentId, ...toolArgs },
      }),
    );
  const unchanged = (code: unknown) => ({
    code: "project_header_title_unchanged",
    ...(typeof code === "string" && { reason: code }),
    suggested_action:
      "The Project was renamed, but its header still shows the old title. Set it with edit_page (project_id, set_title).",
  });
  for (let attempt = 0; attempt < RETITLE_ATTEMPTS; attempt++) {
    const read = await tool("read_page", { include_content: false, comments: "none" });
    if (read.status >= 500) throw new HttpError(503, "Project content unavailable; retry");
    const content = asObject(await read.json());
    if (!read.ok) return unchanged(content.code);
    if (content.title === title) return;
    if (resumed && content.title !== intent.previousTitle) return;
    const edited = await tool("edit_page", {
      revision: content.revision,
      nonce: `pu_${crypto.randomUUID()}`,
      operations: [{ op: "set_title", title }],
    });
    if (edited.ok) {
      await edited.body?.cancel();
      return;
    }
    if (edited.status >= 500) throw new HttpError(503, "Project content unavailable; retry");
    const failure = asObject(await edited.json());
    if (failure.code !== "stale_revision") return unchanged(failure.code);
  }
  throw new HttpError(503, "Project content kept changing; retry");
}

/** Write-queued `manage_project_access`. Fences `acl_json.revision` only. */
export async function handleOrgManageProjectAccess(
  host: OrgProjectsHostContext,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
): Promise<Response> {
  requireAccessActionScope(identity, args.action);
  requireWrite(identity);
  const spaceId = requireSpaceIdArgument(args.space_id);
  const row = readProjectRow(host.storage, spaceId);
  if (!row) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);
  if (row.state !== "active")
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  const now = host.now();
  const record = orgProjectRecord(row, host.orgId, host.env);
  if (!hasLiveOrgLease(identity, host.orgId, now) || !projectCan(record, identity, "read", now)) {
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  }
  if (!projectCan(record, identity, "share", now)) {
    return withProjectHome(
      errorResponse(new HttpError(403, "Only the Project owner can manage access"), "org-catalog"),
      true,
    );
  }
  if (
    typeof args.action !== "string" ||
    !["set_organization_access", "set_agent_policy", "set_agent_default_role"].includes(args.action)
  ) {
    return withProjectHome(
      errorResponse(
        new HttpError(
          400,
          "Choose set_organization_access, set_agent_policy or set_agent_default_role",
        ),
        "org-catalog",
      ),
      true,
    );
  }
  const allowed = [
    "space_id",
    "read",
    "action",
    "organization_id",
    "role",
    "preset",
    "policy",
    "expected_revision",
    "nonce",
  ];
  if (Object.keys(args).some((key) => !allowed.includes(key))) {
    return withProjectHome(
      errorResponse(new HttpError(400, "Unsupported Project sharing argument"), "org-catalog"),
      true,
    );
  }
  let normalizedArgs = args;
  if (args.action === "set_organization_access") {
    if (args.organization_id === null || args.organization_id === undefined) {
      if (record.visibility === "organization") {
        return withProjectHome(
          errorResponse(
            new HttpError(
              409,
              "Once an organization Project is shared with the organization, it cannot be made private",
              "project_visibility_irreversible",
            ),
            "org-catalog",
          ),
          true,
        );
      }
    } else {
      const requestedOrgId = normalizeOrgId(args.organization_id);
      if (!requestedOrgId || requestedOrgId !== host.orgId) {
        return withProjectHome(
          errorResponse(
            new HttpError(
              403,
              "Organization-hosted Projects can only be shared with their own organization",
              "org_mismatch",
            ),
            "org-catalog",
          ),
          true,
        );
      }
      normalizedArgs = { ...args, organization_id: requestedOrgId };
    }
  }

  const key = await operationKey(normalizedArgs, identity, "org-project-access");
  const digest = await fingerprint(
    "project_access",
    {
      space_id: normalizedArgs.space_id,
      action: normalizedArgs.action,
      organization_id: normalizedArgs.organization_id,
      role: normalizedArgs.role,
      preset: normalizedArgs.preset,
      policy: normalizedArgs.policy,
      expected_revision: normalizedArgs.expected_revision,
    },
    identity,
  );
  const previous = readOperation(host.storage, key);
  if (previous) {
    if (previous.fingerprint !== digest) {
      return withProjectHome(
        errorResponse(
          new HttpError(409, "This nonce was used for a different request", "nonce_conflict"),
          "org-catalog",
        ),
        true,
      );
    }
    const receipt = asObject(JSON.parse(previous.result_json!));
    return withProjectHome(json({ revision: receipt.revision ?? 0 }), true);
  }

  const observedAclRevision = rawProjectAcl(row, host.orgId).revision ?? 0;
  const proposed = await proposeSharingMutation(
    { ...record, pageId: record.space_id },
    identity as unknown as SharingIdentity,
    normalizedArgs,
    now,
    host.env,
    { isProject: true },
  );
  const nextAcl = normalizeStoredAclForSql(proposed.metadata.acl ?? {});
  const receipt = { revision: proposed.receipt.revision };
  const updatedAt = new Date(now).toISOString();
  host.storage.transactionSync(() => {
    host.storage.sql.exec(
      `UPDATE projects
       SET acl_json = ?
       WHERE project_id = ?
         AND state = 'active'
         AND COALESCE(CAST(json_extract(acl_json, '$.revision') AS INTEGER), 0) = ?`,
      JSON.stringify(nextAcl),
      spaceId,
      observedAclRevision,
    );
    const updatedRow = readProjectRow(host.storage, spaceId);
    if (
      !updatedRow ||
      updatedRow.state !== "active" ||
      (rawProjectAcl(updatedRow, host.orgId).revision ?? 0) !== proposed.receipt.revision
    ) {
      throw new HttpError(
        409,
        "Access settings changed; reload and retry with the current revision",
        "stale_revision",
      );
    }
    writeOperation(host.storage, {
      op_key: key,
      op_type: "manage_project_access",
      fingerprint: digest,
      state: "completed",
      result_json: JSON.stringify(receipt),
      created_at: updatedAt,
      updated_at: updatedAt,
    });
  });
  notifyOrgProjectAccessChanged(host, spaceId, row.document_id);
  return withProjectHome(json(receipt), true);
}

/** Write-queued `delete_project` (`preview` + durable 2-DO `confirm` state machine). */
export async function handleOrgDeleteSpace(
  host: OrgProjectsHostContext,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
): Promise<Response> {
  requireWrite(identity);
  const action = validateSpaceDeletion(args);
  const spaceId = requireSpaceIdArgument(args.space_id);
  const row = readProjectRow(host.storage, spaceId);
  if (!row) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);

  let key: string | undefined;
  let digest: string | undefined;
  let existingOp = null;
  if (action === "confirm") {
    key = await operationKey(args, identity, "org-catalog");
    digest = await fingerprint("delete_project", args, identity);
    existingOp = readOperation(host.storage, key);
    if (existingOp) {
      if (existingOp.fingerprint !== digest) {
        return withProjectHome(
          errorResponse(
            new HttpError(409, "This nonce was used for a different request", "nonce_conflict"),
            "org-catalog",
          ),
          true,
        );
      }
      if (existingOp.state === "completed") {
        return withProjectHome(json(JSON.parse(existingOp.result_json!)), true);
      }
      const intent = JSON.parse(existingOp.result_json!) as DeleteIntent;
      if (intent.phase !== "content_purged") {
        if (row.state === "deleted") {
          return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
        }
        const now = host.now();
        const record = orgProjectRecord(row, host.orgId, host.env);
        if (
          !hasLiveOrgLease(identity, host.orgId, now) ||
          !projectCan(record, identity, "read", now)
        ) {
          return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
        }
        if (!projectCan(record, identity, "trash", now)) {
          return withProjectHome(
            errorResponse(
              new HttpError(403, "Only the Project owner can delete it"),
              "org-catalog",
            ),
            true,
          );
        }
      }
      return withProjectHome(
        await runOrgDeletion(host, request, identity, key, digest, intent, existingOp.created_at),
        true,
      );
    }
  }

  if (row.state === "pending") {
    return withProjectHome(
      json(
        {
          error:
            "This Project is still being created. Retry create_project with the same nonce and arguments.",
          code: "project_pending",
        },
        409,
      ),
      true,
    );
  }
  if (row.state === "deleted")
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  if (row.state === "deleting") {
    return withProjectHome(
      errorResponse(
        new HttpError(409, "A different deletion of this Project is in progress"),
        "org-catalog",
      ),
      true,
    );
  }

  const now = host.now();
  const record = orgProjectRecord(row, host.orgId, host.env);
  if (!hasLiveOrgLease(identity, host.orgId, now) || !projectCan(record, identity, "read", now)) {
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  }
  if (!projectCan(record, identity, "trash", now)) {
    return withProjectHome(
      errorResponse(new HttpError(403, "Only the Project owner can delete it"), "org-catalog"),
      true,
    );
  }
  if (projectHasPages(host.storage, spaceId)) {
    return withProjectHome(json(PROJECT_NOT_EMPTY.body, PROJECT_NOT_EMPTY.status), true);
  }

  const rawAcl = rawProjectAcl(row, host.orgId);
  if (action === "preview") {
    const content = await fetchContentImpact(host, request, row.document_id);
    if (!content.ok) return withProjectHome(content, true);
    const impact = asObject(await content.json());
    const binding = await bindingForDeletion(row, rawAcl, identity.principal, impact);
    const token = await issuePreviewToken(sqlPreviewStorage(host.storage), binding, now);
    return withProjectHome(
      json({
        space_id: row.project_id,
        title: row.title,
        document_id: row.document_id,
        revision: row.revision,
        collaborators: collaboratorsOf(rawAcl),
        pending_invitations: pendingInvitations(rawAcl, now),
        comment_threads: impact.comment_threads ?? null,
        comment_count: impact.comment_count ?? null,
        ...token,
      }),
      true,
    );
  }

  if (!key || !digest || typeof args.preview_token !== "string") {
    throw new Error("Missing confirmed deletion key or token");
  }
  const intent: DeleteIntent = {
    spaceId,
    documentId: row.document_id,
    deletionId: crypto.randomUUID(),
    previewToken: args.preview_token,
    trashKey: `pd_${crypto.randomUUID()}`,
    phase: "reserved",
  };
  const createdAt = new Date(now).toISOString();
  writeOperation(host.storage, {
    op_key: key,
    op_type: "delete_project",
    fingerprint: digest,
    state: "reserved",
    result_json: JSON.stringify(intent),
    created_at: createdAt,
    updated_at: createdAt,
  });
  return withProjectHome(
    await runOrgDeletion(host, request, identity, key, digest, intent, createdAt),
    true,
  );
}

function fetchContentImpact(
  host: OrgProjectsHostContext,
  request: Request,
  documentId: string,
  spaceDeletionId?: string,
): Promise<Response> {
  const pages = host.env.PAGES;
  if (!pages) throw new HttpError(503, "Page service is unavailable");
  const req = forwarded(request, CONTENT_IMPACT_PATH, { page_id: documentId });
  if (spaceDeletionId) req.headers.set(SPACE_DELETION_HEADER, spaceDeletionId);
  return pages.getByName(documentId).fetch(req);
}

function bindingForDeletion(
  row: OrgProjectRow,
  rawAcl: PageAcl,
  principal: string,
  impact: Record<string, unknown>,
): Promise<string> {
  const heads = Array.isArray(impact.heads) ? ([...impact.heads] as string[]).sort() : null;
  const commentHeads = Array.isArray(impact.comment_heads)
    ? ([...impact.comment_heads] as string[]).sort()
    : null;
  return bindingOf({
    project: row.project_id,
    principal,
    document_id: row.document_id,
    content_revision: impact.revision,
    heads,
    comment_heads: commentHeads,
    acl: rawAcl,
    revision: row.revision,
  });
}

function saveDeleteIntent(
  host: OrgProjectsHostContext,
  key: string,
  digest: string,
  intent: DeleteIntent,
  createdAt: string,
): void {
  const nowIso = new Date(host.now()).toISOString();
  writeOperation(host.storage, {
    op_key: key,
    op_type: "delete_project",
    fingerprint: digest,
    state: "forwarded",
    result_json: JSON.stringify(intent),
    created_at: createdAt,
    updated_at: nowIso,
  });
}

function reopenDeletingProject(
  host: OrgProjectsHostContext,
  key: string,
  intent: DeleteIntent,
): void {
  host.storage.transactionSync(() => {
    host.storage.sql.exec(
      `UPDATE projects
       SET state = 'active', deletion_id = NULL
       WHERE project_id = ? AND state = 'deleting' AND deletion_id = ?`,
      intent.spaceId,
      intent.deletionId,
    );
    deleteOperation(host.storage, key);
  });
}

/** Complete a swept deletion only when the original intent and fence still agree.
 * The caller must first verify the content Page state and tombstone the D1 route;
 * deletedAt is the route's recorded tombstone time, including on retries. */
export function recoverOrgProjectDeletion(
  host: OrgProjectsHostContext,
  input: {
    projectId: string;
    documentId: string;
    deletionId: string;
    contentState: string;
    deletedAt: string;
  },
): "completed" | "absent" | "ambiguous" | "stale" {
  return host.storage.transactionSync(() => {
    const row = readProjectRow(host.storage, input.projectId);
    if (
      input.contentState !== "deleted" ||
      !input.deletionId ||
      !Number.isFinite(Date.parse(input.deletedAt)) ||
      !row ||
      row.state !== "deleting" ||
      row.document_id !== input.documentId ||
      row.deletion_id !== input.deletionId
    ) {
      return "stale";
    }

    const operations = host.storage.sql
      .exec<OrgOperationRow>(
        "SELECT * FROM operations WHERE op_type = 'delete_project' AND state IN ('reserved', 'forwarded')",
      )
      .toArray();
    const matches: OrgOperationRow[] = [];
    for (const operation of operations) {
      let intent: Record<string, unknown>;
      try {
        intent = asObject(JSON.parse(operation.result_json ?? ""));
      } catch {
        // An unreadable in-flight intent might be another match.
        return "ambiguous";
      }
      if (
        typeof intent.spaceId !== "string" ||
        typeof intent.documentId !== "string" ||
        typeof intent.deletionId !== "string"
      ) {
        return "ambiguous";
      }
      if (
        intent.spaceId === input.projectId &&
        intent.documentId === input.documentId &&
        intent.deletionId === input.deletionId
      ) {
        const purge = asObject(intent.purge);
        if (
          operation.state !== "forwarded" ||
          (intent.phase !== "content_purged" &&
            (intent.phase !== "content_trashed" ||
              typeof purge.key !== "string" ||
              purge.key.length === 0 ||
              typeof purge.token !== "string" ||
              purge.token.length === 0))
        ) {
          return "stale";
        }
        matches.push(operation);
      }
    }
    if (matches.length === 0) return "absent";
    if (matches.length !== 1) return "ambiguous";

    host.storage.sql.exec(
      `UPDATE projects
       SET state = 'deleted', deleted_at = ?, deletion_id = NULL, updated_at = ?
       WHERE project_id = ? AND document_id = ? AND state = 'deleting' AND deletion_id = ?`,
      input.deletedAt,
      input.deletedAt,
      input.projectId,
      input.documentId,
      input.deletionId,
    );
    host.storage.sql.exec(
      `UPDATE operations SET state = 'completed', result_json = ?, updated_at = ?
       WHERE op_key = ?`,
      JSON.stringify({ space_id: input.projectId, deleted: true }),
      new Date(host.now()).toISOString(),
      matches[0].op_key,
    );
    return "completed";
  });
}

/** Host-only lifecycle probe so a 404 from user-authenticated trash/purge is
 * never mistaken for an already-deleted content Page. */
export async function isContentPageDeleted(page: {
  fetch(req: Request): Promise<Response>;
}): Promise<boolean> {
  const res = await page.fetch(
    new Request("https://pages.internal/internal/lifecycle-state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(503, "Unable to verify Project content state; retry");
  }
  const body = asObject(await res.json());
  return body.state === "deleted";
}

async function runOrgDeletion(
  host: OrgProjectsHostContext,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  key: string,
  digest: string,
  intent: DeleteIntent,
  opCreatedAt: string,
): Promise<Response> {
  const pages = host.env.PAGES;
  if (!pages) throw new HttpError(503, "Page service is unavailable");
  const page = pages.getByName(intent.documentId);
  const deletionRequest = (path: string, body: Record<string, unknown>) => {
    const req = forwarded(request, path, body);
    req.headers.set(SPACE_DELETION_HEADER, intent.deletionId);
    return req;
  };

  for (;;) {
    // Persist a recovery wakeup before every interruptible Page mutation.
    if (intent.phase !== "reserved") await host.scheduleSweep();
    if (intent.phase === "reserved") {
      if (projectHasPages(host.storage, intent.spaceId)) {
        deleteOperation(host.storage, key);
        return json(PROJECT_NOT_EMPTY.body, PROJECT_NOT_EMPTY.status);
      }
      const row = readProjectRow(host.storage, intent.spaceId);
      if (!row || row.state !== "active") {
        deleteOperation(host.storage, key);
        return errorResponse(spaceNotFound(), "org-catalog");
      }
      const content = await fetchContentImpact(host, request, intent.documentId, intent.deletionId);
      if (!content.ok) {
        if (content.status >= 400 && content.status < 500) {
          deleteOperation(host.storage, key);
          return content;
        }
        throw new HttpError(503, "Project content is temporarily unavailable; retry");
      }
      const impact = asObject(await content.json());
      const rawAcl = rawProjectAcl(row, host.orgId);
      const binding = await bindingForDeletion(row, rawAcl, identity.principal, impact);
      const checked = await checkPreviewToken(
        sqlPreviewStorage(host.storage),
        binding,
        intent.previewToken,
        host.now(),
      );
      if (checked !== "valid") {
        deleteOperation(host.storage, key);
        return errorResponse(
          new HttpError(
            409,
            checked === "expired"
              ? "preview_token expired; preview the deletion again"
              : checked === "changed"
                ? "The Project changed after its preview; preview the deletion again"
                : "Invalid preview_token; preview the deletion again",
            "purge_preview_invalid",
          ),
          "org-catalog",
        );
      }
      intent.contentRevision = impact.revision as number;
      intent.heads = Array.isArray(impact.heads) ? (impact.heads as string[]) : null;
      intent.commentHeads = Array.isArray(impact.comment_heads)
        ? (impact.comment_heads as string[])
        : null;
      intent.phase = "deleting";
      // Arm before reserving too: a crash immediately after the transaction
      // must not leave a deleting Project without a recovery wakeup.
      await host.scheduleSweep();
      host.storage.transactionSync(() => {
        host.storage.sql.exec(
          `UPDATE projects
           SET state = 'deleting', deletion_id = ?
           WHERE project_id = ? AND state = 'active'`,
          intent.deletionId,
          intent.spaceId,
        );
        saveDeleteIntent(host, key, digest, intent, opCreatedAt);
      });
      continue;
    }

    if (intent.phase === "deleting") {
      const response = await page.fetch(
        deletionRequest("/internal/trash", {
          page_id: intent.documentId,
          nonce: intent.trashKey,
          ...(intent.heads ? { base_heads: intent.heads } : {}),
          base_comment_heads: intent.commentHeads ?? null,
        }),
      );
      if (response.ok) {
        const trashed = asObject(await response.json());
        const current = asObject(trashed.current);
        intent.contentRevision =
          typeof current.revision === "number" ? current.revision : intent.contentRevision;
        intent.phase = "content_trashed";
        saveDeleteIntent(host, key, digest, intent, opCreatedAt);
        continue;
      }
      if (response.status === 404) {
        if (!(await isContentPageDeleted(page))) {
          throw spaceNotFound();
        }
        intent.phase = "content_purged";
        saveDeleteIntent(host, key, digest, intent, opCreatedAt);
        continue;
      }
      const failure = await refusalOf(response);
      if (failure.code === "stale_revision") {
        reopenDeletingProject(host, key, intent);
        return errorResponse(
          new HttpError(
            409,
            "The Project's content or its comments changed after its preview; preview the deletion again",
            "purge_preview_invalid",
          ),
          "org-catalog",
        );
      }
      throw failure;
    }

    if (intent.phase === "content_trashed") {
      for (let previewed = false; ; previewed = true) {
        if (!intent.purge) {
          const preview = await page.fetch(
            deletionRequest("/internal/purge", {
              page_id: intent.documentId,
              action: "preview",
            }),
          );
          if (preview.status === 404) {
            if (!(await isContentPageDeleted(page))) throw spaceNotFound();
            break;
          }
          if (!preview.ok) throw await refusalOf(preview);
          const previewBody = asObject(await preview.json());
          intent.purge = {
            key: `pd_${crypto.randomUUID()}`,
            token: String(previewBody.preview_token ?? ""),
          };
          saveDeleteIntent(host, key, digest, intent, opCreatedAt);
        }
        const confirmed = await page.fetch(
          deletionRequest("/internal/purge", {
            page_id: intent.documentId,
            action: "confirm",
            preview_token: intent.purge.token,
            nonce: intent.purge.key,
            expected_revision: intent.contentRevision,
          }),
        );
        if (confirmed.status === 404) {
          if (!(await isContentPageDeleted(page))) throw spaceNotFound();
          break;
        }
        if (confirmed.ok) {
          const body = asObject(await confirmed.json());
          if (asObject(body.current).state === "deleted") break;
          throw new HttpError(503, "The Project's content was not deleted; retry");
        }
        const failure = await refusalOf(confirmed);
        if (failure.code !== "purge_preview_invalid" || previewed) throw failure;
        delete intent.purge;
        saveDeleteIntent(host, key, digest, intent, opCreatedAt);
      }
      intent.phase = "content_purged";
      intent.deletedAt = new Date(host.now()).toISOString();
      saveDeleteIntent(host, key, digest, intent, opCreatedAt);
      continue;
    }

    // intent.phase === "content_purged"
    const proposedDeletedAt = intent.deletedAt ?? new Date(host.now()).toISOString();
    const receipt = { space_id: intent.spaceId, deleted: true };
    if (!host.env.DB) throw new HttpError(503, "Project routing database is unavailable");
    const route = await tombstoneOrgProjectRoute(host.env.DB, {
      projectId: intent.spaceId,
      orgId: host.orgId,
      deletedAt: proposedDeletedAt,
    });
    if (!route.tombstoned || !route.row?.deleted_at)
      throw new HttpError(503, "Project route is unavailable");
    const deletedAt = route.row.deleted_at;
    host.storage.transactionSync(() => {
      const current = readProjectRow(host.storage, intent.spaceId);
      if (
        !current ||
        current.state !== "deleting" ||
        current.document_id !== intent.documentId ||
        current.deletion_id !== intent.deletionId
      ) {
        throw new HttpError(409, "Project deletion is no longer current", "project_deletion_stale");
      }
      host.storage.sql.exec(
        `UPDATE projects
         SET state = 'deleted', deleted_at = ?, deletion_id = NULL
         WHERE project_id = ? AND document_id = ? AND state = 'deleting' AND deletion_id = ?`,
        deletedAt,
        intent.spaceId,
        intent.documentId,
        intent.deletionId,
      );
      writeOperation(host.storage, {
        op_key: key,
        op_type: "delete_project",
        fingerprint: digest,
        state: "completed",
        result_json: JSON.stringify(receipt),
        created_at: opCreatedAt,
        updated_at: deletedAt,
      });
    });
    host.scheduleQuotaSync(host.orgId);
    return json(receipt);
  }
}

/** Attach `x-pages-project-home` when an unexpected error is caught inside a Project-targeted call. */
export function orgProjectHomeError(
  storage: OrgCatalogStorage,
  projectId: unknown,
  error: unknown,
): Response {
  const response = errorResponse(error, "org-catalog");
  if (typeof projectId === "string" && projectId) {
    try {
      return withProjectHome(response, hasProjectRow(storage, projectId));
    } catch {
      logFailure(error, "org-catalog-project-home");
    }
  }
  return response;
}
