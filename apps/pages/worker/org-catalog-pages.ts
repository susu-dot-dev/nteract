/**
 * Organization-hosted Page creation, listing, Trash/restore/purge, intra-org
 * move, and 1-hop breadcrumb operations executed inside the `OrgCatalog`
 * Durable Object (PR 3).
 *
 * Read operations (`list_pages`, `POST /internal/page-breadcrumbs`) bypass the
 * serialized write queue. Mutations (`create_page`, `delete_page`,
 * `restore_page`, `purge_page`, `move_page`) run inside `OrgCatalog.queue`.
 */
import {
  type LocationEntry,
  type LocationPosition,
  MAX_DEPTH,
  positionAmong,
  validPosition,
} from "../model/location.ts";
import { starterId } from "../shared/starter-pages.ts";
import type { PagesD1Database } from "../types/pages.d.ts";
import { type AccessMetadata, pageAccess } from "./access.ts";
import {
  type AuthenticatedPagesIdentity,
  HttpError,
  errorResponse,
  json,
  logFailure,
  requireWrite,
} from "./auth.ts";
import {
  type AuthzContainer,
  type Capability,
  NO_ACTOR_CHAIN,
  decide,
  pageObject,
  principalOf,
  projectObject,
} from "./authz.ts";
import {
  type CatalogEnv,
  LIST_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  type ListKind,
  type ListOptions,
  type ListSort,
  type ListingPosition,
  type ListingRow,
  NO_PROJECT,
  compareActivity,
  listScope,
  openListingCursor,
  positionOf,
  sealPosition,
  titleKey,
  titleMatches,
  withTimeout,
} from "./catalog-index.ts";

const ORG_LIST_KINDS = new Set<string>(["page", "notebook", "dashboard", "result"]);
const ORG_PUBLIC_LIST_SORTS = new Set<string>(["activity", "created", "title"]);
import { catalogTitle } from "./catalog.ts";
import { forwarded } from "./gateway-forward.ts";
import { hasChildren, notifyPagesAccessChanged, pageTagsDatabase } from "./host-support.ts";
import { fingerprint, operationKey, requireNonce } from "./mutations.ts";
import {
  type OrgProjectRecord,
  type OrgProjectsHostContext,
  hasLiveOrgLease,
  isContentPageDeleted,
  orgProjectRecord,
  projectCan,
  requireOrgQuotaRoom,
  sqlPreviewStorage,
  withProjectHome,
} from "./org-catalog-projects.ts";
import {
  type OrgCatalogStorage,
  type OrgOperationRow,
  type OrgPageRow,
  deleteOperation,
  hasNonTrashedChildren,
  listActivePagesWithProject,
  listProjectActivePages,
  listProjectSiblings,
  listSubtreePageIds,
  listTrashedPagesWithProject,
  lookupPageBreadcrumbs,
  readOperation,
  readPageRow,
  readProjectByDocumentId,
  readProjectRow,
  readQuotaState,
  walkActiveAncestors,
  writeOperation,
} from "./org-catalog-sql.ts";
import { parseForwardedOrgQuota, quotaUnavailableError } from "./org-quota.ts";
import { quotaRefusal } from "./page-quota.ts";
import { callerLifecycleArguments, validateCreateInput } from "./page-request.ts";
import { readPageTags, tagMatchingIds } from "./page-tags-store.ts";
import { TagError, parseTagExpression } from "./page-tags.ts";
import { validPageId } from "./registration.ts";
import {
  requirePageIdArgument,
  requireSpaceIdArgument,
  spaceNotFound,
  validSpaceId,
} from "./spaces.ts";
import { PURGE_PREVIEW_TTL_MS } from "./trash.ts";
import { REPLAYED_RECEIPT_HEADER } from "./usage.ts";

const ORG_PURGE_TOKEN_PREFIX = "op1";
const ORG_PURGE_SECRET_KEY = "host/org-purge-preview-secret";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type CreatePageIntent = {
  pageId: string;
  projectId: string;
  parentId: string | null;
  position: string;
  title: string;
  markdown: string;
  owner: string;
  agentId: string | null;
  createdAt: string;
};

type LifecyclePageIntent = {
  pageId: string;
  projectId: string;
  expectedRevision: number;
  pageToken?: string;
  pageKey?: string;
  pageFingerprint?: string;
};

type OrgPurgePayload = {
  org_id: string;
  page_id: string;
  project_id: string;
  principal: string;
  lifecycle_revision: number;
  page_token: string;
  expires_at: number;
};

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function spaceArgOf(args: Record<string, unknown>): unknown {
  return Object.hasOwn(args, "space_id") ? args.space_id : args.project_id;
}

function stripInternalLifecycleHeader(response: Response): Response {
  if (!response.headers.has("x-pages-lifecycle-rejected")) return response;
  const headers = new Headers(response.headers);
  headers.delete("x-pages-lifecycle-rejected");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function replayedJson(body: unknown, status = 200): Response {
  const response = json(body, status);
  response.headers.set(REPLAYED_RECEIPT_HEADER, "1");
  return response;
}

function pageNotFoundError(): HttpError {
  return new HttpError(404, "Page not found", "page_not_found");
}

function crossHomeMoveError(message: string): HttpError {
  return new HttpError(400, message, "cross_home_move_unsupported");
}

function base64url(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte);
  return btoa(out).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const padded =
      text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function orgPurgeKey(storage: OrgCatalogStorage): Promise<CryptoKey> {
  const kv = sqlPreviewStorage(storage);
  const stored = await kv.get<Uint8Array>(ORG_PURGE_SECRET_KEY);
  let secret: Uint8Array<ArrayBuffer>;
  if (stored instanceof Uint8Array && stored.byteLength >= 32) {
    secret = new Uint8Array(new ArrayBuffer(stored.byteLength));
    secret.set(stored);
  } else {
    secret = new Uint8Array(new ArrayBuffer(32));
    crypto.getRandomValues(secret);
    await kv.put(ORG_PURGE_SECRET_KEY, secret);
  }
  return crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

async function sealOrgPurgeToken(
  storage: OrgCatalogStorage,
  payload: Omit<OrgPurgePayload, "expires_at">,
  now: number,
): Promise<{ preview_token: string; preview_expires_at: string }> {
  const expiresAt = now + PURGE_PREVIEW_TTL_MS;
  const full: OrgPurgePayload = { ...payload, expires_at: expiresAt };
  const body = base64url(encoder.encode(JSON.stringify(full)));
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", await orgPurgeKey(storage), encoder.encode(body)),
  );
  return {
    preview_token: `${ORG_PURGE_TOKEN_PREFIX}.${body}.${base64url(sig)}`,
    preview_expires_at: new Date(expiresAt).toISOString(),
  };
}

async function openOrgPurgeToken(
  storage: OrgCatalogStorage,
  token: unknown,
  expected: {
    org_id: string;
    page_id: string;
    project_id: string;
    principal: string;
    lifecycle_revision: number;
  },
  now: number,
): Promise<
  { ok: true; pageToken: string } | { ok: false; status: "invalid" | "expired" | "changed" }
> {
  const [prefix, body, sig, extra] = typeof token === "string" ? token.split(".") : [];
  if (prefix !== ORG_PURGE_TOKEN_PREFIX || !body || !sig || extra !== undefined) {
    return { ok: false, status: "invalid" };
  }
  const sigBytes = fromBase64url(sig);
  const bodyBytes = fromBase64url(body);
  if (!sigBytes || !bodyBytes) return { ok: false, status: "invalid" };
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      "HMAC",
      await orgPurgeKey(storage),
      sigBytes,
      encoder.encode(body),
    );
  } catch {
    return { ok: false, status: "invalid" };
  }
  if (!valid) return { ok: false, status: "invalid" };
  let parsed: Partial<OrgPurgePayload>;
  try {
    parsed = JSON.parse(decoder.decode(bodyBytes)) as Partial<OrgPurgePayload>;
  } catch {
    return { ok: false, status: "invalid" };
  }
  if (typeof parsed.expires_at !== "number" || !Number.isFinite(parsed.expires_at)) {
    return { ok: false, status: "invalid" };
  }
  if (parsed.expires_at <= now) return { ok: false, status: "expired" };
  if (
    typeof parsed.page_token !== "string" ||
    !parsed.page_token ||
    parsed.org_id !== expected.org_id ||
    parsed.page_id !== expected.page_id ||
    parsed.project_id !== expected.project_id ||
    parsed.principal !== expected.principal ||
    parsed.lifecycle_revision !== expected.lifecycle_revision
  ) {
    return { ok: false, status: "changed" };
  }
  return { ok: true, pageToken: parsed.page_token };
}

function orgProjectSnapshot(record: OrgProjectRecord, now: number): AuthzContainer {
  return {
    ...projectObject(record),
    organizationAccess: record.acl.organizationAccess ?? null,
    members: record.acl.members ?? {},
    valid_until: now + 60_000,
  };
}

function pageMetadataForAuthz(
  row: OrgPageRow,
  orgId: string,
  projectRecord: OrgProjectRecord,
  now: number,
  overrides?: { acl?: AccessMetadata["acl"]; state?: "active" | "trashed" },
): AccessMetadata {
  const effectiveState = overrides?.state ?? (row.state === "trashed" ? "trashed" : "active");
  return {
    pageId: row.page_id,
    owner: row.owner,
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    orgId,
    deleted: effectiveState === "trashed",
    ...(effectiveState === "trashed" ? { trash: { trashed_at: row.trashed_at ?? "" } } : {}),
    acl: overrides?.acl ?? { revision: 0, members: {} },
    projectAccess: orgProjectSnapshot(projectRecord, now) as AccessMetadata["projectAccess"],
  };
}

function decidePageCapability(
  row: OrgPageRow,
  orgId: string,
  projectRecord: OrgProjectRecord,
  identity: AuthenticatedPagesIdentity,
  capability: Capability,
  now: number,
  overrides?: { acl?: AccessMetadata["acl"]; state?: "active" | "trashed" },
): boolean {
  const meta = pageMetadataForAuthz(row, orgId, projectRecord, now, overrides);
  const principal = principalOf(identity);
  return decide(
    principal,
    NO_ACTOR_CHAIN,
    pageObject(meta, principal.id),
    now,
  ).capabilities.includes(capability);
}

function asLocationEntries(rows: OrgPageRow[]): LocationEntry[] {
  return rows.map((row) => ({
    page_id: row.page_id,
    state: row.state,
    parent_id: row.parent_id,
    position: row.position,
  }));
}

function applyRekeyedPositions(storage: OrgCatalogStorage, rekeyed: Record<string, string>): void {
  for (const [pageId, pos] of Object.entries(rekeyed)) {
    storage.sql.exec("UPDATE pages SET position = ? WHERE page_id = ?", pos, pageId);
  }
}

/** 1-hop internal breadcrumb endpoint (`POST /internal/page-breadcrumbs`). Read lane. */
export function handlePageBreadcrumbs(
  host: OrgProjectsHostContext,
  body: Record<string, unknown>,
): Response {
  if (!validPageId(body.page_id)) throw new HttpError(400, "Invalid page_id");
  const result = lookupPageBreadcrumbs(host.storage, body.page_id);
  if (!result.found) return json({ found: false, org_id: host.orgId });
  return json({ ...result, org_id: host.orgId });
}

/** Write-queued `create_page` inside an organization-hosted Project. */
export async function handleOrgCreatePage(
  host: OrgProjectsHostContext,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
  rawOrgQuota: unknown,
): Promise<Response> {
  requireWrite(identity);
  validateCreateInput(args);
  const rawSpace = spaceArgOf(args);
  const hasSpace = rawSpace !== undefined && rawSpace !== null;
  const hasParent = args.parent_id !== undefined && args.parent_id !== null;
  const spaceArg = hasSpace ? requireSpaceIdArgument(rawSpace) : null;
  const parentId = hasParent ? requirePageIdArgument(args.parent_id, "parent_id") : null;

  if (args.starter !== undefined && args.starter !== null) {
    starterId(args.starter);
    if (hasSpace || hasParent) {
      throw new HttpError(
        400,
        "Starter templates can only be created in Your items (omit project_id and parent_id)",
        "invalid_arguments",
      );
    }
  }
  if (!hasSpace && !hasParent) {
    throw new HttpError(
      400,
      "Organization Pages require a project_id or parent_id",
      "invalid_arguments",
    );
  }

  const now = host.now();
  const key = await operationKey(args as { nonce?: unknown }, identity, "org-catalog");
  const digest = await fingerprint("create_page", args, identity);
  const existingOp = readOperation(host.storage, key);
  if (
    existingOp &&
    existingOp.op_type === "create_page" &&
    existingOp.fingerprint === digest &&
    (existingOp.state === "completed" || existingOp.state === "superseded")
  ) {
    const storedReceipt = asObject(JSON.parse(existingOp.result_json!));
    const storedSpaceId = typeof storedReceipt.space_id === "string" ? storedReceipt.space_id : "";
    const storedProject = storedSpaceId ? readProjectRow(host.storage, storedSpaceId) : null;
    if (
      storedProject &&
      storedProject.state === "active" &&
      hasLiveOrgLease(identity, host.orgId, now) &&
      projectCan(orgProjectRecord(storedProject, host.orgId, host.env), identity, "read", now)
    ) {
      return withProjectHome(replayedJson(storedReceipt), true);
    }
  }

  let projectId: string;
  let parentRow: OrgPageRow | null = null;
  if (spaceArg) {
    const projectRow = readProjectRow(host.storage, spaceArg);
    if (!projectRow) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);
    if (projectRow.state !== "active") {
      return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
    }
    projectId = projectRow.project_id;
  } else {
    parentRow = readPageRow(host.storage, parentId!);
    if (!parentRow)
      return withProjectHome(errorResponse(pageNotFoundError(), "org-catalog"), false);
    projectId = parentRow.project_id;
  }

  const projectRow = readProjectRow(host.storage, projectId);
  if (!projectRow || projectRow.state !== "active") {
    return withProjectHome(
      errorResponse(spaceArg ? spaceNotFound() : pageNotFoundError(), "org-catalog"),
      Boolean(projectRow),
    );
  }
  const projectRecord = orgProjectRecord(projectRow, host.orgId, host.env);
  if (
    !hasLiveOrgLease(identity, host.orgId, now) ||
    !projectCan(projectRecord, identity, "read", now)
  ) {
    return withProjectHome(
      errorResponse(spaceArg ? spaceNotFound() : pageNotFoundError(), "org-catalog"),
      true,
    );
  }
  if (!projectCan(projectRecord, identity, "create_items", now)) {
    return withProjectHome(
      errorResponse(
        new HttpError(
          403,
          "You do not have permission to create Pages in this Project",
          "project_create_forbidden",
        ),
        "org-catalog",
      ),
      true,
    );
  }

  if (parentId) {
    parentRow ??= readPageRow(host.storage, parentId);
    if (!parentRow) {
      return withProjectHome(
        errorResponse(
          new HttpError(404, "Parent Page not found", "parent_unavailable"),
          "org-catalog",
        ),
        true,
      );
    }
    if (spaceArg && parentRow.project_id !== projectId) {
      return withProjectHome(
        errorResponse(
          new HttpError(
            400,
            "parent_id is not in that Project. Omit project_id: a parent implies its Project.",
            "placement_mismatch",
          ),
          "org-catalog",
        ),
        true,
      );
    }
    if (parentRow.state === "trashed") {
      return withProjectHome(
        errorResponse(
          new HttpError(
            409,
            "The parent Page is in Trash; restore it before adding Pages under it",
            "parent_unavailable",
          ),
          "org-catalog",
        ),
        true,
      );
    }
    if (parentRow.state !== "active") {
      return withProjectHome(
        errorResponse(
          spaceArg
            ? new HttpError(404, "Parent Page not found", "parent_unavailable")
            : pageNotFoundError(),
          "org-catalog",
        ),
        true,
      );
    }
  }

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
    if (existingOp.state === "completed" || existingOp.state === "superseded") {
      return withProjectHome(replayedJson(JSON.parse(existingOp.result_json!)), true);
    }
  }

  const pages = host.env.PAGES;
  if (!pages) throw new HttpError(503, "Page service is unavailable");

  let intent: CreatePageIntent;
  if (existingOp) {
    intent = JSON.parse(existingOp.result_json!) as CreatePageIntent;
  } else {
    const orgQuota = parseForwardedOrgQuota(rawOrgQuota);
    requireOrgQuotaRoom(orgQuota, readQuotaState(host.storage).active_count);

    if (parentId && parentRow) {
      const walk = walkActiveAncestors(host.storage, projectId, parentRow.parent_id, {
        maxDepth: MAX_DEPTH,
        selfPageId: parentId,
      });
      const parentDepth = walk.ancestors.length + 1;
      if (!walk.complete || parentDepth + 1 > MAX_DEPTH) {
        if (parentDepth + 1 > MAX_DEPTH || walk.tooDeep) {
          return withProjectHome(
            errorResponse(
              new HttpError(
                400,
                `Pages nest at most ${MAX_DEPTH} levels deep`,
                "nesting_depth_exceeded",
              ),
              "org-catalog",
            ),
            true,
          );
        }
        return withProjectHome(
          errorResponse(
            new HttpError(
              409,
              "The parent Page's location can't be resolved",
              "parent_unavailable",
            ),
            "org-catalog",
          ),
          true,
        );
      }
    }

    const createdAt = new Date(now).toISOString();
    const pageId = crypto.randomUUID();
    const agentId =
      typeof identity.actor?.id === "string" && identity.actor.id ? identity.actor.id : null;
    const title = catalogTitle(args.title);
    const markdown = typeof args.markdown === "string" ? args.markdown : "";

    intent = host.storage.transactionSync(() => {
      const siblings = asLocationEntries(listProjectSiblings(host.storage, projectId, parentId));
      const placed = positionAmong(siblings, "last");
      if (!placed.ok) throw new HttpError(400, "Failed to place Page", placed.code);
      applyRekeyedPositions(host.storage, placed.rekeyed);
      host.storage.sql.exec(
        `INSERT INTO pages
           (page_id, project_id, parent_id, position, title, owner, agent_id,
            state, lifecycle_revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
        pageId,
        projectId,
        parentId,
        placed.position,
        title,
        identity.principal,
        agentId,
        createdAt,
        createdAt,
      );
      const nextIntent: CreatePageIntent = {
        pageId,
        projectId,
        parentId,
        position: placed.position,
        title,
        markdown,
        owner: identity.principal,
        agentId,
        createdAt,
      };
      writeOperation(host.storage, {
        op_key: key,
        op_type: "create_page",
        fingerprint: digest,
        state: "reserved",
        result_json: JSON.stringify(nextIntent),
        created_at: createdAt,
        updated_at: createdAt,
      });
      return nextIntent;
    });
  }

  const createRes = await pages.getByName(intent.pageId).fetch(
    forwarded(request, "/internal/create", {
      page_id: intent.pageId,
      org_id: host.orgId,
      title: intent.title,
      markdown: intent.markdown,
    }),
  );
  if (!createRes.ok) {
    if (createRes.headers.get("x-pages-create-rejected") === "before-intent") {
      host.storage.transactionSync(() => {
        host.storage.sql.exec(
          "DELETE FROM pages WHERE page_id = ? AND state = 'pending'",
          intent.pageId,
        );
        deleteOperation(host.storage, key);
      });
      host.scheduleQuotaSync(host.orgId);
    } else {
      writeOperation(host.storage, {
        op_key: key,
        op_type: "create_page",
        fingerprint: digest,
        state: "forwarded",
        result_json: JSON.stringify(intent),
        created_at: existingOp?.created_at ?? intent.createdAt,
        updated_at: new Date(host.now()).toISOString(),
      });
    }
    return withProjectHome(createRes, true);
  }

  const pageReceipt = asObject(await createRes.json());
  const settledAt = new Date(host.now()).toISOString();
  const receipt = host.storage.transactionSync(() => {
    const finalTitle = catalogTitle(pageReceipt.title ?? intent.title);
    host.storage.sql.exec(
      `UPDATE pages
       SET state = 'active', title = ?, updated_at = ?
       WHERE page_id = ? AND state = 'pending'`,
      finalTitle,
      settledAt,
      intent.pageId,
    );
    const activeRow = readPageRow(host.storage, intent.pageId);
    if (!activeRow || activeRow.state !== "active") {
      throw new HttpError(500, "Failed to activate created Page");
    }
    const body = {
      ...pageReceipt,
      page_id: activeRow.page_id,
      title: activeRow.title,
      space_id: activeRow.project_id,
      parent_id: activeRow.parent_id,
      position: activeRow.position,
    };
    writeOperation(host.storage, {
      op_key: key,
      op_type: "create_page",
      fingerprint: digest,
      state: "completed",
      result_json: JSON.stringify(body),
      created_at: intent.createdAt,
      updated_at: settledAt,
    });
    return body;
  });
  host.scheduleQuotaSync(host.orgId);
  return withProjectHome(json(receipt), true);
}

type OrgListOptions = ListOptions;

function parseOrgListArguments(args: Record<string, unknown> = {}): OrgListOptions {
  const fail = (message: string) => new HttpError(400, message, "invalid_list_arguments");
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw fail("Invalid list arguments");
  }
  const options: OrgListOptions = {
    limit: LIST_DEFAULT_LIMIT,
    inTrash: false,
    needle: null,
    cursor: null,
    spaceId: null,
    loose: false,
    parentId: undefined,
    kind: null,
    access: null,
    sort: "activity",
    tags: null,
    includeTags: false,
  };
  if (args.include_tags !== undefined && args.include_tags !== null) {
    if (typeof args.include_tags !== "boolean") throw fail("include_tags must be a boolean");
    options.includeTags = args.include_tags;
  }
  if (args.tags !== undefined && args.tags !== null) {
    try {
      options.tags = parseTagExpression(args.tags);
    } catch (error) {
      if (!(error instanceof TagError)) throw error;
      throw fail(error.message);
    }
  }
  if (args.access !== undefined && args.access !== null) {
    if (args.access !== "owned" && args.access !== "shared") {
      throw fail("access must be owned or shared");
    }
    options.access = args.access;
  }
  if (args.sort !== undefined && args.sort !== null) {
    if (typeof args.sort !== "string" || !ORG_PUBLIC_LIST_SORTS.has(args.sort))
      throw fail("sort must be activity, created or title");
    options.sort = args.sort as ListSort;
  }
  const rawSpace = spaceArgOf(args);
  if (rawSpace === NO_PROJECT) options.loose = true;
  else if (rawSpace !== undefined && rawSpace !== null) {
    options.spaceId = requireSpaceIdArgument(rawSpace);
  }
  if (args.parent_id === null) {
    if (!options.spaceId) {
      throw fail("parent_id null lists a Project's top level; pass project_id too");
    }
    options.parentId = null;
  } else if (args.parent_id !== undefined) {
    options.parentId = requirePageIdArgument(args.parent_id, "parent_id");
  }
  if (args.kind !== undefined) {
    if (typeof args.kind !== "string" || !ORG_LIST_KINDS.has(args.kind))
      throw fail("kind must be page, notebook, dashboard or result");
    options.kind = args.kind as ListKind;
  }
  if (args.query !== undefined) {
    if (typeof args.query !== "string" || args.query.length > 200) {
      throw fail("query must be a string of at most 200 characters");
    }
    options.needle = args.query.trim().toLowerCase() || null;
  }
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" ||
      !Number.isSafeInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > LIST_MAX_LIMIT
    ) {
      throw fail(`limit must be an integer from 1 to ${LIST_MAX_LIMIT}`);
    }
    options.limit = args.limit;
  }
  if (args.in_trash !== undefined) {
    if (typeof args.in_trash !== "boolean") throw fail("in_trash must be a boolean");
    options.inTrash = args.in_trash;
  }
  if (args.cursor !== undefined && args.cursor !== null) {
    if (typeof args.cursor !== "string") {
      throw new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
    }
    options.cursor = args.cursor;
  }
  if (options.inTrash && (options.loose || options.parentId !== undefined)) {
    throw fail("in_trash does not combine with project_id none or parent_id");
  }
  if (options.access === "shared" && options.inTrash) {
    throw fail("in_trash does not combine with access shared");
  }
  if (options.access === "shared" && (options.spaceId || options.loose)) {
    throw fail("project_id does not combine with access shared");
  }
  if (options.inTrash && options.sort === "activity") options.sort = "trashed";
  return options;
}

function activityOf(row: OrgPageRow): string {
  return row.content_updated_at && row.content_updated_at > row.updated_at
    ? row.content_updated_at
    : row.updated_at;
}

function toListingRow(row: OrgPageRow): ListingRow {
  return {
    page_id: row.page_id,
    title: row.title,
    title_search: titleKey(row.title),
    created_at: row.created_at,
    updated_at: row.updated_at,
    content_updated_at: row.content_updated_at,
    activity_at: activityOf(row),
    trashed_at: row.trashed_at,
  };
}

function compareListingRows(sort: ListSort, a: ListingRow, b: ListingRow): number {
  if (sort === "title") {
    const ta = a.title_search ?? titleKey(a.title);
    const tb = b.title_search ?? titleKey(b.title);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0;
  }
  if (sort === "created") {
    const ca = a.created_at ?? "";
    const cb = b.created_at ?? "";
    if (ca !== cb) return ca > cb ? -1 : 1;
    return a.page_id > b.page_id ? -1 : a.page_id < b.page_id ? 1 : 0;
  }
  if (sort === "trashed") {
    const ta = a.trashed_at ?? "";
    const tb = b.trashed_at ?? "";
    if (ta !== tb) return ta > tb ? -1 : 1;
    return a.page_id > b.page_id ? -1 : a.page_id < b.page_id ? 1 : 0;
  }
  return compareActivity(a, b);
}

function afterPosition(sort: ListSort, row: ListingRow, pos: ListingPosition): boolean {
  if (sort === "title") {
    const p = pos as { title_search: string; page_id: string };
    const t = row.title_search ?? titleKey(row.title);
    return t > p.title_search || (t === p.title_search && row.page_id > p.page_id);
  }
  const p = pos as { key: string; page_id: string };
  const key =
    sort === "created"
      ? (row.created_at ?? "")
      : sort === "trashed"
        ? (row.trashed_at ?? "")
        : (row.activity_at ?? row.updated_at ?? "");
  return key < p.key || (key === p.key && row.page_id < p.page_id);
}

/** Read-lane `list_pages` (project / sub-page listing and org-wide Trash). */
export async function handleOrgListPages(
  host: OrgProjectsHostContext,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
): Promise<Response> {
  const options = parseOrgListArguments(args);
  const now = host.now();

  if (options.inTrash) {
    if (options.spaceId) {
      const projectRow = readProjectRow(host.storage, options.spaceId);
      if (!projectRow) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);
      if (projectRow.state !== "active") {
        return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
      }
      const record = orgProjectRecord(projectRow, host.orgId, host.env);
      if (
        !hasLiveOrgLease(identity, host.orgId, now) ||
        !projectCan(record, identity, "read", now)
      ) {
        return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
      }
    }

    const wrap = (res: Response) => (options.spaceId ? withProjectHome(res, true) : res);
    if (!hasLiveOrgLease(identity, host.orgId, now)) {
      return wrap(
        json({ pages: [], limit: options.limit, next_cursor: null, principal: identity.principal }),
      );
    }

    const cursorContext = {
      principal: identity.principal,
      needle: options.needle,
      inTrash: true,
      scope: `org-trash:${host.orgId}:${listScope(options)}`,
    };
    const opened = options.cursor
      ? (
          await openListingCursor(
            host.env as CatalogEnv,
            cursorContext,
            options.cursor,
            options.sort,
            now,
          )
        ).position
      : null;

    if (options.kind && options.kind !== "page") {
      return wrap(
        json({ pages: [], limit: options.limit, next_cursor: null, principal: identity.principal }),
      );
    }

    const joined = listTrashedPagesWithProject(host.storage, options.spaceId);
    const candidates = joined
      .filter((row) => titleMatches(row.title, options.needle))
      .filter((row) => (options.access === "owned" ? row.owner === identity.principal : true))
      .map((row) => {
        const projectRecord = orgProjectRecord(
          {
            project_id: row.project_id,
            document_id: row.project_document_id,
            title: row.project_title,
            description: null,
            owner: row.project_owner,
            agent_id: row.project_agent_id,
            org_namespace: row.org_namespace,
            revision: row.project_revision,
            acl_json: row.acl_json,
            state: "active",
            created_at: row.project_created_at,
            updated_at: row.project_updated_at,
            content_updated_at: row.project_content_updated_at,
            deleted_at: null,
            deletion_id: null,
          },
          host.orgId,
          host.env,
        );
        const meta = pageMetadataForAuthz(row, host.orgId, projectRecord, now, {
          state: "trashed",
        });
        const principal = principalOf(identity);
        const decision = decide(principal, NO_ACTOR_CHAIN, pageObject(meta, principal.id), now);
        return { row, listing: toListingRow(row), decision };
      })
      .filter(({ decision }) => decision.capabilities.includes("read"));

    let allowedIds: Set<string> | null = null;
    let db: PagesD1Database | null = null;
    if (options.tags || options.includeTags) {
      db = (await pageTagsDatabase(host.env as Parameters<typeof pageTagsDatabase>[0], {
        waitUntil: (p: Promise<unknown>) => host.waitUntil(p),
      })) as unknown as PagesD1Database;
      if (options.tags && candidates.length > 0) {
        allowedIds = await tagMatchingIds(
          db,
          options.tags.ast,
          candidates.map((c) => c.row.page_id),
        );
      }
    }

    const filtered = candidates
      .filter(({ row }) => !allowedIds || allowedIds.has(row.page_id))
      .sort((a, b) => compareListingRows(options.sort, a.listing, b.listing))
      .filter(({ listing }) => !opened || afterPosition(options.sort, listing, opened));

    const slice = filtered.slice(0, options.limit);
    const hasMore = filtered.length > options.limit;
    const tagMap =
      db && (options.tags || options.includeTags) && slice.length > 0
        ? await readPageTags(
            db,
            slice.map((c) => c.row.page_id),
          )
        : null;

    const pages = slice.map(({ row, decision }) => ({
      page_id: row.page_id,
      title: row.title,
      space_id: row.project_id,
      project_title: row.project_title,
      owner: row.owner,
      created_at: row.created_at,
      updated_at: row.updated_at,
      content_updated_at: row.content_updated_at,
      trashed_at: row.trashed_at,
      can_restore: decision.capabilities.includes("restore"),
      can_purge: decision.capabilities.includes("purge"),
      ...(tagMap ? { tags: tagMap.get(row.page_id) ?? [] } : {}),
    }));

    const nextCursor =
      hasMore && slice.length > 0
        ? await sealPosition(
            host.env as CatalogEnv,
            cursorContext,
            options.sort,
            positionOf(options.sort, slice.at(-1)!.listing),
            now,
          )
        : null;

    return wrap(
      json({
        pages,
        limit: options.limit,
        next_cursor: nextCursor,
        principal: identity.principal,
      }),
    );
  }

  // Unscoped org-wide active Page listing (all readable Projects in this org)
  if (!options.spaceId && typeof options.parentId !== "string") {
    if (!hasLiveOrgLease(identity, host.orgId, now)) {
      return withProjectHome(
        json({ pages: [], limit: options.limit, next_cursor: null, principal: identity.principal }),
        true,
      );
    }
    if (options.kind && options.kind !== "page") {
      return withProjectHome(
        json({ pages: [], limit: options.limit, next_cursor: null, principal: identity.principal }),
        true,
      );
    }

    const cursorContext = {
      principal: identity.principal,
      needle: options.needle,
      inTrash: false,
      scope: `org-pages:${host.orgId}:${listScope(options)}`,
    };
    const opened = options.cursor
      ? (
          await openListingCursor(
            host.env as CatalogEnv,
            cursorContext,
            options.cursor,
            options.sort,
            now,
          )
        ).position
      : null;

    const projectRecordCache = new Map<string, OrgProjectRecord>();
    const rawRows = listActivePagesWithProject(host.storage);
    const candidates = rawRows
      .filter((row) => titleMatches(row.title, options.needle))
      .filter((row) =>
        options.access === "owned"
          ? row.owner === identity.principal
          : options.access === "shared"
            ? row.owner !== identity.principal
            : true,
      )
      .map((row) => {
        let projectRecord = projectRecordCache.get(row.project_id);
        if (!projectRecord) {
          projectRecord = orgProjectRecord(
            {
              project_id: row.project_id,
              document_id: row.project_document_id,
              title: row.project_title,
              description: null,
              owner: row.project_owner,
              agent_id: row.project_agent_id,
              org_namespace: row.org_namespace,
              revision: row.project_revision,
              acl_json: row.acl_json,
              state: "active",
              created_at: row.project_created_at,
              updated_at: row.project_updated_at,
              content_updated_at: row.project_content_updated_at,
              deleted_at: null,
              deletion_id: null,
            },
            host.orgId,
            host.env,
          );
          projectRecordCache.set(row.project_id, projectRecord);
        }
        if (!projectCan(projectRecord, identity, "read", now)) return null;
        const meta = pageMetadataForAuthz(row, host.orgId, projectRecord, now, { state: "active" });
        const access = pageAccess(meta, identity, { now });
        return access.canRead ? { row, listing: toListingRow(row), access } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    let allowedIds: Set<string> | null = null;
    let db: PagesD1Database | null = null;
    if (options.tags || options.includeTags) {
      db = (await pageTagsDatabase(host.env as Parameters<typeof pageTagsDatabase>[0], {
        waitUntil: (p: Promise<unknown>) => host.waitUntil(p),
      })) as unknown as PagesD1Database;
      if (options.tags && candidates.length > 0) {
        allowedIds = await tagMatchingIds(
          db,
          options.tags.ast,
          candidates.map((c) => c.row.page_id),
        );
      }
    }

    const filtered = candidates
      .filter(({ row }) => !allowedIds || allowedIds.has(row.page_id))
      .sort((a, b) => compareListingRows(options.sort, a.listing, b.listing))
      .filter(({ listing }) => !opened || afterPosition(options.sort, listing, opened));

    const slice = filtered.slice(0, options.limit);
    const hasMore = filtered.length > options.limit;
    const tagMap =
      db && (options.tags || options.includeTags) && slice.length > 0
        ? await readPageTags(
            db,
            slice.map((c) => c.row.page_id),
          )
        : null;

    const pages = slice.map(({ row, access }) => ({
      page_id: row.page_id,
      title: row.title,
      space_id: row.project_id,
      project_title: row.project_title,
      parent_id: row.parent_id,
      position: row.position,
      created_at: row.created_at,
      updated_at: row.updated_at,
      content_updated_at: row.content_updated_at,
      owner: row.owner,
      shared: row.owner !== identity.principal,
      role: access.role,
      legacy: false,
      ...(tagMap ? { tags: tagMap.get(row.page_id) ?? [] } : {}),
    }));

    const nextCursor =
      hasMore && slice.length > 0
        ? await sealPosition(
            host.env as CatalogEnv,
            cursorContext,
            options.sort,
            positionOf(options.sort, slice.at(-1)!.listing),
            now,
          )
        : null;

    return withProjectHome(
      json({
        pages,
        limit: options.limit,
        next_cursor: nextCursor,
        principal: identity.principal,
      }),
      true,
    );
  }

  let projectId: string;
  if (options.spaceId) {
    const projectRow = readProjectRow(host.storage, options.spaceId);
    if (!projectRow) return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), false);
    if (projectRow.state !== "active") {
      return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
    }
    projectId = projectRow.project_id;
  } else {
    const parentRow = readPageRow(host.storage, options.parentId!);
    if (!parentRow)
      return withProjectHome(errorResponse(pageNotFoundError(), "org-catalog"), false);
    if (parentRow.state !== "active") {
      return withProjectHome(errorResponse(pageNotFoundError(), "org-catalog"), true);
    }
    projectId = parentRow.project_id;
  }

  const projectRow = readProjectRow(host.storage, projectId);
  if (!projectRow || projectRow.state !== "active") {
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), Boolean(projectRow));
  }
  const projectRecord = orgProjectRecord(projectRow, host.orgId, host.env);
  if (
    !hasLiveOrgLease(identity, host.orgId, now) ||
    !projectCan(projectRecord, identity, "read", now)
  ) {
    return withProjectHome(errorResponse(spaceNotFound(), "org-catalog"), true);
  }

  if (typeof options.parentId === "string" && options.spaceId) {
    const parentRow = readPageRow(host.storage, options.parentId);
    if (!parentRow || parentRow.state !== "active" || parentRow.project_id !== projectId) {
      return withProjectHome(errorResponse(pageNotFoundError(), "org-catalog"), true);
    }
  }

  if (options.kind && options.kind !== "page") {
    return withProjectHome(
      json({ pages: [], limit: options.limit, next_cursor: null, principal: identity.principal }),
      true,
    );
  }

  const cursorContext = {
    principal: identity.principal,
    needle: options.needle,
    inTrash: false,
    scope: `org-pages:${host.orgId}:${listScope(options)}`,
  };
  const opened = options.cursor
    ? (
        await openListingCursor(
          host.env as CatalogEnv,
          cursorContext,
          options.cursor,
          options.sort,
          now,
        )
      ).position
    : null;

  const rawRows = listProjectActivePages(host.storage, projectId, options.parentId);
  const candidates = rawRows
    .filter((row) => titleMatches(row.title, options.needle))
    .filter((row) => (options.access === "owned" ? row.owner === identity.principal : true))
    .map((row) => {
      const meta = pageMetadataForAuthz(row, host.orgId, projectRecord, now, { state: "active" });
      const access = pageAccess(meta, identity, { now });
      return { row, listing: toListingRow(row), access };
    })
    .filter(({ access }) => access.canRead);

  let allowedIds: Set<string> | null = null;
  let db: PagesD1Database | null = null;
  if (options.tags || options.includeTags) {
    db = (await pageTagsDatabase(host.env as Parameters<typeof pageTagsDatabase>[0], {
      waitUntil: (p: Promise<unknown>) => host.waitUntil(p),
    })) as unknown as PagesD1Database;
    if (options.tags && candidates.length > 0) {
      allowedIds = await tagMatchingIds(
        db,
        options.tags.ast,
        candidates.map((c) => c.row.page_id),
      );
    }
  }

  const filtered = candidates
    .filter(({ row }) => !allowedIds || allowedIds.has(row.page_id))
    .sort((a, b) => compareListingRows(options.sort, a.listing, b.listing))
    .filter(({ listing }) => !opened || afterPosition(options.sort, listing, opened));

  const slice = filtered.slice(0, options.limit);
  const hasMore = filtered.length > options.limit;
  const tagMap =
    db && (options.tags || options.includeTags) && slice.length > 0
      ? await readPageTags(
          db,
          slice.map((c) => c.row.page_id),
        )
      : null;

  const pages = slice.map(({ row, access }) => ({
    page_id: row.page_id,
    title: row.title,
    space_id: row.project_id,
    parent_id: row.parent_id,
    position: row.position,
    created_at: row.created_at,
    updated_at: row.updated_at,
    content_updated_at: row.content_updated_at,
    owner: row.owner,
    shared: row.owner !== identity.principal,
    role: access.role,
    legacy: false,
    ...(tagMap ? { tags: tagMap.get(row.page_id) ?? [] } : {}),
  }));

  const nextCursor =
    hasMore && slice.length > 0
      ? await sealPosition(
          host.env as CatalogEnv,
          cursorContext,
          options.sort,
          positionOf(options.sort, slice.at(-1)!.listing),
          now,
        )
      : null;

  return withProjectHome(
    json({
      pages,
      limit: options.limit,
      next_cursor: nextCursor,
      principal: identity.principal,
    }),
    true,
  );
}

/** Internal response header marking whether a `page_id` belongs to `OrgCatalog`. */
export const PAGE_HOME_HEADER = "x-pages-page-home";

/** Attach `x-pages-page-home: hit | miss` without touching status or body. */
export function withPageHome(response: Response, hit: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set(PAGE_HOME_HEADER, hit ? "hit" : "miss");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function hasPageHome(storage: OrgCatalogStorage, pageId: string): boolean {
  return Boolean(readPageRow(storage, pageId) || readProjectByDocumentId(storage, pageId));
}

/** Attach `x-pages-page-home` when an error is caught inside a Page-targeted call. */
export function orgPageHomeError(
  storage: OrgCatalogStorage,
  pageId: unknown,
  error: unknown,
): Response {
  const response = errorResponse(error, "org-catalog");
  if (typeof pageId === "string" && pageId) {
    try {
      return withPageHome(response, hasPageHome(storage, pageId));
    } catch {
      logFailure(error, "org-catalog-page-home");
    }
  }
  return response;
}

const PAGE_LIFECYCLE_ROUTES = Object.freeze({
  delete_page: "/internal/trash",
  restore_page: "/internal/restore",
  purge_page: "/internal/purge",
});

function assertNotProjectContent(
  host: OrgProjectsHostContext,
  pageId: string,
  identity: AuthenticatedPagesIdentity,
  now: number,
  message: string,
): void {
  const projectRow = readProjectByDocumentId(host.storage, pageId);
  if (!projectRow) return;
  if (projectRow.state !== "active") throw pageNotFoundError();
  const projectRecord = orgProjectRecord(projectRow, host.orgId, host.env);
  if (
    !hasLiveOrgLease(identity, host.orgId, now) ||
    !projectCan(projectRecord, identity, "read", now)
  ) {
    throw pageNotFoundError();
  }
  throw new HttpError(409, message, "project_content_protected");
}

function restorePlacement(storage: OrgCatalogStorage, row: OrgPageRow) {
  const walk = walkActiveAncestors(storage, row.project_id, row.parent_id, {
    maxDepth: MAX_DEPTH,
    selfPageId: row.page_id,
  });
  const parentId = walk.complete && walk.ancestors.length < MAX_DEPTH ? row.parent_id : null;
  const siblings = asLocationEntries(
    listProjectSiblings(storage, row.project_id, parentId, row.page_id),
  );
  if (!siblings.some((sibling) => sibling.position === row.position)) {
    return { parentId, position: row.position };
  }
  const placed = positionAmong(siblings, "last");
  if (!placed.ok) throw new HttpError(400, "Failed to restore Page position", placed.code);
  applyRekeyedPositions(storage, placed.rekeyed);
  return { parentId, position: placed.position };
}

function reconcileSupersededPageState(
  host: OrgProjectsHostContext,
  input: {
    pageId: string;
    projectId: string;
    current: Record<string, unknown>;
    receipt: Record<string, unknown>;
    opKey: string;
    opType: string;
    digest: string;
    createdAt: string;
    pageToken?: string;
  },
): void {
  const settledAt = new Date(host.now()).toISOString();
  const currentState =
    input.current.state === "active" ||
    input.current.state === "trashed" ||
    input.current.state === "deleted"
      ? input.current.state
      : null;
  const currentRevision =
    typeof input.current.revision === "number" &&
    Number.isSafeInteger(input.current.revision) &&
    input.current.revision >= 0
      ? input.current.revision
      : null;
  if (
    !currentState ||
    currentRevision === null ||
    (currentState === "trashed" && typeof input.current.trashed_at !== "string")
  )
    throw new HttpError(503, "Page lifecycle state is unavailable; retry");
  let quotaChanged = false;
  host.storage.transactionSync(() => {
    const operation = readOperation(host.storage, input.opKey);
    if (
      !operation ||
      operation.op_type !== input.opType ||
      operation.fingerprint !== input.digest ||
      !["reserved", "forwarded"].includes(operation.state)
    )
      throw new HttpError(409, "Page lifecycle operation changed", "lifecycle_unsettled");
    const existingRow = readPageRow(host.storage, input.pageId);
    if (!existingRow && currentState !== "deleted")
      throw new HttpError(409, "Page lifecycle placement is unavailable", "lifecycle_unsettled");
    if (existingRow && existingRow.project_id !== input.projectId)
      throw new HttpError(409, "Page lifecycle placement changed", "lifecycle_unsettled");
    if (
      existingRow &&
      currentRevision !== null &&
      currentRevision < existingRow.lifecycle_revision
    ) {
      // A later catalog transition already won.
    } else if (existingRow && currentState === "deleted" && currentRevision !== null) {
      host.storage.sql.exec("DELETE FROM pages WHERE page_id = ?", input.pageId);
      quotaChanged = true;
    } else if (existingRow && currentState === "trashed") {
      const trashedAt =
        typeof input.current.trashed_at === "string"
          ? input.current.trashed_at
          : (existingRow.trashed_at ?? settledAt);
      const nextRev =
        currentRevision !== null
          ? Math.max(existingRow.lifecycle_revision, currentRevision)
          : existingRow.lifecycle_revision;
      if (existingRow.state !== "trashed" || nextRev !== existingRow.lifecycle_revision) {
        if (existingRow.state !== "trashed") quotaChanged = true;
        host.storage.sql.exec(
          `UPDATE pages
           SET state = 'trashed',
               trashed_at = ?,
               lifecycle_revision = ?,
               updated_at = ?
           WHERE page_id = ?`,
          trashedAt,
          nextRev,
          settledAt,
          input.pageId,
        );
      }
    } else if (existingRow && currentState === "active") {
      const nextRev =
        currentRevision !== null
          ? Math.max(existingRow.lifecycle_revision, currentRevision)
          : existingRow.lifecycle_revision;
      if (existingRow.state === "trashed") {
        const placed = restorePlacement(host.storage, existingRow);
        host.storage.sql.exec(
          `UPDATE pages
           SET state = 'active',
               parent_id = ?,
               position = ?,
               trashed_at = NULL,
               trash_receipt_json = NULL,
               lifecycle_revision = ?,
               updated_at = ?
           WHERE page_id = ?`,
          placed.parentId,
          placed.position,
          nextRev,
          settledAt,
          input.pageId,
        );
        quotaChanged = true;
      } else if (nextRev !== existingRow.lifecycle_revision) {
        host.storage.sql.exec(
          `UPDATE pages
           SET lifecycle_revision = ?,
               updated_at = ?
           WHERE page_id = ?`,
          nextRev,
          settledAt,
          input.pageId,
        );
      }
    }
    writeOperation(host.storage, {
      op_key: input.opKey,
      op_type: input.opType,
      fingerprint: input.digest,
      state: "superseded",
      result_json: JSON.stringify({
        lifecycleReceipt: input.receipt,
        ...(input.pageToken && { pageToken: input.pageToken }),
      }),
      created_at: input.createdAt,
      updated_at: settledAt,
    });
  });
  if (quotaChanged) host.scheduleQuotaSync(host.orgId);
}

/** Install a Page's exact recorded receipt and its current state atomically. */
export function reconcileRecordedPageLifecycle(
  host: OrgProjectsHostContext,
  operation: OrgOperationRow,
  intent: LifecyclePageIntent,
  record: { revision: number; receipt: Record<string, unknown> },
  current: Record<string, unknown>,
): Record<string, unknown> | null {
  const revision = current.revision;
  if (
    !Number.isSafeInteger(revision) ||
    (revision as number) < record.revision ||
    !["active", "trashed", "deleted"].includes(String(current.state)) ||
    current.page_id !== intent.pageId ||
    record.receipt.page_id !== intent.pageId ||
    (current.state === "trashed" && typeof current.trashed_at !== "string")
  )
    return null;
  const settledAt = new Date(host.now()).toISOString();
  let changed = false;
  const result = host.storage.transactionSync(() => {
    const op = readOperation(host.storage, operation.op_key);
    if (
      !op ||
      op.op_type !== operation.op_type ||
      op.fingerprint !== operation.fingerprint ||
      op.result_json !== operation.result_json ||
      !["reserved", "forwarded"].includes(op.state)
    )
      return null;
    const row = readPageRow(host.storage, intent.pageId);
    if ((!row && current.state !== "deleted") || (row && row.project_id !== intent.projectId))
      return null;
    // The Page does not record Catalog placement. Once a later lifecycle has
    // overtaken an unfinished restore, its historical parent is unknowable.
    if (
      operation.op_type === "restore_page" &&
      ((row && row.lifecycle_revision > record.revision) || (revision as number) > record.revision)
    )
      return null;
    let receipt = record.receipt;
    if (operation.op_type === "restore_page") {
      let parentId = row?.parent_id ?? null;
      if (
        row &&
        row.state === "trashed" &&
        current.state === "active" &&
        row.lifecycle_revision <= (revision as number)
      ) {
        const placed = restorePlacement(host.storage, row);
        parentId = placed.parentId;
        host.storage.sql.exec(
          "UPDATE pages SET parent_id = ?, position = ? WHERE page_id = ?",
          parentId,
          placed.position,
          intent.pageId,
        );
      }
      receipt = { ...receipt, space_id: intent.projectId, parent_id: parentId };
    }
    if (
      row &&
      row.project_id === intent.projectId &&
      row.lifecycle_revision <= (revision as number)
    ) {
      if (current.state === "deleted") {
        host.storage.sql.exec("DELETE FROM pages WHERE page_id = ?", intent.pageId);
        changed = true;
      } else if (current.state === "trashed") {
        host.storage.sql.exec(
          "UPDATE pages SET state = 'trashed', trashed_at = ?, lifecycle_revision = ?, updated_at = ? WHERE page_id = ?",
          current.trashed_at,
          revision,
          settledAt,
          intent.pageId,
        );
        changed = row.state !== "trashed";
      } else {
        if (row.state === "trashed" && operation.op_type !== "restore_page") {
          const placed = restorePlacement(host.storage, row);
          host.storage.sql.exec(
            "UPDATE pages SET parent_id = ?, position = ? WHERE page_id = ?",
            placed.parentId,
            placed.position,
            intent.pageId,
          );
        }
        host.storage.sql.exec(
          "UPDATE pages SET state = 'active', title = ?, trashed_at = NULL, trash_receipt_json = NULL, lifecycle_revision = ?, updated_at = ? WHERE page_id = ?",
          typeof current.title === "string" ? catalogTitle(current.title) : row.title,
          revision,
          settledAt,
          intent.pageId,
        );
        changed = row.state !== "active";
      }
    }
    writeOperation(host.storage, {
      ...op,
      state: "completed",
      result_json: JSON.stringify({
        lifecycleReceipt: receipt,
        ...(intent.pageToken && { pageToken: intent.pageToken }),
      }),
      updated_at: settledAt,
    });
    return receipt;
  });
  if (changed) host.scheduleQuotaSync(host.orgId);
  return result;
}

/** Probe only; this never retries a lifecycle action on the Page. */
export async function recoverOrgPageLifecycle(
  host: OrgProjectsHostContext,
  operation: OrgOperationRow,
): Promise<boolean> {
  let intent: LifecyclePageIntent;
  try {
    intent = JSON.parse(operation.result_json ?? "null") as LifecyclePageIntent;
  } catch {
    return false;
  }
  if (
    !intent ||
    !validPageId(intent.pageId) ||
    typeof intent.projectId !== "string" ||
    typeof intent.pageKey !== "string" ||
    typeof intent.pageFingerprint !== "string" ||
    !host.env.PAGES
  )
    return false;
  const pageOperation = operation.op_type === "delete_page" ? "trash_page" : operation.op_type;
  const response = await withTimeout(
    host.env.PAGES.getByName(intent.pageId).fetch(
      new Request("https://pages.internal/internal/lifecycle-receipt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          org_id: host.orgId,
          page_id: intent.pageId,
          key: intent.pageKey,
          fingerprint: intent.pageFingerprint,
          operation: pageOperation,
        }),
      }),
    ),
    5_000,
    "Page lifecycle receipt probe timed out",
  ).catch(() => {
    throw new HttpError(503, "Page lifecycle receipt is unavailable; retry");
  });
  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }
  const body = asObject(await response.json());
  if (body.found !== true) {
    const current = asObject(body.current);
    const currentState =
      current.state === "active" || current.state === "trashed" || current.state === "deleted"
        ? current.state
        : null;
    const currentRevision =
      typeof current.revision === "number" &&
      Number.isSafeInteger(current.revision) &&
      current.revision >= 0
        ? current.revision
        : null;
    const expectedRevision =
      typeof intent.expectedRevision === "number" &&
      Number.isSafeInteger(intent.expectedRevision) &&
      intent.expectedRevision >= 0
        ? intent.expectedRevision
        : null;
    if (
      !currentState ||
      currentRevision === null ||
      expectedRevision === null ||
      current.page_id !== intent.pageId ||
      (currentState === "trashed" && typeof current.trashed_at !== "string")
    )
      return false;

    // Page settled at the pre-op revision without a receipt: this intent never applied.
    if (currentState !== "deleted" && currentRevision === expectedRevision) {
      return host.storage.transactionSync(() => {
        const op = readOperation(host.storage, operation.op_key);
        if (
          !op ||
          op.op_type !== operation.op_type ||
          op.fingerprint !== operation.fingerprint ||
          op.result_json !== operation.result_json ||
          !["reserved", "forwarded"].includes(op.state)
        )
          return false;
        const row = readPageRow(host.storage, intent.pageId);
        if (
          !row ||
          row.project_id !== intent.projectId ||
          row.lifecycle_revision > expectedRevision
        )
          return false;
        deleteOperation(host.storage, op.op_key);
        return true;
      });
    }

    // Page moved past expectedRevision (or is deleted) with no matching receipt
    // (overtaken or journal-pruned): converge the catalog row and mark superseded
    // rather than fabricating a `completed` receipt or deadlocking the Page.
    if (currentRevision > expectedRevision || currentState === "deleted") {
      try {
        reconcileSupersededPageState(host, {
          pageId: intent.pageId,
          projectId: intent.projectId,
          current,
          receipt: {
            page_id: intent.pageId,
            state: currentState,
            superseded: true,
            applied: false,
          },
          opKey: operation.op_key,
          opType: operation.op_type,
          digest: operation.fingerprint,
          createdAt: operation.created_at,
        });
        return true;
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) return false;
        throw error;
      }
    }
    return false;
  }
  const record = asObject(body.record);
  if (
    record.operation !== pageOperation ||
    record.fingerprint !== intent.pageFingerprint ||
    !Number.isSafeInteger(record.revision) ||
    (record.revision as number) < 0 ||
    !record.receipt ||
    typeof record.receipt !== "object"
  )
    return false;
  return (
    reconcileRecordedPageLifecycle(
      host,
      operation,
      intent,
      { revision: record.revision as number, receipt: asObject(record.receipt) },
      asObject(body.current),
    ) !== null
  );
}

async function settlePageIntents(
  host: OrgProjectsHostContext,
  pageIds: string[],
  exceptKey: string,
): Promise<boolean> {
  let changed = false;
  for (const pageId of pageIds) {
    const operations = host.storage.sql
      .exec<OrgOperationRow>(
        `SELECT * FROM operations WHERE op_type IN ('delete_page', 'restore_page', 'purge_page')
       AND state IN ('reserved', 'forwarded') AND op_key != ?
       AND CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.pageId') END = ? LIMIT 11`,
        exceptKey,
        pageId,
      )
      .toArray();
    if (operations.length > 10)
      throw new HttpError(409, "Page lifecycle recovery is pending", "lifecycle_unsettled");
    for (const operation of operations) {
      let recovered = false;
      try {
        recovered = await recoverOrgPageLifecycle(host, operation);
      } catch {
        /* retry later */
      }
      if (!recovered)
        throw new HttpError(409, "Page lifecycle recovery is pending", "lifecycle_unsettled");
      changed = true;
    }
  }
  return changed;
}

function replayStoredOrgPageLifecycle(
  host: OrgProjectsHostContext,
  identity: AuthenticatedPagesIdentity,
  stored: OrgOperationRow,
): Response {
  if (!hasLiveOrgLease(identity, host.orgId, host.now())) {
    return withPageHome(errorResponse(pageNotFoundError(), "org-catalog"), true);
  }
  const envelope = asObject(JSON.parse(stored.result_json!));
  const receipt = envelope.lifecycleReceipt ? asObject(envelope.lifecycleReceipt) : envelope;
  return withPageHome(replayedJson(receipt), true);
}

/** Write-queued `delete_page` (Trash), `restore_page`, and `purge_page`. */
export async function handleOrgLifecyclePage(
  host: OrgProjectsHostContext,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  operation: keyof typeof PAGE_LIFECYCLE_ROUTES,
  args: Record<string, unknown>,
  rawOrgQuota: unknown,
): Promise<Response> {
  requireWrite(identity);
  if (args.expected_principal !== undefined && args.expected_principal !== identity.principal) {
    throw new HttpError(403, "Sign in with this Page's original account to change it");
  }
  const pageId = requirePageIdArgument(args.page_id);
  const now = host.now();
  assertNotProjectContent(
    host,
    pageId,
    identity,
    now,
    "This is a Project's content. It belongs to its Project and can't move to Trash",
  );
  if (operation === "purge_page") {
    return handleOrgPurgePage(host, request, identity, pageId, args);
  }

  const key = await operationKey(args, identity, "org-catalog");
  const digest = await fingerprint(
    operation === "delete_page" ? "trash_page" : "restore_page",
    args,
    identity,
  );
  const existingOp = readOperation(host.storage, key);
  if (existingOp) {
    if (existingOp.op_type !== operation || existingOp.fingerprint !== digest) {
      throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
    }
    if (existingOp.state === "completed" || existingOp.state === "superseded") {
      return replayStoredOrgPageLifecycle(host, identity, existingOp);
    }
    if (existingOp.state === "forwarded" && (await recoverOrgPageLifecycle(host, existingOp))) {
      const settled = readOperation(host.storage, key);
      if (settled && (settled.state === "completed" || settled.state === "superseded")) {
        return replayStoredOrgPageLifecycle(host, identity, settled);
      }
      return handleOrgLifecyclePage(host, request, identity, operation, args, rawOrgQuota);
    }
  }

  const pageRow = readPageRow(host.storage, pageId);
  if (!pageRow) return withPageHome(errorResponse(pageNotFoundError(), "org-catalog"), false);
  if (pageRow.state === "pending")
    return withPageHome(errorResponse(pageNotFoundError(), "org-catalog"), true);
  const projectRow = readProjectRow(host.storage, pageRow.project_id);
  if (!projectRow || projectRow.state !== "active") throw pageNotFoundError();

  const projectRecord = orgProjectRecord(projectRow, host.orgId, host.env);
  const capability: Capability = operation === "restore_page" ? "restore" : "trash";
  const authzState: "active" | "trashed" = operation === "restore_page" ? "trashed" : "active";
  if (
    !hasLiveOrgLease(identity, host.orgId, now) ||
    !decidePageCapability(pageRow, host.orgId, projectRecord, identity, "read", now, {
      state: pageRow.state === "trashed" ? "trashed" : "active",
    })
  ) {
    throw pageNotFoundError();
  }
  if (
    !decidePageCapability(pageRow, host.orgId, projectRecord, identity, capability, now, {
      state: authzState,
    })
  ) {
    throw new HttpError(403, "Document access denied", "page_access_denied");
  }

  if (await settlePageIntents(host, [pageId], key))
    return handleOrgLifecyclePage(host, request, identity, operation, args, rawOrgQuota);

  const pages = host.env.PAGES;
  if (!pages) throw new HttpError(503, "Page service is unavailable");

  let intent: LifecyclePageIntent;
  if (existingOp) {
    intent = JSON.parse(existingOp.result_json!) as LifecyclePageIntent;
  } else {
    if (operation === "delete_page" && pageRow.state !== "trashed") {
      if (hasNonTrashedChildren(host.storage, pageRow.project_id, pageId)) {
        throw hasChildren();
      }
      const orgQuota = parseForwardedOrgQuota(rawOrgQuota);
      if (!orgQuota || orgQuota.unavailable) throw quotaUnavailableError();
      const limit = orgQuota.limit;
      const effectiveTrashCount = Math.max(
        orgQuota.trash_count,
        readQuotaState(host.storage).trash_count,
      );
      if (limit > 0 && effectiveTrashCount >= limit) {
        const refusal = quotaRefusal("trash/", { limit, count: effectiveTrashCount });
        return json(refusal.body, refusal.status);
      }
    }
    if (operation === "restore_page" && pageRow.state === "trashed") {
      const orgQuota = parseForwardedOrgQuota(rawOrgQuota);
      requireOrgQuotaRoom(orgQuota, readQuotaState(host.storage).active_count);
    }
    intent = {
      pageId,
      projectId: pageRow.project_id,
      expectedRevision: pageRow.lifecycle_revision,
    };
  }

  const forwardedArgs = { ...callerLifecycleArguments(args), page_id: pageId };
  intent.pageKey = await operationKey(args, identity, "lifecycle");
  intent.pageFingerprint = await fingerprint(
    operation === "delete_page" ? "trash_page" : "restore_page",
    forwardedArgs,
    identity,
  );
  writeOperation(host.storage, {
    op_key: key,
    op_type: operation,
    fingerprint: digest,
    state: existingOp?.state === "forwarded" ? "forwarded" : "reserved",
    result_json: JSON.stringify(intent),
    created_at: existingOp?.created_at ?? new Date(now).toISOString(),
    updated_at: new Date(host.now()).toISOString(),
  });
  await host.scheduleSweep();
  writeOperation(host.storage, {
    op_key: key,
    op_type: operation,
    fingerprint: digest,
    state: "forwarded",
    result_json: JSON.stringify(intent),
    created_at: existingOp?.created_at ?? new Date(now).toISOString(),
    updated_at: new Date(host.now()).toISOString(),
  });

  const pageRes = await pages.getByName(pageId).fetch(
    forwarded(request, PAGE_LIFECYCLE_ROUTES[operation], {
      ...forwardedArgs,
      expected_revision: intent.expectedRevision,
    }),
  );
  if (!pageRes.ok) {
    if (
      pageRes.headers.get("x-pages-lifecycle-rejected") === "before-change" &&
      existingOp?.state !== "forwarded"
    ) {
      deleteOperation(host.storage, key);
    } else {
      writeOperation(host.storage, {
        op_key: key,
        op_type: operation,
        fingerprint: digest,
        state: "forwarded",
        result_json: JSON.stringify(intent),
        created_at: existingOp?.created_at ?? new Date(now).toISOString(),
        updated_at: new Date(host.now()).toISOString(),
      });
    }
    return stripInternalLifecycleHeader(pageRes);
  }

  const body = asObject(await pageRes.json());
  const receipt = asObject(body.receipt);
  const current = asObject(body.current);
  if (receipt.superseded === true && receipt.applied === false) {
    reconcileSupersededPageState(host, {
      pageId,
      projectId: intent.projectId,
      current,
      receipt,
      opKey: key,
      opType: operation,
      digest,
      createdAt: existingOp?.created_at ?? new Date(now).toISOString(),
    });
    return json(receipt);
  }

  const recordRevision =
    typeof body.record_revision === "number" && Number.isSafeInteger(body.record_revision)
      ? body.record_revision
      : typeof current.revision === "number" && Number.isSafeInteger(current.revision)
        ? current.revision
        : -1;
  const op = readOperation(host.storage, key);
  const reconciled =
    op && recordRevision >= 0
      ? reconcileRecordedPageLifecycle(
          host,
          op,
          intent,
          { revision: recordRevision, receipt },
          current,
        )
      : null;
  if (!reconciled) throw new HttpError(503, "Page lifecycle receipt is unavailable; retry");
  return json(reconciled);
}

async function handleOrgPurgePage(
  host: OrgProjectsHostContext,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  pageId: string,
  args: Record<string, unknown>,
): Promise<Response> {
  const action = args.action;
  if (action !== "preview" && action !== "confirm") {
    throw new HttpError(400, "action must be preview or confirm", "invalid_arguments");
  }
  const pages = host.env.PAGES;
  if (!pages) throw new HttpError(503, "Page service is unavailable");

  if (action === "preview") {
    const pageRow = readPageRow(host.storage, pageId);
    if (!pageRow) return withPageHome(errorResponse(pageNotFoundError(), "org-catalog"), false);
    const projectRow = readProjectRow(host.storage, pageRow.project_id);
    if (!projectRow || projectRow.state !== "active") throw pageNotFoundError();
    const now = host.now();
    const projectRecord = orgProjectRecord(projectRow, host.orgId, host.env);
    if (
      !hasLiveOrgLease(identity, host.orgId, now) ||
      !decidePageCapability(pageRow, host.orgId, projectRecord, identity, "read", now)
    ) {
      throw pageNotFoundError();
    }
    if (!decidePageCapability(pageRow, host.orgId, projectRecord, identity, "purge", now)) {
      throw new HttpError(
        403,
        "Only the Page owner can permanently delete it",
        "page_access_denied",
      );
    }
    if (pageRow.state !== "trashed") {
      throw new HttpError(
        409,
        "Move this Page to Trash before permanently deleting it",
        "page_not_in_trash",
      );
    }
    const page = pages.getByName(pageId);
    const previewRes = await page.fetch(
      forwarded(request, PAGE_LIFECYCLE_ROUTES.purge_page, { page_id: pageId, action: "preview" }),
    );
    if (previewRes.status === 404) {
      await previewRes.body?.cancel();
      if (await isContentPageDeleted(page)) {
        host.storage.sql.exec("DELETE FROM pages WHERE page_id = ?", pageId);
        host.scheduleQuotaSync(host.orgId);
      }
      return withPageHome(errorResponse(pageNotFoundError(), "org-catalog"), true);
    }
    if (!previewRes.ok) return previewRes;
    const previewBody = asObject(await previewRes.json());
    const pageToken =
      typeof previewBody.preview_token === "string" ? previewBody.preview_token : "";
    if (!pageToken) throw new HttpError(502, "Page purge preview did not return a token");
    const wrapped = await sealOrgPurgeToken(
      host.storage,
      {
        org_id: host.orgId,
        page_id: pageId,
        project_id: pageRow.project_id,
        principal: identity.principal,
        lifecycle_revision: pageRow.lifecycle_revision,
        page_token: pageToken,
      },
      now,
    );
    return json({
      ...previewBody,
      preview_token: wrapped.preview_token,
      preview_expires_at: wrapped.preview_expires_at,
    });
  }

  // action === "confirm"
  if (typeof args.preview_token !== "string" || !args.preview_token) {
    throw new HttpError(
      400,
      "preview_token is required; preview permanent deletion first",
      "purge_preview_required",
    );
  }
  const key = await operationKey(args, identity, "org-catalog");
  const digest = await fingerprint("purge_page", args, identity);
  const existingOp = readOperation(host.storage, key);
  if (existingOp) {
    if (existingOp.op_type !== "purge_page" || existingOp.fingerprint !== digest) {
      throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
    }
    if (existingOp.state === "completed" || existingOp.state === "superseded") {
      return replayStoredOrgPageLifecycle(host, identity, existingOp);
    }
    if (existingOp.state === "forwarded" && (await recoverOrgPageLifecycle(host, existingOp))) {
      const settled = readOperation(host.storage, key);
      if (settled && (settled.state === "completed" || settled.state === "superseded")) {
        return replayStoredOrgPageLifecycle(host, identity, settled);
      }
      return handleOrgPurgePage(host, request, identity, pageId, args);
    }
  }

  const pageRow = readPageRow(host.storage, pageId);
  if (!pageRow) return withPageHome(errorResponse(pageNotFoundError(), "org-catalog"), false);
  const projectRow = readProjectRow(host.storage, pageRow.project_id);
  if (!projectRow || projectRow.state !== "active") throw pageNotFoundError();
  const now = host.now();
  const projectRecord = orgProjectRecord(projectRow, host.orgId, host.env);
  if (
    !hasLiveOrgLease(identity, host.orgId, now) ||
    !decidePageCapability(pageRow, host.orgId, projectRecord, identity, "read", now)
  ) {
    throw pageNotFoundError();
  }
  if (!decidePageCapability(pageRow, host.orgId, projectRecord, identity, "purge", now)) {
    throw new HttpError(403, "Only the Page owner can permanently delete it", "page_access_denied");
  }

  if (await settlePageIntents(host, [pageId], key))
    return handleOrgPurgePage(host, request, identity, pageId, args);

  let expectedRevision = pageRow.lifecycle_revision;
  let pageToken: string;
  let intent: LifecyclePageIntent;
  if (existingOp) {
    intent = JSON.parse(existingOp.result_json!) as LifecyclePageIntent;
    expectedRevision = intent.expectedRevision;
    if (typeof intent.pageToken === "string" && intent.pageToken.length > 0) {
      pageToken = intent.pageToken;
    } else {
      const tokenCheck = await openOrgPurgeToken(
        host.storage,
        args.preview_token,
        {
          org_id: host.orgId,
          page_id: pageId,
          project_id: pageRow.project_id,
          principal: identity.principal,
          lifecycle_revision: expectedRevision,
        },
        now,
      );
      if (!tokenCheck.ok) {
        throw new HttpError(
          409,
          tokenCheck.status === "expired"
            ? "preview_token expired; preview permanent deletion again"
            : tokenCheck.status === "changed"
              ? "The Page changed after its preview; preview permanent deletion again"
              : "Invalid preview_token; preview permanent deletion again",
          "purge_preview_invalid",
        );
      }
      pageToken = tokenCheck.pageToken;
    }
  } else {
    const tokenCheck = await openOrgPurgeToken(
      host.storage,
      args.preview_token,
      {
        org_id: host.orgId,
        page_id: pageId,
        project_id: pageRow.project_id,
        principal: identity.principal,
        lifecycle_revision: pageRow.lifecycle_revision,
      },
      now,
    );
    if (!tokenCheck.ok) {
      throw new HttpError(
        409,
        tokenCheck.status === "expired"
          ? "preview_token expired; preview permanent deletion again"
          : tokenCheck.status === "changed"
            ? "The Page changed after its preview; preview permanent deletion again"
            : "Invalid preview_token; preview permanent deletion again",
        "purge_preview_invalid",
      );
    }
    pageToken = tokenCheck.pageToken;
    intent = {
      pageId,
      projectId: pageRow.project_id,
      expectedRevision,
      pageToken,
    };
  }

  const forwardedArgs = {
    ...callerLifecycleArguments(args),
    page_id: pageId,
    action: "confirm",
    preview_token: pageToken,
  };
  intent.pageToken = pageToken;
  intent.pageKey = await operationKey(args, identity, "lifecycle");
  intent.pageFingerprint = await fingerprint("purge_page", forwardedArgs, identity);
  writeOperation(host.storage, {
    op_key: key,
    op_type: "purge_page",
    fingerprint: digest,
    state: existingOp?.state === "forwarded" ? "forwarded" : "reserved",
    result_json: JSON.stringify(intent),
    created_at: existingOp?.created_at ?? new Date(now).toISOString(),
    updated_at: new Date(host.now()).toISOString(),
  });
  await host.scheduleSweep();
  writeOperation(host.storage, {
    op_key: key,
    op_type: "purge_page",
    fingerprint: digest,
    state: "forwarded",
    result_json: JSON.stringify(intent),
    created_at: existingOp?.created_at ?? new Date(now).toISOString(),
    updated_at: new Date(host.now()).toISOString(),
  });

  const page = pages.getByName(pageId);
  const purgeRes = await page.fetch(
    forwarded(request, PAGE_LIFECYCLE_ROUTES.purge_page, {
      ...forwardedArgs,
      expected_revision: expectedRevision,
    }),
  );

  if (purgeRes.status === 404) {
    if (purgeRes.headers.get("x-pages-lifecycle-rejected") === "before-change") {
      if (existingOp?.state !== "forwarded") {
        deleteOperation(host.storage, key);
      }
      return stripInternalLifecycleHeader(purgeRes);
    }
    let deleted: boolean;
    try {
      deleted = await isContentPageDeleted(page);
    } catch (error) {
      await purgeRes.body?.cancel();
      throw error;
    }
    if (deleted) {
      if (existingOp?.state !== "forwarded") {
        host.storage.transactionSync(() => {
          host.storage.sql.exec("DELETE FROM pages WHERE page_id = ?", pageId);
          deleteOperation(host.storage, key);
        });
        host.scheduleQuotaSync(host.orgId);
      }
      return stripInternalLifecycleHeader(purgeRes);
    }
    // `deleted` is terminal, so a non-deleted Page proves no purge with this nonce committed.
    deleteOperation(host.storage, key);
    return stripInternalLifecycleHeader(purgeRes);
  }

  if (!purgeRes.ok) {
    if (
      purgeRes.headers.get("x-pages-lifecycle-rejected") === "before-change" &&
      existingOp?.state !== "forwarded"
    ) {
      deleteOperation(host.storage, key);
    }
    return stripInternalLifecycleHeader(purgeRes);
  }

  const body = asObject(await purgeRes.json());
  const receipt = asObject(body.receipt);
  const current = asObject(body.current);
  if (receipt.superseded === true && receipt.applied === false) {
    reconcileSupersededPageState(host, {
      pageId,
      projectId: intent.projectId,
      current,
      receipt,
      opKey: key,
      opType: "purge_page",
      digest,
      createdAt: existingOp?.created_at ?? new Date(now).toISOString(),
      pageToken,
    });
    return json(receipt);
  }

  const recordRevision =
    typeof body.record_revision === "number" && Number.isSafeInteger(body.record_revision)
      ? body.record_revision
      : typeof current.revision === "number" && Number.isSafeInteger(current.revision)
        ? current.revision
        : -1;
  const op = readOperation(host.storage, key);
  const reconciled =
    op && recordRevision >= 0
      ? reconcileRecordedPageLifecycle(
          host,
          op,
          intent,
          { revision: recordRevision, receipt },
          current,
        )
      : null;
  if (!reconciled) throw new HttpError(503, "Page lifecycle receipt is unavailable; retry");
  return json(reconciled);
}

function parseOrgMovePosition(args: Record<string, unknown>): LocationPosition {
  const named = ["position", "before", "after"].filter((key) => args[key] !== undefined);
  if (named.length > 1) {
    throw new HttpError(400, "Give at most one of position, before or after", "invalid_position");
  }
  const [key] = named;
  if (key === undefined) return "last";
  const pos = key === "position" ? args.position : { [key]: args[key] };
  if ((key === "position" && typeof pos !== "string") || !validPosition(pos)) {
    throw new HttpError(
      400,
      'position is "first" or "last"; before and after take a sibling page_id',
      "invalid_position",
    );
  }
  return pos;
}

/** Write-queued intra-`OrgCatalog` `move_page`. Enforces Boundary A strictly. */
export async function handleOrgMovePage(
  host: OrgProjectsHostContext,
  identity: AuthenticatedPagesIdentity,
  args: Record<string, unknown>,
): Promise<Response> {
  requireWrite(identity);
  const pageId = requirePageIdArgument(args.page_id);
  const rawSpace = spaceArgOf(args);
  const hasSpace = rawSpace !== undefined;
  const hasParent = args.parent_id !== undefined && args.parent_id !== null;
  const hasParentNull = args.parent_id === null;
  const hasPositionArg =
    args.position !== undefined || args.before !== undefined || args.after !== undefined;

  if (hasParent && validSpaceId(args.parent_id)) {
    throw new HttpError(
      400,
      "parent_id expects a Page ID, but this is a Project ID. To move a Page to the Project's top level, pass it as project_id instead.",
      "project_id_as_page_id",
    );
  }
  const position = parseOrgMovePosition(args);
  if (!hasSpace && !hasParent && !hasParentNull && !hasPositionArg) {
    throw new HttpError(
      400,
      "Name a destination: parent_id (a Page to move under), project_id (a Project's top level), or project_id: null (Your items).",
      "move_destination_required",
    );
  }
  requireNonce(args);

  // Boundary A: org-hosted Pages cannot move to "Your items" (project_id: null).
  if (hasSpace && rawSpace === null) {
    throw crossHomeMoveError("Organization Pages cannot be moved to Your items");
  }
  const spaceId = hasSpace ? requireSpaceIdArgument(rawSpace) : undefined;
  const parentId = hasParent ? requirePageIdArgument(args.parent_id, "parent_id") : null;

  const now = host.now();
  assertNotProjectContent(
    host,
    pageId,
    identity,
    now,
    "This is a Project's content. It belongs to its Project and can't be moved",
  );

  const key = await operationKey(args, identity, "org-catalog");
  const digest = await fingerprint("move_page", args, identity);
  const existingOp = readOperation(host.storage, key);
  if (existingOp) {
    if (existingOp.fingerprint !== digest) {
      throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
    }
    if (existingOp.state === "completed" || existingOp.state === "superseded") {
      return replayedJson(JSON.parse(existingOp.result_json!));
    }
  }

  const sourceRow = readPageRow(host.storage, pageId);
  if (!sourceRow || sourceRow.state !== "active") throw pageNotFoundError();
  const sourceProjectRow = readProjectRow(host.storage, sourceRow.project_id);
  if (!sourceProjectRow || sourceProjectRow.state !== "active") throw pageNotFoundError();

  const sourceProjectRecord = orgProjectRecord(sourceProjectRow, host.orgId, host.env);
  if (
    !hasLiveOrgLease(identity, host.orgId, now) ||
    !decidePageCapability(sourceRow, host.orgId, sourceProjectRecord, identity, "read", now)
  ) {
    throw pageNotFoundError();
  }

  // Consult per-Page overrides on the Page DO (fail closed so a missing binding
  // or transient policy error never bypasses a narrowing per-Page override).
  const fetchPageAclOverride = async (
    targetPageId: string,
  ): Promise<AccessMetadata["acl"] | undefined> => {
    if (!host.env.PAGES) {
      throw new HttpError(503, "Page policy check is unavailable", "page_policy_unavailable");
    }
    let policyRes: Response;
    try {
      policyRes = await host.env.PAGES.getByName(targetPageId).fetch(
        new Request("https://pages.internal/internal/page/policy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ org_id: host.orgId, page_id: targetPageId }),
        }),
      );
    } catch {
      throw new HttpError(503, "Page policy check is unavailable", "page_policy_unavailable");
    }
    if (policyRes.status === 404) {
      await policyRes.body?.cancel();
      throw pageNotFoundError();
    }
    if (!policyRes.ok) {
      await policyRes.body?.cancel();
      throw new HttpError(503, "Page policy check is unavailable", "page_policy_unavailable");
    }
    const policyBody = asObject(await policyRes.json());
    return policyBody.acl && typeof policyBody.acl === "object"
      ? (policyBody.acl as AccessMetadata["acl"])
      : undefined;
  };
  const pageAclOverride = await fetchPageAclOverride(pageId);

  if (
    !decidePageCapability(
      sourceRow,
      host.orgId,
      sourceProjectRecord,
      identity,
      "move_within",
      now,
      {
        acl: pageAclOverride,
      },
    )
  ) {
    throw new HttpError(403, "You do not have permission to move this Page", "page_access_denied");
  }

  // Resolve target (project_id, parent_id) and enforce Boundary A.
  let targetProjectId: string;
  let targetParentId: string | null;
  if (hasParent && parentId !== null) {
    const parentRow = readPageRow(host.storage, parentId);
    if (!parentRow || parentRow.state !== "active") {
      throw new HttpError(
        409,
        "The parent Page is missing, pending or in Trash",
        "parent_unavailable",
      );
    }
    if (spaceId !== undefined && parentRow.project_id !== spaceId) {
      throw new HttpError(
        400,
        "parent_id is not in that Project. Omit project_id: a parent implies its Project.",
        "placement_mismatch",
      );
    }
    targetProjectId = parentRow.project_id;
    targetParentId = parentId;
  } else if (hasParentNull) {
    targetProjectId = spaceId ?? sourceRow.project_id;
    targetParentId = null;
  } else if (spaceId !== undefined) {
    targetProjectId = spaceId;
    targetParentId = null;
  } else {
    targetProjectId = sourceRow.project_id;
    targetParentId = sourceRow.parent_id;
  }

  const targetProjectRow = readProjectRow(host.storage, targetProjectId);
  if (!targetProjectRow) {
    throw crossHomeMoveError(
      "Pages in an organization Project can only be moved to another organization Project",
    );
  }
  if (targetProjectRow.state !== "active") throw spaceNotFound();
  const targetProjectRecord = orgProjectRecord(targetProjectRow, host.orgId, host.env);
  if (!projectCan(targetProjectRecord, identity, "read", now)) throw spaceNotFound();
  if (targetProjectId !== sourceRow.project_id) {
    if (
      sourceProjectRecord.visibility === "organization" &&
      targetProjectRecord.visibility === "private"
    ) {
      throw new HttpError(
        409,
        "Pages in an organization-shared Project cannot be moved to a private Project",
        "project_visibility_irreversible",
      );
    }
    if (!projectCan(targetProjectRecord, identity, "create_items", now)) {
      throw new HttpError(
        403,
        "You do not have permission to add Pages to the destination Project",
        "project_create_forbidden",
      );
    }
    const movingSubtree = listSubtreePageIds(host.storage, sourceRow.project_id, pageId);
    for (const member of movingSubtree) {
      if (member.page_id === pageId) continue;
      const descRow = readPageRow(host.storage, member.page_id);
      if (!descRow || descRow.state !== "active") {
        throw new HttpError(
          409,
          "A sub-page is still being created and cannot be moved to another Project yet",
          "parent_unavailable",
        );
      }
      const descAclOverride = await fetchPageAclOverride(member.page_id);
      if (
        !decidePageCapability(
          descRow,
          host.orgId,
          sourceProjectRecord,
          identity,
          "move_within",
          now,
          { acl: descAclOverride },
        )
      ) {
        throw new HttpError(
          403,
          "You do not have permission to move one or more sub-pages to another Project",
          "page_access_denied",
        );
      }
    }
  }

  const affectedIds = [pageId];
  if (targetProjectId !== sourceRow.project_id) {
    const subtree = listSubtreePageIds(host.storage, sourceRow.project_id, pageId);
    for (const member of subtree) {
      if (member.page_id !== pageId) affectedIds.push(member.page_id);
      const children = host.storage.sql
        .exec<{ page_id: string }>(
          "SELECT page_id FROM pages WHERE project_id = ? AND parent_id = ? AND state = 'trashed'",
          sourceRow.project_id,
          member.page_id,
        )
        .toArray();
      affectedIds.push(...children.map((child) => child.page_id));
    }
  }
  if (await settlePageIntents(host, affectedIds, key))
    return handleOrgMovePage(host, identity, args);

  if (typeof position === "object" && (position.before ?? position.after) === pageId) {
    throw new HttpError(400, "position names the Page being moved", "invalid_position");
  }

  const settledAt = new Date(now).toISOString();
  const { receipt, movedPageIds } = host.storage.transactionSync(() => {
    const liveSource = readPageRow(host.storage, pageId);
    if (!liveSource || liveSource.state !== "active") throw pageNotFoundError();
    const liveTargetProject = readProjectRow(host.storage, targetProjectId);
    if (!liveTargetProject || liveTargetProject.state !== "active") throw spaceNotFound();

    const subtree = listSubtreePageIds(host.storage, liveSource.project_id, pageId);
    if (targetParentId !== null) {
      if (targetParentId === pageId) {
        throw new HttpError(
          409,
          "A Page can't move under itself or one of its sub-pages",
          "placement_cycle",
        );
      }
      if (
        targetProjectId === liveSource.project_id &&
        subtree.some((m) => m.page_id === targetParentId)
      ) {
        throw new HttpError(
          409,
          "A Page can't move under itself or one of its sub-pages",
          "placement_cycle",
        );
      }
      const liveParent = readPageRow(host.storage, targetParentId);
      if (
        !liveParent ||
        liveParent.state !== "active" ||
        liveParent.project_id !== targetProjectId
      ) {
        throw new HttpError(
          409,
          "The parent Page is missing, pending or in Trash",
          "parent_unavailable",
        );
      }
      const walk = walkActiveAncestors(host.storage, targetProjectId, liveParent.parent_id, {
        maxDepth: MAX_DEPTH,
        selfPageId: pageId,
      });
      if (walk.cycle) {
        throw new HttpError(
          409,
          "A Page can't move under itself or one of its sub-pages",
          "placement_cycle",
        );
      }
      if (!walk.complete) {
        throw new HttpError(
          409,
          "The parent Page's location can't be resolved",
          "parent_unavailable",
        );
      }
      const rootDepth = walk.ancestors.length + 2;
      const subtreeHeight = Math.max(...subtree.map((m) => m.depth));
      if (rootDepth + subtreeHeight > MAX_DEPTH) {
        throw new HttpError(
          400,
          `Pages nest at most ${MAX_DEPTH} levels deep, and this move would nest a sub-page deeper`,
          "nesting_depth_exceeded",
        );
      }
    }

    const siblings = asLocationEntries(
      listProjectSiblings(host.storage, targetProjectId, targetParentId, pageId),
    );
    const placed = positionAmong(siblings, position);
    if (!placed.ok) {
      throw new HttpError(
        400,
        placed.code === "position_sibling_unknown"
          ? "position names a Page that isn't a sibling at the destination"
          : "Invalid position",
        placed.code,
      );
    }

    const crossProject = liveSource.project_id !== targetProjectId;
    if (crossProject) {
      host.storage.sql.exec("PRAGMA defer_foreign_keys = ON");
      // Trash stays in its original Project, even when its former parent moves.
      for (const member of subtree) {
        host.storage.sql.exec(
          "UPDATE pages SET parent_id = NULL WHERE project_id = ? AND parent_id = ? AND state = 'trashed'",
          liveSource.project_id,
          member.page_id,
        );
      }
      host.storage.sql.exec(
        "UPDATE pages SET project_id = ?, parent_id = ?, position = ?, updated_at = ? WHERE page_id = ?",
        targetProjectId,
        targetParentId,
        placed.position,
        settledAt,
        pageId,
      );
      for (const member of subtree) {
        if (member.page_id === pageId) continue;
        host.storage.sql.exec(
          "UPDATE pages SET project_id = ?, updated_at = ? WHERE page_id = ?",
          targetProjectId,
          settledAt,
          member.page_id,
        );
      }
    } else {
      host.storage.sql.exec(
        "UPDATE pages SET parent_id = ?, position = ?, updated_at = ? WHERE page_id = ?",
        targetParentId,
        placed.position,
        settledAt,
        pageId,
      );
    }
    applyRekeyedPositions(host.storage, placed.rekeyed);

    const outReceipt = {
      page_id: pageId,
      space_id: targetProjectId,
      parent_id: targetParentId,
      position: placed.position,
      moved: true,
      descendants: subtree.length - 1,
    };
    writeOperation(host.storage, {
      op_key: key,
      op_type: "move_page",
      fingerprint: digest,
      state: "completed",
      result_json: JSON.stringify(outReceipt),
      created_at: settledAt,
      updated_at: settledAt,
    });
    return {
      receipt: outReceipt,
      movedPageIds: crossProject ? subtree.map((m) => m.page_id) : [],
    };
  });

  if (movedPageIds.length > 0) {
    host.waitUntil(
      notifyPagesAccessChanged(
        host.env as Parameters<typeof notifyPagesAccessChanged>[0],
        movedPageIds,
      ),
    );
  }
  return json(receipt);
}
