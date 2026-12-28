import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createServerAppSession,
  oidcDatabase,
  randomSecret,
  sealServerSecret,
  serverSessionContext,
  serverSessionId,
  serverSessionLookup,
  SERVER_SESSION_COOKIE,
} from "@nteract/session";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { formatAgentId } from "../model/agent-id.ts";
import {
  orgProfileKey,
  parseProfileServerMessage,
  userProfileKey,
} from "../model/profile-subject.ts";
import { DEFAULT_PROFILE_SHARD, PROFILE_GRANT_TTL_MS, signProfileGrant } from "./profile-grants.ts";
import {
  getOrganizationProfiles,
  getUserProfile,
  getVerifiedAgentProfiles,
  initializeProfiles,
  listAuthsuProfileSubjects,
  openProfilesSync,
  readProfiles,
  refreshAuthsuSubject,
  upsertProfiles,
} from "./profiles-client.ts";
import { createProfilesFixture, seedUserProfile } from "./profiles-fixture.mjs";
import { authsuRefreshStep } from "./profiles-host.ts";

const SESSION_SECRET = "profiles-host-test-secret-0123456789abcdef";
const ALICE = "user:authsu:019c0000-0000-7000-8000-000000000001";
const BOB = "user:authsu:019c0000-0000-7000-8000-000000000002";
const AGENT_1 = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "019c0000-0000-7000-8000-00000000a001");
const ORG_1 = "019c0000-0000-7000-8000-00000000f001";

function collectMessages(ws) {
  const messages = [];
  ws.addEventListener("message", (event) => {
    const parsed = parseProfileServerMessage(String(event.data));
    if (parsed) messages.push(parsed);
  });
  return messages;
}

async function openClientSocket(fixture, identity) {
  const response = await openProfilesSync(fixture.env, identity);
  assert.equal(response.status, 101);
  const ws = response.webSocket;
  const messages = collectMessages(ws);
  return { ws, messages };
}

test("authsuRefreshStep coalesces concurrent hints into at most one follow-up fetch", () => {
  let state = "idle";
  state = authsuRefreshStep(state, "hint");
  assert.equal(state, "fetching");
  state = authsuRefreshStep(state, "hint");
  assert.equal(state, "fetching-dirty");
  state = authsuRefreshStep(state, "fetched");
  assert.equal(state, "committing-dirty");
  state = authsuRefreshStep(state, "committed");
  assert.equal(state, "fetching");
  state = authsuRefreshStep(state, "fetched");
  assert.equal(state, "committing");
  state = authsuRefreshStep(state, "committed");
  assert.equal(state, "idle");
  assert.equal(authsuRefreshStep("fetching", "failed"), "idle");
});

test("Authsu inventory pages through configured namespace, including tombstones but not foreign or malformed IDs", async (t) => {
  const namespace = "team_%:authsu";
  const fixture = createProfilesFixture(t, {
    installWebSocket: false,
    env: { PAGES_AUTHSU_PRINCIPAL_NAMESPACE: namespace },
  });
  const user1 = "019c0000-0000-7000-8000-000000000001";
  const user2 = "019c0000-0000-7000-8000-000000000002";
  const agent1 = "019c0000-0000-7000-8000-00000000a001";
  await initializeProfiles(fixture.env, {
    users: [
      { principal: `${namespace}:${user1}`, displayName: "One" },
      { principal: `${namespace}:${user2}`, removed: true },
      { principal: `team_AB:authsu:${user1}`, displayName: "Foreign" },
      { principal: `${namespace}:0%broken`, displayName: "Malformed" },
      { principal: `${namespace}:nested:${user1}`, displayName: "Nested" },
    ],
    agents: [
      { agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, agent1), removed: true },
      { agentId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, "0not-a-uuid"), removed: true },
    ],
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_1, removed: true },
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: "0invalid", removed: true },
    ],
  });
  // Legacy non-authsu and malformed rows must not abort a scan.
  fixture.storage.sql.exec(
    "INSERT INTO agents (agent_id, subject_key, removed, updated_at) VALUES (?, ?, 1, 0)",
    `agent:kilo:${agent1}`,
    "legacy-kilo-agent",
  );
  fixture.storage.sql.exec(
    "INSERT INTO organizations (provider, organization_id, subject_key, removed, updated_at) VALUES (?, ?, ?, 1, 0)",
    "kilo",
    ORG_1,
    "legacy-kilo-org",
  );
  fixture.storage.sql.exec(
    "INSERT INTO agents (agent_id, subject_key, removed, updated_at) VALUES (?, ?, 1, 0)",
    "agent:authsu:0%broken",
    "malformed-agent",
  );
  const subjects = [];
  let cursor = null;
  let pages = 0;
  do {
    const page = await listAuthsuProfileSubjects(fixture.env, { cursor, limit: 1 });
    assert.ok(page.subjects.length <= 1);
    subjects.push(...page.subjects);
    cursor = page.nextCursor;
    assert.ok(++pages < 20, "cursor must advance past malformed rows");
  } while (cursor);
  assert.deepEqual(subjects, [
    { kind: "user", id: user1 },
    { kind: "user", id: user2 },
    { kind: "agent", id: agent1 },
    { kind: "org", id: ORG_1 },
  ]);
  await assert.rejects(
    () => listAuthsuProfileSubjects(fixture.env, { limit: 101 }),
    /Invalid inventory limit/,
  );
  await assert.rejects(
    () => listAuthsuProfileSubjects(fixture.env, { limit: 0 }),
    /Invalid inventory limit/,
  );
  await assert.rejects(
    () => listAuthsuProfileSubjects(fixture.env, { cursor: { kind: "user", after: "foreign" } }),
    /Invalid inventory cursor/,
  );
  await assert.rejects(() => listAuthsuProfileSubjects({}, {}), /not configured/);
});

test("Authsu inventory and refresh reject a mismatched expected identity before reading or fetching", async (t) => {
  const identity = { issuer: "https://auth.example", namespace: "user:authsu" };
  let fetches = 0;
  const fixture = createProfilesFixture(t, {
    installWebSocket: false,
    env: { PAGES_AUTHSU_URL: identity.issuer, PAGES_AUTHSU_ADMIN_API_KEY: "secret-admin-key" },
    fetcher: async () => {
      fetches++;
      return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
    },
  });
  await initializeProfiles(fixture.env, { users: [{ principal: ALICE, displayName: "Alice" }] });
  const subject = { kind: "user", id: ALICE.split(":").at(-1) };
  assert.deepEqual(
    (await listAuthsuProfileSubjects(fixture.env, { expectedIdentity: identity })).subjects,
    [subject],
  );
  for (const expectedIdentity of [
    { ...identity, issuer: "https://other.example" },
    { ...identity, namespace: "user:other" },
  ]) {
    const mismatch = (error) => error.status === 409 && error.code === "authsu_identity_mismatch";
    await assert.rejects(
      () => listAuthsuProfileSubjects(fixture.env, { expectedIdentity }),
      mismatch,
    );
    await assert.rejects(
      () => refreshAuthsuSubject(fixture.env, subject, expectedIdentity),
      mismatch,
    );
  }
  await assert.rejects(
    () => listAuthsuProfileSubjects(fixture.env, { expectedIdentity: null }),
    /Invalid expected Authsu identity/,
  );
  await assert.rejects(
    () => refreshAuthsuSubject(fixture.env, subject, { issuer: identity.issuer }),
    /Invalid expected Authsu identity/,
  );
  assert.equal(fetches, 0);
  assert.equal((await getUserProfile(fixture.env, ALICE)).removed, false);
  assert.equal((await refreshAuthsuSubject(fixture.env, subject, identity)).removed, true);
  assert.equal(fetches, 1);
});

test("a backfill refresh rechecks identity before committing even when queue work coalesces", async (t) => {
  const identity = { issuer: "https://auth.example", namespace: "user:authsu" };
  const subject = { kind: "user", id: ALICE.split(":").at(-1) };
  let releaseFetch;
  let signalFetch;
  const started = new Promise((resolve) => {
    signalFetch = resolve;
  });
  const gate = new Promise((resolve) => {
    releaseFetch = resolve;
  });
  const fixture = createProfilesFixture(t, {
    installWebSocket: false,
    env: { PAGES_AUTHSU_URL: identity.issuer, PAGES_AUTHSU_ADMIN_API_KEY: "secret-admin-key" },
    fetcher: async () => {
      signalFetch();
      await gate;
      return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
    },
  });
  await initializeProfiles(fixture.env, { users: [{ principal: ALICE, displayName: "Alice" }] });
  const backfill = refreshAuthsuSubject(fixture.env, subject, identity);
  const rejected = assert.rejects(
    backfill,
    (error) => error.status === 409 && error.code === "authsu_identity_mismatch",
  );
  await started;
  const queue = refreshAuthsuSubject(fixture.env, subject);
  const queueRejected = assert.rejects(
    queue,
    (error) => error.status === 409 && error.code === "authsu_identity_mismatch",
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  fixture.env.PAGES_AUTHSU_URL = "https://other.example";
  releaseFetch();
  await Promise.all([rejected, queueRejected]);
  assert.equal((await getUserProfile(fixture.env, ALICE)).removed, false);
});

test("a backfill joining a queue refresh rechecks identity before its follow-up fetch", async (t) => {
  const identity = { issuer: "https://auth.example", namespace: "user:authsu" };
  const subject = { kind: "user", id: ALICE.split(":").at(-1) };
  let releaseFetch;
  let signalFetch;
  let fetches = 0;
  const started = new Promise((resolve) => {
    signalFetch = resolve;
  });
  const gate = new Promise((resolve) => {
    releaseFetch = resolve;
  });
  const fixture = createProfilesFixture(t, {
    installWebSocket: false,
    env: { PAGES_AUTHSU_URL: identity.issuer, PAGES_AUTHSU_ADMIN_API_KEY: "secret-admin-key" },
    fetcher: async () => {
      fetches++;
      signalFetch();
      await gate;
      return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
    },
  });
  const queue = refreshAuthsuSubject(fixture.env, subject);
  await started;
  const backfill = refreshAuthsuSubject(fixture.env, subject, identity);
  const rejected = assert.rejects(
    backfill,
    (error) => error.status === 409 && error.code === "authsu_identity_mismatch",
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  fixture.env.PAGES_AUTHSU_PRINCIPAL_NAMESPACE = "user:other";
  releaseFetch();
  assert.equal((await queue).removed, true);
  await rejected;
  assert.equal(fetches, 1);
});

test("initializeProfiles is write-once, upsertProfiles updates active rows and preserves tombstones", async (t) => {
  const fixture = createProfilesFixture(t, { installWebSocket: false });
  const env = fixture.env;

  const init = await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Alice", pictureUrl: "https://cdn.example/a.png" }],
    agents: [
      {
        agentId: AGENT_1,
        ownerPrincipal: ALICE,
        displayName: "Helper",
        pictureUrl: "sprite:cat",
      },
    ],
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_1, displayName: "Acme" },
    ],
  });
  assert.deepEqual(init, { users: 1, agents: 1, organizations: 1 });

  // Second initialize is a no-op.
  const secondInit = await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Alice Overwrite" }],
  });
  assert.deepEqual(secondInit, { users: 0, agents: 0, organizations: 0 });
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice");

  // Upsert updates changed displayName while preserving omitted pictureUrl and bumping version.
  const updated = await upsertProfiles(env, {
    users: [{ principal: ALICE, displayName: "Alice Updated" }],
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_1, displayName: "Acme Renamed" },
    ],
  });
  assert.deepEqual(updated, { users: 1, agents: 0, organizations: 1 });

  // Identical upsert is a no-op (version stays 2).
  const noop = await upsertProfiles(env, {
    users: [{ principal: ALICE, displayName: "Alice Updated" }],
  });
  assert.deepEqual(noop, { users: 0, agents: 0, organizations: 0 });

  assert.deepEqual(await getUserProfile(env, ALICE), {
    principal: ALICE,
    displayName: "Alice Updated",
    pictureUrl: "https://cdn.example/a.png",
    removed: false,
  });
  assert.deepEqual(await getVerifiedAgentProfiles(env, [AGENT_1]), [
    {
      agentId: AGENT_1,
      ownerPrincipal: ALICE,
      displayName: "Helper",
      pictureUrl: "sprite:cat",
      removed: false,
    },
  ]);
  assert.deepEqual(await getOrganizationProfiles(env, IDENTITY_PROVIDER.AUTHSU, [ORG_1]), [
    {
      provider: IDENTITY_PROVIDER.AUTHSU,
      organizationId: ORG_1,
      displayName: "Acme Renamed",
      pictureUrl: null,
      removed: false,
    },
  ]);

  const row = fixture.storage.rows("SELECT version FROM users WHERE principal = ?", ALICE)[0];
  assert.equal(row.version, 2);

  // Tombstoned rows remain immutable under sign-in upserts.
  await seedUserProfile(fixture, { principal: ALICE, removed: true });
  const afterTombstone = await upsertProfiles(env, {
    users: [{ principal: ALICE, displayName: "Revived?" }],
  });
  assert.deepEqual(afterTombstone, { users: 0, agents: 0, organizations: 0 });
  assert.equal((await getUserProfile(env, ALICE))?.removed, true);
});

test("validatePictureUrl rejects unsafe URLs at the DO boundary", async (t) => {
  const fixture = createProfilesFixture(t, { installWebSocket: false });
  for (const bad of [
    "javascript:alert(1)",
    "http://example.com/a.png",
    "https://user:pass@example.com/a.png",
    "data:image/png;base64,AAAA",
  ]) {
    await assert.rejects(
      () =>
        initializeProfiles(fixture.env, {
          users: [{ principal: ALICE, displayName: "Bad", pictureUrl: bad }],
        }),
      /Invalid pictureUrl/,
    );
  }
});

test("in-band subscribe authorizes auto + granted keys, performs version delta sync, and fans out live updates across hibernation", async (t) => {
  let now = 1_700_000_000_000;
  const fixture = createProfilesFixture(t, {
    now: () => now,
    env: { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
  });

  await initializeProfiles(fixture.env, {
    users: [
      { principal: ALICE, displayName: "Alice v1", pictureUrl: "https://cdn.example/a1.png" },
      { principal: BOB, displayName: "Bob v1" },
    ],
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_1, displayName: "Org v1" },
    ],
  });

  const aliceKey = await userProfileKey(ALICE);
  const bobKey = await userProfileKey(BOB);
  const orgKey = await orgProfileKey(IDENTITY_PROVIDER.AUTHSU, ORG_1);

  const { ws, messages } = await openClientSocket(fixture, {
    principal: ALICE,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1 }],
    expiresAt: now + 60 * 60 * 1_000,
  });

  // Subscribe with auto: true -> receives Alice + Org v1 snapshot, NOT Bob.
  ws.send(JSON.stringify({ type: "subscribe", auto: true }));
  await fixture.flush();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, "snapshot");
  assert.deepEqual(
    messages[0].profiles.map((p) => [p.key, p.version, p.displayName]).sort(),
    [
      [aliceKey, 1, "Alice v1"],
      [orgKey, 1, "Org v1"],
    ].sort(),
  );

  // Wrong-reader and tampered grants are rejected without leaking Bob.
  const wrongReaderGrant = await signProfileGrant(
    fixture.env,
    { reader: BOB, pageId: "p1", shard: DEFAULT_PROFILE_SHARD, docs: [bobKey] },
    now,
  );
  ws.send(
    JSON.stringify({
      type: "subscribe",
      grants: [wrongReaderGrant.token, "ppg1.bad.token.sig"],
    }),
  );
  await fixture.flush();
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1].profiles, []);
  assert.deepEqual(messages[1].rejectedGrants, [wrongReaderGrant.token, "ppg1.bad.token.sig"]);

  // Valid grant for Bob returns Bob v1 snapshot.
  const bobGrant = await signProfileGrant(
    fixture.env,
    { reader: ALICE, pageId: "p1", shard: DEFAULT_PROFILE_SHARD, docs: [bobKey] },
    now,
  );
  ws.send(JSON.stringify({ type: "subscribe", grants: [bobGrant.token] }));
  await fixture.flush();
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2].profiles, [
    {
      key: bobKey,
      kind: "user",
      version: 1,
      displayName: "Bob v1",
      pictureUrl: null,
      removed: false,
    },
  ]);

  const storeEpoch = messages[2].epoch;
  assert.equal(typeof storeEpoch, "string");
  assert.ok(storeEpoch.length > 0);

  // Re-subscribing with known version 1 WITHOUT an epoch forces a full snapshot.
  ws.send(JSON.stringify({ type: "subscribe", grants: [bobGrant.token], known: { [bobKey]: 1 } }));
  await fixture.flush();
  assert.equal(messages.length, 4);
  assert.equal(messages[3].profiles.length, 1);
  assert.equal(messages[3].profiles[0].displayName, "Bob v1");

  // Re-subscribing with known version 1 AND a mismatched epoch also forces a full snapshot.
  ws.send(
    JSON.stringify({
      type: "subscribe",
      grants: [bobGrant.token],
      epoch: "stale-epoch",
      known: { [bobKey]: 1 },
    }),
  );
  await fixture.flush();
  assert.equal(messages.length, 5);
  assert.equal(messages[4].profiles.length, 1);
  assert.equal(messages[4].profiles[0].displayName, "Bob v1");

  // Re-subscribing with known version 1 AND the matching store epoch transfers zero rows.
  ws.send(
    JSON.stringify({
      type: "subscribe",
      grants: [bobGrant.token],
      epoch: storeEpoch,
      known: { [bobKey]: 1 },
    }),
  );
  await fixture.flush();
  assert.equal(messages.length, 6);
  assert.deepEqual(messages[5].profiles, []);

  // Simulate hibernation cold wake: live update to Bob fans out from SQLite profile_subscriptions.
  await fixture.restart();
  await upsertProfiles(fixture.env, {
    users: [{ principal: BOB, displayName: "Bob v2", pictureUrl: "https://cdn.example/b2.png" }],
  });
  await fixture.flush();
  assert.equal(messages.length, 7);
  assert.equal(messages[6].type, "update");
  assert.deepEqual(messages[6].profiles, [
    {
      key: bobKey,
      kind: "user",
      version: 2,
      displayName: "Bob v2",
      pictureUrl: "https://cdn.example/b2.png",
      removed: false,
    },
  ]);

  // Advance past grant expiry and run alarm -> Bob subscription is pruned so Bob v3 is NOT pushed.
  now += PROFILE_GRANT_TTL_MS + 1_000;
  await fixture.profiles.alarm();
  await upsertProfiles(fixture.env, {
    users: [{ principal: BOB, displayName: "Bob v3" }],
  });
  await fixture.flush();
  assert.equal(messages.length, 7);

  // Unsubscribe removes rows and socket close clears all subscriptions.
  ws.send(JSON.stringify({ type: "unsubscribe", keys: [orgKey] }));
  await fixture.flush();
  ws.close(1000, "done");
  await fixture.flush();
  assert.equal(fixture.storage.rows("SELECT COUNT(*) AS n FROM profile_subscriptions")[0].n, 0);
});

test("refreshAuthsuSubject handles updates, 404 tombstones preserving display fields, and pushes live frames", async (t) => {
  const issuer = "https://auth.example";
  const userId = "019c0000-0000-7000-8000-000000000001";
  let upstream = {
    id: userId,
    name: "Alice One",
    picture: `${issuer}/api/pictures/alice`,
    status: "active",
  };

  const fixture = createProfilesFixture(t, {
    env: {
      NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "secret-admin-key",
    },
    fetcher: async () =>
      upstream
        ? Response.json(upstream)
        : Response.json({ error: { code: "user_not_found" } }, { status: 404 }),
  });

  const { ws, messages } = await openClientSocket(fixture, { principal: ALICE });
  ws.send(JSON.stringify({ type: "subscribe", auto: true }));
  await fixture.flush();

  const first = await refreshAuthsuSubject(fixture.env, { kind: "user", id: userId });
  assert.equal(first.changed, true);
  assert.equal(first.removed, false);
  await fixture.flush();
  assert.equal(messages.at(-1)?.type, "update");
  assert.equal(messages.at(-1)?.profiles[0]?.displayName, "Alice One");

  // 404 tombstone preserves prior displayName & pictureUrl.
  upstream = null;
  const removed = await refreshAuthsuSubject(fixture.env, { kind: "user", id: userId });
  assert.equal(removed.changed, true);
  assert.equal(removed.removed, true);
  await fixture.flush();
  const profile = await getUserProfile(fixture.env, ALICE);
  assert.deepEqual(profile, {
    principal: ALICE,
    displayName: "Alice One",
    pictureUrl: `${issuer}/api/pictures/alice`,
    removed: true,
  });
  assert.equal(messages.at(-1)?.profiles[0]?.removed, true);
  assert.equal(messages.at(-1)?.profiles[0]?.displayName, "Alice One");
});

test("readProfiles returns empty maps when PROFILES is unbound", async () => {
  const result = await readProfiles({}, { principals: [ALICE], agentIds: [AGENT_1] });
  assert.equal(result.users.size, 0);
  assert.equal(result.agents.size, 0);
  assert.equal(result.organizations.size, 0);
});

test("subscribe keeps the grant's own expiry past the socket's and drops writes if socket closes mid-subscribe", async (t) => {
  let now = 1_700_000_000_000;
  const fixture = createProfilesFixture(t, {
    now: () => now,
    env: { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
  });
  await initializeProfiles(fixture.env, {
    users: [{ principal: BOB, displayName: "Bob" }],
  });
  const bobKey = await userProfileKey(BOB);
  const bobGrant = await signProfileGrant(
    fixture.env,
    { reader: ALICE, pageId: "p1", shard: DEFAULT_PROFILE_SHARD, docs: [bobKey] },
    now,
  );

  // The socket expires first. A session renewal can extend it, and the client renews by the
  // grant's expiry, so the row keeps that.
  const shortExp = now + 60_000;
  const { ws, messages } = await openClientSocket(fixture, {
    principal: ALICE,
    expiresAt: shortExp,
  });
  ws.send(JSON.stringify({ type: "subscribe", grants: [bobGrant.token] }));
  await fixture.flush();
  const rows = fixture.storage.rows(
    "SELECT expires_at FROM profile_subscriptions WHERE subject_key = ?",
    bobKey,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].expires_at, bobGrant.exp);
  now = shortExp;
  const sent = messages.length;
  await upsertProfiles(fixture.env, { users: [{ principal: BOB, displayName: "Bob v2" }] });
  await fixture.flush();
  assert.equal(messages.length, sent, "an expired socket receives nothing");
  ws.close(1000, "done");
  await fixture.flush();

  // Closing immediately after sending subscribe must never leave orphaned rows.
  const { ws: racingWs } = await openClientSocket(fixture, {
    principal: ALICE,
    expiresAt: now + 60 * 60 * 1_000,
  });
  racingWs.send(JSON.stringify({ type: "subscribe", auto: true, grants: [bobGrant.token] }));
  racingWs.close(1000, "closing");
  await fixture.flush();
  assert.equal(fixture.storage.rows("SELECT COUNT(*) AS n FROM profile_subscriptions")[0].n, 0);
});

test("oversized socket identity falls back to resident mode instead of failing upgrade", async (t) => {
  const fixture = createProfilesFixture(t, {
    env: { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
  });
  await initializeProfiles(fixture.env, {
    users: [{ principal: ALICE, displayName: "Alice Many Orgs" }],
  });
  const manyOrgs = Array.from({ length: 40 }, (_, i) => ({
    provider: IDENTITY_PROVIDER.AUTHSU,
    id: `org-${String(i).padStart(3, "0")}-padding-to-exceed-attachment-limit`,
  }));
  const { ws, messages } = await openClientSocket(fixture, {
    principal: ALICE,
    organizations: manyOrgs,
  });
  ws.send(JSON.stringify({ type: "subscribe", auto: true }));
  for (let i = 0; i < 40 && messages.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, "snapshot");
  assert.equal(messages[0].profiles[0]?.displayName, "Alice Many Orgs");
});

test("concurrent Authsu refresh hints coalesce into at most one follow-up fetch", async (t) => {
  const issuer = "https://auth.example";
  const userId = "019c0000-0000-7000-8000-000000000001";
  let fetchCount = 0;
  let releaseFirst;
  const firstInFlight = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const fixture = createProfilesFixture(t, {
    env: {
      NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "secret-admin-key",
    },
    fetcher: async () => {
      const n = ++fetchCount;
      if (n === 1) await firstInFlight;
      return Response.json({ id: userId, name: `Alice v${n}`, status: "active" });
    },
  });

  const p1 = refreshAuthsuSubject(fixture.env, { kind: "user", id: userId });
  for (let i = 0; i < 40 && fetchCount === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Three hints while fetch #1 is in flight coalesce into one follow-up fetch #2.
  const p2 = refreshAuthsuSubject(fixture.env, { kind: "user", id: userId });
  const p3 = refreshAuthsuSubject(fixture.env, { kind: "user", id: userId });
  const p4 = refreshAuthsuSubject(fixture.env, { kind: "user", id: userId });
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseFirst();

  const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
  assert.equal(fetchCount, 2);
  assert.equal(r1.changed, true);
  assert.equal(r2.changed, true);
  assert.equal(r3.changed, true);
  assert.equal(r4.changed, true);
  assert.equal((await getUserProfile(fixture.env, ALICE))?.displayName, "Alice v2");
});

test("an Authsu refresh is held past its caller until the profile is committed", async (t) => {
  const userId = "019c0000-0000-7000-8000-000000000001";
  let release;
  const upstream = new Promise((resolve) => {
    release = resolve;
  });
  let fetching = false;
  const fixture = createProfilesFixture(t, {
    env: {
      PAGES_AUTHSU_URL: "https://auth.example",
      PAGES_AUTHSU_ADMIN_API_KEY: "secret-admin-key",
    },
    fetcher: async () => {
      fetching = true;
      await upstream;
      return Response.json({ id: userId, name: "Alice", status: "active" });
    },
  });

  const refresh = refreshAuthsuSubject(fixture.env, { kind: "user", id: userId });
  while (!fetching) await new Promise((resolve) => setTimeout(resolve, 1));
  let held = true;
  const flushed = fixture.flush().then(() => {
    held = false;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(held, true, "ctx.waitUntil holds the refresh while authsu is answering");

  release();
  await flushed;
  assert.equal((await getUserProfile(fixture.env, ALICE))?.displayName, "Alice");
  await refresh;
});

test("organization auto subscriptions respect org lease expiresAt and snapshot recovers version rollbacks", async (t) => {
  const now = 1_700_000_000_000;
  const fixture = createProfilesFixture(t, {
    now: () => now,
    env: { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
  });
  await initializeProfiles(fixture.env, {
    users: [{ principal: ALICE, displayName: "Alice v1" }],
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_1, displayName: "Org 1" },
    ],
  });
  const aliceKey = await userProfileKey(ALICE);
  const orgKey = await orgProfileKey(IDENTITY_PROVIDER.AUTHSU, ORG_1);
  const sessionExp = now + 60 * 60 * 1_000;
  const orgLeaseExp = now + 5 * 60 * 1_000;

  const { ws, messages } = await openClientSocket(fixture, {
    principal: ALICE,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1, expiresAt: orgLeaseExp }],
    expiresAt: sessionExp,
  });

  // Client claims version 20 (e.g. before a store backup restore to v1): server sends v1 + epoch.
  ws.send(JSON.stringify({ type: "subscribe", auto: true, known: { [aliceKey]: 20 } }));
  await fixture.flush();

  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, "snapshot");
  assert.equal(typeof messages[0].epoch, "string");
  assert.equal(messages[0].epoch.length > 0, true);
  const aliceSnap = messages[0].profiles.find((p) => p.key === aliceKey);
  assert.equal(aliceSnap?.version, 1);
  assert.equal(aliceSnap?.displayName, "Alice v1");

  const subByKey = new Map(
    fixture.storage
      .rows("SELECT subject_key, expires_at FROM profile_subscriptions")
      .map((r) => [r.subject_key, r.expires_at]),
  );
  assert.equal(subByKey.get(aliceKey), sessionExp);
  assert.equal(subByKey.get(orgKey), orgLeaseExp);
});

test("chunked SQL queries stay strictly under Cloudflare's 100-parameter limit for >100 subjects", async (t) => {
  const fixture = createProfilesFixture(t, {
    env: { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
  });
  const origExec = fixture.storage.sql.exec.bind(fixture.storage.sql);
  let maxParams = 0;
  fixture.storage.sql.exec = (query, ...params) => {
    if (params.length > maxParams) maxParams = params.length;
    assert.ok(params.length <= 100, `SQL query exceeded 100 bound params (${params.length})`);
    return origExec(query, ...params);
  };

  const orgEntries = Array.from({ length: 110 }, (_, i) => ({
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: `org-${String(i).padStart(3, "0")}`,
    displayName: `Org ${i}`,
  }));
  await initializeProfiles(fixture.env, { organizations: orgEntries });
  const readBack = await readProfiles(fixture.env, {
    organizations: {
      provider: IDENTITY_PROVIDER.AUTHSU,
      ids: orgEntries.map((o) => o.organizationId),
    },
  });
  assert.equal(readBack.organizations.size, 110);

  // Also exercise >100-key fanout + unsubscribe with extra bound parameters.
  const { ws } = await openClientSocket(fixture, {
    principal: ALICE,
    organizations: orgEntries.map((o) => ({ provider: o.provider, id: o.organizationId })),
  });
  ws.send(JSON.stringify({ type: "subscribe", auto: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));

  await upsertProfiles(fixture.env, {
    organizations: orgEntries.map((o, i) => ({ ...o, displayName: `Org Updated ${i}` })),
  });
  const orgKeys = await Promise.all(
    orgEntries.map((o) => orgProfileKey(o.provider, o.organizationId)),
  );
  ws.send(JSON.stringify({ type: "unsubscribe", keys: orgKeys }));
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.ok(maxParams <= 100, `observed max bound params ${maxParams} <= 100`);
});

test("a session renewed while a grant is active keeps the granted profile live past the first expiry", async (t) => {
  const origin = "https://pages-profiles.example";
  const seconds = Math.floor(Date.now() / 1000);
  let now = seconds * 1000;
  const fixture = createProfilesFixture(t, {
    now: () => now,
    env: {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      NOTEBOOK_CLOUD_OIDC_FLOW: "server",
      NOTEBOOK_CLOUD_OIDC_ISSUER: "https://issuer.example",
      NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "oidc-client",
      NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: "user:authsu",
      NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
      DB: sqliteD1(t).open(),
    },
  });
  const { env } = fixture;
  const db = await oidcDatabase(env);
  const token = randomSecret();
  const id = await serverSessionId(env, token);
  const context = serverSessionContext(env, origin);
  const sessionUntil = async (expiresAt) =>
    JSON.stringify(
      await createServerAppSession(
        env,
        {
          principal: ALICE,
          metadata: { provider: "oidc", principalNamespace: "user:authsu" },
        },
        id,
        expiresAt,
        seconds,
      ),
    );
  await db
    .prepare(
      "INSERT INTO oidc_server_sessions (id,context,session_json,sealed,access_expires_at,idle_expires_at,absolute_expires_at) VALUES (?,?,?,?,?,?,?)",
    )
    .bind(
      id,
      context,
      await sessionUntil(seconds + 180),
      await sealServerSecret(env, {}, `session:${id}:${context}`),
      seconds + 180,
      seconds + 7200,
      seconds + 86400,
    )
    .run();
  const sessionCheck = await serverSessionLookup(
    env,
    new Request(origin, { headers: { cookie: `${SERVER_SESSION_COOKIE}=${token}` } }),
  );

  await initializeProfiles(env, { users: [{ principal: BOB, displayName: "Bob v1" }] });
  const grant = await signProfileGrant(
    env,
    {
      reader: ALICE,
      pageId: "p1",
      shard: DEFAULT_PROFILE_SHARD,
      docs: [await userProfileKey(BOB)],
    },
    now,
  );
  const { ws, messages } = await openClientSocket(fixture, {
    principal: ALICE,
    sessionCheck,
    expiresAt: now + 180_000,
  });
  ws.send(JSON.stringify({ type: "subscribe", grants: [grant.token] }));
  await fixture.flush();

  await db
    .prepare("UPDATE oidc_server_sessions SET session_json = ?, access_expires_at = ? WHERE id = ?")
    .bind(await sessionUntil(seconds + 3600), seconds + 3600, id)
    .run();
  now += 61_000;
  await fixture.profiles.alarm();
  // Past the first session expiry, inside the grant's.
  now += 180_000;
  await fixture.profiles.alarm();
  assert.equal(ws.closed, null);
  await upsertProfiles(env, { users: [{ principal: BOB, displayName: "Bob v2" }] });
  await fixture.flush();
  assert.equal(messages.at(-1).type, "update");
  assert.equal(messages.at(-1).profiles[0].displayName, "Bob v2");
});
