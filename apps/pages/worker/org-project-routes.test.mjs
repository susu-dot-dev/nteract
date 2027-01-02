import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import {
  ORG_PROJECT_ROUTES_MIGRATIONS,
  ORG_PROJECT_ROUTES_SCHEMA_TABLE,
  lookupOrgProjectRoute,
  migrateOrgProjectRoutes,
  registerOrgProjectRoute,
  tombstoneOrgProjectRoute,
} from "./org-project-routes.ts";

const ORG_A = "019c0000-0000-7000-8000-00000000f001";
const ORG_B = "019c0000-0000-7000-8000-00000000f002";
const PROJECT_1 = "prj_00000000-0000-4000-8000-000000000001";
const T0 = "2026-05-01T10:00:00.000Z";
const T1 = "2026-05-01T11:00:00.000Z";
const T2 = "2026-05-01T12:00:00.000Z";

test("one route table enforces immutable registration and org-fenced tombstones", async (t) => {
  const db = sqliteD1(t, "org-routes-").open();
  await migrateOrgProjectRoutes(db);
  await migrateOrgProjectRoutes(db);
  assert.deepEqual(db.rows(`SELECT version, name FROM ${ORG_PROJECT_ROUTES_SCHEMA_TABLE}`), [
    { version: 1, name: ORG_PROJECT_ROUTES_MIGRATIONS[0].name },
  ]);
  assert.deepEqual(
    db.rows("PRAGMA table_info(pages_catalog_org_project_routes)").map((row) => row.name),
    ["project_id", "org_id", "created_at", "deleted_at"],
  );
  assert.deepEqual(db.rows("SELECT name FROM sqlite_master WHERE name = 'org_project_routes'"), []);

  await assert.rejects(
    () => registerOrgProjectRoute(db, { projectId: "not-a-project", orgId: ORG_A, createdAt: T0 }),
    /projectId/,
  );
  await assert.rejects(
    () => registerOrgProjectRoute(db, { projectId: PROJECT_1, orgId: "   ", createdAt: T0 }),
    /orgId/,
  );
  await assert.rejects(
    () =>
      registerOrgProjectRoute(db, { projectId: PROJECT_1, orgId: ORG_A, createdAt: "2026-05-01" }),
    /createdAt/,
  );
  await assert.rejects(
    () =>
      registerOrgProjectRoute(db, { projectId: PROJECT_1, orgId: `  ${ORG_A}  `, createdAt: T0 }),
    /orgId/,
  );

  const first = await registerOrgProjectRoute(db, {
    projectId: PROJECT_1,
    orgId: ORG_A,
    createdAt: T0,
  });
  assert.deepEqual(first, {
    project_id: PROJECT_1,
    org_id: ORG_A,
    created_at: T0,
    deleted_at: null,
  });
  assert.deepEqual(
    await registerOrgProjectRoute(db, { projectId: PROJECT_1, orgId: ORG_A, createdAt: T1 }),
    first,
  );
  await assert.rejects(
    () => registerOrgProjectRoute(db, { projectId: PROJECT_1, orgId: ORG_B, createdAt: T1 }),
    (err) => err?.status === 409 && err?.code === "org_project_route_conflict",
  );
  assert.deepEqual(
    await tombstoneOrgProjectRoute(db, { projectId: PROJECT_1, orgId: ORG_B, deletedAt: T1 }),
    { tombstoned: false, row: null },
  );
  assert.equal((await lookupOrgProjectRoute(db, PROJECT_1))?.deleted_at, null);
  const tombed = await tombstoneOrgProjectRoute(db, {
    projectId: PROJECT_1,
    orgId: ORG_A,
    deletedAt: T1,
  });
  assert.equal(tombed.tombstoned, true);
  assert.equal(tombed.row?.deleted_at, T1);
  const retry = await tombstoneOrgProjectRoute(db, {
    projectId: PROJECT_1,
    orgId: ORG_A,
    deletedAt: T2,
  });
  assert.equal(retry.tombstoned, true);
  assert.equal(retry.row?.deleted_at, T1);
  await assert.rejects(
    () => registerOrgProjectRoute(db, { projectId: PROJECT_1, orgId: ORG_A, createdAt: T2 }),
    (err) => err?.status === 409 && err?.code === "org_project_route_conflict",
  );
});

test("lookup falls back to primary on replica miss or error", async (t) => {
  const primaryDb = sqliteD1(t, "org-routes-primary-").open();
  const laggingReplica = sqliteD1(t, "org-routes-replica-").open();
  await migrateOrgProjectRoutes(primaryDb);
  await migrateOrgProjectRoutes(laggingReplica);
  await registerOrgProjectRoute(primaryDb, { projectId: PROJECT_1, orgId: ORG_A, createdAt: T0 });

  const sessionModes = [];
  const replicatedDb = {
    prepare: (...args) => primaryDb.prepare(...args),
    batch: (...args) => primaryDb.batch(...args),
    withSession(mode) {
      sessionModes.push(mode);
      return mode === "first-unconstrained" ? laggingReplica : primaryDb;
    },
  };
  assert.deepEqual(await lookupOrgProjectRoute(replicatedDb, PROJECT_1), {
    project_id: PROJECT_1,
    org_id: ORG_A,
    created_at: T0,
    deleted_at: null,
  });
  assert.equal(sessionModes.at(-2), "first-unconstrained");
  assert.equal(sessionModes.at(-1), "first-primary");

  sessionModes.length = 0;
  const brokenReplicaDb = {
    prepare: (...args) => primaryDb.prepare(...args),
    batch: (...args) => primaryDb.batch(...args),
    withSession(mode) {
      sessionModes.push(mode);
      if (mode === "first-unconstrained") {
        return {
          prepare() {
            throw new Error("replica offline");
          },
        };
      }
      return primaryDb;
    },
  };
  assert.equal((await lookupOrgProjectRoute(brokenReplicaDb, PROJECT_1))?.org_id, ORG_A);
  assert.equal(sessionModes.at(-2), "first-unconstrained");
  assert.equal(sessionModes.at(-1), "first-primary");
});
