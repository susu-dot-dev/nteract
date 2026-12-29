/** What a deployment's organization directory last said about the
 * organizations an account belongs to, and the short-lived organization leases
 * an identity carries from it. The directory is an adapter
 * (organization-directory.ts); `organizationDirectory` picks it.
 *
 * Every successful browser sign-in and session renewal reports the account's
 * organizations through the directory's `memberships`. The host keeps the
 * newest report per principal as one D1 row of `pages_organization_memberships`:
 * the directory's `provider`, the organizations (including optional
 * `role: "admin"`), `verified_at_ms` (when Pages sent the exchange that
 * reported them, in milliseconds by Pages' clock), and the historical
 * directory credential and capabilities columns, which Pages no longer reads
 * or updates. Every successful exchange writes, in one statement
 * (`recordOrganizationMemberships`), so the row always holds the newest answer
 * any isolate received, and a slow exchange can't undo a newer one. That costs
 * one D1 write per browser sign-in or renewal.
 *
 * `authenticate` (auth.ts) attaches live introspection leases (including
 * `role: "admin"` when authsu reports `"org:admin"`) directly to bearer OAuth
 * requests, without reading or writing D1. Browser sessions read the D1 row in
 * `pages_organization_memberships` by principal. Nothing is copied into a
 * Pages session row itself; browser evidence lasts the directory's
 * `evidenceSeconds` after the person's last exchange.
 *
 * Every host a request crosses authenticates it again, so reads go through a
 * small per-isolate cache. An entry answers for at most `CACHE_MS` from its
 * read, and never past the end of the leases it yields. When a write in this
 * isolate ends, no entry read before that end survives it, and the writing
 * request's own next read goes to D1. (A read that ran wholly inside a
 * pending write may be cached until the write ends.) So a request sees a new
 * report at most 30 seconds after it is written, and an open sync socket,
 * which re-authenticates every 15 seconds, at most 45 seconds after. Only
 * settled values are cached, never a pending read (isolate-setup.ts says
 * why).
 *
 * A browser request learns its principal from its session row. So that the
 * two reads take one round trip, `earlyEvidence` reads the evidence of
 * whoever that row names while the session is still being checked. Only
 * `membershipRecord` uses its answer, and only for the principal the checked
 * session names.
 *
 * No organization id or name, and no credential, reaches a log line from
 * here. */
import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup } from "./isolate-setup.ts";
import { authsuDirectory } from "./authsu-directory.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type OrganizationDirectoryAdapter =
  import("./organization-directory.ts").OrganizationDirectoryAdapter;
export type OrganizationRole = import("./organization-directory.ts").OrganizationRole;
export type OrganizationEntry = import("./organization-directory.ts").OrganizationEntry;
export type MembershipRecord = Readonly<{
  organizations: readonly OrganizationEntry[];
  verifiedAtMs: number;
}>;
export type OrganizationLease = Readonly<{
  id: string;
  name: string;
  namespace: string;
  expiresAt: number;
  role?: OrganizationRole;
}>;
export type OrganizationProofState = "verified" | "expired" | "missing";
export type EvidenceRow = {
  principal?: unknown;
  organizations?: unknown;
  verified_at_ms?: unknown;
  provider?: unknown;
};

/** An evidence row read before its request's session was checked, the count of
 * `writes` when the read began, and when it began. */
export type EarlyEvidence = Readonly<{ row: EvidenceRow; writesBefore: number; readAt: number }>;

/** How long one read answers for in this isolate. */
export const CACHE_MS = 30_000;
/** How many principals one isolate remembers. */
export const MAX_CACHED = 1000;

/**
 * This deployment's authsu organization directory.
 */
export function organizationDirectory(env: PagesEnv): OrganizationDirectoryAdapter | null {
  return authsuDirectory(env);
}

const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "organization_memberships",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_organization_memberships (
        principal TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        organizations TEXT NOT NULL,
        verified_at_ms INTEGER NOT NULL,
        directory_credential TEXT
      )`,
    ]),
  }),
  // Historical search metadata remains in the schema for existing databases.
  Object.freeze({
    version: 2,
    name: "directory_capabilities",
    statements: Object.freeze([
      `ALTER TABLE pages_organization_memberships
        ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]'`,
    ]),
  }),
]);
/** The schema check every read and write here waits for. Sign-in starts it early. */
export const membershipsReady = isolateSetup(async (db: PagesD1Database) => {
  await migrateSchema(db, { table: "pages_organization_schema", migrations: MIGRATIONS });
});

/**
 * principal -> { record, readAt }, oldest first. `record` is
 * `{ organizations, verifiedAtMs }` or null when the principal has none.
 */
const cache: Map<string, { record: MembershipRecord | null; readAt: number }> = new Map();

/** Counts each write's start and each write's end in this isolate. A read is
 * cached only when this count didn't change while it ran, and a write drops
 * the principal's entry when it ends. Together: no entry read before a
 * write's end survives that end, and the writing request's own next read
 * goes to D1. A read that ran wholly inside a pending write may be cached
 * until the write ends. One isolate-wide count rather
 * than one per principal: writes come once per exchange, so a read that loses
 * its cache entry to another principal's write costs one more D1 read, and
 * there is no second table to bound. */
let writes = 0;

/**
 * When `record`'s evidence stops counting, in milliseconds.
 */
const evidenceEnd = (
  record: { verifiedAtMs: number },
  directory: Pick<OrganizationDirectoryAdapter, "evidenceSeconds">,
): number => record.verifiedAtMs + directory.evidenceSeconds * 1000;

function remember(principal: string, record: MembershipRecord | null, now: number) {
  cache.delete(principal);
  cache.set(principal, { record, readAt: now });
  while (cache.size > MAX_CACHED) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function cached(
  principal: string,
  now: number,
  directory: OrganizationDirectoryAdapter,
): { record: MembershipRecord | null; readAt: number } | undefined {
  const entry = cache.get(principal);
  if (!entry) return undefined;
  const until = Math.min(
    entry.readAt + CACHE_MS,
    entry.record ? evidenceEnd(entry.record, directory) : Infinity,
  );
  if (now < until) return entry;
  cache.delete(principal);
  return undefined;
}

function organizationEntry(id: string, name: string, role?: unknown): OrganizationEntry {
  return Object.freeze(role === "admin" ? { id, name, role: "admin" as const } : { id, name });
}

function organizationLease(
  id: string,
  name: string,
  namespace: string,
  expiresAt: number,
  role?: unknown,
): OrganizationLease {
  return Object.freeze(
    role === "admin"
      ? { id, name, namespace, expiresAt, role: "admin" as const }
      : { id, name, namespace, expiresAt },
  );
}

/**
 * A stored row, or null for one that isn't the shape this module writes or
 * that another directory wrote.
 */
function parseRecord(
  row: EvidenceRow | null | undefined,
  directory: OrganizationDirectoryAdapter,
): MembershipRecord | null {
  if (
    !row ||
    row.provider !== directory.provider ||
    typeof row.verified_at_ms !== "number" ||
    !Number.isSafeInteger(row.verified_at_ms) ||
    typeof row.organizations !== "string"
  )
    return null;

  let organizations: unknown;
  try {
    organizations = JSON.parse(row.organizations);
  } catch {
    return null;
  }
  if (
    !Array.isArray(organizations) ||
    organizations.some(
      (entry) =>
        !entry ||
        typeof entry !== "object" ||
        typeof entry.id !== "string" ||
        !entry.id ||
        typeof entry.name !== "string",
    )
  )
    return null;
  return Object.freeze({
    organizations: Object.freeze(
      (organizations as Array<{ id: string; name: string; role?: unknown }>).map(
        ({ id, name, role }) => organizationEntry(id, name, role),
      ),
    ),
    verifiedAtMs: row.verified_at_ms,
  });
}

/** SQL for one principal, and the values it binds. */
type PrincipalSql = Readonly<{ sql: string; values: readonly string[] }>;
const onePrincipal = (principal: string): PrincipalSql => ({ sql: "?", values: [principal] });

/**
 * The newest stored membership answer for `who`, or null.
 */
async function evidenceRow(
  env: PagesEnv,
  who: PrincipalSql,
  _directory: OrganizationDirectoryAdapter,
): Promise<EvidenceRow | null> {
  const db = env.DB as PagesD1Database;
  return db
    .prepare(
      `SELECT organizations, verified_at_ms, provider, principal
    FROM pages_organization_memberships WHERE principal = ${who.sql}`,
    )
    .bind(...who.values)
    .first() as Promise<EvidenceRow | null>;
}

/**
 * Start reading the evidence of whoever the browser session row in
 * `sessionIds` names, before that session is checked. The ids are
 * alternatives for one cookie, one per session key, so at most one has a row.
 * Settles null, never rejects, when there is nothing to use: the ordinary
 * read then runs and reports its own failure.
 *
 * The answer is not evidence for anyone yet: the session may be expired or
 * revoked. Pass it to `membershipRecord` with the checked session's principal.
 * The caller must let it settle before it answers its request, because it may
 * hold this isolate's schema check (isolate-setup.ts).
 */
export async function earlyEvidence(
  env: PagesEnv,
  sessionIds: readonly string[],
  now: number = Date.now(),
): Promise<EarlyEvidence | null> {
  const writesBefore = writes;
  try {
    const directory = organizationDirectory(env);
    if (!directory || !env?.DB || !sessionIds.length) return null;
    await membershipsReady(env.DB as PagesD1Database);
    const row = await evidenceRow(
      env,
      {
        sql: `(SELECT json_extract(session_json, '$.principal') FROM oidc_server_sessions
      WHERE id IN (${sessionIds.map(() => "?").join(", ")}))`,
        values: sessionIds,
      },
      directory,
    );
    return row && { row, writesBefore, readAt: now };
  } catch {
    return null;
  }
}

/**
 * The principal's membership record, `{ organizations, verifiedAtMs }`, or
 * null. Reads D1 unless this isolate read or wrote it within `CACHE_MS`, or
 * `early` read this principal's row and no write has started or ended since.
 */
export async function membershipRecord(
  env: PagesEnv,
  principal: string,
  now: number = Date.now(),
  early?: Promise<EarlyEvidence | null>,
): Promise<MembershipRecord | null> {
  const directory = organizationDirectory(env);
  if (!directory || !env?.DB) return null;
  const hit = cached(principal, now, directory);
  if (hit) return hit.record;
  const started = await early;
  if (started && started.row.principal === principal && started.writesBefore === writes) {
    const record = parseRecord(started.row, directory);
    remember(principal, record, started.readAt);
    return record;
  }
  const writesBefore = writes;
  await membershipsReady(env.DB as PagesD1Database);
  const record = parseRecord(await evidenceRow(env, onePrincipal(principal), directory), directory);
  if (writes === writesBefore) remember(principal, record, now);
  return record;
}

/**
 * Record what one exchange said about `principal`'s organizations. `sentAt`
 * is when Pages sent that exchange, in milliseconds. One statement orders it
 * against the stored row, so the newest answer wins across isolates:
 *
 * - sent later than the row: it replaces the row;
 * - sent in the same millisecond with the stored text: nothing changes, so
 *   the same answer written twice is a no-op;
 * - sent in the same millisecond with other text: the row lists no
 *   organizations. Two different answers that close can't be ordered, so the
 *   person holds none until their next exchange. A tie never adds one;
 * - sent earlier: nothing changes.
 *
 * The row's `verified_at_ms` never moves back. Every exchange writes, equal
 * answer or not, so that time always reaches the newest exchange seen.
 * The historical directory columns are not updated.
 */
export async function recordOrganizationMemberships(
  env: PagesEnv,
  principal: string,
  organizations: readonly OrganizationEntry[],
  sentAt: number,
): Promise<void> {
  const directory = organizationDirectory(env);
  if (!directory) throw new Error("This deployment's sign-in reports no organizations");
  writes++;
  try {
    await write(env, principal, directory.provider, organizations, sentAt);
  } finally {
    writes++;
    // The row may now differ from both this answer and this isolate's view,
    // so the writing request's own next read goes to D1.
    cache.delete(principal);
  }
}

/**
 * The stored text of an answer's organizations. Invariant: the same answer
 * always yields the same text, because this is the one function that
 * serializes it, and it writes each entry's `id`, `name`, and optional
 * `role: "admin"` and nothing else, in the answer's order. The tie rule
 * compares this text. The same organizations in another order yield other
 * text, which a tie reads as a differing answer: the safe direction.
 */
const storedOrganizations = (organizations: readonly OrganizationEntry[]): string =>
  JSON.stringify(
    organizations.map(({ id, name, role }) =>
      role === "admin" ? { id, name, role: "admin" } : { id, name },
    ),
  );

async function write(
  env: PagesEnv,
  principal: string,
  provider: string,
  organizations: readonly OrganizationEntry[],
  sentAt: number,
) {
  const db = env.DB as PagesD1Database;
  await membershipsReady(db);
  const stored = storedOrganizations(organizations);
  const table = "pages_organization_memberships";
  await db
    .prepare(
      `INSERT INTO ${table} (principal, provider, organizations, verified_at_ms)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (principal) DO UPDATE SET
      provider = excluded.provider,
      organizations = CASE
        WHEN excluded.verified_at_ms > ${table}.verified_at_ms THEN excluded.organizations
        WHEN excluded.organizations = ${table}.organizations THEN ${table}.organizations
        ELSE '[]'
      END,
      verified_at_ms = excluded.verified_at_ms
    WHERE excluded.verified_at_ms >= ${table}.verified_at_ms`,
    )
    .bind(principal, provider, stored, Math.floor(sentAt))
    .run();
}

/**
 * This deployment's directory when `identity` is one of its accounts, the
 * only kind of identity organization evidence can name; else null.
 */
function directoryAccount(
  env: PagesEnv,
  identity: PagesIdentity | null | undefined,
  now: number,
): OrganizationDirectoryAdapter | null {
  const directory = organizationDirectory(env);
  if (!directory) return null;
  const { namespace } = directory;
  return identity &&
    identity.namespace === namespace &&
    typeof identity.principal === "string" &&
    identity.principal.startsWith(`${namespace}:`) &&
    typeof identity.expiresAt === "number" &&
    Number.isFinite(identity.expiresAt) &&
    identity.expiresAt > now
    ? directory
    : null;
}

function liveOAuthLeases(identity: PagesIdentity, now: number): OrganizationLease[] {
  const raw = identity.organizations ?? [];
  const result: OrganizationLease[] = [];
  for (const lease of raw) {
    if (
      !lease ||
      typeof lease !== "object" ||
      typeof lease.id !== "string" ||
      !lease.id ||
      typeof lease.expiresAt !== "number" ||
      !Number.isFinite(lease.expiresAt) ||
      lease.expiresAt <= now
    )
      continue;
    result.push(
      organizationLease(
        lease.id,
        typeof lease.name === "string" ? lease.name : "",
        typeof lease.namespace === "string" ? lease.namespace : (identity.namespace ?? ""),
        lease.expiresAt,
        lease.role,
      ),
    );
  }
  return result;
}

/**
 * The organization leases `identity` holds now, `[{ id, name, namespace,
 * expiresAt, role? }]`: one per organization the principal's fresh evidence
 * names, each ending when the identity does or the evidence stops counting,
 * whichever is first. Empty for any identity that isn't an account of this
 * deployment's directory.
 */
export async function organizationLeases(
  env: PagesEnv,
  identity: PagesIdentity | null | undefined,
  now: number = Date.now(),
  early?: Promise<EarlyEvidence | null>,
): Promise<OrganizationLease[]> {
  if (identity?.credentialKind === "oauth" && Array.isArray(identity.organizations)) {
    return liveOAuthLeases(identity, now);
  }
  const directory = directoryAccount(env, identity, now);
  if (!directory || !identity || typeof identity.expiresAt !== "number") return [];
  const { namespace } = directory;
  const record = await membershipRecord(env, identity.principal, now, early);
  if (!record) return [];
  const expiresAt = Math.min(identity.expiresAt, evidenceEnd(record, directory));
  if (expiresAt <= now) return [];
  return record.organizations.map(({ id, name, role }) =>
    organizationLease(id, name, namespace, expiresAt, role),
  );
}

/**
 * Bounded proof state for each of `ids`: "verified" when `identity` holds a
 * lease for it now, "expired" when the principal's evidence names it but no
 * longer counts (signing in again with the same account renews it), and
 * "missing" otherwise. Only "verified" authorizes anything.
 */
export async function organizationProof(
  env: PagesEnv,
  identity: PagesIdentity | null | undefined,
  ids: readonly string[],
  now: number = Date.now(),
): Promise<Record<string, OrganizationProofState>> {
  if (identity?.credentialKind === "oauth" && Array.isArray(identity.organizations)) {
    const live = new Set(liveOAuthLeases(identity, now).map((lease) => lease.id));
    const proof: Record<string, OrganizationProofState> = {};
    for (const id of ids) proof[id] = live.has(id) ? "verified" : "missing";
    return proof;
  }
  const directory = directoryAccount(env, identity, now);
  const record =
    directory && identity ? await membershipRecord(env, identity.principal, now) : null;
  const fresh =
    !!record &&
    !!directory &&
    typeof identity?.expiresAt === "number" &&
    Math.min(identity.expiresAt, evidenceEnd(record, directory)) > now;
  const named = new Set(record?.organizations.map(({ id }) => id));

  const proof: Record<string, OrganizationProofState> = {};
  for (const id of ids) proof[id] = !named.has(id) ? "missing" : fresh ? "verified" : "expired";
  return proof;
}

/** Test seam: forget every cached record. */
export function resetMembershipCache() {
  cache.clear();
}
