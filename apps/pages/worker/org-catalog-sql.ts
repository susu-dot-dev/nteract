/**
 * Normative SQLite schema, triggers, and pure synchronous storage operations
 * for the `OrgCatalog` Durable Object (one instance per organization, keyed by
 * canonical `normalizeOrgId(orgId)`).
 *
 * Normative home: each `OrgCatalog` Durable Object owns its organization's
 * Projects, Page tree/placement, Trash metadata, durable operation intents,
 * and exact quota counters (`quota_state`). D1 tables
 * (`pages_catalog_org_project_routes` and `org_quota_accounts` for `org:`
 * principals) are derived projections kept in sync with this DO.
 */
import type { SqlStorageValue } from "@cloudflare/workers-types";
import { HttpError } from "./auth.ts";
import type { AclRecord } from "./authz.ts";
import { catalogTitle } from "./catalog.ts";
import { acceptedTime, laterTime, validTime } from "./content-activity.ts";
import { type ObjectSchemaMigration, migrateObjectSchema } from "./object-sql-schema.ts";
import { validPageId } from "./registration.ts";

export type OrgCatalogStorage = {
  sql: {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[]; one(): T };
  };
  transactionSync<T>(closure: () => T): T;
};

export type OrgProjectVisibility = "private" | "organization";
export type OrgProjectState = "pending" | "active" | "deleting" | "deleted";
export type OrgPageState = "pending" | "active" | "trashed";
export type OrgOperationState = "reserved" | "forwarded" | "completed" | "superseded";

export type OrgProjectRow = {
  project_id: string;
  document_id: string;
  title: string;
  description: string | null;
  owner: string;
  agent_id: string | null;
  org_namespace: string;
  revision: number;
  acl_json: string;
  state: OrgProjectState;
  created_at: string;
  updated_at: string;
  content_updated_at: string | null;
  deleted_at: string | null;
};

export type OrgPageRow = {
  page_id: string;
  project_id: string;
  parent_id: string | null;
  position: string;
  title: string;
  owner: string;
  agent_id: string | null;
  state: OrgPageState;
  lifecycle_revision: number;
  created_at: string;
  updated_at: string;
  content_updated_at: string | null;
  trashed_at: string | null;
  trash_receipt_json: string | null;
};

export type OrgQuotaState = {
  active_count: number;
  trash_count: number;
  count_seq: number;
};

export type CreationCheckResult = {
  page_id: string;
  project_id: string;
  owner: string;
  agent_id: string | null;
  kind: "page" | "project_content";
};

export type OrgLocationResult =
  | { found: false }
  | {
      found: true;
      kind: "page" | "project_content";
      project_id: string;
      state: "active" | "trashed" | "deleting";
      project: OrgProjectRow;
    };

export type ProjectionApplyResult =
  | { status: "pending" }
  | { status: "trashed"; updated: false }
  | { status: "deleted"; updated: false }
  | { status: "missing"; updated: false }
  | { status: "ignored"; updated: false }
  | { status: "active"; kind: "page" | "project_content"; updated: boolean };

export const ORG_CATALOG_SCHEMA_TABLE = "org_catalog_schema";

export const ORG_CATALOG_MIGRATIONS: readonly ObjectSchemaMigration[] = Object.freeze([
  Object.freeze({
    version: 1,
    name: "org_catalog_foundation",
    statements: Object.freeze([
      // Normative per-organization Projects table.
      // `revision` tracks metadata edits only (starts at 0).
      // `acl_json` holds JSON of `AclRecord` and is the single source of truth
      // for both ACL revision (`acl_json.revision`, starts at 0) and visibility
      // (`acl_json.organizationAccess !== null`).
      // `org_namespace` is NOT NULL so private org Projects always retain
      // `org_admin` matching and shared Projects verify `(id, namespace)`.
      // `content_updated_at` tracks Project content doc activity separately
      // from metadata `updated_at`.
      `CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        description TEXT,
        owner TEXT NOT NULL,
        agent_id TEXT,
        org_namespace TEXT NOT NULL CHECK (length(org_namespace) > 0),
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        acl_json TEXT NOT NULL CHECK (json_valid(acl_json) AND json_type(acl_json) = 'object'),
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'deleting', 'deleted')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        content_updated_at TEXT,
        deleted_at TEXT,
        CHECK ((state = 'deleted' AND deleted_at IS NOT NULL) OR (state != 'deleted' AND deleted_at IS NULL))
      )`,
      // Normative per-organization Pages tree & Trash metadata.
      // `project_id` remains NOT NULL across all states (`pending`, `active`,
      // `trashed`); there is no separate `restore_project_id` column.
      // Multi-hop parent cycles and active-under-trashed/pending parent rules
      // are enforced by PR 2 write paths inside `transactionSync`.
      `CREATE TABLE IF NOT EXISTS pages (
        page_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        parent_id TEXT,
        position TEXT NOT NULL,
        title TEXT NOT NULL,
        owner TEXT NOT NULL,
        agent_id TEXT,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'trashed')),
        lifecycle_revision INTEGER NOT NULL DEFAULT 0 CHECK (lifecycle_revision >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        content_updated_at TEXT,
        trashed_at TEXT,
        trash_receipt_json TEXT,
        UNIQUE (project_id, page_id),
        FOREIGN KEY (project_id, parent_id) REFERENCES pages(project_id, page_id),
        CHECK (parent_id IS NULL OR parent_id != page_id),
        CHECK ((state = 'trashed' AND trashed_at IS NOT NULL) OR (state != 'trashed' AND trashed_at IS NULL)),
        CHECK (state = 'trashed' OR trash_receipt_json IS NULL)
      )`,
      // Durable idempotency / operation intents aligned to `worker/operation-intent.ts`.
      // `released` intents are deleted rather than stored; both `completed` and
      // `superseded` hold a receipt in `result_json`.
      `CREATE TABLE IF NOT EXISTS operations (
        op_key TEXT PRIMARY KEY,
        op_type TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('reserved', 'forwarded', 'completed', 'superseded')),
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (state NOT IN ('completed', 'superseded') OR result_json IS NOT NULL)
      )`,
      // Exact organization quota counters maintained automatically by triggers
      // on `projects` and `pages` inside every write transaction.
      `CREATE TABLE IF NOT EXISTS quota_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_count INTEGER NOT NULL DEFAULT 0 CHECK (active_count >= 0),
        trash_count INTEGER NOT NULL DEFAULT 0 CHECK (trash_count >= 0),
        count_seq INTEGER NOT NULL DEFAULT 0 CHECK (count_seq >= 0)
      )`,
      `INSERT OR IGNORE INTO quota_state (id, active_count, trash_count, count_seq) VALUES (1, 0, 0, 0)`,
      // Indexes for listing, tree traversal, Trash, and operation sweeping.
      `CREATE INDEX IF NOT EXISTS idx_projects_state_updated
        ON projects (state, updated_at DESC, project_id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_pages_project_parent_pos
        ON pages (project_id, state, parent_id, position, page_id)`,
      `CREATE INDEX IF NOT EXISTS idx_pages_project_parent
        ON pages (project_id, parent_id)`,
      `CREATE INDEX IF NOT EXISTS idx_pages_state_activity
        ON pages (state, COALESCE(content_updated_at, updated_at) DESC, page_id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_pages_state_updated
        ON pages (state, updated_at DESC, page_id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_pages_owner
        ON pages (owner, state, updated_at DESC, page_id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_pages_trashed
        ON pages (state, trashed_at DESC, page_id DESC) WHERE state = 'trashed'`,
      `CREATE INDEX IF NOT EXISTS idx_operations_state_updated
        ON operations (state, updated_at)`,
      // Mutual exclusivity between `pages.page_id` and `projects.document_id`.
      `CREATE TRIGGER IF NOT EXISTS trg_pages_no_project_doc_insert
        BEFORE INSERT ON pages
        WHEN EXISTS (SELECT 1 FROM projects WHERE document_id = NEW.page_id)
        BEGIN
          SELECT RAISE(ABORT, 'page_id collides with projects.document_id');
        END`,
      `CREATE TRIGGER IF NOT EXISTS trg_pages_no_project_doc_update
        BEFORE UPDATE OF page_id ON pages
        WHEN EXISTS (SELECT 1 FROM projects WHERE document_id = NEW.page_id)
        BEGIN
          SELECT RAISE(ABORT, 'page_id collides with projects.document_id');
        END`,
      `CREATE TRIGGER IF NOT EXISTS trg_projects_no_page_id_insert
        BEFORE INSERT ON projects
        WHEN EXISTS (SELECT 1 FROM pages WHERE page_id = NEW.document_id)
        BEGIN
          SELECT RAISE(ABORT, 'document_id collides with pages.page_id');
        END`,
      `CREATE TRIGGER IF NOT EXISTS trg_projects_no_page_id_update
        BEFORE UPDATE OF document_id ON projects
        WHEN EXISTS (SELECT 1 FROM pages WHERE page_id = NEW.document_id)
        BEGIN
          SELECT RAISE(ABORT, 'document_id collides with pages.page_id');
        END`,
      // Empty-project guard: a Project cannot transition to `deleted` while
      // any Page row (pending, active, or trashed) still references it.
      `CREATE TRIGGER IF NOT EXISTS trg_projects_no_delete_nonempty
        BEFORE UPDATE OF state ON projects
        WHEN NEW.state = 'deleted'
          AND EXISTS (SELECT 1 FROM pages WHERE project_id = NEW.project_id)
        BEGIN
          SELECT RAISE(ABORT, 'cannot mark non-empty project as deleted');
        END`,
      // Quota triggers on `projects`: pending/active/deleting hold a Project
      // content document (1 active slot); `deleted` or removed holds 0.
      `CREATE TRIGGER IF NOT EXISTS trg_quota_projects_insert
        AFTER INSERT ON projects
        WHEN NEW.state != 'deleted'
        BEGIN
          UPDATE quota_state
            SET active_count = active_count + 1,
                count_seq = count_seq + 1
          WHERE id = 1;
        END`,
      `CREATE TRIGGER IF NOT EXISTS trg_quota_projects_update
        AFTER UPDATE OF state ON projects
        WHEN (OLD.state != 'deleted') != (NEW.state != 'deleted')
        BEGIN
          UPDATE quota_state
            SET active_count = active_count + (CASE WHEN NEW.state != 'deleted' THEN 1 ELSE -1 END),
                count_seq = count_seq + 1
          WHERE id = 1;
        END`,
      `CREATE TRIGGER IF NOT EXISTS trg_quota_projects_delete
        AFTER DELETE ON projects
        WHEN OLD.state != 'deleted'
        BEGIN
          UPDATE quota_state
            SET active_count = active_count - 1,
                count_seq = count_seq + 1
          WHERE id = 1;
        END`,
      // Quota triggers on `pages`: pending/active count toward `active_count`;
      // `trashed` counts toward `trash_count`.
      `CREATE TRIGGER IF NOT EXISTS trg_quota_pages_insert
        AFTER INSERT ON pages
        BEGIN
          UPDATE quota_state
            SET active_count = active_count + (CASE WHEN NEW.state != 'trashed' THEN 1 ELSE 0 END),
                trash_count = trash_count + (CASE WHEN NEW.state = 'trashed' THEN 1 ELSE 0 END),
                count_seq = count_seq + 1
          WHERE id = 1;
        END`,
      `CREATE TRIGGER IF NOT EXISTS trg_quota_pages_update
        AFTER UPDATE OF state ON pages
        WHEN (OLD.state = 'trashed') != (NEW.state = 'trashed')
        BEGIN
          UPDATE quota_state
            SET active_count = active_count + (CASE WHEN NEW.state != 'trashed' THEN 1 ELSE -1 END),
                trash_count = trash_count + (CASE WHEN NEW.state = 'trashed' THEN 1 ELSE -1 END),
                count_seq = count_seq + 1
          WHERE id = 1;
        END`,
      `CREATE TRIGGER IF NOT EXISTS trg_quota_pages_delete
        AFTER DELETE ON pages
        BEGIN
          UPDATE quota_state
            SET active_count = active_count - (CASE WHEN OLD.state != 'trashed' THEN 1 ELSE 0 END),
                trash_count = trash_count - (CASE WHEN OLD.state = 'trashed' THEN 1 ELSE 0 END),
                count_seq = count_seq + 1
          WHERE id = 1;
        END`,
    ]),
  }),
]);

/**
 * Enable SQLite foreign keys on the live connection (per-connection PRAGMA,
 * required on every cold wake) and apply pending `OrgCatalog` schema migrations.
 */
export function ensureOrgCatalogSchema(
  storage: OrgCatalogStorage,
  now: () => string = () => new Date().toISOString(),
) {
  storage.sql.exec("PRAGMA foreign_keys = ON");
  return migrateObjectSchema(storage, {
    table: ORG_CATALOG_SCHEMA_TABLE,
    migrations: ORG_CATALOG_MIGRATIONS,
    now,
  });
}

function firstRow<T extends Record<string, SqlStorageValue>>(
  storage: OrgCatalogStorage,
  query: string,
  ...bindings: SqlStorageValue[]
): T | null {
  const rows = storage.sql.exec<T>(query, ...bindings).toArray();
  return rows.length > 0 ? rows[0] : null;
}

/** Read the exact trigger-maintained quota counters for this organization. */
export function readQuotaState(storage: OrgCatalogStorage): OrgQuotaState {
  const row = firstRow<{ active_count: number; trash_count: number; count_seq: number }>(
    storage,
    "SELECT active_count, trash_count, count_seq FROM quota_state WHERE id = 1",
  );
  if (!row) return { active_count: 0, trash_count: 0, count_seq: 0 };
  return {
    active_count: Number(row.active_count),
    trash_count: Number(row.trash_count),
    count_seq: Number(row.count_seq),
  };
}

const ORG_LINK_ROLES: ReadonlySet<string> = new Set(["viewer", "commenter", "editor"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** Derive Project visibility from `acl_json` (single source of truth). */
export function orgProjectVisibility(acl: AclRecord): OrgProjectVisibility {
  return acl.organizationAccess ? "organization" : "private";
}

/**
 * Parse a Project's `acl_json` strictly (fail closed).
 *
 * Throws `HttpError(500, ..., "corrupt_project_acl")` if `aclJson` is
 * unparseable, non-object, carries malformed structural fields, or holds an
 * `organizationAccess` grant whose `id`, `namespace`, or `role` does not match
 * this `OrgCatalog`'s `(orgId, orgNamespace)`.
 */
export function parseOrgProjectAcl(
  aclJson: string,
  orgId: string,
  orgNamespace: string,
): AclRecord {
  if (!orgId || !orgNamespace) {
    throw new HttpError(500, "Corrupt organization project metadata", "corrupt_project_acl");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(aclJson);
  } catch {
    throw new HttpError(500, "Corrupt project ACL", "corrupt_project_acl");
  }
  if (!isPlainObject(raw)) {
    throw new HttpError(500, "Corrupt project ACL", "corrupt_project_acl");
  }
  const revision =
    raw.revision === undefined
      ? 0
      : typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
        ? raw.revision
        : null;
  if (revision === null) {
    throw new HttpError(500, "Corrupt project ACL revision", "corrupt_project_acl");
  }
  if (raw.members !== undefined && !isPlainObject(raw.members)) {
    throw new HttpError(500, "Corrupt project ACL members", "corrupt_project_acl");
  }
  if (raw.invites !== undefined && !isPlainObject(raw.invites)) {
    throw new HttpError(500, "Corrupt project ACL invites", "corrupt_project_acl");
  }
  let organizationAccess: AclRecord["organizationAccess"] = null;
  if (raw.organizationAccess !== undefined && raw.organizationAccess !== null) {
    if (!isPlainObject(raw.organizationAccess)) {
      throw new HttpError(500, "Corrupt organization project ACL", "corrupt_project_acl");
    }
    const orgAccess = raw.organizationAccess;
    if (
      orgAccess.id !== orgId ||
      orgAccess.namespace !== orgNamespace ||
      typeof orgAccess.role !== "string" ||
      !ORG_LINK_ROLES.has(orgAccess.role)
    ) {
      throw new HttpError(500, "Corrupt organization project ACL", "corrupt_project_acl");
    }
    organizationAccess = orgAccess as AclRecord["organizationAccess"];
  }

  return {
    ...raw,
    revision,
    members: (raw.members as AclRecord["members"]) ?? {},
    invites: (raw.invites as AclRecord["invites"]) ?? {},
    organizationAccess,
  };
}

/**
 * Look up a pending creation reservation (`pages.page_id` or
 * `projects.document_id`) for `/internal/creation-check`.
 */
export function lookupCreationCheck(
  storage: OrgCatalogStorage,
  pageId: string,
): CreationCheckResult | null {
  if (!validPageId(pageId)) return null;
  const page = firstRow<{
    page_id: string;
    project_id: string;
    owner: string;
    agent_id: string | null;
  }>(
    storage,
    `SELECT page_id, project_id, owner, agent_id
     FROM pages
     WHERE page_id = ? AND state = 'pending'`,
    pageId,
  );
  if (page) {
    return {
      page_id: page.page_id,
      project_id: page.project_id,
      owner: page.owner,
      agent_id: page.agent_id ?? null,
      kind: "page",
    };
  }
  const project = firstRow<{
    document_id: string;
    project_id: string;
    owner: string;
    agent_id: string | null;
  }>(
    storage,
    `SELECT document_id, project_id, owner, agent_id
     FROM projects
     WHERE document_id = ? AND state = 'pending'`,
    pageId,
  );
  if (project) {
    return {
      page_id: project.document_id,
      project_id: project.project_id,
      owner: project.owner,
      agent_id: project.agent_id ?? null,
      kind: "project_content",
    };
  }
  return null;
}

/**
 * Look up an org-hosted Page or Project content document's placement and live
 * Project row for `/internal/location` in one atomic SQLite read.
 *
 * Includes `trashed` Pages when `includeTrashed` is true so `Page` DO
 * `resolveInheritedAccess` can evaluate org-wide Trash `read` and `restore`.
 */
export function lookupLocation(
  storage: OrgCatalogStorage,
  pageId: string,
  options: { includeTrashed?: boolean; spaceDeletionId?: string } = {},
): OrgLocationResult {
  if (!validPageId(pageId)) return { found: false };
  const page = firstRow<{ project_id: string; state: OrgPageState }>(
    storage,
    "SELECT project_id, state FROM pages WHERE page_id = ?",
    pageId,
  );
  if (page) {
    if (page.state === "pending") return { found: false };
    if (page.state === "trashed" && !options.includeTrashed) return { found: false };
    const project = firstRow<OrgProjectRow>(
      storage,
      "SELECT * FROM projects WHERE project_id = ?",
      page.project_id,
    );
    if (!project || project.state !== "active") return { found: false };
    return {
      found: true,
      kind: "page",
      project_id: project.project_id,
      state: page.state,
      project,
    };
  }
  const project = firstRow<OrgProjectRow>(
    storage,
    "SELECT * FROM projects WHERE document_id = ?",
    pageId,
  );
  if (!project) return { found: false };
  if (project.state === "active") {
    return {
      found: true,
      kind: "project_content",
      project_id: project.project_id,
      state: "active",
      project,
    };
  }
  if (
    project.state === "deleting" &&
    typeof options.spaceDeletionId === "string" &&
    options.spaceDeletionId.length > 0
  ) {
    return {
      found: true,
      kind: "project_content",
      project_id: project.project_id,
      state: "deleting",
      project,
    };
  }
  return { found: false };
}

/**
 * Project a Page or Project content document's title (and optional content
 * activity timestamp) into `OrgCatalog` SQLite storage, mirroring
 * `catalog-host.ts` `/internal/projection` semantics:
 *
 * - On `pages`: `keep_time: true` preserves `updated_at` ONLY if the
 *   normalized title is unchanged; an actual title change advances `updated_at`
 *   when `row.updated_at <= observedAt`.
 * - On `projects` content documents: ONLY `keep_time: true` may project onto
 *   `projects.title` (never `keep_time: false` ACL fanouts); `content_updated_at`
 *   is updated separately from metadata `updated_at`.
 * - `pending` rows return `{ status: "pending" }` so the caller answers a
 *   retryable non-2xx status; `trashed` rows return `{ status: "trashed" }` so
 *   the caller answers `200`.
 */
export function applyTitleProjection(
  storage: OrgCatalogStorage,
  input: {
    pageId: string;
    title: unknown;
    observedAt: string;
    keepTime?: boolean;
    contentUpdatedAt?: string | null;
    now?: number;
  },
): ProjectionApplyResult {
  if (!validPageId(input.pageId)) throw new TypeError("Invalid page_id");
  if (!validTime(input.observedAt)) throw new TypeError("observed_at must be an ISO time");
  if (
    input.contentUpdatedAt !== undefined &&
    input.contentUpdatedAt !== null &&
    !validTime(input.contentUpdatedAt)
  )
    throw new TypeError("content_updated_at must be an ISO time");

  const projectedTitle = catalogTitle(input.title);
  const acceptedContent =
    typeof input.contentUpdatedAt === "string"
      ? acceptedTime(input.contentUpdatedAt, input.now)
      : null;
  const keepTime = input.keepTime === true;

  return storage.transactionSync(() => {
    const page = firstRow<{
      page_id: string;
      title: string;
      state: OrgPageState;
      updated_at: string;
      content_updated_at: string | null;
    }>(
      storage,
      "SELECT page_id, title, state, updated_at, content_updated_at FROM pages WHERE page_id = ?",
      input.pageId,
    );
    if (page) {
      if (page.state === "pending") return { status: "pending" };
      if (page.state === "trashed") return { status: "trashed", updated: false };
      const nextContent = laterTime(page.content_updated_at, acceptedContent);
      const contentMoved =
        nextContent !== null && nextContent !== (page.content_updated_at ?? null);
      if (keepTime && page.title === projectedTitle) {
        if (contentMoved) {
          storage.sql.exec(
            "UPDATE pages SET content_updated_at = ? WHERE page_id = ?",
            nextContent,
            page.page_id,
          );
          return { status: "active", kind: "page", updated: true };
        }
        return { status: "active", kind: "page", updated: false };
      }
      if (page.updated_at <= input.observedAt) {
        storage.sql.exec(
          "UPDATE pages SET title = ?, updated_at = ?, content_updated_at = ? WHERE page_id = ?",
          projectedTitle,
          input.observedAt,
          nextContent ?? page.content_updated_at,
          page.page_id,
        );
        return { status: "active", kind: "page", updated: true };
      }
      if (contentMoved) {
        storage.sql.exec(
          "UPDATE pages SET content_updated_at = ? WHERE page_id = ?",
          nextContent,
          page.page_id,
        );
        return { status: "active", kind: "page", updated: true };
      }
      return { status: "active", kind: "page", updated: false };
    }

    const project = firstRow<{
      project_id: string;
      title: string;
      state: OrgProjectState;
      updated_at: string;
      content_updated_at: string | null;
    }>(
      storage,
      "SELECT project_id, title, state, updated_at, content_updated_at FROM projects WHERE document_id = ?",
      input.pageId,
    );
    if (project) {
      if (project.state === "pending") return { status: "pending" };
      if (project.state !== "active") return { status: "deleted", updated: false };
      const nextContent = laterTime(project.content_updated_at, acceptedContent);
      const contentMoved =
        nextContent !== null && nextContent !== (project.content_updated_at ?? null);
      // Only `keep_time: true` (actual title observations and their retries)
      // may project onto `projects.title`. ACL fanouts omit `keep_time` and
      // must never overwrite a newer `update_project` title.
      const shouldProjectTitle =
        keepTime && project.title !== projectedTitle && project.updated_at <= input.observedAt;
      if (shouldProjectTitle) {
        storage.sql.exec(
          "UPDATE projects SET title = ?, updated_at = ?, content_updated_at = ? WHERE project_id = ?",
          projectedTitle,
          input.observedAt,
          nextContent ?? project.content_updated_at,
          project.project_id,
        );
        return { status: "active", kind: "project_content", updated: true };
      }
      if (contentMoved) {
        storage.sql.exec(
          "UPDATE projects SET content_updated_at = ? WHERE project_id = ?",
          nextContent,
          project.project_id,
        );
        return { status: "active", kind: "project_content", updated: true };
      }
      return { status: "active", kind: "project_content", updated: false };
    }

    return { status: "missing", updated: false };
  });
}

/**
 * Record a Page or Project content document's newest content activity time
 * without advancing metadata `updated_at`.
 */
export function applyContentActivity(
  storage: OrgCatalogStorage,
  input: { pageId: string; contentUpdatedAt: string; now?: number },
): ProjectionApplyResult {
  if (!validPageId(input.pageId)) throw new TypeError("Invalid page_id");
  if (!validTime(input.contentUpdatedAt))
    throw new TypeError("content_updated_at must be an ISO time");
  const accepted = acceptedTime(input.contentUpdatedAt, input.now);
  if (!accepted) return { status: "ignored", updated: false };

  return storage.transactionSync(() => {
    const page = firstRow<{
      page_id: string;
      state: OrgPageState;
      content_updated_at: string | null;
    }>(
      storage,
      "SELECT page_id, state, content_updated_at FROM pages WHERE page_id = ?",
      input.pageId,
    );
    if (page) {
      if (page.state === "pending") return { status: "pending" };
      if (page.state === "trashed") return { status: "trashed", updated: false };
      const next = laterTime(page.content_updated_at, accepted);
      if (next !== null && next !== (page.content_updated_at ?? null)) {
        storage.sql.exec(
          "UPDATE pages SET content_updated_at = ? WHERE page_id = ?",
          next,
          page.page_id,
        );
        return { status: "active", kind: "page", updated: true };
      }
      return { status: "active", kind: "page", updated: false };
    }

    const project = firstRow<{
      project_id: string;
      state: OrgProjectState;
      content_updated_at: string | null;
    }>(
      storage,
      "SELECT project_id, state, content_updated_at FROM projects WHERE document_id = ?",
      input.pageId,
    );
    if (project) {
      if (project.state === "pending") return { status: "pending" };
      if (project.state !== "active") return { status: "deleted", updated: false };
      const next = laterTime(project.content_updated_at, accepted);
      if (next !== null && next !== (project.content_updated_at ?? null)) {
        storage.sql.exec(
          "UPDATE projects SET content_updated_at = ? WHERE project_id = ?",
          next,
          project.project_id,
        );
        return { status: "active", kind: "project_content", updated: true };
      }
      return { status: "active", kind: "project_content", updated: false };
    }

    return { status: "missing", updated: false };
  });
}
