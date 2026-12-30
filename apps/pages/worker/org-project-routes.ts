/**
 * Permanent D1-backed routing table for organization-hosted Projects:
 * `project_id -> org_id`.
 *
 * Ownership & durability:
 * - Written synchronously on `create_project` and tombstoned (`deleted_at`) on
 *   `delete_project`.
 * - Isolated on its own schema table (`pages_catalog_org_project_routes_schema`)
 *   so `catalog-index.ts` projection rebuilds never touch or clear it.
 * - Must NOT be cleared or wiped: there is no automated rebuild path from D1
 *   alone; durability relies on normal D1 backups/PITR.
 * - Retains the `pages_catalog_` table name solely for compatibility with PR 1
 *   on `main`.
 *
 * Invariants:
 * - Inserts are immutable (`ON CONFLICT(project_id) DO NOTHING`), followed by
 *   verification that `org_id` matches and `deleted_at IS NULL`.
 * - Deletions set a `deleted_at` tombstone fenced by `(project_id, org_id)`,
 *   preventing cross-org tampering and stopping stale lookups from falling
 *   back to a legacy `Space` DO after an org Project is deleted.
 * - Lookups read from the nearest D1 replica and fall back to the primary on a
 *   read-after-write miss (or replica failure) so newly created Projects never
 *   misroute to legacy `Space` DOs.
 */
import type { PagesD1Database } from "../types/pages.d.ts";
import { HttpError } from "./auth.ts";
import { validTime } from "./content-activity.ts";
import { migrateSchema } from "./d1-schema.ts";
import { openSession } from "./d1-sessions.ts";
import { isolateSetup } from "./isolate-setup.ts";
import { normalizeOrgId } from "./quota-rule-match.ts";
import { validSpaceId } from "./spaces.ts";

export type OrgProjectRouteRow = {
  project_id: string;
  org_id: string;
  created_at: string;
  deleted_at: string | null;
};

export const ORG_PROJECT_ROUTES_SCHEMA_TABLE = "pages_catalog_org_project_routes_schema";

export const ORG_PROJECT_ROUTES_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "pages_catalog_org_project_routes",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_catalog_org_project_routes (
        project_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        deleted_at TEXT
      ) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_org_project_routes_org_idx
        ON pages_catalog_org_project_routes (org_id, project_id)`,
    ]),
  }),
]);

export function migrateOrgProjectRoutes(
  db: PagesD1Database,
  migrations: typeof ORG_PROJECT_ROUTES_MIGRATIONS = ORG_PROJECT_ROUTES_MIGRATIONS,
  now: () => string = () => new Date().toISOString(),
) {
  return migrateSchema(db, {
    table: ORG_PROJECT_ROUTES_SCHEMA_TABLE,
    migrations,
    now,
  });
}

const schemaReady = isolateSetup((db: PagesD1Database) => migrateOrgProjectRoutes(db));

function requireRouteProjectId(projectId: unknown): string {
  if (!validSpaceId(projectId)) throw new TypeError("projectId must be a valid Project ID");
  return projectId;
}

function requireRouteOrgId(orgId: unknown): string {
  const normalized = normalizeOrgId(orgId);
  if (!normalized) throw new TypeError("orgId must be a valid organization ID");
  return normalized;
}

function requireRouteTime(value: unknown, field: string): string {
  if (typeof value !== "string" || !validTime(value))
    throw new TypeError(`${field} must be a valid ISO timestamp`);
  return value;
}

function parseRouteRow(raw: Record<string, unknown> | null): OrgProjectRouteRow | null {
  if (!raw || typeof raw.project_id !== "string" || typeof raw.org_id !== "string") return null;
  if (typeof raw.created_at !== "string") return null;
  return {
    project_id: raw.project_id,
    org_id: raw.org_id,
    created_at: raw.created_at,
    deleted_at: typeof raw.deleted_at === "string" ? raw.deleted_at : null,
  };
}

/**
 * Record an immutable `project_id -> org_id` route.
 *
 * Uses `ON CONFLICT(project_id) DO NOTHING`, then reads back from the primary
 * to verify `org_id` matches and the route has not been tombstoned. Retrying
 * the exact same active route is idempotent; conflicting `org_id` or an
 * already-tombstoned `project_id` throws a 409 `org_project_route_conflict`.
 */
export async function registerOrgProjectRoute(
  db: PagesD1Database,
  input: { projectId: string; orgId: string; createdAt: string },
): Promise<OrgProjectRouteRow> {
  const projectId = requireRouteProjectId(input.projectId);
  const orgId = requireRouteOrgId(input.orgId);
  const createdAt = requireRouteTime(input.createdAt, "createdAt");
  await schemaReady(db);
  await db
    .prepare(
      `INSERT INTO pages_catalog_org_project_routes (project_id, org_id, created_at, deleted_at)
       VALUES (?, ?, ?, NULL)
       ON CONFLICT(project_id) DO NOTHING`,
    )
    .bind(projectId, orgId, createdAt)
    .run();
  const row = parseRouteRow(
    await db
      .prepare(
        `SELECT project_id, org_id, created_at, deleted_at
         FROM pages_catalog_org_project_routes
         WHERE project_id = ?`,
      )
      .bind(projectId)
      .first(),
  );
  if (!row || row.org_id !== orgId || row.deleted_at !== null) {
    throw new HttpError(409, "Organization Project route conflict", "org_project_route_conflict");
  }
  return row;
}

/**
 * Set a `deleted_at` tombstone on a `project_id -> org_id` route, fenced by
 * `(project_id, org_id)`. Repeating the tombstone preserves the first
 * `deleted_at` timestamp; a mismatched `org_id` leaves the row untouched and
 * returns `{ tombstoned: false, row: null }`.
 */
export async function tombstoneOrgProjectRoute(
  db: PagesD1Database,
  input: { projectId: string; orgId: string; deletedAt: string },
): Promise<{ tombstoned: boolean; row: OrgProjectRouteRow | null }> {
  const projectId = requireRouteProjectId(input.projectId);
  const orgId = requireRouteOrgId(input.orgId);
  const deletedAt = requireRouteTime(input.deletedAt, "deletedAt");
  await schemaReady(db);
  await db
    .prepare(
      `UPDATE pages_catalog_org_project_routes
       SET deleted_at = COALESCE(deleted_at, ?)
       WHERE project_id = ? AND org_id = ?`,
    )
    .bind(deletedAt, projectId, orgId)
    .run();
  const row = parseRouteRow(
    await db
      .prepare(
        `SELECT project_id, org_id, created_at, deleted_at
         FROM pages_catalog_org_project_routes
         WHERE project_id = ? AND org_id = ?`,
      )
      .bind(projectId, orgId)
      .first(),
  );
  if (!row || row.deleted_at === null) return { tombstoned: false, row: null };
  return { tombstoned: true, row };
}

async function queryRoute(
  db: PagesD1Database,
  projectId: string,
): Promise<OrgProjectRouteRow | null> {
  return parseRouteRow(
    await db
      .prepare(
        `SELECT project_id, org_id, created_at, deleted_at
         FROM pages_catalog_org_project_routes
         WHERE project_id = ?`,
      )
      .bind(projectId)
      .first(),
  );
}

/**
 * Look up a Project's organization route (active or tombstoned).
 *
 * Queries the nearest D1 replica first when sessions are available; on a miss
 * (`null`) or replica error, falls back to the primary (`first-primary`) so a
 * read immediately after creation never misroutes to a legacy `Space` DO.
 */
export async function lookupOrgProjectRoute(
  db: PagesD1Database,
  projectId: string,
): Promise<OrgProjectRouteRow | null> {
  if (!validSpaceId(projectId)) return null;
  await schemaReady(db);
  const replica = openSession(db, "first-unconstrained");
  if (replica === db) return queryRoute(db, projectId);
  try {
    const hit = await queryRoute(replica, projectId);
    if (hit !== null) return hit;
  } catch {
    // Replica error or lag behind migration: fall through to primary.
  }
  const primary = openSession(db, "first-primary");
  return queryRoute(primary, projectId);
}
