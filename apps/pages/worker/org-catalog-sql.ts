/**
 * Normative SQLite schema, triggers, and pure synchronous storage operations
 * for the `OrgCatalog` Durable Object (one instance per organization, keyed by
 * canonical `normalizeOrgId(orgId)`).
 *
 * Normative home: each `OrgCatalog` Durable Object owns its organization's
 * Projects, Page tree/placement, Trash metadata, durable operation intents,
 * and exact quota counters (`quota_state`). D1 `org_quota_accounts` (for
 * `org:` principals) is a derived projection kept in sync with this DO;
 * D1 `org_project_routes` is normative routing state mapping
 * `project_id -> org_id` (not a clearable projection).
 */
import type { SqlStorageValue } from "@cloudflare/workers-types";
import { MAX_DEPTH } from "../model/location.ts";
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
  deletion_id: string | null;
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

export type OrgOperationRow = {
  op_key: string;
  op_type: string;
  fingerprint: string;
  state: OrgOperationState;
  result_json: string | null;
  created_at: string;
  updated_at: string;
};

export const ORG_CATALOG_SCHEMA_TABLE = "org_catalog_schema";

const ORG_CATALOG_FOUNDATION: ObjectSchemaMigration = Object.freeze({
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
});

export const ORG_CATALOG_MIGRATIONS: readonly ObjectSchemaMigration[] = Object.freeze([
  ORG_CATALOG_FOUNDATION,
  Object.freeze({
    version: 2,
    name: "org_catalog_project_deletion_and_secrets",
    statements: Object.freeze([
      // Deletion fence for the crash-safe 2-DO `delete_project` state machine
      // (`operations.result_json` is the single source of truth for DeleteIntent).
      // SQLite `ALTER TABLE` cannot add multi-column table CHECK constraints, so
      // the symmetric `(state = 'deleting') <=> (deletion_id IS NOT NULL AND length(deletion_id) > 0)`
      // invariant is enforced by `BEFORE INSERT` and `BEFORE UPDATE` triggers
      // without dropping `projects` or breaking existing `pages` FKs.
      `ALTER TABLE projects ADD COLUMN deletion_id TEXT CHECK (deletion_id IS NULL OR length(deletion_id) > 0)`,
      `CREATE TRIGGER IF NOT EXISTS trg_projects_deletion_state_insert
        BEFORE INSERT ON projects
        WHEN (NEW.state = 'deleting' AND (NEW.deletion_id IS NULL OR length(NEW.deletion_id) = 0))
          OR (NEW.state != 'deleting' AND NEW.deletion_id IS NOT NULL)
        BEGIN
          SELECT RAISE(ABORT, 'projects deletion state must match deletion_id');
        END`,
      `CREATE TRIGGER IF NOT EXISTS trg_projects_deletion_state_update
        BEFORE UPDATE OF state, deletion_id ON projects
        WHEN (NEW.state = 'deleting' AND (NEW.deletion_id IS NULL OR length(NEW.deletion_id) = 0))
          OR (NEW.state != 'deleting' AND NEW.deletion_id IS NOT NULL)
        BEGIN
          SELECT RAISE(ABORT, 'projects deletion state must match deletion_id');
        END`,
      // Internal HMAC secret storage (e.g. `host/purge-preview-secret`) so
      // preview tokens run purely on SQLite DO storage without legacy KV.
      `CREATE TABLE IF NOT EXISTS org_catalog_secrets (
        name TEXT PRIMARY KEY,
        value BLOB NOT NULL
      )`,
    ]),
  }),
  Object.freeze({
    version: 3,
    name: "org_catalog_trash_parent",
    statements: Object.freeze([
      // Rebuild in one transaction: SQLite cannot alter a table CHECK or FK.
      // The replacement references itself, not the old table, during the copy.
      "PRAGMA defer_foreign_keys = ON",
      "DROP TRIGGER IF EXISTS trg_projects_no_page_id_insert",
      "DROP TRIGGER IF EXISTS trg_projects_no_page_id_update",
      "DROP TRIGGER IF EXISTS trg_projects_no_delete_nonempty",
      `CREATE TABLE pages_v3 (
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
        FOREIGN KEY (project_id, parent_id) REFERENCES pages_v3(project_id, page_id),
        FOREIGN KEY (parent_id) REFERENCES pages_v3(page_id) ON DELETE SET NULL,
        CHECK (parent_id IS NULL OR parent_id != page_id),
        CHECK ((state = 'trashed' AND trashed_at IS NOT NULL) OR (state != 'trashed' AND trashed_at IS NULL)),
        CHECK (state = 'trashed' OR trash_receipt_json IS NULL)
      )`,
      `INSERT INTO pages_v3 SELECT * FROM pages`,
      "DROP TABLE pages",
      "ALTER TABLE pages_v3 RENAME TO pages",
      // Restore the original indexes and triggers without running quota triggers
      // on copied rows; quota_state remains unchanged by the migration.
      ...ORG_CATALOG_FOUNDATION.statements.filter((statement) =>
        /CREATE (?:INDEX IF NOT EXISTS idx_pages_|TRIGGER IF NOT EXISTS (?:trg_pages_|trg_quota_pages_|trg_projects_no_page_id_|trg_projects_no_delete_nonempty))/.test(
          statement,
        ),
      ),
      `CREATE INDEX idx_pages_parent ON pages (parent_id) WHERE parent_id IS NOT NULL`,
      `CREATE TRIGGER trg_pages_no_delete_with_live_children
        BEFORE DELETE ON pages
        WHEN EXISTS (SELECT 1 FROM pages WHERE project_id = OLD.project_id
                     AND parent_id = OLD.page_id AND state != 'trashed')
        BEGIN
          SELECT RAISE(ABORT, 'cannot delete page with active or pending children');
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
    options.spaceDeletionId.length > 0 &&
    typeof project.deletion_id === "string" &&
    project.deletion_id.length > 0 &&
    options.spaceDeletionId === project.deletion_id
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

/** Return true if `projectId` exists in `projects` in any state (including pending, deleting, deleted). */
export function hasProjectRow(storage: OrgCatalogStorage, projectId: string): boolean {
  return (
    firstRow<{ found: number }>(
      storage,
      "SELECT 1 AS found FROM projects WHERE project_id = ? LIMIT 1",
      projectId,
    ) !== null
  );
}

/** Read one Project row by `project_id`, regardless of state. */
export function readProjectRow(
  storage: OrgCatalogStorage,
  projectId: string,
): OrgProjectRow | null {
  return firstRow<OrgProjectRow>(storage, "SELECT * FROM projects WHERE project_id = ?", projectId);
}

/** List all active Projects ordered newest-updated first. */
export function listActiveProjects(storage: OrgCatalogStorage): OrgProjectRow[] {
  return storage.sql
    .exec<OrgProjectRow>(
      "SELECT * FROM projects WHERE state = 'active' ORDER BY updated_at DESC, project_id DESC",
    )
    .toArray();
}

/** Exact count of active Pages per `project_id`. */
export function readProjectPageCounts(storage: OrgCatalogStorage): Map<string, number> {
  const rows = storage.sql
    .exec<{ project_id: string; page_count: number }>(
      "SELECT project_id, COUNT(*) AS page_count FROM pages WHERE state = 'active' GROUP BY project_id",
    )
    .toArray();
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.project_id, Number(row.page_count));
  return counts;
}

/** Exact count of active Pages for one Project. */
export function readProjectPageCount(storage: OrgCatalogStorage, projectId: string): number {
  const row = firstRow<{ page_count: number }>(
    storage,
    "SELECT COUNT(*) AS page_count FROM pages WHERE project_id = ? AND state = 'active'",
    projectId,
  );
  return row ? Number(row.page_count) : 0;
}

/** Return true if any Page row (pending, active, or trashed) references `projectId`. */
export function projectHasPages(storage: OrgCatalogStorage, projectId: string): boolean {
  return (
    firstRow<{ found: number }>(
      storage,
      "SELECT 1 AS found FROM pages WHERE project_id = ? LIMIT 1",
      projectId,
    ) !== null
  );
}

/** List all Page IDs referencing `projectId` (all rows in `pages` are non-deleted). */
export function listProjectPageIds(storage: OrgCatalogStorage, projectId: string): string[] {
  return storage.sql
    .exec<{ page_id: string }>("SELECT page_id FROM pages WHERE project_id = ?", projectId)
    .toArray()
    .map((row) => row.page_id);
}

/** Read one Page row by `page_id`, regardless of state. */
export function readPageRow(storage: OrgCatalogStorage, pageId: string): OrgPageRow | null {
  return firstRow<OrgPageRow>(storage, "SELECT * FROM pages WHERE page_id = ?", pageId);
}

/** Read a Project row matching a content `document_id`. */
export function readProjectByDocumentId(
  storage: OrgCatalogStorage,
  documentId: string,
): OrgProjectRow | null {
  return firstRow<OrgProjectRow>(
    storage,
    "SELECT * FROM projects WHERE document_id = ?",
    documentId,
  );
}

/** Return true if `pageId` is a Project's content `document_id` (any state). */
export function isProjectDocumentId(storage: OrgCatalogStorage, pageId: string): boolean {
  return (
    firstRow<{ found: number }>(
      storage,
      "SELECT 1 AS found FROM projects WHERE document_id = ? LIMIT 1",
      pageId,
    ) !== null
  );
}

/** Return true if any non-trashed Page (`pending` or `active`) sits directly under `parentId`. */
export function hasNonTrashedChildren(
  storage: OrgCatalogStorage,
  projectId: string,
  parentId: string,
): boolean {
  return (
    firstRow<{ found: number }>(
      storage,
      "SELECT 1 AS found FROM pages WHERE project_id = ? AND parent_id = ? AND state != 'trashed' LIMIT 1",
      projectId,
      parentId,
    ) !== null
  );
}

/** List active Pages in a Project, optionally scoped to a parent (`null` = top level). */
export function listProjectActivePages(
  storage: OrgCatalogStorage,
  projectId: string,
  parentId?: string | null,
): OrgPageRow[] {
  if (parentId === null) {
    return storage.sql
      .exec<OrgPageRow>(
        "SELECT * FROM pages WHERE project_id = ? AND state = 'active' AND parent_id IS NULL",
        projectId,
      )
      .toArray();
  }
  if (typeof parentId === "string") {
    return storage.sql
      .exec<OrgPageRow>(
        "SELECT * FROM pages WHERE project_id = ? AND state = 'active' AND parent_id = ?",
        projectId,
        parentId,
      )
      .toArray();
  }
  return storage.sql
    .exec<OrgPageRow>("SELECT * FROM pages WHERE project_id = ? AND state = 'active'", projectId)
    .toArray();
}

/** List non-trashed siblings (`pending` or `active`) at `(projectId, parentId)`, ordered by `(position, page_id)`. */
export function listProjectSiblings(
  storage: OrgCatalogStorage,
  projectId: string,
  parentId: string | null,
  excludePageId?: string,
): OrgPageRow[] {
  if (parentId === null) {
    if (excludePageId) {
      return storage.sql
        .exec<OrgPageRow>(
          `SELECT * FROM pages
           WHERE project_id = ? AND state != 'trashed' AND parent_id IS NULL AND page_id != ?
           ORDER BY position ASC, page_id ASC`,
          projectId,
          excludePageId,
        )
        .toArray();
    }
    return storage.sql
      .exec<OrgPageRow>(
        `SELECT * FROM pages
         WHERE project_id = ? AND state != 'trashed' AND parent_id IS NULL
         ORDER BY position ASC, page_id ASC`,
        projectId,
      )
      .toArray();
  }
  if (excludePageId) {
    return storage.sql
      .exec<OrgPageRow>(
        `SELECT * FROM pages
         WHERE project_id = ? AND state != 'trashed' AND parent_id = ? AND page_id != ?
         ORDER BY position ASC, page_id ASC`,
        projectId,
        parentId,
        excludePageId,
      )
      .toArray();
  }
  return storage.sql
    .exec<OrgPageRow>(
      `SELECT * FROM pages
       WHERE project_id = ? AND state != 'trashed' AND parent_id = ?
       ORDER BY position ASC, page_id ASC`,
      projectId,
      parentId,
    )
    .toArray();
}

export type OrgTrashedPageJoinRow = OrgPageRow & {
  project_title: string;
  project_document_id: string;
  project_owner: string;
  project_agent_id: string | null;
  org_namespace: string;
  project_revision: number;
  acl_json: string;
  project_created_at: string;
  project_updated_at: string;
  project_content_updated_at: string | null;
};

/** List trashed Pages joined with their active parent Project (optionally filtered to one Project). */
export function listTrashedPagesWithProject(
  storage: OrgCatalogStorage,
  projectId?: string | null,
): OrgTrashedPageJoinRow[] {
  const baseSql = `SELECT p.*,
      pr.title AS project_title,
      pr.document_id AS project_document_id,
      pr.owner AS project_owner,
      pr.agent_id AS project_agent_id,
      pr.org_namespace,
      pr.revision AS project_revision,
      pr.acl_json,
      pr.created_at AS project_created_at,
      pr.updated_at AS project_updated_at,
      pr.content_updated_at AS project_content_updated_at
    FROM pages p
    JOIN projects pr ON p.project_id = pr.project_id
    WHERE p.state = 'trashed' AND pr.state = 'active'`;
  if (projectId) {
    return storage.sql
      .exec<OrgTrashedPageJoinRow>(`${baseSql} AND p.project_id = ?`, projectId)
      .toArray();
  }
  return storage.sql.exec<OrgTrashedPageJoinRow>(baseSql).toArray();
}

export function listActivePagesWithProject(storage: OrgCatalogStorage): OrgTrashedPageJoinRow[] {
  return storage.sql
    .exec<OrgTrashedPageJoinRow>(
      `SELECT
        p.*,
        pr.document_id AS project_document_id,
        pr.title AS project_title,
        pr.owner AS project_owner,
        pr.agent_id AS project_agent_id,
        pr.org_namespace,
        pr.revision AS project_revision,
        pr.acl_json,
        pr.created_at AS project_created_at,
        pr.updated_at AS project_updated_at,
        pr.content_updated_at AS project_content_updated_at
      FROM pages p
      JOIN projects pr ON p.project_id = pr.project_id
      WHERE p.state = 'active' AND pr.state = 'active'`,
    )
    .toArray();
}

/** Collect a Page and all of its non-trashed descendants in `projectId`, with depth below root (0). */
export function listSubtreePageIds(
  storage: OrgCatalogStorage,
  projectId: string,
  rootPageId: string,
): { page_id: string; depth: number }[] {
  const seen = new Set<string>([rootPageId]);
  const members: { page_id: string; depth: number }[] = [{ page_id: rootPageId, depth: 0 }];
  let frontier: { page_id: string; depth: number }[] = [{ page_id: rootPageId, depth: 0 }];
  while (frontier.length > 0) {
    const next: { page_id: string; depth: number }[] = [];
    for (const node of frontier) {
      const children = storage.sql
        .exec<{ page_id: string }>(
          "SELECT page_id FROM pages WHERE project_id = ? AND parent_id = ? AND state != 'trashed'",
          projectId,
          node.page_id,
        )
        .toArray();
      for (const child of children) {
        if (seen.has(child.page_id)) continue;
        seen.add(child.page_id);
        const entry = { page_id: child.page_id, depth: node.depth + 1 };
        members.push(entry);
        next.push(entry);
      }
    }
    frontier = next;
  }
  return members;
}

export type AncestorWalkResult = {
  ancestors: string[];
  complete: boolean;
  cycle: boolean;
  tooDeep: boolean;
};

/**
 * Walk active `parent_id` pointers upward within `projectId`, returning
 * nearest parent first (`ancestors[0]` is `startParentId`).
 */
export function walkActiveAncestors(
  storage: OrgCatalogStorage,
  projectId: string,
  startParentId: string | null,
  options: { maxDepth?: number; selfPageId?: string } = {},
): AncestorWalkResult {
  const maxDepth = options.maxDepth ?? MAX_DEPTH;
  const ancestors: string[] = [];
  const seen = new Set<string>();
  if (options.selfPageId) seen.add(options.selfPageId);
  let currentId = startParentId;
  while (currentId !== null) {
    if (seen.has(currentId)) {
      return { ancestors, complete: false, cycle: true, tooDeep: false };
    }
    if (ancestors.length >= maxDepth) {
      return { ancestors, complete: false, cycle: false, tooDeep: true };
    }
    const row = firstRow<{ page_id: string; parent_id: string | null; state: OrgPageState }>(
      storage,
      "SELECT page_id, parent_id, state FROM pages WHERE project_id = ? AND page_id = ?",
      projectId,
      currentId,
    );
    if (!row || row.state !== "active") {
      return { ancestors, complete: false, cycle: false, tooDeep: false };
    }
    seen.add(row.page_id);
    ancestors.push(row.page_id);
    currentId = row.parent_id;
  }
  return { ancestors, complete: true, cycle: false, tooDeep: false };
}

export type OrgPageBreadcrumbsResult =
  | { found: false }
  | {
      found: true;
      state: OrgPageState | OrgProjectState;
      project_id: string;
      space_id: string;
      project_title: string;
      document_id: string;
      owner: string;
      content: boolean;
      parent_id: string | null;
      ancestors: string[];
      complete: boolean;
    };

/** One-hop synchronous SQLite lookup for `POST /internal/page-breadcrumbs`. */
export function lookupPageBreadcrumbs(
  storage: OrgCatalogStorage,
  pageId: string,
): OrgPageBreadcrumbsResult {
  if (!validPageId(pageId)) return { found: false };
  const projectDoc = readProjectByDocumentId(storage, pageId);
  if (projectDoc && projectDoc.state !== "deleted") {
    return {
      found: true,
      state: projectDoc.state,
      project_id: projectDoc.project_id,
      space_id: projectDoc.project_id,
      project_title: projectDoc.title,
      document_id: projectDoc.document_id,
      owner: projectDoc.owner,
      content: true,
      parent_id: null,
      ancestors: [],
      complete: true,
    };
  }
  const page = readPageRow(storage, pageId);
  if (!page) return { found: false };
  const project = readProjectRow(storage, page.project_id);
  if (!project || project.state === "deleted") return { found: false };
  if (page.state === "trashed") {
    return {
      found: true,
      state: "trashed",
      project_id: project.project_id,
      space_id: project.project_id,
      project_title: project.title,
      document_id: project.document_id,
      owner: project.owner,
      content: false,
      parent_id: null,
      ancestors: [],
      complete: true,
    };
  }
  const walk = walkActiveAncestors(storage, page.project_id, page.parent_id, {
    maxDepth: MAX_DEPTH,
    selfPageId: page.page_id,
  });
  return {
    found: true,
    state: page.state,
    project_id: project.project_id,
    space_id: project.project_id,
    project_title: project.title,
    document_id: project.document_id,
    owner: project.owner,
    content: false,
    parent_id: page.parent_id,
    ancestors: walk.ancestors,
    complete: walk.complete,
  };
}

/** Read a durable operation intent/receipt by key. */
export function readOperation(storage: OrgCatalogStorage, opKey: string): OrgOperationRow | null {
  return firstRow<OrgOperationRow>(storage, "SELECT * FROM operations WHERE op_key = ?", opKey);
}

export const ORG_CATALOG_OPERATION_TTL_MS = 24 * 60 * 60 * 1000;
export const ORG_CATALOG_MAX_COMPLETED_OPERATIONS = 4096;

/**
 * Bound `operations` growth on both axes:
 * 1. Delete `completed` / `superseded` rows older than `ttlMs` (default 24h).
 * 2. Delete any remaining oldest `completed` / `superseded` rows beyond
 *    `maxRows` (default 4,096) ordered by `updated_at DESC, op_key DESC`.
 * Never deletes `reserved` or `forwarded` in-flight operation intents.
 */
export function pruneCompletedOperations(
  storage: OrgCatalogStorage,
  options: { nowMs?: number; ttlMs?: number; maxRows?: number } = {},
): void {
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const ttlMs =
    typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : ORG_CATALOG_OPERATION_TTL_MS;
  const maxRows =
    typeof options.maxRows === "number" && Number.isFinite(options.maxRows)
      ? Math.max(0, Math.floor(options.maxRows))
      : ORG_CATALOG_MAX_COMPLETED_OPERATIONS;
  const cutoffIso = new Date(nowMs - ttlMs).toISOString();
  storage.sql.exec(
    `DELETE FROM operations
     WHERE state IN ('completed', 'superseded')
       AND updated_at < ?`,
    cutoffIso,
  );
  storage.sql.exec(
    `DELETE FROM operations
     WHERE state IN ('completed', 'superseded')
       AND op_key NOT IN (
         SELECT op_key FROM operations
         WHERE state IN ('completed', 'superseded')
         ORDER BY updated_at DESC, op_key DESC
         LIMIT ?
       )`,
    maxRows,
  );
}

/** Insert or replace a durable operation intent/receipt. */
export function writeOperation(storage: OrgCatalogStorage, row: OrgOperationRow): void {
  storage.sql.exec(
    `INSERT INTO operations
       (op_key, op_type, fingerprint, state, result_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(op_key) DO UPDATE SET
       op_type = excluded.op_type,
       fingerprint = excluded.fingerprint,
       state = excluded.state,
       result_json = excluded.result_json,
       updated_at = excluded.updated_at`,
    row.op_key,
    row.op_type,
    row.fingerprint,
    row.state,
    row.result_json,
    row.created_at,
    row.updated_at,
  );
  if (row.state === "completed" || row.state === "superseded") {
    const parsed = Date.parse(row.updated_at);
    pruneCompletedOperations(storage, {
      nowMs: Number.isFinite(parsed) ? parsed : Date.now(),
    });
  }
}

/** Release (delete) an uncommitted operation intent. */
export function deleteOperation(storage: OrgCatalogStorage, opKey: string): void {
  storage.sql.exec("DELETE FROM operations WHERE op_key = ?", opKey);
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
