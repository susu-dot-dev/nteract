import assert from "node:assert/strict";
import { test } from "node:test";
import { SqliteObjectStorage } from "../test/sqlite-object.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { OrgCatalog, orgQuotaAccountKey, syncOrgCatalogQuotaToD1 } from "./org-catalog-host.ts";
import { migrateObjectSchema } from "./object-sql-schema.ts";
import {
  ORG_CATALOG_MAX_COMPLETED_OPERATIONS,
  ORG_CATALOG_MIGRATIONS,
  ORG_CATALOG_OPERATION_TTL_MS,
  ORG_CATALOG_SCHEMA_TABLE,
  applyContentActivity,
  applyTitleProjection,
  ensureOrgCatalogSchema,
  lookupCreationCheck,
  lookupLocation,
  pruneCompletedOperations,
  readQuotaState,
  writeOperation,
} from "./org-catalog-sql.ts";
import { orgProjectsEnabled } from "./org-projects-gate.ts";
import { migrateOrgQuota, readOrgQuotaUsage, upsertOrgQuotaAccount } from "./org-quota.ts";

const ORG_ID = "019c0000-0000-7000-8000-00000000f001";
const PROJECT_1 = "prj_00000000-0000-4000-8000-000000000001";
const PROJECT_2 = "prj_00000000-0000-4000-8000-000000000002";
const DOC_1 = "00000000-0000-4000-8000-00000000d001";
const DOC_2 = "00000000-0000-4000-8000-00000000d002";
const PAGE_1 = "00000000-0000-4000-8000-00000000p001".replace("p", "a");
const PAGE_2 = "00000000-0000-4000-8000-00000000b002";
const PAGE_3 = "00000000-0000-4000-8000-00000000c003";
const ALICE = "user:authsu:019c0000-0000-7000-8000-000000000001";
const AGENT_1 = "authsu:019c0000-0000-7000-8000-00000000a001";
const T0 = "2026-05-01T10:00:00.000Z";
const T1 = "2026-05-01T11:00:00.000Z";
const T2 = "2026-05-01T12:00:00.000Z";
const NOW_MS = Date.parse("2026-05-01T12:05:00.000Z");

const EMPTY_ACL = JSON.stringify({
  revision: 0,
  members: {},
  invites: {},
  organizationAccess: {
    namespace: "user:authsu",
    id: ORG_ID,
    role: "editor",
  },
  peopleDefaultRole: "editor",
});

function createStorage(t) {
  const storage = new SqliteObjectStorage();
  t.after(() => storage.close());
  ensureOrgCatalogSchema(storage, () => T0);
  return storage;
}

function createOrgCatalog(t, { orgId = ORG_ID, env = {}, now = () => NOW_MS } = {}) {
  const storage = new SqliteObjectStorage();
  t.after(() => storage.close());
  const pending = [];
  const ctx = {
    id: { name: orgId },
    storage,
    blockConcurrencyWhile: (fn) => fn(),
    waitUntil: (p) => {
      pending.push(p);
    },
  };
  const catalog = new OrgCatalog(ctx, env, { now });
  return {
    catalog,
    storage,
    async flush() {
      await Promise.all(pending.splice(0));
    },
  };
}

function insertProject(
  storage,
  {
    projectId = PROJECT_1,
    documentId = DOC_1,
    title = "Alpha",
    owner = ALICE,
    agentId = null,
    orgNamespace = "user:authsu",
    aclJson = EMPTY_ACL,
    state = "active",
    createdAt = T0,
    updatedAt = T0,
    contentUpdatedAt = null,
    deletedAt = null,
  } = {},
) {
  storage.sql.exec(
    `INSERT INTO projects
       (project_id, document_id, title, description, owner, agent_id, org_namespace,
        acl_json, state, created_at, updated_at, content_updated_at, deleted_at)
     VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    projectId,
    documentId,
    title,
    owner,
    agentId,
    orgNamespace,
    aclJson,
    state,
    createdAt,
    updatedAt,
    contentUpdatedAt,
    deletedAt,
  );
}

function insertPage(
  storage,
  {
    pageId = PAGE_1,
    projectId = PROJECT_1,
    parentId = null,
    position = "a0",
    title = "Intro",
    owner = ALICE,
    agentId = null,
    state = "active",
    createdAt = T0,
    updatedAt = T0,
    contentUpdatedAt = null,
    trashedAt = null,
  } = {},
) {
  storage.sql.exec(
    `INSERT INTO pages
       (page_id, project_id, parent_id, position, title, owner, agent_id,
        state, created_at, updated_at, content_updated_at, trashed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    pageId,
    projectId,
    parentId,
    position,
    title,
    owner,
    agentId,
    state,
    createdAt,
    updatedAt,
    contentUpdatedAt,
    trashedAt,
  );
}

async function internalCall(catalog, path, body, headers = {}) {
  const response = await catalog.fetch(
    new Request(`https://pages.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

test("PAGES_ORG_PROJECTS feature gate defaults to off and accepts truthy flags, v1, and org-ID allowlists", () => {
  assert.equal(orgProjectsEnabled(undefined), false);
  assert.equal(orgProjectsEnabled({}), false);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "" }), false);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "false" }), false);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "0" }), false);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "off" }), false);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "no" }), false);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "true" }), true);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: " 1 " }), true);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "ON" }), true);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "Yes" }), true);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: "v1" }), true);
  assert.equal(orgProjectsEnabled({ PAGES_ORG_PROJECTS: " V1 " }, ORG_ID), true);

  // Comma-separated org-ID allowlist (trimmed & validated via normalizeOrgId)
  const allow = { PAGES_ORG_PROJECTS: ` ${ORG_ID} , org-beta ` };
  assert.equal(orgProjectsEnabled(allow), false);
  assert.equal(orgProjectsEnabled(allow, ORG_ID), true);
  assert.equal(orgProjectsEnabled(allow, "org-beta"), true);
  assert.equal(orgProjectsEnabled(allow, "org-gamma"), false);
});

test("OrgCatalog SQLite schema enforces foreign keys, tree integrity, mutual exclusivity, symmetric timestamps, and operation states", (t) => {
  const storage = createStorage(t);
  // Idempotent migration
  assert.equal(
    ensureOrgCatalogSchema(storage, () => T1),
    ORG_CATALOG_MIGRATIONS.length,
  );
  const schemaRows = storage.sql
    .exec(`SELECT version, name FROM ${ORG_CATALOG_SCHEMA_TABLE} ORDER BY version`)
    .toArray();
  assert.deepEqual(schemaRows, [
    { version: 1, name: "org_catalog_foundation" },
    { version: 2, name: "org_catalog_project_deletion_and_secrets" },
    { version: 3, name: "org_catalog_trash_parent" },
  ]);

  // PRAGMA foreign_keys = ON
  const fk = storage.sql.exec("PRAGMA foreign_keys").one();
  assert.equal(fk.foreign_keys, 1);

  // `pages` has no `restore_project_id` column
  const pageCols = storage.sql
    .exec("PRAGMA table_info(pages)")
    .toArray()
    .map((c) => c.name);
  assert.equal(pageCols.includes("restore_project_id"), false);
  assert.equal(pageCols.includes("project_id"), true);
  assert.equal(pageCols.includes("owner"), true);
  assert.equal(pageCols.includes("agent_id"), true);

  // `projects` has independent `revision`, `acl_json` (single source of truth
  // for ACL revision and visibility), non-null `org_namespace`, and `content_updated_at`.
  const projectCols = storage.sql
    .exec("PRAGMA table_info(projects)")
    .toArray()
    .map((c) => c.name);
  assert.equal(projectCols.includes("revision"), true);
  assert.equal(projectCols.includes("acl_json"), true);
  assert.equal(projectCols.includes("content_updated_at"), true);
  assert.equal(projectCols.includes("org_namespace"), true);
  assert.equal(projectCols.includes("visibility"), false);
  assert.equal(projectCols.includes("acl_revision"), false);

  // `org_namespace` is NOT NULL and non-empty; `acl_json` must be a valid JSON object
  assert.throws(() => insertProject(storage, { orgNamespace: null }), /NOT NULL/);
  assert.throws(() => insertProject(storage, { orgNamespace: "" }), /CHECK/);
  assert.throws(() => insertProject(storage, { aclJson: "{not-json" }), /CHECK/);
  assert.throws(() => insertProject(storage, { aclJson: "[]" }), /CHECK/);

  // Symmetric deleted_at check on projects
  assert.throws(
    () => insertProject(storage, { state: "deleted", deletedAt: null }),
    /CHECK/,
    "deleted project requires deleted_at",
  );
  assert.throws(
    () => insertProject(storage, { state: "active", deletedAt: T0 }),
    /CHECK/,
    "active project forbids deleted_at",
  );

  insertProject(storage, { projectId: PROJECT_1, documentId: DOC_1 });
  insertProject(storage, { projectId: PROJECT_2, documentId: DOC_2 });

  // Foreign key: pages.project_id must reference an existing project
  assert.throws(
    () => insertPage(storage, { pageId: PAGE_1, projectId: "prj_missing" }),
    /FOREIGN KEY/,
  );

  // Symmetric trashed_at check on pages
  assert.throws(
    () => insertPage(storage, { pageId: PAGE_1, state: "trashed", trashedAt: null }),
    /CHECK/,
    "trashed page requires trashed_at",
  );
  assert.throws(
    () => insertPage(storage, { pageId: PAGE_1, state: "active", trashedAt: T0 }),
    /CHECK/,
    "active page forbids trashed_at",
  );
  // Dedicated (project_id, parent_id) index supports FK child checks across all states
  const pageIndexes = storage.sql
    .exec("PRAGMA index_list(pages)")
    .toArray()
    .map((row) => row.name);
  assert.equal(pageIndexes.includes("idx_pages_project_parent"), true);

  // Mutual exclusivity: pages.page_id cannot collide with projects.document_id
  assert.throws(
    () => insertPage(storage, { pageId: DOC_1, projectId: PROJECT_1 }),
    /collides with projects\.document_id/,
  );

  insertPage(storage, { pageId: PAGE_1, projectId: PROJECT_1 });
  // Mutual exclusivity in reverse: projects.document_id cannot collide with pages.page_id
  assert.throws(
    () =>
      insertProject(storage, {
        projectId: "prj_00000000-0000-4000-8000-000000000003",
        documentId: PAGE_1,
      }),
    /collides with pages\.page_id/,
  );

  // Self-parenting rejected
  assert.throws(
    () => storage.sql.exec("UPDATE pages SET parent_id = page_id WHERE page_id = ?", PAGE_1),
    /CHECK/,
  );

  // Cross-project parenting rejected by composite FK (project_id, parent_id)
  assert.throws(
    () => insertPage(storage, { pageId: PAGE_2, projectId: PROJECT_2, parentId: PAGE_1 }),
    /FOREIGN KEY/,
  );

  // Same-project parenting succeeds, and parent cannot be deleted before child
  insertPage(storage, { pageId: PAGE_2, projectId: PROJECT_1, parentId: PAGE_1 });
  assert.throws(
    () => storage.sql.exec("DELETE FROM pages WHERE page_id = ?", PAGE_1),
    /active or pending children/,
  );

  // Non-empty project cannot be marked deleted
  assert.throws(
    () =>
      storage.sql.exec(
        "UPDATE projects SET state = 'deleted', deleted_at = ? WHERE project_id = ?",
        T1,
        PROJECT_1,
      ),
    /non-empty project/,
  );

  // Operations table aligned to operation-intent.ts states and completed => result_json NOT NULL
  storage.sql.exec(
    `INSERT INTO operations (op_key, op_type, fingerprint, state, result_json, created_at, updated_at)
     VALUES ('op1', 'create_page', 'fp1', 'reserved', NULL, ?, ?)`,
    T0,
    T0,
  );
  storage.sql.exec(
    "UPDATE operations SET state = 'forwarded', updated_at = ? WHERE op_key = 'op1'",
    T1,
  );
  assert.throws(
    () =>
      storage.sql.exec(
        "UPDATE operations SET state = 'completed', result_json = NULL WHERE op_key = 'op1'",
      ),
    /CHECK/,
  );
  assert.throws(
    () =>
      storage.sql.exec(
        "UPDATE operations SET state = 'superseded', result_json = NULL WHERE op_key = 'op1'",
      ),
    /CHECK/,
  );
  storage.sql.exec(
    `UPDATE operations SET state = 'completed', result_json = '{"ok":true}', updated_at = ? WHERE op_key = 'op1'`,
    T2,
  );
  assert.throws(
    () =>
      storage.sql.exec(
        `INSERT INTO operations (op_key, op_type, fingerprint, state, result_json, created_at, updated_at)
         VALUES ('op2', 'create_page', 'fp2', 'pending', NULL, ?, ?)`,
        T0,
        T0,
      ),
    /CHECK/,
  );
});

test("upgrading an existing OrgCatalog preserves its tree, quota, operations and triggers", (t) => {
  const storage = new SqliteObjectStorage();
  t.after(() => storage.close());
  storage.sql.exec("PRAGMA foreign_keys = ON");
  migrateObjectSchema(storage, {
    table: ORG_CATALOG_SCHEMA_TABLE,
    migrations: ORG_CATALOG_MIGRATIONS.slice(0, 2),
    now: () => T0,
  });
  insertProject(storage);
  insertPage(storage, { pageId: PAGE_1 });
  insertPage(storage, { pageId: PAGE_2, parentId: PAGE_1 });
  insertPage(storage, { pageId: PAGE_3, state: "trashed", trashedAt: T1 });
  storage.sql.exec(
    "UPDATE pages SET trash_receipt_json = ? WHERE page_id = ?",
    '{"old":true}',
    PAGE_3,
  );
  writeOperation(storage, {
    op_key: "existing",
    op_type: "test",
    fingerprint: "fp",
    state: "completed",
    result_json: '{"ok":true}',
    created_at: T0,
    updated_at: T1,
  });
  const pages = storage.rows("SELECT * FROM pages ORDER BY page_id");
  const quota = readQuotaState(storage);
  const migration = ORG_CATALOG_MIGRATIONS[2];
  assert.throws(
    () =>
      migrateObjectSchema(storage, {
        table: ORG_CATALOG_SCHEMA_TABLE,
        migrations: [
          { ...migration, statements: [...migration.statements, "SELECT * FROM missing_table"] },
        ],
        now: () => T1,
      }),
    /missing_table/,
  );
  assert.deepEqual(storage.rows("SELECT * FROM pages ORDER BY page_id"), pages);
  assert.deepEqual(readQuotaState(storage), quota);
  ensureOrgCatalogSchema(storage, () => T2);
  assert.deepEqual(storage.rows("SELECT * FROM pages ORDER BY page_id"), pages);
  assert.deepEqual(readQuotaState(storage), quota);
  assert.deepEqual(storage.rows("PRAGMA foreign_key_check"), []);
  assert.equal(
    storage.rows("SELECT result_json FROM operations WHERE op_key = 'existing'")[0].result_json,
    '{"ok":true}',
  );
  assert.throws(
    () => storage.sql.exec("DELETE FROM pages WHERE page_id = ?", PAGE_1),
    /active or pending children/,
  );
  storage.sql.exec(
    "UPDATE pages SET state = 'trashed', trashed_at = ? WHERE page_id = ?",
    T1,
    PAGE_2,
  );
  storage.sql.exec("DELETE FROM pages WHERE page_id = ?", PAGE_1);
  assert.equal(
    storage.rows("SELECT parent_id FROM pages WHERE page_id = ?", PAGE_2)[0].parent_id,
    null,
  );
  assert.deepEqual(readQuotaState(storage), {
    active_count: 1,
    trash_count: 2,
    count_seq: quota.count_seq + 2,
  });
});

test("OrgCatalog SQLite triggers maintain quota_state across every project/page lifecycle and sync to D1 org_quota_accounts", async (t) => {
  const db = sqliteD1(t, "org-catalog-quota-").open();
  await migrateOrgQuota(db);
  const { catalog, storage } = createOrgCatalog(t, { env: { DB: db } });
  await catalog.ready;

  // Initial seed: count_seq = 0 -> D1 sync refuses (guards count_seq >= 1)
  assert.deepEqual(readQuotaState(storage), { active_count: 0, trash_count: 0, count_seq: 0 });
  const emptySync = await internalCall(catalog, "/internal/quota-sync", {});
  assert.equal(emptySync.status, 200);
  assert.equal(emptySync.body.synced, false);
  assert.deepEqual(db.rows("SELECT * FROM org_quota_accounts"), []);

  // Pending project reserves 1 active slot; activation keeps count unchanged
  insertProject(storage, { projectId: PROJECT_1, documentId: DOC_1, state: "pending" });
  assert.deepEqual(readQuotaState(storage), { active_count: 1, trash_count: 0, count_seq: 1 });
  storage.sql.exec("UPDATE projects SET state = 'active' WHERE project_id = ?", PROJECT_1);
  assert.deepEqual(readQuotaState(storage), { active_count: 1, trash_count: 0, count_seq: 1 });

  // Pending page reserves 1 active slot; activation keeps count; trashing moves active -> trash
  insertPage(storage, { pageId: PAGE_1, projectId: PROJECT_1, state: "pending" });
  assert.deepEqual(readQuotaState(storage), { active_count: 2, trash_count: 0, count_seq: 2 });
  storage.sql.exec("UPDATE pages SET state = 'active' WHERE page_id = ?", PAGE_1);
  assert.deepEqual(readQuotaState(storage), { active_count: 2, trash_count: 0, count_seq: 2 });

  insertPage(storage, { pageId: PAGE_2, projectId: PROJECT_1, state: "active" });
  assert.deepEqual(readQuotaState(storage), { active_count: 3, trash_count: 0, count_seq: 3 });

  storage.sql.exec(
    "UPDATE pages SET state = 'trashed', trashed_at = ? WHERE page_id = ?",
    T1,
    PAGE_1,
  );
  assert.deepEqual(readQuotaState(storage), { active_count: 2, trash_count: 1, count_seq: 4 });

  // Sync to D1: must reject mismatched DO org ID
  assert.equal(
    await syncOrgCatalogQuotaToD1(
      { DB: db },
      { doOrgId: "other-org", orgId: ORG_ID, counts: readQuotaState(storage), now: NOW_MS },
    ),
    false,
  );
  // Sync with matching DO org ID via /internal/quota-sync
  const synced = await internalCall(catalog, "/internal/quota-sync", {});
  assert.equal(synced.status, 200);
  assert.equal(synced.body.synced, true);
  assert.deepEqual(
    db.rows(
      "SELECT org_id, principal, active_count, trash_count, count_seq FROM org_quota_accounts",
    ),
    [
      {
        org_id: ORG_ID,
        principal: orgQuotaAccountKey(ORG_ID),
        active_count: 2,
        trash_count: 1,
        count_seq: 4,
      },
    ],
  );
  assert.equal(orgQuotaAccountKey("org/with spaces"), "org:org%2Fwith%20spaces");

  // Org quota usage rolls up personal + org: rows together
  await upsertOrgQuotaAccount(db, {
    orgId: ORG_ID,
    principal: ALICE,
    activeCount: 5,
    trashCount: 2,
    countSeq: 1,
    updatedAt: NOW_MS,
  });
  const usage = await readOrgQuotaUsage({ DB: db }, ORG_ID);
  assert.deepEqual(usage, { ok: true, activeCount: 7, trashCount: 3 });

  // Restore -> trash -> purge -> project delete brings counts cleanly back to 0
  storage.sql.exec(
    "UPDATE pages SET state = 'active', trashed_at = NULL WHERE page_id = ?",
    PAGE_1,
  );
  assert.deepEqual(readQuotaState(storage), { active_count: 3, trash_count: 0, count_seq: 5 });
  storage.sql.exec("DELETE FROM pages WHERE page_id = ?", PAGE_1);
  storage.sql.exec("DELETE FROM pages WHERE page_id = ?", PAGE_2);
  assert.deepEqual(readQuotaState(storage), { active_count: 1, trash_count: 0, count_seq: 7 });
  // Schema v2 enforces symmetric deletion_id when state = 'deleting' (no deletion_json column)
  const projectCols = storage.sql
    .exec("PRAGMA table_info(projects)")
    .toArray()
    .map((c) => c.name);
  assert.equal(projectCols.includes("deletion_id"), true);
  assert.equal(projectCols.includes("deletion_json"), false);
  assert.throws(
    () =>
      storage.sql.exec("UPDATE projects SET state = 'deleting' WHERE project_id = ?", PROJECT_1),
    /deletion state/,
  );
  assert.throws(
    () =>
      storage.sql.exec(
        "UPDATE projects SET deletion_id = 'del-stray' WHERE project_id = ?",
        PROJECT_1,
      ),
    /deletion state/,
  );
  storage.sql.exec(
    "UPDATE projects SET state = 'deleting', deletion_id = 'del-1' WHERE project_id = ?",
    PROJECT_1,
  );
  assert.deepEqual(readQuotaState(storage), { active_count: 1, trash_count: 0, count_seq: 7 });
  // Exact deletion_id match required in lookupLocation
  assert.deepEqual(lookupLocation(storage, DOC_1, { spaceDeletionId: "del-wrong" }), {
    found: false,
  });
  const exactDeleting = lookupLocation(storage, DOC_1, { spaceDeletionId: "del-1" });
  assert.equal(exactDeleting.found, true);
  assert.equal(exactDeleting.state, "deleting");
  storage.sql.exec(
    "UPDATE projects SET state = 'deleted', deleted_at = ?, deletion_id = NULL WHERE project_id = ?",
    T2,
    PROJECT_1,
  );
  assert.deepEqual(readQuotaState(storage), { active_count: 0, trash_count: 0, count_seq: 8 });
});

test("operations table prunes completed/superseded rows by both 24h TTL and 4,096 cap while preserving reserved/forwarded", (t) => {
  const storage = new SqliteObjectStorage();
  t.after(() => storage.close());
  ensureOrgCatalogSchema(storage, () => T0);

  assert.equal(ORG_CATALOG_OPERATION_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(ORG_CATALOG_MAX_COMPLETED_OPERATIONS, 4096);

  // Insert one reserved and one forwarded row with very old timestamps.
  writeOperation(storage, {
    op_key: "op-reserved-old",
    op_type: "create_space",
    fingerprint: "fp-r",
    state: "reserved",
    result_json: "{}",
    created_at: "2020-01-01T00:00:00.000Z",
    updated_at: "2020-01-01T00:00:00.000Z",
  });
  writeOperation(storage, {
    op_key: "op-forwarded-old",
    op_type: "delete_project",
    fingerprint: "fp-f",
    state: "forwarded",
    result_json: "{}",
    created_at: "2020-01-01T00:00:01.000Z",
    updated_at: "2020-01-01T00:00:01.000Z",
  });

  // 1) 24h TTL bound: completed/superseded rows strictly older than 24h are deleted
  // even when total count is far below 4,096.
  const baseMs = Date.parse(T0);
  const expiredStamp = new Date(baseMs - ORG_CATALOG_OPERATION_TTL_MS - 60_000).toISOString();
  const freshStamp = new Date(baseMs - 1_000).toISOString();
  writeOperation(storage, {
    op_key: "op-expired-completed",
    op_type: "update_space",
    fingerprint: "fp-exp-c",
    state: "completed",
    result_json: "{}",
    created_at: expiredStamp,
    updated_at: expiredStamp,
  });
  writeOperation(storage, {
    op_key: "op-expired-superseded",
    op_type: "update_space",
    fingerprint: "fp-exp-s",
    state: "superseded",
    result_json: "{}",
    created_at: expiredStamp,
    updated_at: expiredStamp,
  });
  // Writing a fresh completed row triggers pruneCompletedOperations using its updated_at.
  writeOperation(storage, {
    op_key: "op-fresh-completed",
    op_type: "update_space",
    fingerprint: "fp-fresh",
    state: "completed",
    result_json: "{}",
    created_at: freshStamp,
    updated_at: freshStamp,
  });
  const afterTtl = storage.sql
    .exec(
      "SELECT op_key FROM operations WHERE state IN ('completed', 'superseded') ORDER BY op_key ASC",
    )
    .toArray()
    .map((r) => r.op_key);
  assert.deepEqual(afterTtl, ["op-fresh-completed"]);

  // 2) Hard 4,096-row cap: insert 4,105 fresh rows (all within 24h via direct SQL + single prune)
  storage.sql.exec("DELETE FROM operations WHERE state IN ('completed', 'superseded')");
  const capCount = ORG_CATALOG_MAX_COMPLETED_OPERATIONS + 9;
  storage.transactionSync(() => {
    for (let i = 0; i < capCount; i++) {
      const stamp = new Date(baseMs + i * 1000).toISOString();
      storage.sql.exec(
        `INSERT INTO operations
           (op_key, op_type, fingerprint, state, result_json, created_at, updated_at)
         VALUES (?, 'update_space', ?, ?, '{}', ?, ?)`,
        `op-done-${String(i).padStart(4, "0")}`,
        `fp-${i}`,
        i % 5 === 0 ? "superseded" : "completed",
        stamp,
        stamp,
      );
    }
  });
  pruneCompletedOperations(storage, { nowMs: baseMs + capCount * 1000 });

  const finished = storage.sql
    .exec(
      "SELECT op_key FROM operations WHERE state IN ('completed', 'superseded') ORDER BY updated_at ASC",
    )
    .toArray();
  assert.equal(finished.length, ORG_CATALOG_MAX_COMPLETED_OPERATIONS);
  assert.equal(finished[0].op_key, "op-done-0009");
  assert.equal(
    finished[finished.length - 1].op_key,
    `op-done-${String(capCount - 1).padStart(4, "0")}`,
  );

  const inflight = storage.sql
    .exec(
      "SELECT op_key FROM operations WHERE state IN ('reserved', 'forwarded') ORDER BY op_key ASC",
    )
    .toArray()
    .map((r) => r.op_key);
  assert.deepEqual(inflight, ["op-forwarded-old", "op-reserved-old"]);
});

test("OrgCatalog /internal/creation-check and /internal/location enforce host-only, org match, pending pins, and trashed resolution", async (t) => {
  const { catalog, storage } = createOrgCatalog(t);
  await catalog.ready;

  // Reject external authorization / cookie headers and org_id mismatch
  const withAuth = await internalCall(
    catalog,
    "/internal/creation-check",
    { page_id: PAGE_1 },
    { authorization: "Bearer secret" },
  );
  assert.equal(withAuth.status, 403);
  const mismatch = await internalCall(catalog, "/internal/creation-check", {
    org_id: "different-org",
    page_id: PAGE_1,
  });
  assert.equal(mismatch.status, 403);

  // Pending project content doc and pending page pin owner + agent_id
  insertProject(storage, {
    projectId: PROJECT_1,
    documentId: DOC_1,
    owner: ALICE,
    agentId: AGENT_1,
    state: "pending",
  });
  const docCheck = await internalCall(catalog, "/internal/creation-check", {
    org_id: ORG_ID,
    page_id: DOC_1,
  });
  assert.equal(docCheck.status, 200);
  assert.deepEqual(docCheck.body, {
    org_id: ORG_ID,
    page_id: DOC_1,
    project_id: PROJECT_1,
    owner: ALICE,
    agent_id: AGENT_1,
    kind: "project_content",
  });

  // Activate project -> creation-check returns 404, location returns live ACL snapshot
  storage.sql.exec("UPDATE projects SET state = 'active' WHERE project_id = ?", PROJECT_1);
  assert.equal(
    (await internalCall(catalog, "/internal/creation-check", { page_id: DOC_1 })).status,
    404,
  );
  const docLoc = await internalCall(catalog, "/internal/location", { page_id: DOC_1 });
  assert.equal(docLoc.status, 200);
  assert.equal(docLoc.body.project_id, PROJECT_1);
  assert.equal(docLoc.body.kind, "project_content");
  assert.equal(docLoc.body.project.org_id, ORG_ID);
  assert.equal(docLoc.body.project.acl.organizationAccess.id, ORG_ID);

  // Pending page -> creation-check succeeds; location returns null until active
  insertPage(storage, {
    pageId: PAGE_1,
    projectId: PROJECT_1,
    owner: ALICE,
    agentId: AGENT_1,
    state: "pending",
  });
  assert.deepEqual(lookupCreationCheck(storage, PAGE_1), {
    page_id: PAGE_1,
    project_id: PROJECT_1,
    owner: ALICE,
    agent_id: AGENT_1,
    kind: "page",
  });
  assert.deepEqual(lookupLocation(storage, PAGE_1), { found: false });

  // Trashed page -> excluded by default, included when include_trashed: true
  storage.sql.exec(
    "UPDATE pages SET state = 'trashed', trashed_at = ? WHERE page_id = ?",
    T1,
    PAGE_1,
  );
  const excluded = await internalCall(catalog, "/internal/location", { page_id: PAGE_1 });
  assert.equal(excluded.body.project_id, null);
  const included = await internalCall(catalog, "/internal/location", {
    page_id: PAGE_1,
    include_trashed: true,
  });
  assert.equal(included.body.project_id, PROJECT_1);
  assert.equal(included.body.state, "trashed");
  assert.equal(included.body.project.org_id, ORG_ID);

  // Private project is derived solely from acl_json.organizationAccess === null
  const PRIVATE_ACL = JSON.stringify({
    revision: 0,
    members: {},
    invites: {},
    organizationAccess: null,
  });
  insertProject(storage, {
    projectId: PROJECT_2,
    documentId: DOC_2,
    aclJson: PRIVATE_ACL,
    state: "active",
  });
  insertPage(storage, { pageId: PAGE_2, projectId: PROJECT_2, state: "active" });
  const privLoc = await internalCall(catalog, "/internal/location", { page_id: PAGE_2 });
  assert.equal(privLoc.status, 200);
  assert.equal(privLoc.body.project.visibility, "private");
  assert.equal(privLoc.body.project.acl.organizationAccess, null);
  assert.equal(privLoc.body.project.org_namespace, "user:authsu");

  // Namespace mismatch in acl_json fails closed (HTTP 500; errorResponse hides uncoded 5xx internals)
  const BAD_NS_ACL = JSON.stringify({
    revision: 1,
    members: {},
    invites: {},
    organizationAccess: { namespace: "user:other-provider", id: ORG_ID, role: "editor" },
  });
  storage.sql.exec("UPDATE projects SET acl_json = ? WHERE project_id = ?", BAD_NS_ACL, PROJECT_2);
  const badNsLoc = await internalCall(catalog, "/internal/location", { page_id: PAGE_2 });
  assert.equal(badNsLoc.status, 500);

  // Org ID mismatch in acl_json fails closed (HTTP 500)
  const BAD_ORG_ACL = JSON.stringify({
    revision: 1,
    members: {},
    invites: {},
    organizationAccess: { namespace: "user:authsu", id: "different-org", role: "editor" },
  });
  storage.sql.exec("UPDATE projects SET acl_json = ? WHERE project_id = ?", BAD_ORG_ACL, PROJECT_2);
  const badOrgLoc = await internalCall(catalog, "/internal/location", { page_id: PAGE_2 });
  assert.equal(badOrgLoc.status, 500);

  // Invalid role in organizationAccess fails closed (HTTP 500)
  const BAD_ROLE_ACL = JSON.stringify({
    revision: 1,
    members: {},
    invites: {},
    organizationAccess: { namespace: "user:authsu", id: ORG_ID, role: "owner" },
  });
  storage.sql.exec(
    "UPDATE projects SET acl_json = ? WHERE project_id = ?",
    BAD_ROLE_ACL,
    PROJECT_2,
  );
  const badRoleLoc = await internalCall(catalog, "/internal/location", { page_id: PAGE_2 });
  assert.equal(badRoleLoc.status, 500);
});

test("OrgCatalog /internal/projection and /internal/content-activity match catalog-host keep_time, normalization, and retry semantics", async (t) => {
  const { catalog, storage } = createOrgCatalog(t);
  await catalog.ready;

  insertProject(storage, {
    projectId: PROJECT_1,
    documentId: DOC_1,
    title: "Alpha",
    state: "active",
  });
  insertPage(storage, {
    pageId: PAGE_1,
    projectId: PROJECT_1,
    title: "Pending",
    state: "pending",
  });
  insertPage(storage, {
    pageId: PAGE_2,
    projectId: PROJECT_1,
    title: "Active Page",
    state: "active",
    updatedAt: T0,
  });
  insertPage(storage, {
    pageId: PAGE_3,
    projectId: PROJECT_1,
    title: "Trashed Page",
    state: "trashed",
    updatedAt: T0,
    trashedAt: T0,
  });

  // Pending rows return retryable non-2xx (503) for both projection and content-activity
  const pendingProj = await internalCall(catalog, "/internal/projection", {
    page_id: PAGE_1,
    title: "Ready",
    observed_at: T1,
    keep_time: true,
  });
  assert.equal(pendingProj.status, 503);
  assert.equal(pendingProj.body.retryable, true);
  const pendingAct = await internalCall(catalog, "/internal/content-activity", {
    page_id: PAGE_1,
    content_updated_at: T1,
  });
  assert.equal(pendingAct.status, 503);

  // Trashed rows return 200 without mutating stored title or timestamps
  const trashedProj = await internalCall(catalog, "/internal/projection", {
    page_id: PAGE_3,
    title: "Should Not Overwrite",
    observed_at: T2,
    keep_time: true,
  });
  assert.equal(trashedProj.status, 200);
  assert.equal(
    storage.sql.exec("SELECT title FROM pages WHERE page_id = ?", PAGE_3).one().title,
    "Trashed Page",
  );
  const trashedAct = await internalCall(catalog, "/internal/content-activity", {
    page_id: PAGE_3,
    content_updated_at: T2,
  });
  assert.equal(trashedAct.status, 200);

  // Invalid ISO timestamps are strictly rejected (400)
  assert.equal(
    (
      await internalCall(catalog, "/internal/projection", {
        page_id: PAGE_2,
        title: "X",
        observed_at: "not-a-date",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await internalCall(catalog, "/internal/content-activity", {
        page_id: PAGE_2,
        content_updated_at: "2026-05-01",
      })
    ).status,
    400,
  );

  // On active Page: keep_time: true with UNCHANGED normalized title preserves updated_at
  const unchanged = await internalCall(catalog, "/internal/projection", {
    page_id: PAGE_2,
    title: "Active Page",
    observed_at: T1,
    keep_time: true,
  });
  assert.equal(unchanged.status, 200);
  assert.equal(
    storage.sql.exec("SELECT updated_at FROM pages WHERE page_id = ?", PAGE_2).one().updated_at,
    T0,
  );

  // On active Page: keep_time: true with ACTUAL title change MUST advance updated_at
  // and normalize via catalogTitle() (e.g. non-string -> "Untitled", lone surrogate -> U+FFFD).
  const renamed = await internalCall(catalog, "/internal/projection", {
    page_id: PAGE_2,
    title: null,
    observed_at: T1,
    keep_time: true,
  });
  assert.equal(renamed.status, 200);
  const pageAfterRename = storage.sql
    .exec("SELECT title, updated_at, content_updated_at FROM pages WHERE page_id = ?", PAGE_2)
    .one();
  assert.equal(pageAfterRename.title, "Untitled");
  assert.equal(pageAfterRename.updated_at, T1);
  assert.equal(pageAfterRename.content_updated_at, null);

  // Content activity updates content_updated_at monotonically without changing metadata updated_at
  assert.equal(
    (
      await internalCall(catalog, "/internal/content-activity", {
        page_id: PAGE_2,
        content_updated_at: T2,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await internalCall(catalog, "/internal/content-activity", {
        page_id: PAGE_2,
        content_updated_at: T0,
      })
    ).status,
    200,
  );
  const pageAfterActivity = storage.sql
    .exec("SELECT updated_at, content_updated_at FROM pages WHERE page_id = ?", PAGE_2)
    .one();
  assert.equal(pageAfterActivity.updated_at, T1);
  assert.equal(pageAfterActivity.content_updated_at, T2);

  // On Project content doc: keep_time: false (ACL fanout) MUST NOT project onto projects.title
  const aclFanout = await internalCall(catalog, "/internal/projection", {
    page_id: DOC_1,
    title: "Stale ACL Fanout Title",
    observed_at: T1,
    keep_time: false,
    content_updated_at: T1,
  });
  assert.equal(aclFanout.status, 200);
  const projAfterFanout = storage.sql
    .exec(
      "SELECT title, revision, updated_at, content_updated_at FROM projects WHERE project_id = ?",
      PROJECT_1,
    )
    .one();
  assert.equal(projAfterFanout.title, "Alpha");
  assert.equal(projAfterFanout.revision, 0);
  assert.equal(projAfterFanout.updated_at, T0);
  assert.equal(projAfterFanout.content_updated_at, T1);

  // On Project content doc: keep_time: true DOES project onto projects.title without bumping revision
  const realTitle = await internalCall(catalog, "/internal/projection", {
    page_id: DOC_1,
    title: "Renamed Alpha",
    observed_at: T2,
    keep_time: true,
  });
  assert.equal(realTitle.status, 200);
  const projAfterTitle = storage.sql
    .exec(
      "SELECT title, revision, updated_at, content_updated_at FROM projects WHERE project_id = ?",
      PROJECT_1,
    )
    .one();
  assert.equal(projAfterTitle.title, "Renamed Alpha");
  assert.equal(projAfterTitle.revision, 0);
  assert.equal(projAfterTitle.updated_at, T2);
  assert.equal(projAfterTitle.content_updated_at, T1);

  // Future-skewed content_updated_at is ignored by acceptedTime()
  const skewed = applyContentActivity(storage, {
    pageId: PAGE_2,
    contentUpdatedAt: "2099-01-01T00:00:00.000Z",
    now: NOW_MS,
  });
  assert.deepEqual(skewed, { status: "ignored", updated: false });
  assert.equal(
    applyTitleProjection(storage, {
      pageId: DOC_1,
      title: "Older Observation",
      observedAt: T0,
      keepTime: true,
      now: NOW_MS,
    }).updated,
    false,
  );

  // Missing page returns HTTP 404 on both /internal/projection and /internal/content-activity
  // so callers never silently mark a dropped update as delivered.
  const MISSING_PAGE = "00000000-0000-4000-8000-00000000f999";
  const missingProj = await internalCall(catalog, "/internal/projection", {
    page_id: MISSING_PAGE,
    title: "Ghost",
    observed_at: T2,
    keep_time: true,
  });
  assert.equal(missingProj.status, 404);
  assert.equal(missingProj.body.status, "missing");
  const missingAct = await internalCall(catalog, "/internal/content-activity", {
    page_id: MISSING_PAGE,
    content_updated_at: T2,
  });
  assert.equal(missingAct.status, 404);
  assert.equal(missingAct.body.status, "missing");
});
