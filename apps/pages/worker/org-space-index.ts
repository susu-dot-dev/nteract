/**
 * Org-shared Project discovery projection in D1, apart from upstream
 * `CATALOG_MIGRATIONS`.
 *
 * Normative home: each Project's Space Durable Object (`space/record` and its
 * `acl.organizationAccess`). `pages_org_spaces` is a derived projection table
 * with its own migration table (`pages_org_spaces_schema`), so upstream catalog
 * schema migrations never collide with it.
 *
 * Writes happen directly from the Space DO on Project create, org-access
 * mutation, metadata update, and delete — so organization teammates see newly
 * created or newly shared Projects immediately without waiting for the owner to
 * call `list_projects`. Every candidate returned by `orgSpaceCandidates` is
 * still verified live against the Space DO with the caller's credentials.
 */
import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup } from "./isolate-setup.ts";
import type { OrganizationAccessRecord } from "./authz.ts";

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type PagesDurableObjectStub = import("../types/pages.d.ts").PagesDurableObjectStub;
export type OrgSpaceIndexEnv = {
  DB?: PagesD1Database;
  PROJECTS?: { getByName(name: string): PagesDurableObjectStub };
  [key: string]: unknown;
};

export type OrgSpaceRecordLike = {
  space_id: string;
  owner: string;
  updated_at?: string;
  deletion?: unknown;
  acl?: {
    revision?: number;
    organizationAccess?: OrganizationAccessRecord | null;
  } | null;
};

export type OrgSpaceCandidate = {
  space_id: string;
  owner_principal: string;
  updated_at: string;
};

export type OrgSpaceBackfillResult = {
  scanned: number;
  indexed: number;
  removed: number;
  skipped: number;
  errors: number;
  next_cursor: string | null;
};

export const ORG_SPACES_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "pages_catalog_org_spaces",
    statements: Object.freeze([
      // Normative in each Project's Space DO; projected here for org-wide
      // Project discovery without modifying upstream `pages_catalog_spaces`.
      `CREATE TABLE IF NOT EXISTS pages_catalog_org_spaces (
        space_id TEXT PRIMARY KEY,
        owner_principal TEXT NOT NULL,
        audience_namespace TEXT NOT NULL,
        audience_key TEXT NOT NULL,
        audience_role TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_org_spaces_audience_idx
        ON pages_catalog_org_spaces (audience_namespace, audience_key, updated_at DESC, space_id DESC)`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_org_spaces_owner_idx
        ON pages_catalog_org_spaces (owner_principal, space_id)`,
    ]),
  }),
]);

export function migrateOrgSpacesIndex(
  db: PagesD1Database,
  migrations: typeof ORG_SPACES_MIGRATIONS = ORG_SPACES_MIGRATIONS,
  now: () => string = () => new Date().toISOString(),
) {
  return migrateSchema(db, { table: "pages_catalog_org_spaces_schema", migrations, now });
}

const schemaReady = isolateSetup((db: PagesD1Database) => migrateOrgSpacesIndex(db));

function validAudience(
  access: OrganizationAccessRecord | null | undefined,
): { namespace: string; key: string; role: string } | null {
  if (
    !access ||
    typeof access.namespace !== "string" ||
    !access.namespace ||
    typeof access.id !== "string" ||
    !access.id ||
    typeof access.role !== "string" ||
    !access.role
  )
    return null;
  return { namespace: access.namespace, key: access.id, role: access.role };
}

/**
 * Project one Space DO's authoritative organization-sharing state into
 * `pages_org_spaces`. Upserts when shared with an organization; deletes when
 * private, restricted, or deleted. Returns `"indexed" | "removed" | "skipped"`.
 */
export async function syncOrgSpaceIndex(
  env: OrgSpaceIndexEnv,
  record: OrgSpaceRecordLike | null | undefined,
  spaceIdFallback?: string,
): Promise<"indexed" | "removed" | "skipped"> {
  const db = env.DB;
  if (!db) return "skipped";
  const spaceId = record?.space_id ?? spaceIdFallback;
  if (!spaceId) return "skipped";
  await schemaReady(db);
  const audience =
    record && !record.deletion ? validAudience(record.acl?.organizationAccess) : null;
  if (!audience || !record) {
    await db.prepare("DELETE FROM pages_catalog_org_spaces WHERE space_id = ?").bind(spaceId).run();
    return "removed";
  }
  const updatedAt =
    typeof record.updated_at === "string" && record.updated_at
      ? record.updated_at
      : new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO pages_catalog_org_spaces (
        space_id, owner_principal, audience_namespace, audience_key, audience_role, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(space_id) DO UPDATE SET
        owner_principal = excluded.owner_principal,
        audience_namespace = excluded.audience_namespace,
        audience_key = excluded.audience_key,
        audience_role = excluded.audience_role,
        updated_at = excluded.updated_at`,
    )
    .bind(spaceId, record.owner, audience.namespace, audience.key, audience.role, updatedAt)
    .run();
  return "indexed";
}

/**
 * Read candidate Projects shared with any of `audiences` (`namespace` + `key`)
 * owned by someone other than `excludeOwner`, newest first. Callers still
 * verify every candidate against its Space DO using the caller's credentials.
 */
export async function orgSpaceCandidates(
  env: OrgSpaceIndexEnv,
  audiences: readonly { namespace: string; key: string }[],
  excludeOwner: string,
  limit: number = 100,
): Promise<OrgSpaceCandidate[]> {
  const db = env.DB;
  if (!db || audiences.length === 0 || limit <= 0) return [];
  await schemaReady(db);
  const clamped = Math.min(Math.max(1, Math.trunc(limit)), 500);
  const clauses: string[] = [];
  const bindings: unknown[] = [];
  for (const audience of audiences) {
    clauses.push("(audience_namespace = ? AND audience_key = ?)");
    bindings.push(audience.namespace, audience.key);
  }
  bindings.push(excludeOwner, clamped);
  const result = await db
    .prepare(
      `SELECT space_id, owner_principal, updated_at
       FROM pages_catalog_org_spaces
       WHERE (${clauses.join(" OR ")})
         AND owner_principal != ?
       ORDER BY updated_at DESC, space_id DESC
       LIMIT ?`,
    )
    .bind(...bindings)
    .all<OrgSpaceCandidate>();
  return result.results ?? [];
}

/**
 * Operator-controlled, paginated backfill for existing production Projects.
 * Scans `pages_catalog_spaces` (in ascending `space_id` order so pagination is
 * deterministic and resumable) and asks each Space DO's
 * `/internal/space/sync-org-index` to project its authoritative
 * `organizationAccess` into `pages_org_spaces`.
 */
export async function backfillOrgSpaces(
  env: OrgSpaceIndexEnv,
  {
    cursor,
    limit = 50,
  }: {
    cursor?: string | null;
    limit?: number;
  } = {},
): Promise<OrgSpaceBackfillResult> {
  const db = env.DB;
  if (!db || !env.PROJECTS) {
    return { scanned: 0, indexed: 0, removed: 0, skipped: 0, errors: 0, next_cursor: null };
  }
  await schemaReady(db);
  const batchLimit = Math.min(Math.max(1, Math.trunc(limit)), 200);
  let rows: { space_id: string }[];
  try {
    const query = cursor
      ? db
          .prepare(
            `SELECT DISTINCT space_id
             FROM pages_catalog_spaces
             WHERE space_id > ?
             ORDER BY space_id ASC
             LIMIT ?`,
          )
          .bind(cursor, batchLimit + 1)
      : db
          .prepare(
            `SELECT DISTINCT space_id
             FROM pages_catalog_spaces
             ORDER BY space_id ASC
             LIMIT ?`,
          )
          .bind(batchLimit + 1);
    const result = await query.all<{ space_id: string }>();
    rows = result.results ?? [];
  } catch {
    // If `pages_catalog_spaces` does not exist yet on a fresh DB, there are no
    // pre-existing Projects to backfill.
    return { scanned: 0, indexed: 0, removed: 0, skipped: 0, errors: 0, next_cursor: null };
  }
  const hasMore = rows.length > batchLimit;
  const page = hasMore ? rows.slice(0, batchLimit) : rows;
  let indexed = 0;
  let removed = 0;
  let skipped = 0;
  let errors = 0;
  for (const row of page) {
    try {
      const response = await env.PROJECTS.getByName(row.space_id).fetch(
        new Request("https://pages.internal/internal/space/sync-org-index", {
          method: "POST",
          body: JSON.stringify({ space_id: row.space_id }),
        }),
      );
      if (!response.ok) {
        await response.body?.cancel?.();
        errors += 1;
        continue;
      }
      const body = (await response.json().catch(() => null)) as { status?: string } | null;
      if (body?.status === "indexed") indexed += 1;
      else if (body?.status === "removed") removed += 1;
      else skipped += 1;
    } catch {
      errors += 1;
    }
  }
  return {
    scanned: page.length,
    indexed,
    removed,
    skipped,
    errors,
    next_cursor: hasMore && page.length > 0 ? page[page.length - 1].space_id : null,
  };
}
