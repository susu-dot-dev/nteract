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

export type Profile = {
  displayName: string | null;
  pictureUrl: string | null;
  // A display marker, not a credential or an authorization decision.
  removed: boolean;
};
export type ProfileFields = Partial<Profile>;
type UserKey = { principal: string };
type AgentKey = { ownerPrincipal: string; agentId: string };
type OrganizationKey = { namespace: string; organizationId: string };
export type User = UserKey & Profile;
export type Agent = AgentKey & Profile;
export type Organization = OrganizationKey & Profile;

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
type ProfileKey = keyof Profile;
type ProfileFieldSpec<V> = {
  readonly column: string;
  readonly defaultValue: V;
  readonly toSql: (value: V, property: string) => SqlValue;
  readonly fromSql: (value: unknown, property: string) => V;
};

function nullableText(column: string): ProfileFieldSpec<string | null> {
  return {
    column,
    defaultValue: null,
    toSql(value, property) {
      if (value !== null && typeof value !== "string") {
        throw new TypeError(`${property} must be a string or null`);
      }
      return value;
    },
    fromSql(value, property) {
      if (value === null) return null;
      if (typeof value === "string") return value;
      throw new TypeError(`Unexpected SQL value for ${property}`);
    },
  };
}

function booleanFlag(column: string): ProfileFieldSpec<boolean> {
  return {
    column,
    defaultValue: false,
    toSql(value, property) {
      if (typeof value !== "boolean") {
        throw new TypeError(`${property} must be a boolean`);
      }
      return value ? 1 : 0;
    },
    fromSql(value, property) {
      if (value === 0 || value === 1) return value === 1;
      throw new TypeError(`Unexpected SQL value for ${property}`);
    },
  };
}

// Single source of truth for profile columns: adding a key to `Profile`
// requires an entry here and updates SELECT, INSERT, UPDATE and decoding together.
const PROFILE_FIELDS: { readonly [K in ProfileKey]: ProfileFieldSpec<Profile[K]> } = {
  displayName: nullableText("display_name"),
  pictureUrl: nullableText("picture_url"),
  removed: booleanFlag("removed"),
};
const PROFILE_FIELD_KEYS = Object.keys(PROFILE_FIELDS) as readonly ProfileKey[];

function assertObject(value: unknown, label: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

function encodeUpsertField<K extends ProfileKey>(property: K, fields: ProfileFields): SqlValue {
  const spec = PROFILE_FIELDS[property];
  const value = Object.hasOwn(fields, property) ? fields[property] : undefined;
  return spec.toSql(value === undefined ? spec.defaultValue : value, property);
}

function encodePatchField<K extends ProfileKey>(
  property: K,
  fields: ProfileFields,
): { column: string; value: SqlValue } | null {
  if (!Object.hasOwn(fields, property)) return null;
  const value = fields[property];
  if (value === undefined) return null;
  const spec = PROFILE_FIELDS[property];
  return { column: spec.column, value: spec.toSql(value, property) };
}

type TableSpec<K extends Record<string, string>> = {
  readonly table: string;
  readonly selectColumns: string;
  readonly whereClause: string;
  readonly getSql: string;
  readonly upsertSql: (columns: readonly string[]) => string;
  readonly keyValues: (key: K) => string[];
  readonly decode: (row: Record<string, unknown> | null) => (K & Profile) | null;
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
      const { column } = PROFILE_FIELDS[property];
      return column === property ? column : `${column} AS ${property}`;
    }),
  ].join(", ");
  const whereClause = keyColumnNames.map((column) => `${column} = ?`).join(" AND ");
  const insertColumns = [
    ...keyColumnNames,
    ...PROFILE_FIELD_KEYS.map((property) => PROFILE_FIELDS[property].column),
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
    upsertSql(columns) {
      const assignments = columns.length
        ? columns.map((column) => `${column} = excluded.${column}`).join(", ")
        : `${keyColumnNames[0]} = excluded.${keyColumnNames[0]}`;
      return `${insert} ON CONFLICT (${conflictTarget}) DO UPDATE SET ${assignments} RETURNING ${selectColumns}`;
    },
    keyValues(key) {
      return keyEntries.map(([property]) => {
        const value = Object.hasOwn(key, property) ? key[property] : undefined;
        if (typeof value !== "string") {
          throw new TypeError(`${property} must be a string`);
        }
        return value;
      });
    },
    decode(row) {
      if (!row) return null;
      const decoded: Record<string, unknown> = {};
      for (const [property] of keyEntries) {
        const value = row[property];
        if (typeof value !== "string") {
          throw new TypeError(`Unexpected SQL value for ${property}`);
        }
        decoded[property] = value;
      }
      for (const property of PROFILE_FIELD_KEYS) {
        decoded[property] = PROFILE_FIELDS[property].fromSql(row[property], property);
      }
      return decoded as K & Profile;
    },
  };
}

const users = defineTable<UserKey>("pages_users", {
  principal: "principal",
});
const agents = defineTable<AgentKey>("pages_agents", {
  ownerPrincipal: "owner_principal",
  agentId: "agent_id",
});
const organizations = defineTable<OrganizationKey>("pages_organizations", {
  namespace: "namespace",
  organizationId: "organization_id",
});

async function get<K extends Record<string, string>>(
  db: PagesD1Database,
  table: TableSpec<K>,
  key: K,
): Promise<(K & Profile) | null> {
  const boundKeys = table.keyValues(key);
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(table.getSql)
    .bind(...boundKeys)
    .first<Record<string, unknown>>();
  return table.decode(row);
}

/** Insert or update only the supplied fields in one statement. This does not
 * order observations from concurrent writers; a provider needs its own fence. */
async function upsert<K extends Record<string, string>>(
  db: PagesD1Database,
  table: TableSpec<K>,
  entry: K & ProfileFields,
): Promise<K & Profile> {
  assertObject(entry, "Profile");
  const boundKeys = table.keyValues(entry);
  const boundFields = PROFILE_FIELD_KEYS.map((property) => encodeUpsertField(property, entry));
  const columns = PROFILE_FIELD_KEYS.flatMap((property) => {
    const patch = encodePatchField(property, entry);
    return patch ? [patch.column] : [];
  });
  await readyPrincipalProfiles(db);
  const row = await db
    .prepare(table.upsertSql(columns))
    .bind(...boundKeys, ...boundFields)
    .first<Record<string, unknown>>();
  const result = table.decode(row);
  if (!result) throw new Error("Profile upsert returned no row");
  return result;
}

async function update<K extends Record<string, string>>(
  db: PagesD1Database,
  table: TableSpec<K>,
  key: K,
  fields: ProfileFields,
): Promise<(K & Profile) | null> {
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

// Updates never create a row and return null when it is missing. Database
// failures are propagated.
export const getUser = (db: PagesD1Database, principal: string) => get(db, users, { principal });
export const upsertUser = (db: PagesD1Database, user: UserKey & ProfileFields) =>
  upsert(db, users, user);
export const updateUser = (db: PagesD1Database, principal: string, fields: ProfileFields) =>
  update(db, users, { principal }, fields);

export const getAgent = (db: PagesD1Database, ownerPrincipal: string, agentId: string) =>
  get(db, agents, { ownerPrincipal, agentId });
export const upsertAgent = (db: PagesD1Database, agent: AgentKey & ProfileFields) =>
  upsert(db, agents, agent);
export const updateAgent = (
  db: PagesD1Database,
  ownerPrincipal: string,
  agentId: string,
  fields: ProfileFields,
) => update(db, agents, { ownerPrincipal, agentId }, fields);

export const getOrganization = (db: PagesD1Database, namespace: string, organizationId: string) =>
  get(db, organizations, { namespace, organizationId });
export const upsertOrganization = (
  db: PagesD1Database,
  organization: OrganizationKey & ProfileFields,
) => upsert(db, organizations, organization);
export const updateOrganization = (
  db: PagesD1Database,
  namespace: string,
  organizationId: string,
  fields: ProfileFields,
) => update(db, organizations, { namespace, organizationId }, fields);
