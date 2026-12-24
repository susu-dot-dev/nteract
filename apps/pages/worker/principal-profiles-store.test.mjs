import assert from "node:assert/strict";
import { test } from "node:test";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import {
  PRINCIPAL_PROFILES_MIGRATIONS,
  compareAndSetProfile,
  getVerifiedAgentProfile,
  getVerifiedAgentProfiles,
  getVersionedVerifiedAgentProfiles,
  getOrganizationProfile,
  getOrganizationProfiles,
  getUserProfile,
  getUserProfiles,
  getVersionedUserProfiles,
  insertProfilesIfAbsent,
  insertVerifiedAgentProfileIfAbsent,
  insertOrganizationProfileIfAbsent,
  insertUserProfileIfAbsent,
  migratePrincipalProfiles,
  readyPrincipalProfiles,
  readProfileRevision,
  readProfileSyncSnapshot,
  updateVerifiedAgentProfile,
  updateOrganizationProfile,
  updateUserProfile,
  upsertVerifiedAgentProfile,
  upsertOrganizationProfile,
  upsertUserProfile,
} from "./principal-profiles-store.ts";

const entities = [
  {
    name: "user",
    table: "pages_users",
    columns: ["principal", "display_name", "picture_url", "removed", "revision"],
    key: { principal: "user:O'Reilly:\u96ea" },
    missing: { principal: "missing" },
    get: (db, key) => getUserProfile(db, key.principal),
    initialize: (db, value) => insertUserProfileIfAbsent(db, value),
    upsert: (db, value) => upsertUserProfile(db, value),
    update: (db, key, patch) => updateUserProfile(db, key.principal, patch),
  },
  {
    name: "agent",
    table: "pages_agents",
    columns: ["agent_id", "owner_principal", "display_name", "picture_url", "removed", "revision"],
    key: {
      ownerPrincipal: "user:O'Reilly:\u96ea",
      agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent:'\u732b"),
    },
    missing: {
      ownerPrincipal: "user:O'Reilly:\u96ea",
      agentId: formatAgentId(IDENTITY_PROVIDER.KILO, "missing"),
    },
    get: (db, key) => getVerifiedAgentProfile(db, key.agentId),
    initialize: (db, value) => insertVerifiedAgentProfileIfAbsent(db, value),
    upsert: (db, value) => upsertVerifiedAgentProfile(db, value),
    update: (db, key, patch) => updateVerifiedAgentProfile(db, key.agentId, patch),
  },
  {
    name: "organization",
    table: "pages_organizations",
    columns: ["provider", "organization_id", "display_name", "picture_url", "removed", "revision"],
    key: { provider: "oidc", organizationId: "org:O'Reilly" },
    missing: { provider: "tailscale", organizationId: "missing" },
    get: (db, key) => getOrganizationProfile(db, key.provider, key.organizationId),
    initialize: (db, value) => insertOrganizationProfileIfAbsent(db, value),
    upsert: (db, value) => upsertOrganizationProfile(db, value),
    update: (db, key, patch) =>
      updateOrganizationProfile(db, key.provider, key.organizationId, patch),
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
  await upsertUserProfile(db, { principal: "user:kept", displayName: "Kept" });
  assert.equal(await migratePrincipalProfiles(db), version);
  await readyPrincipalProfiles(db);
  assert.equal(await migratePrincipalProfiles(db), version);
  assert.deepEqual(db.rows("SELECT * FROM pages_agent_profiles"), legacy);
  assert.equal((await getUserProfile(db, "user:kept")).displayName, "Kept");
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
  assert.deepEqual(
    db
      .rows("PRAGMA table_info(pages_agents)")
      .filter((column) => column.pk)
      .map((column) => column.name),
    ["agent_id"],
  );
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
  assert.deepEqual(await upsertUserProfile(db, { principal: "retry" }), {
    principal: "retry",
    displayName: null,
    pictureUrl: null,
    removed: false,
  });
  assert.ok((await migratePrincipalProfiles(db)) > 0);
});

test("retiring authsu picture observations preserves current profiles and retries atomically", async (t) => {
  const db = sqliteD1(t).open();
  await migratePrincipalProfiles(db);
  await upsertUserProfile(db, {
    principal: "user:authsu:kept",
    displayName: "Current",
    pictureUrl: "https://example.test/current",
    removed: true,
  });
  db.sqlite.exec(`
    CREATE TABLE authsu_profile_pictures (issuer TEXT, principal TEXT, picture TEXT);
    INSERT INTO authsu_profile_pictures VALUES ('https://example.test', 'user:authsu:kept', 'old');
    CREATE TABLE authsu_profile_picture_schema (version INTEGER);
    INSERT INTO authsu_profile_picture_schema VALUES (1);
    DELETE FROM pages_principal_profiles_schema WHERE version >= 2;
  `);
  db.failAt = 1;
  await assert.rejects(migratePrincipalProfiles(db), /injected database failure/);
  assert.equal(db.rows("SELECT * FROM authsu_profile_pictures").length, 1);
  assert.equal(db.rows("SELECT * FROM authsu_profile_picture_schema").length, 1);
  assert.equal(await migratePrincipalProfiles(db), 3);
  assert.deepEqual(
    db.rows("SELECT name FROM sqlite_master WHERE name LIKE 'authsu_profile_picture%'"),
    [],
  );
  assert.deepEqual(await getUserProfile(db, "user:authsu:kept"), {
    principal: "user:authsu:kept",
    displayName: "Current",
    pictureUrl: "https://example.test/current",
    removed: true,
  });
  assert.equal(await migratePrincipalProfiles(db), 3);
});

test("picture cache retirement tolerates partial legacy schema and concurrent migrations", async (t) => {
  const { open } = sqliteD1(t);
  const first = open();
  const second = open();
  await migratePrincipalProfiles(first);
  first.sqlite.exec(`
    CREATE TABLE authsu_profile_picture_schema (version INTEGER);
    DELETE FROM pages_principal_profiles_schema WHERE version >= 2;
  `);
  assert.deepEqual(
    await Promise.all([migratePrincipalProfiles(first), migratePrincipalProfiles(second)]),
    [3, 3],
  );
  assert.deepEqual(
    first.rows("SELECT name FROM sqlite_master WHERE name LIKE 'authsu_profile_picture%'"),
    [],
  );
  assert.equal(
    first.rows("SELECT * FROM pages_principal_profiles_schema WHERE version = 2").length,
    1,
  );
});

test("retiring the Kilo picture cache preserves profiles and rolls back atomically", async (t) => {
  const db = sqliteD1(t).open();
  await migratePrincipalProfiles(db);
  await upsertUserProfile(db, {
    principal: "user:kilo:kept",
    displayName: "Current",
    pictureUrl: "https://example.test/current",
    removed: true,
  });
  db.sqlite.exec(`
    CREATE TABLE pages_profile_pictures (principal TEXT PRIMARY KEY, image_url TEXT, updated_at INTEGER);
    CREATE INDEX pages_profile_pictures_updated_at ON pages_profile_pictures(updated_at);
    INSERT INTO pages_profile_pictures VALUES ('user:kilo:kept', 'https://example.test/old', 42);
    CREATE TABLE pages_profile_pictures_schema (version INTEGER);
    INSERT INTO pages_profile_pictures_schema VALUES (1);
    DELETE FROM pages_principal_profiles_schema WHERE version = 3;
  `);
  db.failAt = 1;
  await assert.rejects(migratePrincipalProfiles(db), /injected database failure/);
  assert.equal(db.rows("SELECT * FROM pages_profile_pictures").length, 1);
  assert.equal(db.rows("SELECT * FROM pages_profile_pictures_schema").length, 1);
  assert.equal(await migratePrincipalProfiles(db), 3);
  assert.deepEqual(
    db.rows("SELECT name FROM sqlite_master WHERE name LIKE 'pages_profile_pictures%'"),
    [],
  );
  assert.deepEqual(await getUserProfile(db, "user:kilo:kept"), {
    principal: "user:kilo:kept",
    displayName: "Current",
    pictureUrl: "https://example.test/current",
    removed: true,
  });
  assert.equal(await migratePrincipalProfiles(db), 3);
});

test("Kilo picture retirement handles partial legacy schema and concurrent migrations", async (t) => {
  const { open } = sqliteD1(t);
  const first = open();
  const second = open();
  await migratePrincipalProfiles(first);
  first.sqlite.exec(`
    CREATE TABLE pages_profile_pictures_schema (version INTEGER);
    DELETE FROM pages_principal_profiles_schema WHERE version = 3;
  `);
  assert.deepEqual(
    await Promise.all([migratePrincipalProfiles(first), migratePrincipalProfiles(second)]),
    [3, 3],
  );
  assert.deepEqual(
    first.rows("SELECT name FROM sqlite_master WHERE name LIKE 'pages_profile_pictures%'"),
    [],
  );
  assert.equal(
    first.rows("SELECT * FROM pages_principal_profiles_schema WHERE version = 3").length,
    1,
  );
});

for (const entity of entities) {
  test(`${entity.name} initializes once across connections and never overwrites existing rows`, async (t) => {
    const { open } = sqliteD1(t);
    const first = open();
    const second = open();
    const original = {
      ...entity.key,
      displayName: "First",
      pictureUrl: "https://example.test/picture",
      removed: true,
    };
    const [a, b] = await Promise.all([
      entity.initialize(first, original),
      entity.initialize(second, { ...entity.key, displayName: "Second" }),
    ]);
    assert.notEqual(a, b);
    const initial = await entity.get(first, entity.key);
    assert.equal(initial.displayName, a ? "First" : "Second");
    await entity.update(first, entity.key, { displayName: "Synced", removed: true });
    const synced = await entity.get(first, entity.key);
    const changes = totalChanges(first);
    assert.equal(await entity.initialize(first, original), false);
    assert.deepEqual(await entity.get(second, entity.key), synced);
    assert.equal(totalChanges(first), changes);
  });

  test(`${entity.name} initialization cannot overwrite a concurrent authoritative upsert`, async (t) => {
    const { open } = sqliteD1(t);
    const first = open();
    const second = open();
    await Promise.all([
      entity.initialize(first, { ...entity.key, displayName: "Initial" }),
      entity.upsert(second, { ...entity.key, displayName: "Synced", removed: true }),
    ]);
    assert.deepEqual(await entity.get(first, entity.key), {
      ...entity.key,
      displayName: "Synced",
      pictureUrl: null,
      removed: true,
    });
  });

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
    const missingKey = entity.name === "agent" ? { agentId: missing.agentId } : missing;
    assert.deepEqual(await update(db, key, missingKey), filled);
    assert.equal(totalChanges(db), changesBeforeNoop);

    // Single-field updates preserve all other populated non-default fields.
    const renamed = { ...filled, displayName: "Renamed" };
    assert.deepEqual(await update(db, key, { ...missingKey, displayName: "Renamed" }), renamed);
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

  test(`${entity.name} rejects empty string identifiers before touching D1`, async (t) => {
    const db = sqliteD1(t).open();
    if (entity.name === "user") {
      const empty = { principal: "" };
      for (const operation of [
        () => entity.get(db, empty),
        () => entity.initialize(db, empty),
        () => entity.upsert(db, empty),
        () => entity.update(db, empty, { displayName: "x" }),
      ]) {
        await assert.rejects(operation, TypeError);
      }
    } else if (entity.name === "agent") {
      const emptyOwner = { ...entity.key, ownerPrincipal: "" };
      for (const operation of [
        () => entity.initialize(db, emptyOwner),
        () => entity.upsert(db, emptyOwner),
        () => entity.update(db, entity.key, { ownerPrincipal: "" }),
      ]) {
        await assert.rejects(operation, TypeError);
      }
    } else {
      const emptyOrg = { ...entity.key, organizationId: "" };
      for (const operation of [
        () => entity.get(db, emptyOrg),
        () => entity.initialize(db, emptyOrg),
        () => entity.upsert(db, emptyOrg),
        () => entity.update(db, emptyOrg, { displayName: "x" }),
      ]) {
        await assert.rejects(operation, TypeError);
      }
    }
    assert.equal(db.calls, 0);
  });

  test(`${entity.name} APIs independently initialize a fresh database`, async (t) => {
    for (const operation of [
      (db) => entity.get(db, entity.key),
      (db) => entity.initialize(db, entity.key),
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
      () => entity.initialize(db, entity.key),
      () => entity.upsert(db, entity.key),
      () => entity.update(db, entity.key, {}),
      () => entity.update(db, entity.key, { displayName: "new" }),
    ])
      await assert.rejects(operation(), /injected D1 outage/);
  });
}

test("qualified agent and composite organization identities isolate providers without an owner row", async (t) => {
  const db = sqliteD1(t).open();
  db.sqlite.exec("PRAGMA foreign_keys = ON");
  const agents = [
    {
      ownerPrincipal: "owner:'\u96ea",
      agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, "bot"),
      displayName: "one",
    },
    {
      ownerPrincipal: "owner:other",
      agentId: formatAgentId(IDENTITY_PROVIDER.KILO, "bot"),
      displayName: "two",
    },
    {
      ownerPrincipal: "owner:'\u96ea",
      agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, "bot:other"),
      displayName: "three",
    },
  ];
  const organizations = [
    { provider: "authsu", organizationId: "org", displayName: "one" },
    { provider: "kilo", organizationId: "org", displayName: "two" },
    { provider: "authsu", organizationId: "org:other", displayName: "three" },
  ];
  for (const agent of agents) await upsertVerifiedAgentProfile(db, agent);
  for (const organization of organizations) await upsertOrganizationProfile(db, organization);
  await updateVerifiedAgentProfile(db, agents[0].agentId, {
    removed: true,
  });
  await updateOrganizationProfile(db, organizations[0].provider, organizations[0].organizationId, {
    removed: true,
  });
  for (const [index, agent] of agents.entries()) {
    assert.deepEqual(await getVerifiedAgentProfile(db, agent.agentId), {
      ...agent,
      pictureUrl: null,
      removed: index === 0,
    });
  }
  for (const [index, organization] of organizations.entries()) {
    assert.deepEqual(
      await getOrganizationProfile(db, organization.provider, organization.organizationId),
      {
        ...organization,
        pictureUrl: null,
        removed: index === 0,
      },
    );
  }
  assert.equal(await getUserProfile(db, agents[0].ownerPrincipal), null);
});

test("profiles survive reopening the database and rerunning migrations", async (t) => {
  const { open } = sqliteD1(t);
  const first = open();
  const user = await upsertUserProfile(first, { principal: "user:one", displayName: "Person" });
  const agent = await upsertVerifiedAgentProfile(first, {
    ownerPrincipal: "user:one",
    agentId: formatAgentId(IDENTITY_PROVIDER.ANACONDA, "agent:one"),
    displayName: "Agent",
    removed: true,
  });
  const organization = await upsertOrganizationProfile(first, {
    provider: "anaconda",
    organizationId: "org:one",
    pictureUrl: "https://example.test/org.png",
  });
  const reopened = open();
  await migratePrincipalProfiles(reopened);
  assert.deepEqual(await getUserProfile(reopened, "user:one"), user);
  assert.deepEqual(await getVerifiedAgentProfile(reopened, agent.agentId), agent);
  assert.deepEqual(await getOrganizationProfile(reopened, "anaconda", "org:one"), organization);
});

test("removed markers reject values other than zero and one", async (t) => {
  const db = sqliteD1(t).open();
  await migratePrincipalProfiles(db);
  for (const sql of [
    "INSERT INTO pages_users (principal, removed) VALUES ('user', 2)",
    "INSERT INTO pages_agents (owner_principal, agent_id, removed) VALUES ('user', 'agent:authsu:bot', 2)",
    "INSERT INTO pages_organizations (provider, organization_id, removed) VALUES ('authsu', 'org', 2)",
  ]) {
    assert.throws(() => db.sqlite.exec(sql), /CHECK constraint failed/);
  }
});

test("profile decoders reject invalid agent IDs and unknown providers returned by D1", async (t) => {
  const db = sqliteD1(t).open();
  await readyPrincipalProfiles(db);
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (sql.startsWith("SELECT agent_id") && sql.includes("FROM pages_agents")) {
      return {
        bind: () => ({
          first: async () => ({
            agentId: "bot",
            ownerPrincipal: "owner",
            displayName: null,
            pictureUrl: null,
            removed: 0,
          }),
        }),
      };
    }
    if (sql.startsWith("SELECT provider") && sql.includes("FROM pages_organizations")) {
      return {
        bind: () => ({
          first: async () => ({
            provider: "unknown",
            organizationId: "org",
            displayName: null,
            pictureUrl: null,
            removed: 0,
          }),
        }),
      };
    }
    return prepare(sql);
  };
  await assert.rejects(
    () => getVerifiedAgentProfile(db, formatAgentId(IDENTITY_PROVIDER.AUTHSU, "bot")),
    /Unexpected SQL value for agentId/,
  );
  await assert.rejects(
    () => getOrganizationProfile(db, "authsu", "org"),
    /Unexpected SQL value for provider/,
  );
});

test("versioned batched profiles carry each row's revision without changing old getters", async (t) => {
  const db = sqliteD1(t).open();
  const principal = "user:person";
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent");
  const missingAgent = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "missing");
  await insertUserProfileIfAbsent(db, { principal, displayName: "Person" });
  await insertVerifiedAgentProfileIfAbsent(db, {
    agentId,
    ownerPrincipal: principal,
    displayName: "Agent",
  });
  const missing = Array.from({ length: 101 }, (_, index) => `missing-${index}`);
  const before = db.calls;
  const users = await getVersionedUserProfiles(db, [principal, principal, ...missing]);
  const agents = await getVersionedVerifiedAgentProfiles(db, [agentId, agentId, missingAgent]);
  assert.equal(db.calls - before, 3, "two user batches and one agent batch");
  assert.deepEqual(users, [
    { principal, displayName: "Person", pictureUrl: null, removed: false, revision: 1 },
  ]);
  assert.deepEqual(agents, [
    {
      agentId,
      ownerPrincipal: principal,
      displayName: "Agent",
      pictureUrl: null,
      removed: false,
      revision: 1,
    },
  ]);
  assert.deepEqual(await getVersionedUserProfiles(db, ["missing"]), []);
  assert.deepEqual(await getVersionedVerifiedAgentProfiles(db, [missingAgent]), []);
  assert.deepEqual(await getUserProfiles(db, [principal]), [
    { principal, displayName: "Person", pictureUrl: null, removed: false },
  ]);
  assert.deepEqual(await getVerifiedAgentProfiles(db, [agentId]), [
    { agentId, ownerPrincipal: principal, displayName: "Agent", pictureUrl: null, removed: false },
  ]);

  assert.equal(
    await compareAndSetProfile(
      db,
      { kind: "user", principal, displayName: "New Person", pictureUrl: null, removed: false },
      1,
    ),
    true,
  );
  assert.equal(
    await compareAndSetProfile(
      db,
      {
        kind: "agent",
        agentId,
        ownerPrincipal: principal,
        displayName: "New Agent",
        pictureUrl: null,
        removed: false,
      },
      1,
    ),
    true,
  );
  assert.equal((await getVersionedUserProfiles(db, [principal]))[0].revision, 2);
  assert.equal((await getVersionedVerifiedAgentProfiles(db, [agentId]))[0].revision, 2);
});

test("versioned batched profile reads reject invalid revisions", async (t) => {
  const db = sqliteD1(t).open();
  await readyPrincipalProfiles(db);
  const prepare = db.prepare.bind(db);
  let revision;
  db.prepare = (sql) =>
    sql.includes("FROM pages_users")
      ? {
          bind: () => ({
            all: async () => ({
              results: [
                { principal: "person", displayName: null, pictureUrl: null, removed: 0, revision },
              ],
            }),
          }),
        }
      : prepare(sql);
  for (revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "1"]) {
    await assert.rejects(getVersionedUserProfiles(db, ["person"]), /Invalid profile revision/);
  }
});

test("versioned batched reads reject unsuccessful or malformed D1 results", async (t) => {
  const db = sqliteD1(t).open();
  await readyPrincipalProfiles(db);
  const prepare = db.prepare.bind(db);
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent");
  let response;
  let queries = 0;
  db.prepare = (sql) => {
    if (!/FROM pages_(users|agents)\b/.test(sql)) return prepare(sql);
    queries++;
    return { bind: () => ({ all: async () => response }) };
  };
  for (response of [
    { success: false, results: [] },
    { success: true },
    { success: true, results: null },
    { success: true, results: {} },
    { success: true, results: [null] },
  ]) {
    const before = queries;
    await assert.rejects(getVersionedUserProfiles(db, ["person"]), /Invalid profile/);
    await assert.rejects(getVersionedVerifiedAgentProfiles(db, [agentId]), /Invalid profile/);
    assert.equal(queries - before, 2, "one query per versioned read");
  }
  response = { success: true, results: [] };
  assert.deepEqual(await getVersionedUserProfiles(db, ["person"]), []);
  assert.deepEqual(await getVersionedVerifiedAgentProfiles(db, [agentId]), []);
  for (response of [{ success: false, results: [] }, {}, { results: [null] }]) {
    assert.deepEqual(await getUserProfiles(db, ["person"]), []);
    assert.deepEqual(await getVerifiedAgentProfiles(db, [agentId]), []);
  }
});

test("insertProfilesIfAbsent batches mixed entities in one D1 call, validates upfront, and preserves existing rows", async (t) => {
  const db = sqliteD1(t).open();
  for (const invalid of [
    { users: [{ principal: "" }] },
    {
      agents: [{ agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent"), ownerPrincipal: "" }],
    },
    {
      users: [{ principal: "user:ok" }],
      organizations: [{ provider: "authsu", organizationId: "" }],
    },
  ]) {
    await assert.rejects(() => insertProfilesIfAbsent(db, invalid), TypeError);
  }
  assert.equal(db.calls, 0);

  await readyPrincipalProfiles(db);
  await upsertOrganizationProfile(db, {
    provider: "kilo",
    organizationId: "org-existing",
    displayName: "Keep Me",
    removed: true,
  });
  const callsBefore = db.calls;
  const inserted = await insertProfilesIfAbsent(db, {
    users: [
      { principal: "user:kilo:ada", displayName: "Ada", pictureUrl: "https://example.test/a.png" },
    ],
    agents: [
      {
        ownerPrincipal: "user:kilo:ada",
        agentId: formatAgentId(IDENTITY_PROVIDER.KILO, "agent-1"),
        displayName: "Bot",
      },
    ],
    organizations: [
      { provider: "kilo", organizationId: "org-existing", displayName: "Overwritten" },
      { provider: "kilo", organizationId: "org-new", displayName: "New Org" },
    ],
  });
  assert.equal(inserted, 3);
  assert.equal(db.calls - callsBefore, 1);
  assert.deepEqual(await getUserProfile(db, "user:kilo:ada"), {
    principal: "user:kilo:ada",
    displayName: "Ada",
    pictureUrl: "https://example.test/a.png",
    removed: false,
  });
  assert.deepEqual(
    await getVerifiedAgentProfile(db, formatAgentId(IDENTITY_PROVIDER.KILO, "agent-1")),
    {
      ownerPrincipal: "user:kilo:ada",
      agentId: formatAgentId(IDENTITY_PROVIDER.KILO, "agent-1"),
      displayName: "Bot",
      pictureUrl: null,
      removed: false,
    },
  );
  assert.deepEqual(await getOrganizationProfile(db, "kilo", "org-existing"), {
    provider: "kilo",
    organizationId: "org-existing",
    displayName: "Keep Me",
    pictureUrl: null,
    removed: true,
  });
  assert.deepEqual(await getOrganizationProfile(db, "kilo", "org-new"), {
    provider: "kilo",
    organizationId: "org-new",
    displayName: "New Org",
    pictureUrl: null,
    removed: false,
  });
});

for (const entity of entities) {
  const kind = entity.name === "organization" ? "org" : entity.name;
  test(`${entity.name} sync snapshot reads display fields with the revision`, async (t) => {
    const db = sqliteD1(t).open();
    const key = { kind, ...entity.key };
    assert.equal(await readProfileSyncSnapshot(db, key), null);
    await entity.initialize(db, { ...entity.key, displayName: "Name", pictureUrl: "picture" });
    assert.deepEqual(await readProfileSyncSnapshot(db, key), {
      revision: 1,
      profile: { displayName: "Name", pictureUrl: "picture", removed: false },
    });
    await compareAndSetProfile(
      db,
      {
        ...key,
        displayName: null,
        pictureUrl: null,
        removed: true,
      },
      1,
    );
    assert.deepEqual(await readProfileSyncSnapshot(db, key), {
      revision: 2,
      profile: { displayName: "Name", pictureUrl: "picture", removed: true },
    });
  });

  test(`${entity.name} CAS fences absent and concurrent observations, including unchanged refreshes`, async (t) => {
    const { open } = sqliteD1(t);
    const first = open();
    const second = open();
    const key = { kind, ...entity.key };
    const observation = { ...key, displayName: "Name", pictureUrl: "picture", removed: false };
    assert.equal(await readProfileRevision(first, key), null);
    assert.equal(await compareAndSetProfile(first, observation, null), true);
    assert.equal(await readProfileRevision(first, key), 1);
    assert.equal(await compareAndSetProfile(second, observation, null), false);
    assert.equal(await compareAndSetProfile(first, observation, 1), true);
    assert.equal(await readProfileRevision(first, key), 2);
    const [a, b] = await Promise.all([
      compareAndSetProfile(first, { ...observation, displayName: "First" }, 2),
      compareAndSetProfile(second, { ...observation, displayName: "Second" }, 2),
    ]);
    assert.notEqual(a, b);
    assert.equal(await readProfileRevision(first, key), 3);
    assert.equal((await entity.get(first, entity.key)).displayName, a ? "First" : "Second");

    const tombstone = { ...observation, displayName: null, pictureUrl: null, removed: true };
    assert.equal(await compareAndSetProfile(first, tombstone, 3), true);
    const removed = await entity.get(first, entity.key);
    assert.equal(removed.displayName, a ? "First" : "Second");
    assert.equal(removed.pictureUrl, "picture");
    assert.equal(removed.removed, true);
    assert.equal(await compareAndSetProfile(first, { ...tombstone, removed: false }, 4), true);
    assert.equal((await entity.get(first, entity.key)).displayName, null);
    assert.equal((await entity.get(first, entity.key)).pictureUrl, null);
    assert.equal(await readProfileRevision(first, key), 5);
  });

  test(`${entity.name} every mutating writer advances the fence and initialization does not`, async (t) => {
    const db = sqliteD1(t).open();
    const key = { kind, ...entity.key };
    const observation = { ...key, displayName: "Synced", pictureUrl: null, removed: false };
    assert.equal(await readProfileRevision(db, key), null);
    assert.equal(await entity.initialize(db, entity.key), true);
    assert.equal(await readProfileRevision(db, key), 1);
    assert.equal(await compareAndSetProfile(db, observation, null), false);
    assert.equal(await entity.initialize(db, entity.key), false);
    assert.equal(
      await insertProfilesIfAbsent(db, {
        [entity.name === "organization" ? "organizations" : `${entity.name}s`]: [entity.key],
      }),
      0,
    );
    assert.equal(await readProfileRevision(db, key), 1);
    assert.equal(
      await insertProfilesIfAbsent(db, {
        [entity.name === "organization" ? "organizations" : `${entity.name}s`]: [entity.missing],
      }),
      1,
    );
    assert.equal(await readProfileRevision(db, { kind, ...entity.missing }), 1);
    await entity.update(db, entity.key, {});
    assert.equal(await readProfileRevision(db, key), 1);
    await entity.update(db, entity.key, { displayName: null });
    assert.equal(await readProfileRevision(db, key), 2);
    await entity.upsert(db, entity.key);
    assert.equal(await readProfileRevision(db, key), 3);
    await entity.upsert(db, entity.key);
    assert.equal(await readProfileRevision(db, key), 4);
    assert.equal(await compareAndSetProfile(db, observation, 1), false);
    assert.equal(await compareAndSetProfile(db, observation, 4), true);
    assert.equal(await readProfileRevision(db, key), 5);
  });

  test(`${entity.name} revision overflow cannot commit a write`, async (t) => {
    const db = sqliteD1(t).open();
    const key = { kind, ...entity.key };
    await entity.initialize(db, entity.key);
    db.sqlite.exec(`UPDATE ${entity.table} SET revision = 9007199254740991`);
    assert.equal(await readProfileRevision(db, key), Number.MAX_SAFE_INTEGER);
    await assert.rejects(
      entity.update(db, entity.key, { displayName: "overflow" }),
      /CHECK constraint failed/,
    );
    await assert.rejects(entity.upsert(db, entity.key), /CHECK constraint failed/);
    await assert.rejects(
      compareAndSetProfile(
        db,
        {
          ...key,
          displayName: "overflow",
          pictureUrl: null,
          removed: false,
        },
        Number.MAX_SAFE_INTEGER,
      ),
      /CHECK constraint failed/,
    );
    assert.equal(await readProfileRevision(db, key), Number.MAX_SAFE_INTEGER);
    assert.equal((await entity.get(db, entity.key)).displayName, null);
  });
}

test("ownerless agent tombstones are isolated by provider and preserve known owner", async (t) => {
  const db = sqliteD1(t).open();
  const first = { kind: "agent", agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, "bot") };
  const second = { kind: "agent", agentId: formatAgentId(IDENTITY_PROVIDER.KILO, "bot") };
  const deleted = { ownerPrincipal: null, displayName: null, pictureUrl: null, removed: true };
  assert.equal(await readProfileRevision(db, first), null);
  assert.equal(await compareAndSetProfile(db, { ...first, ...deleted }, null), true);
  assert.equal(
    await compareAndSetProfile(
      db,
      {
        ...first,
        ownerPrincipal: "old-owner",
        displayName: "Old",
        pictureUrl: null,
        removed: false,
      },
      null,
    ),
    false,
  );
  assert.deepEqual(await getVerifiedAgentProfile(db, first.agentId), {
    agentId: first.agentId,
    ...deleted,
  });
  assert.equal(await getVerifiedAgentProfile(db, second.agentId), null);
  assert.equal(
    await compareAndSetProfile(
      db,
      {
        ...second,
        ownerPrincipal: "owner",
        displayName: "Bot",
        pictureUrl: "picture",
        removed: false,
      },
      null,
    ),
    true,
  );
  assert.equal(await compareAndSetProfile(db, { ...second, ...deleted }, 1), true);
  assert.deepEqual(await getVerifiedAgentProfile(db, second.agentId), {
    agentId: second.agentId,
    ownerPrincipal: "owner",
    displayName: "Bot",
    pictureUrl: "picture",
    removed: true,
  });
  assert.equal(await readProfileRevision(db, first), 1);
  assert.equal(await readProfileRevision(db, second), 2);
  await updateVerifiedAgentProfile(db, second.agentId, { ownerPrincipal: "new-owner" });
  assert.equal((await getVerifiedAgentProfile(db, second.agentId)).ownerPrincipal, "new-owner");
  assert.equal(await readProfileRevision(db, second), 3);
  assert.equal(
    await compareAndSetProfile(
      db,
      {
        ...second,
        ownerPrincipal: null,
        displayName: "Revoked Bot",
        pictureUrl: null,
        removed: true,
      },
      3,
    ),
    true,
  );
  assert.deepEqual(await getVerifiedAgentProfile(db, second.agentId), {
    agentId: second.agentId,
    ownerPrincipal: "new-owner",
    displayName: "Revoked Bot",
    pictureUrl: "picture",
    removed: true,
  });
  await assert.rejects(
    compareAndSetProfile(db, { ...first, ...deleted, removed: false }, 1),
    /CHECK constraint failed/,
  );
  await assert.rejects(
    upsertVerifiedAgentProfile(db, {
      agentId: formatAgentId(IDENTITY_PROVIDER.OIDC, "bot"),
      ownerPrincipal: null,
      removed: false,
    }),
    /CHECK constraint failed/,
  );
});

test("organization CAS revisions are isolated by provider for the same ID", async (t) => {
  const db = sqliteD1(t).open();
  const first = { kind: "org", provider: "authsu", organizationId: "org" };
  const second = { ...first, provider: "kilo" };
  const values = { displayName: "Name", pictureUrl: null, removed: false };
  assert.equal(await compareAndSetProfile(db, { ...first, ...values }, null), true);
  assert.equal(await readProfileRevision(db, second), null);
  assert.equal(await compareAndSetProfile(db, { ...second, ...values }, null), true);
  assert.equal(await compareAndSetProfile(db, { ...first, ...values, removed: true }, 1), true);
  assert.equal(await readProfileRevision(db, first), 2);
  assert.equal(await readProfileRevision(db, second), 1);
  assert.equal((await getOrganizationProfile(db, "kilo", "org")).removed, false);
});

test("a concurrent login insertion conflicts with an absent-revision observation", async (t) => {
  const { open } = sqliteD1(t);
  const login = open();
  const sync = open();
  const key = { kind: "user", principal: "login-user" };
  assert.equal(await readProfileRevision(sync, key), null);
  const [inserted, applied] = await Promise.all([
    insertUserProfileIfAbsent(login, { principal: key.principal, displayName: "Login" }),
    compareAndSetProfile(
      sync,
      {
        ...key,
        displayName: "Synced",
        pictureUrl: null,
        removed: false,
      },
      null,
    ),
  ]);
  assert.notEqual(inserted, applied);
  assert.equal(await readProfileRevision(sync, key), 1);
  assert.equal(
    (await getUserProfile(sync, key.principal)).displayName,
    inserted ? "Login" : "Synced",
  );
});

test("CAS rejects empty identifiers and out-of-range revisions before accessing D1", async (t) => {
  const db = sqliteD1(t).open();
  const key = { kind: "user", principal: "user" };
  const entry = { ...key, displayName: null, pictureUrl: null, removed: false };
  for (const operation of [
    () => readProfileRevision(db, { kind: "user", principal: "" }),
    () => readProfileRevision(db, { kind: "org", provider: "authsu", organizationId: "" }),
    () => compareAndSetProfile(db, entry, 0),
    () => compareAndSetProfile(db, entry, -1),
    () => compareAndSetProfile(db, entry, 1.5),
    () => compareAndSetProfile(db, entry, Number.MAX_SAFE_INTEGER + 1),
    () =>
      compareAndSetProfile(
        db,
        {
          kind: "agent",
          agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, "bot"),
          ownerPrincipal: "",
          displayName: null,
          pictureUrl: null,
          removed: false,
        },
        null,
      ),
  ])
    await assert.rejects(operation, TypeError);
  assert.equal(db.calls, 0);
});

test("CAS reads and writes hold cold schema setup on ctx.waitUntil", async (t) => {
  const db = sqliteD1(t).open();
  const holds = [];
  const ctx = { waitUntil: (promise) => holds.push(promise) };
  const key = { kind: "user", principal: "user:held" };
  assert.equal(await readProfileRevision(db, key, ctx), null);
  assert.equal(holds.length, 1);
  await Promise.all(holds);
  holds.length = 0;
  assert.equal(
    await compareAndSetProfile(
      db,
      { ...key, displayName: "Held", pictureUrl: null, removed: false },
      null,
      ctx,
    ),
    true,
  );
  assert.equal(holds.length, 0);
});

test("batch profile reads deduplicate keys, batch past D1 parameter limits, skip empty input, and isolate org providers", async (t) => {
  const db = sqliteD1(t).open();
  assert.deepEqual(await getUserProfiles(db, []), []);
  assert.deepEqual(await getUserProfiles(db, [""]), []);
  assert.deepEqual(await getVerifiedAgentProfiles(db, []), []);
  assert.deepEqual(await getOrganizationProfiles(db, IDENTITY_PROVIDER.AUTHSU, []), []);
  assert.equal(db.calls, 0, "empty batch reads do not touch D1");

  const principals = Array.from({ length: 105 }, (_, i) => `user:batch:${i}`);
  const agentIds = Array.from({ length: 105 }, (_, i) =>
    formatAgentId(IDENTITY_PROVIDER.AUTHSU, `bot-${i}`),
  );
  await insertProfilesIfAbsent(db, {
    users: principals.map((principal, i) => ({ principal, displayName: `User ${i}` })),
    agents: agentIds.map((agentId, i) => ({
      agentId,
      ownerPrincipal: principals[i],
      displayName: `Bot ${i}`,
    })),
    organizations: [
      {
        provider: IDENTITY_PROVIDER.AUTHSU,
        organizationId: "org-shared",
        displayName: "Authsu Org",
      },
      { provider: IDENTITY_PROVIDER.KILO, organizationId: "org-shared", displayName: "Kilo Org" },
    ],
  });

  const users = await getUserProfiles(db, [...principals, principals[0], ""]);
  assert.equal(users.length, 105);
  assert.equal(users.find((u) => u.principal === "user:batch:104")?.displayName, "User 104");

  const agents = await getVerifiedAgentProfiles(db, [...agentIds, agentIds[0]]);
  assert.equal(agents.length, 105);
  assert.equal(agents.find((a) => a.agentId === agentIds[104])?.displayName, "Bot 104");

  const authsuOrgs = await getOrganizationProfiles(db, IDENTITY_PROVIDER.AUTHSU, [
    "org-shared",
    "org-shared",
  ]);
  assert.deepEqual(authsuOrgs, [
    {
      provider: IDENTITY_PROVIDER.AUTHSU,
      organizationId: "org-shared",
      displayName: "Authsu Org",
      pictureUrl: null,
      removed: false,
    },
  ]);
  const kiloOrgs = await getOrganizationProfiles(db, IDENTITY_PROVIDER.KILO, ["org-shared"]);
  assert.equal(kiloOrgs[0]?.displayName, "Kilo Org");
});
