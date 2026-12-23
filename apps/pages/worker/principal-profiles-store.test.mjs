import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import {
  PRINCIPAL_PROFILES_MIGRATIONS,
  getAgent,
  getOrganization,
  getUser,
  migratePrincipalProfiles,
  readyPrincipalProfiles,
  updateAgent,
  updateOrganization,
  updateUser,
  upsertAgent,
  upsertOrganization,
  upsertUser,
} from "./principal-profiles-store.ts";

const entities = [
  {
    name: "user",
    table: "pages_users",
    columns: ["principal", "display_name", "picture_url", "removed"],
    key: { principal: "user:O'Reilly:\u96ea" },
    missing: { principal: "missing" },
    get: (db, key) => getUser(db, key.principal),
    upsert: (db, value) => upsertUser(db, value),
    update: (db, key, patch) => updateUser(db, key.principal, patch),
  },
  {
    name: "agent",
    table: "pages_agents",
    columns: ["owner_principal", "agent_id", "display_name", "picture_url", "removed"],
    key: { ownerPrincipal: "user:O'Reilly:\u96ea", agentId: "agent:'\u732b" },
    missing: { ownerPrincipal: "missing", agentId: "missing" },
    get: (db, key) => getAgent(db, key.ownerPrincipal, key.agentId),
    upsert: (db, value) => upsertAgent(db, value),
    update: (db, key, patch) => updateAgent(db, key.ownerPrincipal, key.agentId, patch),
  },
  {
    name: "organization",
    table: "pages_organizations",
    columns: ["namespace", "organization_id", "display_name", "picture_url", "removed"],
    key: { namespace: "ns:'\u6771\u4eac", organizationId: "org:O'Reilly" },
    missing: { namespace: "missing", organizationId: "missing" },
    get: (db, key) => getOrganization(db, key.namespace, key.organizationId),
    upsert: (db, value) => upsertOrganization(db, value),
    update: (db, key, patch) => updateOrganization(db, key.namespace, key.organizationId, patch),
  },
];

function totalChanges(db) {
  return Number(db.rows("SELECT total_changes() AS n")[0].n);
}

test("migration is repeatable, frozen, aligned with tables and leaves legacy agent profiles untouched", async (t) => {
  assert.ok(Object.isFrozen(PRINCIPAL_PROFILES_MIGRATIONS));
  assert.ok(Object.isFrozen(PRINCIPAL_PROFILES_MIGRATIONS[0]));
  assert.ok(Object.isFrozen(PRINCIPAL_PROFILES_MIGRATIONS[0].statements));

  const db = sqliteD1(t).open();
  db.sqlite.exec(`CREATE TABLE pages_agent_profiles (
    principal TEXT NOT NULL, slug TEXT NOT NULL, display_name TEXT NOT NULL,
    icon TEXT, avatar_id TEXT, avatar_mime TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY (principal, slug)
  )`);
  db.sqlite.exec(`INSERT INTO pages_agent_profiles VALUES
    ('user:legacy', 'scribe', 'Legacy', 'mic', 'avatar', 'image/png', 42)`);
  const legacy = db.rows("SELECT * FROM pages_agent_profiles");

  const version = await migratePrincipalProfiles(db);
  assert.ok(Number.isInteger(version) && version > 0);
  await upsertUser(db, { principal: "user:kept", displayName: "Kept" });
  assert.equal(await migratePrincipalProfiles(db), version);
  await readyPrincipalProfiles(db);
  assert.equal(await migratePrincipalProfiles(db), version);
  assert.deepEqual(db.rows("SELECT * FROM pages_agent_profiles"), legacy);
  assert.equal((await getUser(db, "user:kept")).displayName, "Kept");
  assert.equal(
    db.rows(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pages_principal_profiles_schema'",
    ).length,
    1,
  );
  for (const entity of entities) {
    assert.deepEqual(
      db.rows(`PRAGMA table_info(${entity.table})`).map((column) => column.name),
      entity.columns,
    );
  }
});

test("failed migration rolls back its batch and lazy setup retries", async (t) => {
  const db = sqliteD1(t).open();
  db.failAt = 1;
  await assert.rejects(readyPrincipalProfiles(db), /injected database failure/);
  assert.deepEqual(
    db.rows(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('pages_users', 'pages_agents', 'pages_organizations')",
    ),
    [],
  );
  assert.deepEqual(db.rows("SELECT * FROM pages_principal_profiles_schema"), []);
  assert.deepEqual(await upsertUser(db, { principal: "retry" }), {
    principal: "retry",
    displayName: null,
    pictureUrl: null,
    removed: false,
  });
  assert.ok((await migratePrincipalProfiles(db)) > 0);
});

for (const entity of entities) {
  test(`${entity.name} upsert creates and atomically updates only supplied fields`, async (t) => {
    const db = sqliteD1(t).open();
    const original = {
      ...entity.key,
      displayName: "First",
      pictureUrl: "https://example.test/picture",
      removed: true,
    };
    assert.deepEqual(await entity.upsert(db, original), original);
    const renamed = { ...original, displayName: "Second" };
    assert.deepEqual(await entity.upsert(db, { ...entity.key, displayName: "Second" }), renamed);
    assert.deepEqual(await entity.upsert(db, { ...entity.key, pictureUrl: undefined }), renamed);
    assert.deepEqual(await entity.upsert(db, entity.key), renamed);
    const cleared = { ...renamed, displayName: null, removed: false };
    assert.deepEqual(
      await entity.upsert(db, { ...entity.key, displayName: null, removed: false }),
      cleared,
    );
    assert.deepEqual(await entity.get(db, entity.key), cleared);
    assert.equal(await entity.get(db, entity.missing), null);
    await assert.rejects(entity.upsert(db, { ...entity.key, removed: "false" }), TypeError);
    assert.deepEqual(await entity.get(db, entity.key), cleared);
  });

  test(`${entity.name} updates preserve omitted fields and clear nulls`, async (t) => {
    const db = sqliteD1(t).open();
    db.sqlite.exec("PRAGMA foreign_keys = ON");
    const { key, missing, get, upsert, update } = entity;
    assert.equal(await get(db, missing), null);
    assert.equal(await update(db, missing, {}), null);
    assert.equal(await update(db, missing, { displayName: "missing" }), null);

    const original = { ...key, displayName: null, pictureUrl: null, removed: false };
    assert.deepEqual(await upsert(db, key), original);
    assert.deepEqual(await get(db, key), original);
    assert.deepEqual(await update(db, key, {}), original);

    const filled = {
      ...key,
      displayName: "D'Angelo \u96ea",
      pictureUrl: "https://example.test/'\u732b.png",
      removed: true,
    };
    assert.deepEqual(await update(db, key, filled), filled);

    // No-op patches preserve populated fields and avoid issuing a SQL write.
    const changesBeforeNoop = totalChanges(db);
    assert.deepEqual(await update(db, key, {}), filled);
    assert.deepEqual(
      await update(db, key, {
        displayName: undefined,
        pictureUrl: undefined,
        removed: undefined,
      }),
      filled,
    );
    assert.deepEqual(await update(db, key, missing), filled);
    assert.equal(totalChanges(db), changesBeforeNoop);

    // Single-field updates preserve all other populated non-default fields.
    const renamed = { ...filled, displayName: "Renamed" };
    assert.deepEqual(await update(db, key, { ...missing, displayName: "Renamed" }), renamed);
    assert.equal(await get(db, missing), null);

    const repictured = { ...renamed, pictureUrl: "https://example.test/next.png" };
    assert.deepEqual(
      await update(db, key, { pictureUrl: "https://example.test/next.png" }),
      repictured,
    );

    const restored = { ...repictured, removed: false };
    assert.deepEqual(await update(db, key, { removed: false }), restored);

    // Empty strings are preserved distinctly from null.
    const emptyStrings = { ...restored, displayName: "", pictureUrl: "" };
    assert.deepEqual(await update(db, key, { displayName: "", pictureUrl: "" }), emptyStrings);

    const partiallyCleared = { ...emptyStrings, displayName: null, removed: true };
    assert.deepEqual(await update(db, key, { displayName: null, removed: true }), partiallyCleared);
    const cleared = { ...partiallyCleared, pictureUrl: null };
    assert.deepEqual(await update(db, key, { pictureUrl: null }), cleared);
    assert.deepEqual(await get(db, key), cleared);

    const explicit = {
      ...missing,
      displayName: "Populated",
      pictureUrl: "https://example.test/explicit.png",
      removed: true,
    };
    assert.deepEqual(await upsert(db, explicit), explicit);
    assert.deepEqual(await get(db, missing), explicit);
  });

  test(`${entity.name} rejects invalid keys and field types before touching D1`, async (t) => {
    const db = sqliteD1(t).open();
    const invalidKey = Object.fromEntries(Object.keys(entity.key).map((name) => [name, 42]));
    for (const operation of [
      () => entity.get(db, invalidKey),
      () => entity.upsert(db, invalidKey),
      () => entity.upsert(db, null),
      () => entity.upsert(db, []),
      () => entity.upsert(db, { ...entity.key, displayName: 123 }),
      () => entity.upsert(db, { ...entity.key, pictureUrl: true }),
      () => entity.upsert(db, { ...entity.key, removed: null }),
      () => entity.upsert(db, { ...entity.key, removed: "false" }),
      () => entity.update(db, invalidKey, { displayName: "x" }),
      () => entity.update(db, entity.key, null),
      () => entity.update(db, entity.key, []),
      () => entity.update(db, entity.key, { displayName: 123 }),
      () => entity.update(db, entity.key, { pictureUrl: {} }),
      () => entity.update(db, entity.key, { removed: null }),
      () => entity.update(db, entity.key, { removed: 1 }),
    ]) {
      await assert.rejects(operation, TypeError);
    }
    assert.equal(db.calls, 0);
  });

  test(`${entity.name} APIs independently initialize a fresh database`, async (t) => {
    for (const operation of [
      (db) => entity.get(db, entity.key),
      (db) => entity.upsert(db, entity.key),
      (db) => entity.update(db, entity.key, {}),
      (db) => entity.update(db, entity.key, { removed: true }),
    ]) {
      const db = sqliteD1(t).open();
      await operation(db);
      assert.equal(
        db.rows("SELECT name FROM sqlite_master WHERE name = 'pages_principal_profiles_schema'")
          .length,
        1,
      );
      assert.ok((await migratePrincipalProfiles(db)) > 0);
    }
  });

  test(`${entity.name} operations surface D1 outages after setup`, async (t) => {
    const db = sqliteD1(t).open();
    await readyPrincipalProfiles(db);
    db.mode = "fail";
    for (const operation of [
      () => entity.get(db, entity.key),
      () => entity.upsert(db, entity.key),
      () => entity.update(db, entity.key, {}),
      () => entity.update(db, entity.key, { displayName: "new" }),
    ])
      await assert.rejects(operation(), /injected D1 outage/);
  });
}

test("composite identities isolate agents and organizations without an owner row", async (t) => {
  const db = sqliteD1(t).open();
  db.sqlite.exec("PRAGMA foreign_keys = ON");
  const agents = [
    { ownerPrincipal: "owner:'\u96ea", agentId: "bot", displayName: "one" },
    { ownerPrincipal: "owner:other", agentId: "bot", displayName: "two" },
    { ownerPrincipal: "owner:'\u96ea", agentId: "bot:other", displayName: "three" },
  ];
  const organizations = [
    { namespace: "ns:'\u96ea", organizationId: "org", displayName: "one" },
    { namespace: "ns:other", organizationId: "org", displayName: "two" },
    { namespace: "ns:'\u96ea", organizationId: "org:other", displayName: "three" },
  ];
  for (const agent of agents) await upsertAgent(db, agent);
  for (const organization of organizations) await upsertOrganization(db, organization);
  await updateAgent(db, agents[0].ownerPrincipal, agents[0].agentId, { removed: true });
  await updateOrganization(db, organizations[0].namespace, organizations[0].organizationId, {
    removed: true,
  });
  for (const [index, agent] of agents.entries()) {
    assert.deepEqual(await getAgent(db, agent.ownerPrincipal, agent.agentId), {
      ...agent,
      pictureUrl: null,
      removed: index === 0,
    });
  }
  for (const [index, organization] of organizations.entries()) {
    assert.deepEqual(
      await getOrganization(db, organization.namespace, organization.organizationId),
      {
        ...organization,
        pictureUrl: null,
        removed: index === 0,
      },
    );
  }
  assert.equal(await getUser(db, agents[0].ownerPrincipal), null);
});

test("profiles survive reopening the database and rerunning migrations", async (t) => {
  const { open } = sqliteD1(t);
  const first = open();
  const user = await upsertUser(first, { principal: "user:one", displayName: "Person" });
  const agent = await upsertAgent(first, {
    ownerPrincipal: "user:one",
    agentId: "agent:one",
    displayName: "Agent",
    removed: true,
  });
  const organization = await upsertOrganization(first, {
    namespace: "user:example",
    organizationId: "org:one",
    pictureUrl: "https://example.test/org.png",
  });
  const reopened = open();
  await migratePrincipalProfiles(reopened);
  assert.deepEqual(await getUser(reopened, "user:one"), user);
  assert.deepEqual(await getAgent(reopened, "user:one", "agent:one"), agent);
  assert.deepEqual(await getOrganization(reopened, "user:example", "org:one"), organization);
});

test("removed markers reject values other than zero and one", async (t) => {
  const db = sqliteD1(t).open();
  await migratePrincipalProfiles(db);
  for (const sql of [
    "INSERT INTO pages_users (principal, removed) VALUES ('user', 2)",
    "INSERT INTO pages_agents (owner_principal, agent_id, removed) VALUES ('user', 'agent', 2)",
    "INSERT INTO pages_organizations (namespace, organization_id, removed) VALUES ('ns', 'org', 2)",
  ]) {
    assert.throws(() => db.sqlite.exec(sql), /CHECK constraint failed/);
  }
});
