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

test("pages_catalog_org_project_routes enforces immutable registration, org-fenced tombstones, and strict validation", async (t) => {
  const db = sqliteD1(t, "org-routes-").open();
  await migrateOrgProjectRoutes(db);
  await migrateOrgProjectRoutes(db);
  assert.deepEqual(db.rows(`SELECT version, name FROM ${ORG_PROJECT_ROUTES_SCHEMA_TABLE}`), [
    { version: 1, name: ORG_PROJECT_ROUTES_MIGRATIONS[0].name },
  ]);

  // Strict validation on projectId, orgId, and ISO timestamps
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

  // First registration succeeds; identical retry is idempotent and preserves created_at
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
  const retry = await registerOrgProjectRoute(db, {
    projectId: PROJECT_1,
    orgId: ORG_A,
    createdAt: T1,
  });
  assert.deepEqual(retry, first);

  // Conflicting org_id is rejected with 409 and never overwrites the existing route
  await assert.rejects(
    () => registerOrgProjectRoute(db, { projectId: PROJECT_1, orgId: ORG_B, createdAt: T1 }),
    (err) => err?.status === 409 && err?.code === "org_project_route_conflict",
  );
  assert.equal((await lookupOrgProjectRoute(db, PROJECT_1))?.org_id, ORG_A);

  // Tombstone with wrong org_id leaves row untouched
  const wrongOrg = await tombstoneOrgProjectRoute(db, {
    projectId: PROJECT_1,
    orgId: ORG_B,
    deletedAt: T1,
  });
  assert.deepEqual(wrongOrg, { tombstoned: false, row: null });
  assert.equal((await lookupOrgProjectRoute(db, PROJECT_1))?.deleted_at, null);

  // Tombstone with matching org_id records deleted_at and is idempotent
  const tombed = await tombstoneOrgProjectRoute(db, {
    projectId: PROJECT_1,
    orgId: ORG_A,
    deletedAt: T1,
  });
  assert.equal(tombed.tombstoned, true);
  assert.equal(tombed.row?.deleted_at, T1);
  const tombedAgain = await tombstoneOrgProjectRoute(db, {
    projectId: PROJECT_1,
    orgId: ORG_A,
    deletedAt: T2,
  });
  assert.equal(tombedAgain.tombstoned, true);
  assert.equal(tombedAgain.row?.deleted_at, T1, "preserves first tombstone timestamp");

  // Re-registering a tombstoned project_id (even for the same org) is rejected with 409
  await assert.rejects(
    () => registerOrgProjectRoute(db, { projectId: PROJECT_1, orgId: ORG_A, createdAt: T2 }),
    (err) => err?.status === 409 && err?.code === "org_project_route_conflict",
  );
});

test("lookupOrgProjectRoute falls back to primary on read-after-write replica miss or replica error", async (t) => {
  const primaryDb = sqliteD1(t, "org-routes-primary-").open();
  const laggingReplica = sqliteD1(t, "org-routes-replica-").open();
  await migrateOrgProjectRoutes(primaryDb);
  await migrateOrgProjectRoutes(laggingReplica);
  await registerOrgProjectRoute(primaryDb, {
    projectId: PROJECT_1,
    orgId: ORG_A,
    createdAt: T0,
  });

  const sessionModes = [];
  const replicatedDb = {
    prepare: (...args) => primaryDb.prepare(...args),
    batch: (...args) => primaryDb.batch(...args),
    withSession(mode) {
      sessionModes.push(mode);
      return mode === "first-unconstrained" ? laggingReplica : primaryDb;
    },
  };

  // Replica lacks the newly inserted row -> falls back to first-primary and finds it
  const found = await lookupOrgProjectRoute(replicatedDb, PROJECT_1);
  assert.deepEqual(found, {
    project_id: PROJECT_1,
    org_id: ORG_A,
    created_at: T0,
    deleted_at: null,
  });
  assert.equal(sessionModes.at(-2), "first-unconstrained");
  assert.equal(sessionModes.at(-1), "first-primary");

  // Replica throwing also falls back cleanly to first-primary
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
  const recovered = await lookupOrgProjectRoute(brokenReplicaDb, PROJECT_1);
  assert.equal(recovered?.org_id, ORG_A);
  assert.equal(sessionModes.at(-2), "first-unconstrained");
  assert.equal(sessionModes.at(-1), "first-primary");
});
