import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { isolateSetupTimeouts } from "./isolate-setup.ts";
import { recordOrganizationMemberships } from "./organization-memberships.ts";
import {
  DEFAULT_ORG_PAGE_QUOTA,
  ORG_QUOTA_MIGRATIONS,
  deleteOrgQuotaRule,
  getOrgQuotaRule,
  invalidateOrgQuotaCache,
  listOrgQuotaRules,
  lookupMemberOrgId,
  migrateOrgQuota,
  orgQuotaBounds,
  orgQuotaRuleCount,
  primaryOrgId,
  quotaUnavailableError,
  readOrgQuotaSnapshot,
  readOrgQuotaUsage,
  resetOrgQuotaCache,
  resolveOrgPageQuota,
  runOrgQuotaSeed,
  setOrgQuotaRule,
  upsertOrgQuotaAccount,
} from "./org-quota.ts";

const NOW = 1_800_000_000_000;

async function quotaDb(t) {
  const db = sqliteD1(t, "org-quota-").open();
  await migrateOrgQuota(db);
  return db;
}

test("schema creates org_quota_rules and org_quota_accounts under org_quota_schema", async (t) => {
  const db = await quotaDb(t);
  await migrateOrgQuota(db);
  assert.deepEqual(db.rows("SELECT version, name FROM org_quota_schema"), [
    { version: 1, name: ORG_QUOTA_MIGRATIONS[0].name },
  ]);
  assert.throws(
    () => db.sqlite.prepare("INSERT INTO org_quota_rules VALUES ('org-a', -1, NULL, 1)").run(),
    /CHECK/,
  );
  assert.throws(
    () => db.sqlite.prepare("INSERT INTO org_quota_rules VALUES ('org-a', 10001, NULL, 1)").run(),
    /CHECK/,
  );
  assert.throws(
    () =>
      db.sqlite
        .prepare("INSERT INTO org_quota_accounts VALUES ('org-a', 'user:a:1', -1, 0, 1, 1)")
        .run(),
    /CHECK/,
  );
  assert.throws(
    () =>
      db.sqlite
        .prepare("INSERT INTO org_quota_accounts VALUES ('org-a', 'user:a:1', 0, -1, 1, 1)")
        .run(),
    /CHECK/,
  );
});

test("primaryOrgId extracts trimmed org IDs and rejects missing or malformed values", () => {
  assert.equal(
    primaryOrgId({
      organizations: [{ id: "org-1", name: "Acme", namespace: "user:a", expiresAt: NOW }],
    }),
    "org-1",
  );
  assert.equal(primaryOrgId({ organizations: [] }), null);
  assert.equal(primaryOrgId(undefined), null);
  assert.equal(
    primaryOrgId({
      organizations: [{ id: " org-1 ", name: "Acme", namespace: "user:a", expiresAt: NOW }],
    }),
    null,
  );
  assert.equal(
    primaryOrgId({
      organizations: [{ id: "", name: "Acme", namespace: "user:a", expiresAt: NOW }],
    }),
    null,
  );
});

test("rule precedence: org_quota_rules -> PAGES_DEFAULT_PAGE_QUOTA -> 250", async (t) => {
  const db = await quotaDb(t);
  t.after(() => resetOrgQuotaCache(db));

  assert.equal(DEFAULT_ORG_PAGE_QUOTA, 250);
  await setOrgQuotaRule(db, { orgId: "org-override", pageLimit: 7, note: "pilot", updatedAt: NOW });
  await setOrgQuotaRule(db, { orgId: "org-paused", pageLimit: 0, note: "frozen", updatedAt: NOW });

  assert.equal(await orgQuotaRuleCount(db), 2);
  assert.deepEqual(await getOrgQuotaRule(db, "org-override"), {
    org_id: "org-override",
    page_limit: 7,
    note: "pilot",
    updated_at: NOW,
  });
  assert.equal((await listOrgQuotaRules(db)).length, 2);

  // Rule overrides env default.
  assert.deepEqual(
    await resolveOrgPageQuota({ DB: db, PAGES_DEFAULT_PAGE_QUOTA: "300" }, "org-override", {
      now: NOW,
    }),
    { ok: true, limit: 7, source: "org" },
  );
  // Limit 0 pauses org.
  assert.deepEqual(await resolveOrgPageQuota({ DB: db }, "org-paused", { now: NOW }), {
    ok: true,
    limit: 0,
    source: "org",
  });
  // Env default beats built-in 250.
  assert.deepEqual(
    await resolveOrgPageQuota({ DB: db, PAGES_DEFAULT_PAGE_QUOTA: "300" }, "org-default", {
      now: NOW,
    }),
    { ok: true, limit: 300, source: "default" },
  );
  // Built-in default is 250.
  assert.deepEqual(await resolveOrgPageQuota({ DB: db }, "org-default", { now: NOW }), {
    ok: true,
    limit: 250,
    source: "default",
  });

  // Delete rule invalidates cache.
  assert.equal(await deleteOrgQuotaRule(db, "org-override"), true);
  assert.deepEqual(await resolveOrgPageQuota({ DB: db }, "org-override", { now: NOW + 1 }), {
    ok: true,
    limit: 250,
    source: "default",
  });
});

test("rules cache lasts rulesMs and refreshes after invalidation or expiry", async (t) => {
  const db = await quotaDb(t);
  t.after(() => resetOrgQuotaCache(db));

  await setOrgQuotaRule(db, { orgId: "org-cache", pageLimit: 10, updatedAt: NOW });
  assert.deepEqual(await resolveOrgPageQuota({ DB: db }, "org-cache", { now: NOW }), {
    ok: true,
    limit: 10,
    source: "org",
  });

  // Direct SQL update is hidden until cache expires or is invalidated.
  db.sqlite.prepare("UPDATE org_quota_rules SET page_limit = 25 WHERE org_id = 'org-cache'").run();
  assert.deepEqual(
    await resolveOrgPageQuota({ DB: db }, "org-cache", { now: NOW + orgQuotaBounds.rulesMs - 1 }),
    { ok: true, limit: 10, source: "org" },
  );
  assert.deepEqual(
    await resolveOrgPageQuota({ DB: db }, "org-cache", { now: NOW + orgQuotaBounds.rulesMs }),
    { ok: true, limit: 25, source: "org" },
  );

  // Explicit invalidation refreshes immediately.
  db.sqlite.prepare("UPDATE org_quota_rules SET page_limit = 40 WHERE org_id = 'org-cache'").run();
  invalidateOrgQuotaCache(db);
  assert.deepEqual(
    await resolveOrgPageQuota({ DB: db }, "org-cache", { now: NOW + orgQuotaBounds.rulesMs + 1 }),
    { ok: true, limit: 40, source: "org" },
  );
});

test("upsertOrgQuotaAccount enforces monotonic count_seq and overwrites count_seq = 0 seed", async (t) => {
  const db = await quotaDb(t);

  // Initial SQL pre-seed at count_seq = 0.
  await upsertOrgQuotaAccount(db, {
    orgId: "org-seq",
    principal: "user:authsu:alice",
    activeCount: 5,
    trashCount: 2,
    countSeq: 0,
    updatedAt: 100,
  });
  // Live Catalog count_seq = 1 overwrites seed.
  await upsertOrgQuotaAccount(db, {
    orgId: "org-seq",
    principal: "user:authsu:alice",
    activeCount: 6,
    trashCount: 1,
    countSeq: 1,
    updatedAt: 200,
  });
  // Higher count_seq advances.
  await upsertOrgQuotaAccount(db, {
    orgId: "org-seq",
    principal: "user:authsu:alice",
    activeCount: 8,
    trashCount: 0,
    countSeq: 3,
    updatedAt: 300,
  });
  // Lower count_seq is ignored.
  await upsertOrgQuotaAccount(db, {
    orgId: "org-seq",
    principal: "user:authsu:alice",
    activeCount: 1,
    trashCount: 9,
    countSeq: 2,
    updatedAt: 400,
  });
  assert.deepEqual(db.rows("SELECT * FROM org_quota_accounts"), [
    {
      org_id: "org-seq",
      principal: "user:authsu:alice",
      active_count: 8,
      trash_count: 0,
      count_seq: 3,
      updated_at: 300,
    },
  ]);

  // Equal count_seq updates.
  await upsertOrgQuotaAccount(db, {
    orgId: "org-seq",
    principal: "user:authsu:alice",
    activeCount: 9,
    trashCount: 1,
    countSeq: 3,
    updatedAt: 500,
  });
  assert.deepEqual(await readOrgQuotaUsage({ DB: db }, "org-seq"), {
    ok: true,
    activeCount: 9,
    trashCount: 1,
  });
});

test("readOrgQuotaUsage sums multiple principals including revoked members and isolates other orgs", async (t) => {
  const db = await quotaDb(t);
  await upsertOrgQuotaAccount(db, {
    orgId: "org-1",
    principal: "user:authsu:alice",
    activeCount: 4,
    trashCount: 1,
    countSeq: 2,
    updatedAt: NOW,
  });
  await upsertOrgQuotaAccount(db, {
    orgId: "org-1",
    principal: "user:authsu:revoked-bob",
    activeCount: 3,
    trashCount: 2,
    countSeq: 1,
    updatedAt: NOW,
  });
  await upsertOrgQuotaAccount(db, {
    orgId: "org-2",
    principal: "user:authsu:carol",
    activeCount: 99,
    trashCount: 50,
    countSeq: 5,
    updatedAt: NOW,
  });

  assert.deepEqual(await readOrgQuotaUsage({ DB: db }, "org-1"), {
    ok: true,
    activeCount: 7,
    trashCount: 3,
  });
  assert.deepEqual(await readOrgQuotaUsage({ DB: db }, "org-2"), {
    ok: true,
    activeCount: 99,
    trashCount: 50,
  });
  assert.deepEqual(await readOrgQuotaUsage({ DB: db }, "org-empty"), {
    ok: true,
    activeCount: 0,
    trashCount: 0,
  });
});

test("D1 error, timeout, or missing DB returns unavailable (never defaults to 250 or 0)", async (t) => {
  assert.deepEqual(await resolveOrgPageQuota({}, "org-1", { now: NOW }), {
    ok: false,
    reason: "unavailable",
  });
  assert.deepEqual(await readOrgQuotaUsage({}, "org-1"), {
    ok: false,
    reason: "unavailable",
  });
  assert.deepEqual(await readOrgQuotaSnapshot({}, "org-1", { now: NOW }), {
    ok: false,
    reason: "unavailable",
  });

  const failingDb = {
    prepare() {
      return {
        bind() {
          return this;
        },
        async first() {
          throw new Error("D1 down");
        },
        async all() {
          throw new Error("D1 down");
        },
        async run() {
          throw new Error("D1 down");
        },
      };
    },
  };
  assert.deepEqual(await resolveOrgPageQuota({ DB: failingDb }, "org-1", { now: NOW }), {
    ok: false,
    reason: "unavailable",
  });
  assert.deepEqual(await readOrgQuotaUsage({ DB: failingDb }, "org-1"), {
    ok: false,
    reason: "unavailable",
  });
  assert.deepEqual(await readOrgQuotaSnapshot({ DB: failingDb }, "org-1", { now: NOW }), {
    ok: false,
    reason: "unavailable",
  });

  const originalReadMs = orgQuotaBounds.readMs;
  const originalAttemptMs = isolateSetupTimeouts.attempt;
  orgQuotaBounds.readMs = 15;
  isolateSetupTimeouts.attempt = 20;
  t.after(() => {
    orgQuotaBounds.readMs = originalReadMs;
    isolateSetupTimeouts.attempt = originalAttemptMs;
  });
  const slowDb = {
    prepare() {
      return {
        bind() {
          return this;
        },
        first: () => new Promise(() => {}),
        all: () => new Promise(() => {}),
        run: () => new Promise(() => {}),
      };
    },
  };
  assert.deepEqual(await resolveOrgPageQuota({ DB: slowDb }, "org-1", { now: NOW }), {
    ok: false,
    reason: "unavailable",
  });
  assert.deepEqual(await readOrgQuotaUsage({ DB: slowDb }, "org-1"), {
    ok: false,
    reason: "unavailable",
  });

  const err = quotaUnavailableError();
  assert.equal(err.status, 503);
  assert.equal(err.code, "quota_unavailable");
  assert.equal(err.retryable, true);
});

test("transient D1 rule failure is not negative-cached and recovers on the next request", async (t) => {
  const db = await quotaDb(t);
  t.after(() => resetOrgQuotaCache(db));
  await setOrgQuotaRule(db, { orgId: "org-recover", pageLimit: 12, updatedAt: NOW });
  resetOrgQuotaCache(db);

  const originalPrepare = db.prepare.bind(db);
  let failNext = true;
  db.prepare = (sql) => {
    if (failNext && sql.includes("org_quota_rules")) {
      failNext = false;
      throw new Error("transient D1 blip");
    }
    return originalPrepare(sql);
  };
  t.after(() => {
    db.prepare = originalPrepare;
  });

  // First read fails closed without negative-caching `rules: null`.
  assert.deepEqual(await resolveOrgPageQuota({ DB: db }, "org-recover", { now: NOW }), {
    ok: false,
    reason: "unavailable",
  });
  // Next request at the exact same timestamp recovers immediately.
  assert.deepEqual(await resolveOrgPageQuota({ DB: db }, "org-recover", { now: NOW }), {
    ok: true,
    limit: 12,
    source: "org",
  });
});

test("single malformed row in org_quota_rules is skipped instead of taking down all orgs", async (t) => {
  const db = await quotaDb(t);
  t.after(() => resetOrgQuotaCache(db));
  await setOrgQuotaRule(db, { orgId: "org-good", pageLimit: 42, updatedAt: NOW });
  db.sqlite
    .prepare(
      "INSERT INTO org_quota_rules (org_id, page_limit, updated_at) VALUES (' bad-org ', 10, ?)",
    )
    .run(NOW);
  resetOrgQuotaCache(db);
  assert.deepEqual(await resolveOrgPageQuota({ DB: db }, "org-good", { now: NOW }), {
    ok: true,
    limit: 42,
    source: "org",
  });
});

test("runOrgQuotaSeed seeds missing and count_seq = 0 accounts and is a no-op once seeded", async (t) => {
  const db = await quotaDb(t);
  const env = {
    DB: db,
    PAGES_AUTHSU_URL: "https://authsu-fixture.invalid",
    PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:authsu",
  };
  await recordOrganizationMemberships(
    env,
    "user:authsu:alice",
    [{ id: "org-seed", name: "Seed Org" }],
    NOW,
  );
  await recordOrganizationMemberships(
    env,
    "user:authsu:revoked-bob",
    [{ id: "org-seed", name: "Seed Org" }],
    NOW,
  );
  // Pre-seed revoked-bob at count_seq = 0.
  await upsertOrgQuotaAccount(db, {
    orgId: "org-seed",
    principal: "user:authsu:revoked-bob",
    activeCount: 1,
    trashCount: 0,
    countSeq: 0,
    updatedAt: NOW - 1000,
  });

  const calls = [];
  env.CATALOGS = {
    getByName(principal) {
      return {
        async fetch(request) {
          assert.equal(new URL(request.url).pathname, "/internal/counts");
          calls.push(principal);
          if (principal === "user:authsu:alice")
            return Response.json({ active_count: 3, trash_count: 1, count_seq: 4 });
          return Response.json({ active_count: 2, trash_count: 2, count_seq: 1 });
        },
      };
    },
  };

  assert.equal(await lookupMemberOrgId(env, "user:authsu:alice"), "org-seed");

  const first = await runOrgQuotaSeed(env);
  assert.deepEqual(first, { checked: 2, seeded: 2, failed: 0 });
  assert.deepEqual(calls.sort(), ["user:authsu:alice", "user:authsu:revoked-bob"]);
  assert.deepEqual(await readOrgQuotaUsage(env, "org-seed"), {
    ok: true,
    activeCount: 5,
    trashCount: 3,
  });

  // Second run is a no-op since both accounts now have count_seq >= 1.
  calls.length = 0;
  const second = await runOrgQuotaSeed(env);
  assert.deepEqual(second, { checked: 0, seeded: 0, failed: 0 });
  assert.deepEqual(calls, []);
});

test("runOrgQuotaSeed skips membership rows with whitespace-padded org IDs in SQL", async (t) => {
  const db = await quotaDb(t);
  const env = {
    DB: db,
    PAGES_AUTHSU_URL: "https://authsu-fixture.invalid",
    PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:authsu",
    CATALOGS: {
      getByName() {
        return {
          async fetch() {
            return Response.json({ active_count: 1, trash_count: 0, count_seq: 1 });
          },
        };
      },
    },
  };
  await recordOrganizationMemberships(
    env,
    "user:authsu:padded",
    [{ id: " org-padded ", name: "Padded" }],
    NOW,
  );
  await recordOrganizationMemberships(
    env,
    "user:authsu:clean",
    [{ id: "org-clean", name: "Clean" }],
    NOW,
  );
  const result = await runOrgQuotaSeed(env, { limit: 1 });
  assert.deepEqual(result, { checked: 1, seeded: 1, failed: 0 });
  assert.deepEqual(await readOrgQuotaUsage(env, "org-clean"), {
    ok: true,
    activeCount: 1,
    trashCount: 0,
  });
});

test("readOrgQuotaUsage fails closed on success:false, empty results, or null counts", async (t) => {
  const db = await quotaDb(t);
  const originalPrepare = db.prepare.bind(db);
  t.after(() => {
    db.prepare = originalPrepare;
  });
  for (const response of [
    { success: false, results: [{ active_count: 0, trash_count: 0 }] },
    { success: true, results: [] },
    { success: true, results: [{ active_count: null, trash_count: 0 }] },
    { success: true, results: [{ active_count: "2", trash_count: 0 }] },
  ]) {
    db.prepare = (sql) => {
      if (sql.includes("SUM(active_count)")) {
        return {
          bind() {
            return this;
          },
          all: async () => response,
        };
      }
      return originalPrepare(sql);
    };
    assert.deepEqual(await readOrgQuotaUsage({ DB: db }, "org-1"), {
      ok: false,
      reason: "unavailable",
    });
  }
});

test("runOrgQuotaSeed skips org IDs with control chars and rejects invalid /internal/counts payloads", async (t) => {
  const db = await quotaDb(t);
  const env = {
    DB: db,
    PAGES_AUTHSU_URL: "https://authsu-fixture.invalid",
    PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:authsu",
  };
  for (const [principal, id] of [
    ["user:authsu:0-nul", "org\0bad"],
    ["user:authsu:1-lf", "org\nbad"],
    ["user:authsu:2-cr", "org\rbad"],
    ["user:authsu:3-bad-payload", "org-bad-payload"],
    ["user:authsu:4-zero-seq", "org-zero-seq"],
    ["user:authsu:5-clean", "org-good"],
  ]) {
    await recordOrganizationMemberships(env, principal, [{ id, name: "Org" }], NOW);
  }
  const calls = [];
  env.CATALOGS = {
    getByName(principal) {
      return {
        async fetch() {
          calls.push(principal);
          if (principal === "user:authsu:3-bad-payload")
            return Response.json({ active_count: null, trash_count: "", count_seq: 1 });
          if (principal === "user:authsu:4-zero-seq")
            return Response.json({ active_count: 1, trash_count: 0, count_seq: 0 });
          return Response.json({ active_count: 2, trash_count: 1, count_seq: 3 });
        },
      };
    },
  };
  const result = await runOrgQuotaSeed(env, { limit: 3 });
  assert.deepEqual(result, { checked: 3, seeded: 1, failed: 2 });
  assert.deepEqual(calls, [
    "user:authsu:3-bad-payload",
    "user:authsu:4-zero-seq",
    "user:authsu:5-clean",
  ]);
  assert.deepEqual(await readOrgQuotaUsage(env, "org-good"), {
    ok: true,
    activeCount: 2,
    trashCount: 1,
  });
});
