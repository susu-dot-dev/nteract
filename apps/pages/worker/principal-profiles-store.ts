// Normative in D1: Pages' local records of user, verified agent and
// organization display profiles (`pages_users`, `pages_agents`,
// `pages_organizations`). No Durable Object backs these tables; providers may
// own upstream values while Pages-owned values have no upstream copy, so no
// reconcile pass, repair or migration may clear or rewrite these rows.
// These profiles are not evidence of identity, membership or access. The
// account-owned, unverified agent settings remain in `pages_agent_profiles`.

import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup } from "./isolate-setup.ts";

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
type WaitUntilContext = import("./request-hold.ts").WaitUntilContext;

/** Display fields shared by the three separate profile records. */
export type ProfileValues = {
  displayName: string | null;
  pictureUrl: string | null;
  // A display marker, not a credential or an authorization decision.
  removed: boolean;
};
/** Omitted fields default on insert and stay unchanged on update; null clears text. */
export type ProfilePatch = Partial<ProfileValues>;
/** The provider-namespaced principal used for the person in Pages. */
export type UserProfileKey = { principal: string };
/** A provider-verified agent ID scoped to its owning person. */
export type VerifiedAgentProfileKey = { ownerPrincipal: string; agentId: string };
/** The provider's principal namespace and organization ID. */
export type OrganizationProfileKey = { namespace: string; organizationId: string };
export type UserProfile = UserProfileKey & ProfileValues;
// The store does not verify the agent ID; its caller must obtain it from the provider.
export type VerifiedAgentProfile = VerifiedAgentProfileKey & ProfileValues;
export type OrganizationProfile = OrganizationProfileKey & ProfileValues;
export type ProfileInitializationBatch = {
  users?: readonly (UserProfileKey & ProfilePatch)[];
  agents?: readonly (VerifiedAgentProfileKey & ProfilePatch)[];
  organizations?: readonly (OrganizationProfileKey & ProfilePatch)[];
};

// D1 executes at most 100 statements per batch request.
const MAX_BATCH_STATEMENTS = 100;

export const PRINCIPAL_PROFILES_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "principal_profiles",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_users (
        principal TEXT PRIMARY KEY NOT NULL,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
      )`,
      `CREATE TABLE IF NOT EXISTS pages_agents (
        owner_principal TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        PRIMARY KEY (owner_principal, agent_id)
      )`,
      `CREATE TABLE IF NOT EXISTS pages_organizations (
        namespace TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        PRIMARY KEY (namespace, organization_id)
      )`,
    ]),
  }),
]);

export function migratePrincipalProfiles(db: PagesD1Database): Promise<number> {
  return migrateSchema(db, {
    table: "pages_principal_profiles_schema",
    migrations: PRINCIPAL_PROFILES_MIGRATIONS,
  });
}

export const readyPrincipalProfiles = isolateSetup(migratePrincipalProfiles);

type SqlValue = string | number | null;
type ProfileField = keyof ProfileValues;

// Column names are fixed here, never supplied by a caller.
const PROFILE_COLUMNS: Readonly<Record<ProfileField, string>> = {
  displayName: "display_name",
  pictureUrl: "picture_url",
  removed: "removed",
};
const PROFILE_FIELD_KEYS = Object.keys(PROFILE_COLUMNS) as readonly ProfileField[];

function assertObject(value: unknown, label: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

function unhandledProfileField(property: never): never {
  throw new TypeError(`Unexpected profile field ${property}`);
}

function encodeDefaultField(property: ProfileField): SqlValue {
  switch (property) {
    case "displayName":
    case "pictureUrl":
      return null;
    case "removed":
      return 0;
  }
  return unhandledProfileField(property);
}

function encodePatchField(
  property: ProfileField,
  fields: ProfilePatch,
): { column: string; value: SqlValue } | null {
  if (!Object.hasOwn(fields, property)) return null;
  const value = fields[property];
  if (value === undefined) return null;
  switch (property) {
    case "removed":
      if (typeof value !== "boolean") throw new TypeError(`${property} must be a boolean`);
      return { column: PROFILE_COLUMNS[property], value: value ? 1 : 0 };
    case "displayName":
    case "pictureUrl":
      if (value !== null && typeof value !== "string") {
        throw new TypeError(`${property} must be a string or null`);
      }
      return { column: PROFILE_COLUMNS[property], value };
  }
  return unhandledProfileField(property);
}

function decodeProfileField(property: ProfileField, value: unknown): string | boolean | null {
  switch (property) {
    case "removed":
      if (value === 0 || value === 1) return value === 1;
      break;
    case "displayName":
    case "pictureUrl":
      if (value === null || typeof value === "string") return value;
      break;
    default:
      return unhandledProfileField(property);
  }
  throw new TypeError(`Unexpected SQL value for ${property}`);
}

type TableSpec<K extends Record<string, string>> = {
  readonly table: string;
  readonly selectColumns: string;
  readonly whereClause: string;
  readonly getSql: string;
  readonly initializeSql: string;
  readonly upsertSql: (columns: readonly string[]) => string;
  readonly keyValues: (key: K) => string[];
  readonly decode: (row: Record<string, unknown> | null) => (K & ProfileValues) | null;
};

// Table and column identifiers are fixed here, never supplied by a caller.
// Composite identities are kept as separate columns rather than encoded into strings.
function defineTable<K extends Record<string, string>>(
  table: string,
  keyColumns: { readonly [P in keyof K]: string },
): TableSpec<K> {
  const keyEntries = Object.entries(keyColumns) as readonly [keyof K & string, string][];
  const keyColumnNames = keyEntries.map(([, column]) => column);
  const selectColumns = [
    ...keyEntries.map(([property, column]) =>
      column === property ? column : `${column} AS ${property}`,
    ),
    ...PROFILE_FIELD_KEYS.map((property) => {
      const column = PROFILE_COLUMNS[property];
      return column === property ? column : `${column} AS ${property}`;
    }),
  ].join(", ");
  const whereClause = keyColumnNames.map((column) => `${column} = ?`).join(" AND ");
  const insertColumns = [
    ...keyColumnNames,
    ...PROFILE_FIELD_KEYS.map((property) => PROFILE_COLUMNS[property]),
  ];
  const insertPlaceholders = insertColumns.map(() => "?").join(", ");
  const conflictTarget = keyColumnNames.join(", ");
  const getSql = `SELECT ${selectColumns} FROM ${table} WHERE ${whereClause}`;
  const insert = `INSERT INTO ${table} (${insertColumns.join(", ")}) VALUES (${insertPlaceholders})`;

  return {
    table,
    selectColumns,
    whereClause,
    getSql,
    initializeSql: `${insert} ON CONFLICT (${conflictTarget}) DO NOTHING RETURNING 1 AS inserted`,
    upsertSql(columns) {
      const assignments = columns.length
        ? columns.map((column) => `${column} = excluded.${column}`).join(", ")
        : `${keyColumnNames[0]} = excluded.${keyColumnNames[0]}`;
      return `${insert} ON CONFLICT (${conflictTarget}) DO UPDATE SET ${assignments} RETURNING ${selectColumns}`;
    },
    keyValues(key) {
      return keyEntries.map(([property]) => {
        const value = Object.hasOwn(key, property) ? key[property] : undefined;
        if (typeof value !== "string" || value.length === 0) {
          throw new TypeError(`${property} must be a non-empty string`);
        }
        return value;
      });
    },
    decode(row) {
      if (!row) return null;
      const decoded: Record<string, unknown> = {};
      for (const [property] of keyEntries) {
        const value = row[property];
        if (typeof value !== "string" || value.length === 0) {
          throw new TypeError(`Unexpected SQL value for ${property}`);
        }
        decoded[property] = value;
      }
      for (const property of PROFILE_FIELD_KEYS) {
        decoded[property] = decodeProfileField(property, row[property]);
      }
      return decoded as K & ProfileValues;
    },
  };
}

const users = defineTable<UserProfileKey>("pages_users", {
  principal: "principal",
});
const agents = defineTable<VerifiedAgentProfileKey>("pages_agents", {
  ownerPrincipal: "owner_principal",
  agentId: "agent_id",
});
const organizations = defineTable<OrganizationProfileKey>("pages_organizations", {
  namespace: "namespace",
  organizationId: "organization_id",
});

async function get<K extends Record<string, string>>(
  db: PagesD1Database,
  table: TableSpec<K>,
  key: K,
): Promise<(K & ProfileValues) | null> {
  const boundKeys = table.keyValues(key);
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(table.getSql)
    .bind(...boundKeys)
    .first<Record<string, unknown>>();
  return table.decode(row);
}

function encodeInsertEntry<K extends Record<string, string>>(
  table: TableSpec<K>,
  entry: K & ProfilePatch,
): { values: SqlValue[]; patchedColumns: string[] } {
  assertObject(entry, "Profile");
  const values: SqlValue[] = [...table.keyValues(entry)];
  const patchedColumns: string[] = [];
  for (const property of PROFILE_FIELD_KEYS) {
    const patch = encodePatchField(property, entry);
    if (patch) {
      values.push(patch.value);
      patchedColumns.push(patch.column);
    } else {
      values.push(encodeDefaultField(property));
    }
  }
  return { values, patchedColumns };
}

/** Initialize once without changing an existing profile, including a tombstone. */
async function initialize<K extends Record<string, string>>(
  db: PagesD1Database,
  table: TableSpec<K>,
  entry: K & ProfilePatch,
): Promise<boolean> {
  const { values } = encodeInsertEntry(table, entry);
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(table.initializeSql)
    .bind(...values)
    .first<{ inserted: number }>();
  return row !== null;
}

/** Insert or update only the supplied fields in one statement. This does not
 * order observations from concurrent writers; a provider needs its own fence. */
async function upsert<K extends Record<string, string>>(
  db: PagesD1Database,
  table: TableSpec<K>,
  entry: K & ProfilePatch,
): Promise<K & ProfileValues> {
  const { values, patchedColumns } = encodeInsertEntry(table, entry);
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(table.upsertSql(patchedColumns))
    .bind(...values)
    .first<Record<string, unknown>>();
  const result = table.decode(row);
  if (!result) throw new Error("Profile upsert returned no row");
  return result;
}

async function update<K extends Record<string, string>>(
  db: PagesD1Database,
  table: TableSpec<K>,
  key: K,
  fields: ProfilePatch,
): Promise<(K & ProfileValues) | null> {
  assertObject(fields, "Profile fields");
  const boundKeys = table.keyValues(key);
  const assignments: string[] = [];
  const values: SqlValue[] = [];
  for (const property of PROFILE_FIELD_KEYS) {
    const patch = encodePatchField(property, fields);
    if (!patch) continue;
    assignments.push(`${patch.column} = ?`);
    values.push(patch.value);
  }
  if (!assignments.length) return get(db, table, key);
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(
      `UPDATE ${table.table} SET ${assignments.join(", ")} WHERE ${table.whereClause} RETURNING ${table.selectColumns}`,
    )
    .bind(...values, ...boundKeys)
    .first<Record<string, unknown>>();
  return table.decode(row);
}

// All operations ensure the schema lazily and propagate database failures.
// Get returns null for a missing row. Insert-if-absent returns whether it
// inserted a row and never changes an existing one, including a tombstone.
// Upsert creates or patches a row without ordering concurrent observations.
// Update only patches an existing row and returns null when it is missing.
export const getUserProfile = (db: PagesD1Database, principal: string) =>
  get(db, users, { principal });
export const insertUserProfileIfAbsent = (
  db: PagesD1Database,
  user: UserProfileKey & ProfilePatch,
) => initialize(db, users, user);
export const upsertUserProfile = (db: PagesD1Database, user: UserProfileKey & ProfilePatch) =>
  upsert(db, users, user);
export const updateUserProfile = (db: PagesD1Database, principal: string, fields: ProfilePatch) =>
  update(db, users, { principal }, fields);

export const getVerifiedAgentProfile = (
  db: PagesD1Database,
  ownerPrincipal: string,
  agentId: string,
) => get(db, agents, { ownerPrincipal, agentId });
export const insertVerifiedAgentProfileIfAbsent = (
  db: PagesD1Database,
  agent: VerifiedAgentProfileKey & ProfilePatch,
) => initialize(db, agents, agent);
export const upsertVerifiedAgentProfile = (
  db: PagesD1Database,
  agent: VerifiedAgentProfileKey & ProfilePatch,
) => upsert(db, agents, agent);
export const updateVerifiedAgentProfile = (
  db: PagesD1Database,
  ownerPrincipal: string,
  agentId: string,
  fields: ProfilePatch,
) => update(db, agents, { ownerPrincipal, agentId }, fields);

export const getOrganizationProfile = (
  db: PagesD1Database,
  namespace: string,
  organizationId: string,
) => get(db, organizations, { namespace, organizationId });
export const insertOrganizationProfileIfAbsent = (
  db: PagesD1Database,
  organization: OrganizationProfileKey & ProfilePatch,
) => initialize(db, organizations, organization);
export const upsertOrganizationProfile = (
  db: PagesD1Database,
  organization: OrganizationProfileKey & ProfilePatch,
) => upsert(db, organizations, organization);
export const updateOrganizationProfile = (
  db: PagesD1Database,
  namespace: string,
  organizationId: string,
  fields: ProfilePatch,
) => update(db, organizations, { namespace, organizationId }, fields);

function encodeBatchEntries<K extends Record<string, string>>(
  table: TableSpec<K>,
  entries: readonly (K & ProfilePatch)[] | undefined,
  label: string,
): Array<{ sql: string; values: SqlValue[] }> {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw new TypeError(`${label} must be an array`);
  return entries.map((entry) => ({
    sql: table.initializeSql,
    values: encodeInsertEntry(table, entry).values,
  }));
}

/**
 * Initializes multiple user, verified agent and organization profiles in batched
 * D1 requests without changing any existing rows (including tombstones).
 * Validates all entries before touching D1 and returns the count of inserted rows.
 */
export async function insertProfilesIfAbsent(
  db: PagesD1Database,
  batch: ProfileInitializationBatch,
  ctx?: WaitUntilContext | null,
): Promise<number> {
  assertObject(batch, "Profile batch");
  const planned = [
    ...encodeBatchEntries(users, batch.users, "users"),
    ...encodeBatchEntries(agents, batch.agents, "agents"),
    ...encodeBatchEntries(organizations, batch.organizations, "organizations"),
  ];
  if (planned.length === 0) return 0;
  await readyPrincipalProfiles(db, ctx ?? undefined);
  const statements = planned.map(({ sql, values }) => db.prepare(sql).bind(...values));
  if (statements.length === 1) {
    const row = await statements[0].first<{ inserted: number }>();
    return row !== null ? 1 : 0;
  }
  let inserted = 0;
  if (typeof db.batch === "function") {
    for (let start = 0; start < statements.length; start += MAX_BATCH_STATEMENTS) {
      const results = await db.batch<{ inserted: number }>(
        statements.slice(start, start + MAX_BATCH_STATEMENTS),
      );
      for (const result of results) {
        if ((result.results?.length ?? 0) > 0) inserted++;
      }
    }
    return inserted;
  }
  for (const statement of statements) {
    if ((await statement.first<{ inserted: number }>()) !== null) inserted++;
  }
  return inserted;
}
