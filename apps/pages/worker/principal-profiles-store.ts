// Normative in D1: Pages' local records of user, verified agent and
// organization display profiles (`pages_users`, `pages_agents`,
// `pages_organizations`). No Durable Object backs these tables; providers may
// own upstream values while Pages-owned values have no upstream copy, so no
// reconcile pass, repair or migration may clear or rewrite these rows.
// These profiles are not evidence of identity, membership or access. The
// account-owned, unverified agent settings remain in `pages_agent_profiles`.

import { isIdentityProviderId, type IdentityProviderId } from "../identity-provider.ts";
import { isAgentId, type AgentId } from "../model/agent-id.ts";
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
/** A provider-verified, canonical qualified agent ID. */
export type VerifiedAgentProfileKey = { agentId: AgentId };
/** The provider and its organization ID. */
export type OrganizationProfileKey = { provider: IdentityProviderId; organizationId: string };
export type UserProfile = UserProfileKey & ProfileValues;
// The store does not verify the agent ID; its caller must obtain it from the provider.
export type VerifiedAgentProfile = VerifiedAgentProfileKey &
  ProfileValues & { ownerPrincipal: string | null };
export type OrganizationProfile = OrganizationProfileKey & ProfileValues;
export type ProfileSyncKey =
  | ({ kind: "user" } & UserProfileKey)
  | ({ kind: "agent" } & VerifiedAgentProfileKey)
  | ({ kind: "org" } & OrganizationProfileKey);
export type ProfileSyncWrite =
  | ({ kind: "user" } & UserProfileKey & ProfileValues)
  | ({ kind: "agent" } & VerifiedAgentProfileKey & {
        ownerPrincipal: string | null;
      } & ProfileValues)
  | ({ kind: "org" } & OrganizationProfileKey & ProfileValues);
export type ProfileSyncSnapshot = { revision: number; profile: ProfileValues };
type AgentOwner = { ownerPrincipal: string | null };
type AgentPatch = ProfilePatch & Partial<AgentOwner>;
export type ProfileInitializationBatch = {
  users?: readonly (UserProfileKey & ProfilePatch)[];
  agents?: readonly (VerifiedAgentProfileKey & AgentOwner & ProfilePatch)[];
  organizations?: readonly (OrganizationProfileKey & ProfilePatch)[];
};

// D1 executes at most 100 statements per batch request and binds at most 100 parameters per statement.
const MAX_BATCH_STATEMENTS = 100;
const MAX_BOUND_PARAMS = 100;
export const PRINCIPAL_PROFILES_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "principal_profiles",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_users (
        principal TEXT PRIMARY KEY NOT NULL,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision BETWEEN 1 AND 9007199254740991)
      )`,
      `CREATE TABLE IF NOT EXISTS pages_agents (
        agent_id TEXT PRIMARY KEY NOT NULL,
        owner_principal TEXT,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision BETWEEN 1 AND 9007199254740991),
        CHECK (owner_principal IS NOT NULL OR removed = 1)
      )`,
      `CREATE TABLE IF NOT EXISTS pages_organizations (
        provider TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        display_name TEXT,
        picture_url TEXT,
        removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision BETWEEN 1 AND 9007199254740991),
        PRIMARY KEY (provider, organization_id)
      )`,
    ]),
  }),
  Object.freeze({
    version: 2,
    name: "remove_authsu_picture_cache",
    // These observations are no longer read; profile records are not rewritten.
    statements: Object.freeze([
      "DROP TABLE IF EXISTS authsu_profile_pictures",
      "DROP TABLE IF EXISTS authsu_profile_picture_schema",
    ]),
  }),
  Object.freeze({
    version: 3,
    name: "remove_kilo_picture_cache",
    // The new profile store does not read these observations.
    statements: Object.freeze([
      "DROP TABLE IF EXISTS pages_profile_pictures",
      "DROP TABLE IF EXISTS pages_profile_pictures_schema",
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

type KeyColumnSpec = {
  readonly property: string;
  readonly column: string;
  readonly encode: (value: string) => string;
  readonly decode: (value: unknown) => string;
};

type ValueColumnSpec = {
  readonly property: string;
  readonly column: string;
  readonly preserveOnTombstone: boolean;
  readonly defaultValue: SqlValue;
  readonly encode: (value: unknown) => SqlValue;
  readonly decode: (value: unknown) => unknown;
};

function nonEmptyKeyColumn(property: string, column: string): KeyColumnSpec {
  return {
    property,
    column,
    encode(value) {
      if (value.length === 0) throw new TypeError(`${property} must be non-empty`);
      return value;
    },
    decode(value) {
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`Unexpected SQL value for ${property}`);
      }
      return value;
    },
  };
}

const PROVIDER_KEY_COLUMN: KeyColumnSpec = {
  property: "provider",
  column: "provider",
  encode: (value) => value,
  decode(value) {
    if (!isIdentityProviderId(value)) {
      throw new TypeError("Unexpected SQL value for provider");
    }
    return value;
  },
};

const AGENT_ID_KEY_COLUMN: KeyColumnSpec = {
  property: "agentId",
  column: "agent_id",
  encode: (value) => value,
  decode(value) {
    if (!isAgentId(value)) {
      throw new TypeError("Unexpected SQL value for agentId");
    }
    return value;
  },
};

function nullableTextColumn(property: string, column: string): ValueColumnSpec {
  return {
    property,
    column,
    preserveOnTombstone: true,
    defaultValue: null,
    encode: (value) => value as string | null,
    decode(value) {
      if (value !== null && typeof value !== "string") {
        throw new TypeError(`Unexpected SQL value for ${property}`);
      }
      return value;
    },
  };
}

const OWNER_PRINCIPAL_COLUMN: ValueColumnSpec = {
  property: "ownerPrincipal",
  column: "owner_principal",
  preserveOnTombstone: true,
  defaultValue: null,
  encode(value) {
    if (value === "") throw new TypeError("ownerPrincipal must be non-empty or null");
    return value as string | null;
  },
  decode(value) {
    if (value !== null && (typeof value !== "string" || value.length === 0)) {
      throw new TypeError("Unexpected SQL value for ownerPrincipal");
    }
    return value;
  },
};

const REMOVED_COLUMN: ValueColumnSpec = {
  property: "removed",
  column: "removed",
  preserveOnTombstone: false,
  defaultValue: 0,
  encode: (value) => (value ? 1 : 0),
  decode(value) {
    if (value === 0 || value === 1) return value === 1;
    throw new TypeError("Unexpected SQL value for removed");
  },
};

const DISPLAY_NAME_COLUMN = nullableTextColumn("displayName", "display_name");
const PICTURE_URL_COLUMN = nullableTextColumn("pictureUrl", "picture_url");

// Column names are fixed here, never supplied by a caller.
const SHARED_VALUE_COLUMNS: readonly ValueColumnSpec[] = Object.freeze([
  DISPLAY_NAME_COLUMN,
  PICTURE_URL_COLUMN,
  REMOVED_COLUMN,
]);

type EncodedInsert = {
  keyValues: string[];
  fieldValues: SqlValue[];
  insertValues: SqlValue[];
  patchedColumns: string[];
};

type TableSpec<K extends Record<string, string>, E extends object = Record<never, never>> = {
  readonly table: string;
  readonly valueColumns: readonly ValueColumnSpec[];
  readonly selectColumns: string;
  readonly whereClause: string;
  readonly getSql: string;
  readonly readRevisionSql: string;
  readonly readSnapshotSql: string;
  readonly initializeSql: string;
  readonly upsertSql: (columns: readonly string[]) => string;
  readonly encodeKeys: (key: K) => string[];
  readonly encodeInsert: (entry: K & ProfilePatch & Partial<E>) => EncodedInsert;
  readonly decode: (row: Record<string, unknown> | null) => (K & ProfileValues & E) | null;
};

// Table and column identifiers are fixed here, never supplied by a caller.
function defineTable<K extends Record<string, string>, E extends object = Record<never, never>>(
  table: string,
  keyColumns: readonly KeyColumnSpec[],
  extraValueColumns: readonly ValueColumnSpec[] = [],
): TableSpec<K, E> {
  const valueColumns = [...extraValueColumns, ...SHARED_VALUE_COLUMNS];
  const allColumns = [...keyColumns, ...valueColumns];
  const selectColumns = allColumns
    .map(({ property, column }) => (column === property ? column : `${column} AS ${property}`))
    .join(", ");
  const keyColumnNames = keyColumns.map(({ column }) => column);
  const whereClause = keyColumnNames.map((column) => `${column} = ?`).join(" AND ");
  const insertColumns = allColumns.map(({ column }) => column);
  const insertPlaceholders = insertColumns.map(() => "?").join(", ");
  const conflictTarget = keyColumnNames.join(", ");
  const getSql = `SELECT ${selectColumns} FROM ${table} WHERE ${whereClause}`;
  const readRevisionSql = `SELECT revision FROM ${table} WHERE ${whereClause}`;
  const readSnapshotSql = `SELECT revision, display_name AS displayName, picture_url AS pictureUrl, removed FROM ${table} WHERE ${whereClause}`;
  const insert = `INSERT INTO ${table} (${insertColumns.join(", ")}) VALUES (${insertPlaceholders})`;

  const encodeKeys = (key: K): string[] =>
    keyColumns.map((spec) => spec.encode(key[spec.property]!));

  return {
    table,
    valueColumns,
    selectColumns,
    whereClause,
    getSql,
    readRevisionSql,
    readSnapshotSql,
    initializeSql: `${insert} ON CONFLICT (${conflictTarget}) DO NOTHING RETURNING 1 AS inserted`,
    upsertSql(columns) {
      const assignments = [
        ...columns.map((column) => `${column} = excluded.${column}`),
        "revision = revision + 1",
      ].join(", ");
      return `${insert} ON CONFLICT (${conflictTarget}) DO UPDATE SET ${assignments} RETURNING ${selectColumns}`;
    },
    encodeKeys,
    encodeInsert(entry) {
      const keyValues = encodeKeys(entry);
      const record = entry as Record<string, unknown>;
      const fieldValues: SqlValue[] = [];
      const patchedColumns: string[] = [];
      for (const spec of valueColumns) {
        const raw = record[spec.property];
        if (raw !== undefined) {
          fieldValues.push(spec.encode(raw));
          patchedColumns.push(spec.column);
        } else {
          fieldValues.push(spec.defaultValue);
        }
      }
      return {
        keyValues,
        fieldValues,
        insertValues: [...keyValues, ...fieldValues],
        patchedColumns,
      };
    },
    decode(row) {
      if (!row) return null;
      const decoded: Record<string, unknown> = {};
      for (const spec of keyColumns) decoded[spec.property] = spec.decode(row[spec.property]);
      for (const spec of valueColumns) decoded[spec.property] = spec.decode(row[spec.property]);
      return decoded as K & ProfileValues & E;
    },
  };
}

const users = defineTable<UserProfileKey>("pages_users", [
  nonEmptyKeyColumn("principal", "principal"),
]);
const agents = defineTable<VerifiedAgentProfileKey, AgentOwner>(
  "pages_agents",
  [AGENT_ID_KEY_COLUMN],
  [OWNER_PRINCIPAL_COLUMN],
);
const organizations = defineTable<OrganizationProfileKey>("pages_organizations", [
  PROVIDER_KEY_COLUMN,
  nonEmptyKeyColumn("organizationId", "organization_id"),
]);

async function get<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  key: K,
): Promise<(K & ProfileValues & E) | null> {
  const boundKeys = table.encodeKeys(key);
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(table.getSql)
    .bind(...boundKeys)
    .first<Record<string, unknown>>();
  return table.decode(row);
}

/** Initialize once without changing an existing profile, including a tombstone. */
async function initialize<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  entry: K & ProfilePatch & Partial<E>,
): Promise<boolean> {
  const { insertValues } = table.encodeInsert(entry);
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(table.initializeSql)
    .bind(...insertValues)
    .first<{ inserted: number }>();
  return row !== null;
}

/** Insert or update only the supplied fields in one statement. This does not
 * order observations from concurrent writers; a provider needs its own fence. */
async function upsert<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  entry: K & ProfilePatch & Partial<E>,
): Promise<K & ProfileValues & E> {
  const { insertValues, patchedColumns } = table.encodeInsert(entry);
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(table.upsertSql(patchedColumns))
    .bind(...insertValues)
    .first<Record<string, unknown>>();
  const result = table.decode(row);
  if (!result) throw new Error("Profile upsert returned no row");
  return result;
}

async function update<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  key: K,
  fields: ProfilePatch & Partial<E>,
): Promise<(K & ProfileValues & E) | null> {
  const boundKeys = table.encodeKeys(key);
  const record = fields as Record<string, unknown>;
  const assignments: string[] = [];
  const values: SqlValue[] = [];
  for (const spec of table.valueColumns) {
    const raw = record[spec.property];
    if (raw === undefined) continue;
    assignments.push(`${spec.column} = ?`);
    values.push(spec.encode(raw));
  }
  if (!assignments.length) return get(db, table, key);
  assignments.push("revision = revision + 1");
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

/** Read already-authorized keys in bounded D1 statements, using the same row decoder as get. */
function getMany<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  column: string,
  values: readonly string[],
  prefix?: { sql: string; values: string[] },
): Promise<Array<K & ProfileValues & E>>;
function getMany<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  column: string,
  values: readonly string[],
  prefix: { sql: string; values: string[] },
  withRevision: true,
): Promise<Array<K & ProfileValues & E & { revision: number }>>;
async function getMany<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  column: string,
  values: readonly string[],
  prefix: { sql: string; values: string[] } = { sql: "", values: [] },
  withRevision = false,
): Promise<Array<K & ProfileValues & E>> {
  const unique = [...new Set(values.filter((value) => value.length > 0))];
  if (!unique.length) return [];
  await readyPrincipalProfiles(db);
  const result: Array<K & ProfileValues & E> = [];
  const limit = MAX_BOUND_PARAMS - prefix.values.length;
  for (let start = 0; start < unique.length; start += limit) {
    const group = unique.slice(start, start + limit);
    const rows = await db
      .prepare(
        `SELECT ${table.selectColumns}${withRevision ? ", revision" : ""} FROM ${table.table} WHERE ${prefix.sql}${column} IN (${group.map(() => "?").join(",")})`,
      )
      .bind(...prefix.values, ...group)
      .all<Record<string, unknown>>();
    if (withRevision && (rows.success === false || !Array.isArray(rows.results))) {
      throw new TypeError("Invalid profile query result");
    }
    for (const row of rows.results ?? []) {
      const decoded = table.decode(row);
      if (!decoded) {
        if (withRevision) throw new TypeError("Invalid profile row");
        continue;
      }
      if (withRevision) {
        if (
          typeof row.revision !== "number" ||
          !Number.isSafeInteger(row.revision) ||
          row.revision < 1
        )
          throw new TypeError("Invalid profile revision");
        result.push({ ...decoded, revision: row.revision });
      } else {
        result.push(decoded);
      }
    }
  }
  return result;
}

export const getUserProfiles = (db: PagesD1Database, principals: readonly string[]) =>
  getMany(db, users, "principal", principals);
export const getVerifiedAgentProfiles = (db: PagesD1Database, ids: readonly AgentId[]) =>
  getMany(db, agents, "agent_id", ids);
export const getVersionedUserProfiles = (db: PagesD1Database, principals: readonly string[]) =>
  getMany(db, users, "principal", principals, { sql: "", values: [] }, true);
export const getVersionedVerifiedAgentProfiles = (db: PagesD1Database, ids: readonly AgentId[]) =>
  getMany(db, agents, "agent_id", ids, { sql: "", values: [] }, true);
export const getOrganizationProfiles = (
  db: PagesD1Database,
  provider: IdentityProviderId,
  ids: readonly string[],
) =>
  getMany(db, organizations, "organization_id", ids, {
    sql: "provider = ? AND ",
    values: [provider],
  });
export const insertUserProfileIfAbsent = (
  db: PagesD1Database,
  user: UserProfileKey & ProfilePatch,
) => initialize(db, users, user);
export const upsertUserProfile = (db: PagesD1Database, user: UserProfileKey & ProfilePatch) =>
  upsert(db, users, user);
export const updateUserProfile = (db: PagesD1Database, principal: string, fields: ProfilePatch) =>
  update(db, users, { principal }, fields);

export const getVerifiedAgentProfile = (db: PagesD1Database, agentId: AgentId) =>
  get(db, agents, { agentId });
export const insertVerifiedAgentProfileIfAbsent = (
  db: PagesD1Database,
  agent: VerifiedAgentProfileKey & AgentOwner & ProfilePatch,
) => initialize(db, agents, agent);
export const upsertVerifiedAgentProfile = (
  db: PagesD1Database,
  agent: VerifiedAgentProfileKey & AgentOwner & ProfilePatch,
) => upsert(db, agents, agent);
export const updateVerifiedAgentProfile = (
  db: PagesD1Database,
  agentId: AgentId,
  fields: AgentPatch,
) => update(db, agents, { agentId }, fields);

export const getOrganizationProfile = (
  db: PagesD1Database,
  provider: IdentityProviderId,
  organizationId: string,
) => get(db, organizations, { provider, organizationId });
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
  provider: IdentityProviderId,
  organizationId: string,
  fields: ProfilePatch,
) => update(db, organizations, { provider, organizationId }, fields);

async function readRevision<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  key: K,
  ctx?: WaitUntilContext | null,
): Promise<number | null> {
  const keys = table.encodeKeys(key);
  await readyPrincipalProfiles(db, ctx ?? undefined);
  const row = await db
    .prepare(table.readRevisionSql)
    .bind(...keys)
    .first<{ revision: number }>();
  if (!row) return null;
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) {
    throw new TypeError("Invalid profile revision");
  }
  return row.revision;
}

/** Read the durable local fence before fetching an authoritative observation. */
export async function readProfileRevision(
  db: PagesD1Database,
  key: ProfileSyncKey,
  ctx?: WaitUntilContext | null,
): Promise<number | null> {
  switch (key.kind) {
    case "user":
      return readRevision(db, users, key, ctx);
    case "agent":
      return readRevision(db, agents, key, ctx);
    case "org":
      return readRevision(db, organizations, key, ctx);
  }
}

async function readSnapshot<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  key: K,
  ctx?: WaitUntilContext | null,
): Promise<ProfileSyncSnapshot | null> {
  const keys = table.encodeKeys(key);
  await readyPrincipalProfiles(db, ctx ?? undefined);
  const row = await db
    .prepare(table.readSnapshotSql)
    .bind(...keys)
    .first<Record<string, unknown>>();
  if (!row) return null;
  if (typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 1) {
    throw new TypeError("Invalid profile revision");
  }
  return {
    revision: row.revision,
    profile: {
      displayName: DISPLAY_NAME_COLUMN.decode(row.displayName) as string | null,
      pictureUrl: PICTURE_URL_COLUMN.decode(row.pictureUrl) as string | null,
      removed: REMOVED_COLUMN.decode(row.removed) as boolean,
    },
  };
}

/** Read the display values and their fence in the same D1 observation. */
export async function readProfileSyncSnapshot(
  db: PagesD1Database,
  key: ProfileSyncKey,
  ctx?: WaitUntilContext | null,
): Promise<ProfileSyncSnapshot | null> {
  switch (key.kind) {
    case "user":
      return readSnapshot(db, users, key, ctx);
    case "agent":
      return readSnapshot(db, agents, key, ctx);
    case "org":
      return readSnapshot(db, organizations, key, ctx);
  }
}

async function compareAndSet<K extends Record<string, string>, E extends object>(
  db: PagesD1Database,
  table: TableSpec<K, E>,
  entry: K & ProfileValues & Partial<E>,
  expectedRevision: number | null,
  ctx?: WaitUntilContext | null,
): Promise<boolean> {
  const { keyValues, fieldValues, insertValues } = table.encodeInsert(entry);
  await readyPrincipalProfiles(db, ctx ?? undefined);
  if (expectedRevision === null) {
    const row = await db
      .prepare(table.initializeSql)
      .bind(...insertValues)
      .first<{ inserted: number }>();
    return row !== null;
  }
  const assignments: string[] = [];
  const bound: SqlValue[] = [];
  for (const [index, spec] of table.valueColumns.entries()) {
    const value = fieldValues[index]!;
    // A tombstone observation with null fields preserves previously recorded display/owner data.
    if (entry.removed && spec.preserveOnTombstone && value === null) continue;
    assignments.push(`${spec.column} = ?`);
    bound.push(value);
  }
  assignments.push("revision = revision + 1");
  const row = await db
    .prepare(
      `UPDATE ${table.table} SET ${assignments.join(", ")} WHERE ${table.whereClause} AND revision = ? RETURNING 1 AS updated`,
    )
    .bind(...bound, ...keyValues, expectedRevision)
    .first<{ updated: number }>();
  return row !== null;
}

/** Atomically apply an observation only if the local row still has the read revision. */
export async function compareAndSetProfile(
  db: PagesD1Database,
  entry: ProfileSyncWrite,
  expectedRevision: number | null,
  ctx?: WaitUntilContext | null,
): Promise<boolean> {
  if (
    expectedRevision !== null &&
    (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
  ) {
    throw new TypeError("Invalid expected profile revision");
  }
  switch (entry.kind) {
    case "user":
      return compareAndSet(db, users, entry, expectedRevision, ctx);
    case "agent":
      return compareAndSet(db, agents, entry, expectedRevision, ctx);
    case "org":
      return compareAndSet(db, organizations, entry, expectedRevision, ctx);
  }
}

function encodeBatchEntries<K extends Record<string, string>, E extends object>(
  table: TableSpec<K, E>,
  entries: readonly (K & ProfilePatch & Partial<E>)[] | undefined,
): Array<{ sql: string; values: SqlValue[] }> {
  if (!entries) return [];
  return entries.map((entry) => ({
    sql: table.initializeSql,
    values: table.encodeInsert(entry).insertValues,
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
  const planned = [
    ...encodeBatchEntries(users, batch.users),
    ...encodeBatchEntries(agents, batch.agents),
    ...encodeBatchEntries(organizations, batch.organizations),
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
