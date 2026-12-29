/**
 * Per-organization Page quotas in D1.
 *
 * Home:
 * - `org_quota_rules`: **Normative in D1** (no Durable Object behind it; no
 *   reconcile pass or rebuild may clear or rewrite its rows).
 * - `org_quota_accounts`: **Derived projection in D1** of each account's
 *   normative `host/count/*` keys in its `Catalog` Durable Object (kept outside
 *   `pages_catalog_*` so catalog-index rebuilds do not clear it).
 * Version table: `org_quota_schema`.
 *
 * `org_quota_rules` is keyed strictly by `org_id`. `org_quota_accounts` stores
 * each principal's exact active and Trash counts fenced by monotonic
 * `count_seq` from that account's `Catalog` Durable Object.
 *
 * Resolution precedence for `limit`:
 * 1. D1 `org_quota_rules` row for `org_id`
 * 2. `PAGES_DEFAULT_PAGE_QUOTA` (250 when unset or malformed)
 *
 * D1 is the single source of truth for org quota admission. On D1 error,
 * timeout, missing `env.DB`, or missing/invalid `orgId`, quota reads return
 * `{ ok: false, reason: "unavailable" }` — never a local or default fallback.
 */
import { HttpError, logFailure } from "./auth.ts";
import { withTimeout } from "./catalog-index.ts";
import { migrateSchema, type SchemaD1Database } from "./d1-schema.ts";
import { readReplica, timeQuery } from "./d1-sessions.ts";
import { isolateSetup } from "./isolate-setup.ts";
import { membershipsReady } from "./organization-memberships.ts";
import {
  MAX_ORG_ID_LENGTH,
  MAX_PAGE_QUOTA,
  QUOTA_RULE_LIMIT,
  normalizeOrgId,
  validPageLimit,
} from "./quota-rule-match.ts";
import { NO_TIMING } from "./server-timing.ts";

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;

export type OrgQuotaRuleRow = {
  org_id: string;
  page_limit: number;
  note: string | null;
  updated_at: number;
};

export type OrgQuotaSource = "org" | "default";

export type ResolvedOrgPageQuota =
  | { ok: true; limit: number; source: OrgQuotaSource }
  | { ok: false; reason: "unavailable" };

export type OrgQuotaUsageResult =
  | { ok: true; activeCount: number; trashCount: number }
  | { ok: false; reason: "unavailable" };

export type OrgQuotaSnapshotResult =
  | { ok: true; limit: number; activeCount: number; trashCount: number; source: OrgQuotaSource }
  | { ok: false; reason: "unavailable" };

export type ForwardedOrgQuota =
  | { limit: number; active_count: number; trash_count: number; unavailable?: false }
  | { unavailable: true };

export type ResolveOrgPageQuotaOptions = {
  defaultLimit?: number;
  now?: number;
  timing?: typeof NO_TIMING;
};

export type ReadOrgQuotaOptions = {
  defaultLimit?: number;
  now?: number;
  timing?: typeof NO_TIMING;
};

type OrgQuotaRuleCache = {
  rules: Map<string, number> | null;
  expiresAt: number;
};

export { MAX_ORG_ID_LENGTH, MAX_PAGE_QUOTA, QUOTA_RULE_LIMIT, normalizeOrgId, validPageLimit };

export const DEFAULT_ORG_PAGE_QUOTA = 250;
export const MAX_ORG_NOTE_LENGTH = 500;
export const ORG_QUOTA_SEED_BATCH = 50;

/** Mutable so tests can shorten them. `rulesMs` is how long a valid rule
 * snapshot serves, and `readMs` bounds one D1 read including schema setup.
 * Failed reads are never negative-cached so a transient D1 blip recovers on
 * the next request. */
export const orgQuotaBounds = {
  rulesMs: 5 * 60_000,
  readMs: 2500,
};

export const ORG_QUOTA_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "org_quota_rules_and_accounts",
    statements: Object.freeze([
      // Normative in D1: one explicit page limit per organization ID.
      `CREATE TABLE IF NOT EXISTS org_quota_rules (
        org_id     TEXT PRIMARY KEY,
        page_limit INTEGER NOT NULL CHECK (page_limit >= 0 AND page_limit <= 10000),
        note       TEXT,
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID`,
      // Normative in D1: each principal's latest Catalog counts, fenced by
      // monotonic count_seq (0 for initial SQL pre-seed, >= 1 for live Catalog).
      `CREATE TABLE IF NOT EXISTS org_quota_accounts (
        org_id       TEXT NOT NULL,
        principal    TEXT NOT NULL,
        active_count INTEGER NOT NULL CHECK (active_count >= 0),
        trash_count  INTEGER NOT NULL CHECK (trash_count >= 0),
        count_seq    INTEGER NOT NULL DEFAULT 0,
        updated_at   INTEGER NOT NULL,
        PRIMARY KEY (org_id, principal)
      ) WITHOUT ROWID`,
    ]),
  }),
]);

export function migrateOrgQuota(
  db: PagesD1Database | SchemaD1Database,
  now?: () => string,
): Promise<number> {
  return migrateSchema(db as SchemaD1Database, {
    table: "org_quota_schema",
    migrations: ORG_QUOTA_MIGRATIONS,
    now,
  });
}

function requireOrgId(orgId: unknown): string {
  const normalized = normalizeOrgId(orgId);
  if (!normalized) {
    throw new TypeError("orgId must be a non-empty trimmed string within 256 characters");
  }
  return normalized;
}

function requirePrincipal(principal: unknown): string {
  if (typeof principal !== "string" || !principal || principal.trim() !== principal) {
    throw new TypeError("principal must be a non-empty trimmed string");
  }
  return principal;
}

function requireNonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function requirePageLimit(pageLimit: unknown): number {
  if (!validPageLimit(pageLimit)) {
    throw new TypeError(`pageLimit must be an integer between 0 and ${MAX_PAGE_QUOTA}`);
  }
  return pageLimit as number;
}

function normalizeNote(note: unknown): string | null {
  if (note === undefined || note === null) return null;
  if (typeof note !== "string") throw new TypeError("note must be a string or null");
  const trimmed = note.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_ORG_NOTE_LENGTH) {
    throw new TypeError(`note must be at most ${MAX_ORG_NOTE_LENGTH} characters`);
  }
  return trimmed;
}

/** Extract the caller's primary organization ID from their authenticated identity. */
export function primaryOrgId(
  identity: Pick<PagesIdentity, "organizations"> | null | undefined,
): string | null {
  const org = identity?.organizations?.[0];
  return normalizeOrgId(org?.id);
}

/** Retryable 503 thrown when D1 org quota state cannot be read. */
export function quotaUnavailableError(
  message = "Quota status is temporarily unavailable; retry.",
): HttpError & { retryable: true } {
  return Object.assign(new HttpError(503, message, "quota_unavailable"), {
    retryable: true as const,
  });
}

/** Validate the structured `org_quota` payload forwarded beside `arguments`. */
export function parseForwardedOrgQuota(value: unknown): ForwardedOrgQuota | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.unavailable === true) return { unavailable: true };
  if (
    validPageLimit(record.limit) &&
    typeof record.active_count === "number" &&
    Number.isSafeInteger(record.active_count) &&
    record.active_count >= 0 &&
    typeof record.trash_count === "number" &&
    Number.isSafeInteger(record.trash_count) &&
    record.trash_count >= 0
  ) {
    return {
      limit: record.limit as number,
      active_count: record.active_count,
      trash_count: record.trash_count,
    };
  }
  return null;
}

function defaultOrgPageQuota(env: PagesEnv | null | undefined, override?: number): number {
  if (validPageLimit(override)) return override as number;
  const raw = env?.PAGES_DEFAULT_PAGE_QUOTA;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_ORG_PAGE_QUOTA;
  const text = String(raw).trim();
  const value = /^\d{1,6}$/.test(text) ? Number(text) : NaN;
  return validPageLimit(value) ? value : DEFAULT_ORG_PAGE_QUOTA;
}

const ready = isolateSetup((db: PagesD1Database) => migrateOrgQuota(db));
/** db -> cached rule snapshot. `rules` is null during failure backoff. */
let snapshots: WeakMap<PagesD1Database, OrgQuotaRuleCache> = new WeakMap();
/** db -> monotonic invalidation generation to fence in-flight reads. */
let generations: WeakMap<PagesD1Database, number> = new WeakMap();

const generationOf = (db: PagesD1Database): number => generations.get(db) ?? 0;

/**
 * Count the normative `org_quota_rules` rows in D1.
 */
export async function orgQuotaRuleCount(db: PagesD1Database): Promise<number> {
  await ready(db);
  const row = await db
    .prepare("SELECT count(*) AS count FROM org_quota_rules")
    .first<{ count?: number | string | null }>();
  return Number(row?.count ?? 0);
}

/**
 * Upsert one organization's normative quota rule and invalidate the isolate
 * cache for `db`.
 */
export async function setOrgQuotaRule(
  db: PagesD1Database,
  {
    orgId,
    pageLimit,
    note = null,
    updatedAt = Date.now(),
  }: {
    orgId: string;
    pageLimit: number;
    note?: string | null;
    updatedAt?: number;
  },
): Promise<OrgQuotaRuleRow> {
  const normalizedOrgId = requireOrgId(orgId);
  const normalizedLimit = requirePageLimit(pageLimit);
  const normalizedNote = normalizeNote(note);
  requireNonNegativeInt(updatedAt, "updatedAt");
  await ready(db);
  await db
    .prepare(
      `INSERT INTO org_quota_rules (org_id, page_limit, note, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         page_limit = excluded.page_limit,
         note = excluded.note,
         updated_at = excluded.updated_at`,
    )
    .bind(normalizedOrgId, normalizedLimit, normalizedNote, updatedAt)
    .run();
  invalidateOrgQuotaCache(db);
  return {
    org_id: normalizedOrgId,
    page_limit: normalizedLimit,
    note: normalizedNote,
    updated_at: updatedAt,
  };
}

/**
 * Delete one organization's quota rule and invalidate the isolate cache.
 */
export async function deleteOrgQuotaRule(db: PagesD1Database, orgId: string): Promise<boolean> {
  const normalizedOrgId = requireOrgId(orgId);
  await ready(db);
  const result = await db
    .prepare("DELETE FROM org_quota_rules WHERE org_id = ?")
    .bind(normalizedOrgId)
    .run();
  invalidateOrgQuotaCache(db);
  return Number((result as { meta?: { changes?: number } })?.meta?.changes ?? 0) > 0;
}

/**
 * Read one organization's quota rule directly from the D1 primary, or null.
 */
export async function getOrgQuotaRule(
  db: PagesD1Database,
  orgId: string,
): Promise<OrgQuotaRuleRow | null> {
  const normalizedOrgId = requireOrgId(orgId);
  await ready(db);
  const row = await db
    .prepare("SELECT org_id, page_limit, note, updated_at FROM org_quota_rules WHERE org_id = ?")
    .bind(normalizedOrgId)
    .first<OrgQuotaRuleRow>();
  if (!row) return null;
  return {
    org_id: row.org_id,
    page_limit: Number(row.page_limit),
    note: row.note ?? null,
    updated_at: Number(row.updated_at),
  };
}

/**
 * List normative `org_quota_rules` rows ordered by `org_id`.
 */
export async function listOrgQuotaRules(
  db: PagesD1Database,
  { limit = QUOTA_RULE_LIMIT }: { limit?: number } = {},
): Promise<OrgQuotaRuleRow[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > QUOTA_RULE_LIMIT) {
    throw new TypeError(`limit must be an integer between 1 and ${QUOTA_RULE_LIMIT}`);
  }
  await ready(db);
  const result = await db
    .prepare(
      "SELECT org_id, page_limit, note, updated_at FROM org_quota_rules ORDER BY org_id ASC LIMIT ?",
    )
    .bind(limit)
    .all<OrgQuotaRuleRow>();
  return (result.results ?? []).map((row) => ({
    org_id: row.org_id,
    page_limit: Number(row.page_limit),
    note: row.note ?? null,
    updated_at: Number(row.updated_at),
  }));
}

async function readAllRules(
  db: PagesD1Database,
  timing: typeof NO_TIMING,
): Promise<Map<string, number>> {
  await ready(db);
  const result = await readReplica(db, (from) =>
    timeQuery(timing, () =>
      from
        .prepare(
          "SELECT org_id, page_limit, updated_at FROM org_quota_rules ORDER BY org_id ASC LIMIT ?",
        )
        .bind(QUOTA_RULE_LIMIT + 1)
        .all<{ org_id?: unknown; page_limit?: unknown; updated_at?: unknown }>(),
    ),
  );
  if (result.success === false || !Array.isArray(result.results)) {
    throw new Error("org_quota_rules read returned no results");
  }
  const rows = result.results;
  if (rows.length > QUOTA_RULE_LIMIT) {
    throw new Error(`org_quota_rules holds more than ${QUOTA_RULE_LIMIT} rules`);
  }
  const rules = new Map<string, number>();
  for (const row of rows) {
    const orgId = normalizeOrgId(row.org_id);
    if (!orgId || !validPageLimit(row.page_limit)) {
      logFailure(new Error("org_quota_rules contains an invalid rule"), "org-quota-invalid-rule");
      continue;
    }
    rules.set(orgId, row.page_limit as number);
  }
  return rules;
}

async function snapshotRules(
  db: PagesD1Database,
  now: number,
  timing: typeof NO_TIMING,
): Promise<OrgQuotaRuleCache> {
  const cached = snapshots.get(db);
  if (cached && cached.expiresAt > now) return cached;

  const gen = generationOf(db);
  let rules: Map<string, number> | null = null;
  try {
    rules = await withTimeout(
      readAllRules(db, timing),
      orgQuotaBounds.readMs,
      "Org quota rules read timed out",
    );
  } catch (error) {
    logFailure(error, "org-quota");
    // Do not negative-cache failures: under fail-closed admission, caching
    // `rules: null` turns a transient D1 blip into an isolate-wide outage.
    return { rules: null, expiresAt: now };
  }

  const next: OrgQuotaRuleCache = {
    rules,
    expiresAt: now + orgQuotaBounds.rulesMs,
  };
  // A write invalidating this read may have installed a more restrictive rule.
  if (generationOf(db) !== gen) return { rules: null, expiresAt: now };
  snapshots.set(db, next);
  return next;
}

/**
 * Resolve the effective Page quota limit for `orgId`.
 *
 * Precedence:
 * 1. D1 `org_quota_rules` row for `org_id`
 * 2. `defaultLimit` (if valid integer) or `PAGES_DEFAULT_PAGE_QUOTA` (250)
 *
 * On D1 error, timeout, missing `env.DB`, or invalid `orgId`, returns
 * `{ ok: false, reason: "unavailable" }` — never `250` as a fallback.
 */
export async function resolveOrgPageQuota(
  env: PagesEnv | null | undefined,
  orgId: string | null | undefined,
  {
    defaultLimit: defaultOverride,
    now = Date.now(),
    timing = NO_TIMING,
  }: ResolveOrgPageQuotaOptions = {},
): Promise<ResolvedOrgPageQuota> {
  const normalizedOrgId = normalizeOrgId(orgId);
  const db = env?.DB as PagesD1Database | undefined;
  if (!normalizedOrgId || !env || !db?.prepare) {
    return { ok: false, reason: "unavailable" };
  }
  const current = await snapshotRules(db, now, timing);
  if (!current.rules) return { ok: false, reason: "unavailable" };
  const override = current.rules.get(normalizedOrgId);
  if (override !== undefined) return { ok: true, limit: override, source: "org" };
  return { ok: true, limit: defaultOrgPageQuota(env, defaultOverride), source: "default" };
}

/**
 * Sum `active_count` and `trash_count` across all principals in `orgId`.
 */
export async function readOrgQuotaUsage(
  env: PagesEnv | null | undefined,
  orgId: string | null | undefined,
  { timing = NO_TIMING }: Pick<ReadOrgQuotaOptions, "timing"> = {},
): Promise<OrgQuotaUsageResult> {
  const normalizedOrgId = normalizeOrgId(orgId);
  const db = env?.DB as PagesD1Database | undefined;
  if (!normalizedOrgId || !env || !db?.prepare) {
    return { ok: false, reason: "unavailable" };
  }
  try {
    const result = await withTimeout(
      (async () => {
        await ready(db);
        return readReplica(db, (from) =>
          timeQuery(timing, () =>
            from
              .prepare(
                `SELECT
                   COALESCE(SUM(active_count), 0) AS active_count,
                   COALESCE(SUM(trash_count), 0)  AS trash_count
                 FROM org_quota_accounts
                 WHERE org_id = ?`,
              )
              .bind(normalizedOrgId)
              .all<{ active_count?: unknown; trash_count?: unknown }>(),
          ),
        );
      })(),
      orgQuotaBounds.readMs,
      "Org quota usage read timed out",
    );
    if (result.success === false || !Array.isArray(result.results) || result.results.length === 0) {
      throw new Error("org_quota_accounts usage read returned no results");
    }
    const row = result.results[0];
    const activeCount = row?.active_count;
    const trashCount = row?.trash_count;
    if (
      typeof activeCount !== "number" ||
      !Number.isSafeInteger(activeCount) ||
      activeCount < 0 ||
      typeof trashCount !== "number" ||
      !Number.isSafeInteger(trashCount) ||
      trashCount < 0
    ) {
      throw new Error("org_quota_accounts usage read returned invalid counts");
    }
    return { ok: true, activeCount, trashCount };
  } catch (error) {
    logFailure(error, "org-quota-usage");
    return { ok: false, reason: "unavailable" };
  }
}

/**
 * Read the org's effective limit and aggregated usage in parallel.
 */
export async function readOrgQuotaSnapshot(
  env: PagesEnv | null | undefined,
  orgId: string | null | undefined,
  opts: ReadOrgQuotaOptions = {},
): Promise<OrgQuotaSnapshotResult> {
  const normalizedOrgId = normalizeOrgId(orgId);
  const db = env?.DB as PagesD1Database | undefined;
  if (!normalizedOrgId || !env || !db?.prepare) {
    return { ok: false, reason: "unavailable" };
  }
  // Ensure schema setup runs once before issuing both reads in parallel so
  // readOrgQuotaUsage never waits on isolateSetup's polling timer against
  // resolveOrgPageQuota on the same cold isolate.
  try {
    await withTimeout(ready(db), orgQuotaBounds.readMs, "Org quota schema setup timed out");
  } catch (error) {
    logFailure(error, "org-quota-setup");
    return { ok: false, reason: "unavailable" };
  }
  const [rule, usage] = await Promise.all([
    resolveOrgPageQuota(env, normalizedOrgId, opts),
    readOrgQuotaUsage(env, normalizedOrgId, opts),
  ]);
  if (!rule.ok || !usage.ok) return { ok: false, reason: "unavailable" };
  return {
    ok: true,
    limit: rule.limit,
    activeCount: usage.activeCount,
    trashCount: usage.trashCount,
    source: rule.source,
  };
}

/**
 * Upsert one principal's exact Catalog counts into D1 primary, fenced by
 * monotonic `count_seq` so out-of-order writes never regress a newer count.
 */
export async function upsertOrgQuotaAccount(
  db: PagesD1Database,
  {
    orgId,
    principal,
    activeCount,
    trashCount,
    countSeq,
    updatedAt = Date.now(),
  }: {
    orgId: string;
    principal: string;
    activeCount: number;
    trashCount: number;
    countSeq: number;
    updatedAt?: number;
  },
): Promise<void> {
  const normalizedOrgId = requireOrgId(orgId);
  const normalizedPrincipal = requirePrincipal(principal);
  const active = requireNonNegativeInt(activeCount, "activeCount");
  const trash = requireNonNegativeInt(trashCount, "trashCount");
  const seq = requireNonNegativeInt(countSeq, "countSeq");
  const at = requireNonNegativeInt(updatedAt, "updatedAt");
  await ready(db);
  await db
    .prepare(
      `INSERT INTO org_quota_accounts
         (org_id, principal, active_count, trash_count, count_seq, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, principal) DO UPDATE SET
         active_count = excluded.active_count,
         trash_count  = excluded.trash_count,
         count_seq    = excluded.count_seq,
         updated_at   = excluded.updated_at
       WHERE excluded.count_seq >= org_quota_accounts.count_seq`,
    )
    .bind(normalizedOrgId, normalizedPrincipal, active, trash, seq, at)
    .run();
}

/**
 * Look up a principal's primary organization ID in `pages_organization_memberships`.
 * Returns null if missing or unreadable.
 */
export async function lookupMemberOrgId(
  env: PagesEnv | null | undefined,
  principal: string | null | undefined,
): Promise<string | null> {
  const db = env?.DB as PagesD1Database | undefined;
  if (!db?.prepare || typeof principal !== "string" || !principal) return null;
  try {
    return await withTimeout(
      (async () => {
        await membershipsReady(db);
        const row = await db
          .prepare("SELECT organizations FROM pages_organization_memberships WHERE principal = ?")
          .bind(principal)
          .first<{ organizations?: unknown }>();
        if (!row || typeof row.organizations !== "string") return null;
        const parsed: unknown = JSON.parse(row.organizations);
        if (!Array.isArray(parsed) || parsed.length === 0) return null;
        return normalizeOrgId((parsed[0] as { id?: unknown } | null)?.id);
      })(),
      orgQuotaBounds.readMs,
      "Member organization lookup timed out",
    );
  } catch (error) {
    logFailure(error, "org-quota-member-org");
    return null;
  }
}

/**
 * Bounded idempotent scheduled seed pass (`orgQuotaSeed`): finds up to `limit`
 * `(org_id, principal)` pairs in `pages_organization_memberships` (including
 * revoked members) that have no row in `org_quota_accounts` or have
 * `count_seq = 0`, reads each principal's live `Catalog` counts via
 * `/internal/counts`, and upserts them into `org_quota_accounts`.
 */
export async function runOrgQuotaSeed(
  env: PagesEnv,
  { limit = ORG_QUOTA_SEED_BATCH }: { limit?: number } = {},
): Promise<{ checked: number; seeded: number; failed: number }> {
  const db = env?.DB as PagesD1Database | undefined;
  const catalogs = env?.CATALOGS as
    | { getByName: (name: string) => { fetch: (input: Request) => Promise<Response> } }
    | undefined;
  if (!db?.prepare || !catalogs?.getByName) return { checked: 0, seeded: 0, failed: 0 };
  await Promise.all([ready(db), membershipsReady(db)]);
  const result = await db
    .prepare(
      `SELECT
         json_extract(m.organizations, '$[0].id') AS org_id,
         m.principal AS principal
       FROM pages_organization_memberships m
       LEFT JOIN org_quota_accounts a
         ON a.org_id = json_extract(m.organizations, '$[0].id')
        AND a.principal = m.principal
       WHERE json_extract(m.organizations, '$[0].id') IS NOT NULL
         AND length(json_extract(m.organizations, '$[0].id')) > 0
         AND length(json_extract(m.organizations, '$[0].id')) <= 256
         AND trim(json_extract(m.organizations, '$[0].id')) = json_extract(m.organizations, '$[0].id')
         AND instr(json_extract(m.organizations, '$[0].id'), char(0)) = 0
         AND instr(json_extract(m.organizations, '$[0].id'), char(10)) = 0
         AND instr(json_extract(m.organizations, '$[0].id'), char(13)) = 0
         AND (a.principal IS NULL OR a.count_seq = 0)
       ORDER BY m.principal ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all<{ org_id?: unknown; principal?: unknown }>();
  const rows = result.results ?? [];
  if (!rows.length) return { checked: 0, seeded: 0, failed: 0 };

  let seeded = 0;
  let failed = 0;
  for (const row of rows) {
    const orgId = normalizeOrgId(row.org_id);
    const principal = typeof row.principal === "string" && row.principal ? row.principal : null;
    if (!orgId || !principal) continue;
    try {
      const response = await catalogs
        .getByName(principal)
        .fetch(new Request("https://pages.internal/internal/counts"));
      if (!response.ok) {
        await response.body?.cancel?.();
        failed += 1;
        continue;
      }
      const counts = (await response.json()) as {
        active_count?: unknown;
        trash_count?: unknown;
        count_seq?: unknown;
      };
      if (
        typeof counts.active_count !== "number" ||
        typeof counts.trash_count !== "number" ||
        typeof counts.count_seq !== "number" ||
        !Number.isSafeInteger(counts.count_seq) ||
        counts.count_seq < 1
      ) {
        failed += 1;
        logFailure(new Error("Catalog /internal/counts returned invalid counts"), "org-quota-seed");
        continue;
      }
      await upsertOrgQuotaAccount(db, {
        orgId,
        principal,
        activeCount: counts.active_count,
        trashCount: counts.trash_count,
        countSeq: counts.count_seq,
      });
      seeded += 1;
    } catch (error) {
      failed += 1;
      logFailure(error, "org-quota-seed");
    }
  }
  return { checked: rows.length, seeded, failed };
}

/**
 * Drop the isolate's cached org rule snapshot so the next resolution reads
 * fresh D1 rows.
 */
export function invalidateOrgQuotaCache(db: PagesD1Database | null | undefined): void {
  if (!db) return;
  generations.set(db, generationOf(db) + 1);
  snapshots.delete(db);
}

/**
 * Drop cached org rule snapshots; tests call this between cases.
 */
export function resetOrgQuotaCache(db?: PagesD1Database): void {
  if (db) {
    invalidateOrgQuotaCache(db);
    return;
  }
  snapshots = new WeakMap();
  generations = new WeakMap();
}
