import assert from "node:assert/strict";
import { test } from "node:test";
import "fake-indexeddb/auto";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { agentProfileKey, orgProfileKey, userProfileKey } from "../model/profile-subject.ts";
import { DEFAULT_PROFILE_SHARD, signProfileGrant } from "../worker/profile-grants.ts";
import { openProfilesSync, upsertProfiles } from "../worker/profiles-client.ts";
import {
  createProfilesFixture,
  seedOrganizationProfile,
  seedUserProfile,
  seedVerifiedAgentProfile,
} from "../worker/profiles-fixture.mjs";
import { LocalStore } from "./local-store.ts";
import {
  clearProfileLocalCache,
  mergeCachedProfileRecords,
  readCachedProfileRecord,
} from "./profile-local-cache.ts";
import { ProfileSyncClient } from "./profile-sync-client.ts";

const SESSION_SECRET = "profile-sync-client-test-secret-0123456789abcdef";
const READER = "user:authsu:019c0000-0000-7000-8000-000000000001";
const ALICE = "user:authsu:019c0000-0000-7000-8000-000000000002";
const AGENT_1 = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "019c0000-0000-7000-8000-00000000a001");
const ORG_1 = "019c0000-0000-7000-8000-00000000f001";

let dbCounter = 0;
const makeStore = () => new LocalStore({ database: `profile-sync-client-test-${++dbCounter}` });

async function waitFor(predicate, label = "condition", timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createHarness(
  t,
  {
    admittedUsers = [ALICE],
    admittedActors = [{ principal: ALICE, actorId: AGENT_1 }],
    organizations = [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1 }],
    now = () => Date.now(),
    failGrantStatus = null,
  } = {},
) {
  const fixture = createProfilesFixture(t, {
    now,
    env: { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
  });
  let grantCalls = 0;
  let socketCount = 0;
  const sockets = [];

  const mockFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith("/profile-grants")) {
      grantCalls++;
      if (failGrantStatus !== null) {
        return new Response(JSON.stringify({ error: "failed" }), { status: failGrantStatus });
      }
      const body = JSON.parse(init.body);
      const users = {};
      const notAdmittedPrincipals = [];
      for (const p of body.principals ?? []) {
        if (admittedUsers.includes(p)) users[p] = await userProfileKey(p);
        else notAdmittedPrincipals.push(p);
      }
      const agentPairs = {};
      const okActors = [];
      const badActors = [];
      for (const a of body.actors ?? []) {
        if (admittedActors.some((x) => x.principal === a.principal && x.actorId === a.actorId)) {
          agentPairs[JSON.stringify([a.principal, a.actorId])] = await agentProfileKey(a.actorId);
          okActors.push(a);
        } else {
          badActors.push(a);
        }
      }
      const docs = [...new Set([...Object.values(users), ...Object.values(agentPairs)])];
      let grant = null;
      let exp = null;
      if (docs.length > 0) {
        const signed = await signProfileGrant(
          fixture.env,
          { reader: READER, pageId: "page-1", shard: DEFAULT_PROFILE_SHARD, docs },
          now(),
        );
        grant = signed.token;
        exp = signed.exp;
      }
      return Response.json({
        shard: DEFAULT_PROFILE_SHARD,
        grant,
        exp,
        keys: { users, agentPairs },
        readerPrincipal: READER,
        admittedActors: okActors,
        notAdmitted: { principals: notAdmittedPrincipals, actors: badActors },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const createSocket = () => {
    socketCount++;
    const pair = new WebSocketPair();
    const clientWs = pair[0];
    // Connect through real Profiles DO openProfilesSync asynchronously after returning the client end.
    void openProfilesSync(fixture.env, {
      principal: READER,
      organizations,
    }).then((response) => {
      const doClient = response.webSocket;
      // Bridge messages bidirectionally between clientWs and doClient.
      pair[1].addEventListener("message", (event) => doClient.send(event.data));
      pair[1].addEventListener("close", (event) => doClient.close(event.code, event.reason));
      doClient.addEventListener("message", (event) => pair[1].send(event.data));
      doClient.addEventListener("close", (event) => pair[1].close(event.code, event.reason));
      // Replay any messages sent before bridge attached.
      for (const queued of pair[1].sent.splice(0)) doClient.send(queued);
    });
    sockets.push({ client: clientWs, server: pair[1] });
    return clientWs;
  };

  return {
    fixture,
    mockFetch,
    createSocket,
    get grantCalls() {
      return grantCalls;
    },
    get socketCount() {
      return socketCount;
    },
    sockets,
  };
}

test("Home/shell mode (no pageId) streams live self and organization updates with zero grant HTTP calls", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);

  await seedUserProfile(h.fixture, {
    principal: READER,
    displayName: "Reader One",
    pictureUrl: "https://cdn.example/r1.png",
  });
  await seedOrganizationProfile(h.fixture, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_1,
    displayName: "Acme One",
  });

  const client = new ProfileSyncClient({
    readerPrincipal: READER,
    includeSelf: true,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1 }],
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();

  await waitFor(
    () =>
      client.snapshot.users[READER]?.displayName === "Reader One" &&
      client.snapshot.organizations?.[ORG_1]?.displayName === "Acme One",
    "initial auto snapshot",
  );
  assert.equal(h.grantCalls, 0);

  // Live update pushes over the WebSocket without re-fetching.
  await upsertProfiles(h.fixture.env, {
    users: [{ principal: READER, displayName: "Reader Two" }],
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_1, displayName: "Acme Two" },
    ],
  });
  await waitFor(
    () =>
      client.snapshot.users[READER]?.displayName === "Reader Two" &&
      client.snapshot.organizations?.[ORG_1]?.displayName === "Acme Two",
    "live self+org push",
  );

  // Verify persisted into plain JSON LocalStore cache at version 2.
  const readerKey = await userProfileKey(READER);
  await waitFor(async () => {
    const rec = await readCachedProfileRecord(store, READER, readerKey);
    return rec?.version === 2;
  }, "cached v2");
  const cached = await readCachedProfileRecord(store, READER, readerKey);
  assert.equal(cached?.displayName, "Reader Two");
  assert.equal(cached?.version, 2);
});

test("Page mode syncs admitted users and agents, hydrates offline from cache, and enforces ownerPrincipal", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);

  await seedUserProfile(h.fixture, { principal: ALICE, displayName: "Alice Live" });
  await seedVerifiedAgentProfile(h.fixture, {
    agentId: AGENT_1,
    ownerPrincipal: ALICE,
    displayName: "Agent Live",
    pictureUrl: "sprite:fox",
  });

  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({
    principals: [ALICE],
    actors: [{ principal: ALICE, actorId: AGENT_1 }],
  });

  await waitFor(
    () =>
      client.snapshot.users[ALICE]?.displayName === "Alice Live" &&
      client.snapshot.agents[AGENT_1]?.displayName === "Agent Live",
    "page profile snapshot",
  );

  // Offline boot hydrates immediately from IndexedDB without network.
  const offlineClient = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    fetch: async () => {
      throw new Error("offline");
    },
    createSocket: () => {
      throw new Error("offline");
    },
    store,
  });
  t.after(() => offlineClient.stop());
  offlineClient.start();
  offlineClient.setTargets({
    principals: [ALICE],
    actors: [
      { principal: ALICE, actorId: AGENT_1 },
      { principal: "user:authsu:forged-owner", actorId: AGENT_1 },
    ],
  });

  await waitFor(
    () =>
      offlineClient.snapshot.users[ALICE]?.displayName === "Alice Live" &&
      offlineClient.snapshot.agentPairs?.[JSON.stringify([ALICE, AGENT_1])]?.displayName ===
        "Agent Live",
    "offline cache hydration",
  );
  // Mismatched ownerPrincipal is never projected even from local cache.
  assert.equal(
    offlineClient.snapshot.agentPairs?.[JSON.stringify(["user:authsu:forged-owner", AGENT_1])],
    undefined,
  );
});

test("transient 503 enters retrying state with timer and 403 revokes grantState", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  let status = 503;
  const h = createHarness(t);
  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    fetch: async (url, init) => {
      if (status !== 200) return new Response("err", { status });
      return h.mockFetch(url, init);
    },
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });

  await waitFor(() => client.grantState.status === "retrying", "retrying state after 503");

  // 403 revokes grantState cleanly.
  status = 403;
  client.setTargets({ principals: [ALICE, "user:authsu:other"], actors: [] });
  await waitFor(() => client.grantState.status === "revoked", "revoked state after 403");
});

test("negative admissions expire after TTL and are cleared when targets change", async (t) => {
  let now = 1_700_000_000_000;
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t, { admittedUsers: [], admittedActors: [], now: () => now });

  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
    now: () => now,
    negativeAdmissionTtlMs: 5_000,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });

  await waitFor(() => client.notAdmitted.principals.includes(ALICE), "notAdmitted recorded");
  now += 6_000;
  assert.deepEqual(client.notAdmitted.principals, []);
});

test("4401 refreshes the session and reconnects for the same reader", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  let refreshes = 0;
  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    includeSelf: true,
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    refreshSession: async () => {
      refreshes++;
      return { identity: { principal: READER } };
    },
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(
    () => client.shardState().status === "connected" && client.grantState.status === "granted",
    "connected with a grant",
  );
  h.sockets[0].server.close(4401, "sign_in_required");
  await waitFor(
    () => h.socketCount === 2 && client.shardState().status === "connected",
    "reconnected after the session refresh",
    4_000,
  );
  assert.equal(refreshes, 1);
  assert.equal(client.grantState.status, "granted");
});

test("a 401 grant request refreshes the session and retries", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  let signedIn = false;
  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    fetch: async (url, init) =>
      signedIn ? h.mockFetch(url, init) : new Response("{}", { status: 401 }),
    createSocket: h.createSocket,
    refreshSession: async () => {
      signedIn = true;
      return { identity: { principal: READER } };
    },
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.grantState.status === "granted", "granted after a refresh", 5_000);
});

test("4401 stops sync only when the session check finds the reader signed out", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  await seedUserProfile(h.fixture, { principal: READER, displayName: "Reader" });

  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    includeSelf: true,
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    refreshSession: async () => ({ identity: null }),
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });

  await waitFor(() => client.shardState().status === "connected", "connected shard");
  h.sockets[0].server.close(4401, "sign_in_required");

  await waitFor(
    () => client.shardState().status === "fatal" && client.grantState.status === "revoked",
    "fatal shard + revoked grants on 4401",
  );
  const countBefore = h.socketCount;
  client.setTargets({ principals: [ALICE, "user:authsu:new"], actors: [] });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(h.socketCount, countBefore, "fatal shard must not restart");
});

test("seed cache uses matching store epoch for delta sync and replaces stale/un-epoched records on cold start", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  await seedOrganizationProfile(h.fixture, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_1,
    displayName: "Server Org v1",
  });
  const orgKey = await orgProfileKey(IDENTITY_PROVIDER.AUTHSU, ORG_1);
  const storeEpoch = h.fixture.storage.rows(
    "SELECT value FROM profiles_meta WHERE key = 'store_epoch'",
  )[0]?.value;
  assert.equal(typeof storeEpoch, "string");

  // 1. Cached record with NO epoch (legacy/cold start with unknown epoch) and same version 1:
  //    server ignores `known` and sends full snapshot; client overwrites stale v1 in memory & IndexedDB.
  await mergeCachedProfileRecords(store, READER, [
    {
      key: orgKey,
      kind: "org",
      version: 1,
      displayName: "Stale Unknown-Epoch Org",
      pictureUrl: null,
      removed: false,
    },
  ]);

  const client1 = new ProfileSyncClient({
    readerPrincipal: READER,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1 }],
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client1.stop());
  client1.start();
  await waitFor(
    () =>
      client1.shardState().status === "connected" &&
      client1.snapshot.organizations?.[ORG_1]?.displayName === "Server Org v1",
    "un-epoched same-version cache replaced by server snapshot",
  );
  await waitFor(
    async () => (await readCachedProfileRecord(store, READER, orgKey))?.epoch === storeEpoch,
    "store epoch persisted to IndexedDB",
  );
  client1.stop();

  // 2. Cached record with MATCHING epoch keeps 0-row delta sync on cold start.
  await mergeCachedProfileRecords(
    store,
    READER,
    [
      {
        key: orgKey,
        kind: "org",
        version: 1,
        displayName: "Cached Same-Epoch Org",
        pictureUrl: null,
        removed: false,
      },
    ],
    { forceReplace: true, epoch: storeEpoch },
  );
  const client2 = new ProfileSyncClient({
    readerPrincipal: READER,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1 }],
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client2.stop());
  client2.start();
  await waitFor(
    () =>
      client2.shardState().status === "connected" &&
      client2.snapshot.organizations?.[ORG_1]?.displayName === "Cached Same-Epoch Org",
    "hydrated matching-epoch cached org",
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(client2.snapshot.organizations?.[ORG_1]?.displayName, "Cached Same-Epoch Org");
  client2.stop();

  // 3. Cached record with MISMATCHED epoch (DO reset/restore) replaces same-version value.
  await mergeCachedProfileRecords(
    store,
    READER,
    [
      {
        key: orgKey,
        kind: "org",
        version: 1,
        displayName: "Pre-Reset Org",
        pictureUrl: null,
        removed: false,
      },
    ],
    { forceReplace: true, epoch: "old-reset-epoch" },
  );
  const client3 = new ProfileSyncClient({
    readerPrincipal: READER,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1 }],
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client3.stop());
  client3.start();
  await waitFor(
    () => client3.snapshot.organizations?.[ORG_1]?.displayName === "Server Org v1",
    "mismatched-epoch same-version cache replaced by full snapshot",
  );
  await waitFor(
    async () => (await readCachedProfileRecord(store, READER, orgKey))?.epoch === storeEpoch,
    "updated epoch persisted to IndexedDB",
  );
});

test("in-flight admission coalesces concurrent target additions without aborting first batch", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const BOB = "user:authsu:019c0000-0000-7000-8000-000000000003";
  const h = createHarness(t, { admittedUsers: [ALICE, BOB] });
  await seedUserProfile(h.fixture, { principal: ALICE, displayName: "Alice" });
  await seedUserProfile(h.fixture, { principal: BOB, displayName: "Bob" });

  let releaseFirst;
  let calls = 0;
  let activeCalls = 0;
  let maxConcurrent = 0;
  const serializedFetch = async (url, init) => {
    calls++;
    activeCalls++;
    maxConcurrent = Math.max(maxConcurrent, activeCalls);
    try {
      if (calls === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      return await h.mockFetch(url, init);
    } finally {
      activeCalls--;
    }
  };

  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    fetch: serializedFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => typeof releaseFirst === "function", "first grant request in flight");

  // Adding BOB while ALICE is admitting sets dirty=true without launching a concurrent fetch.
  client.setTargets({ principals: [ALICE, BOB], actors: [] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1, "must not start concurrent grant request while admitting");
  assert.equal(maxConcurrent, 1);

  releaseFirst();
  await waitFor(
    () =>
      client.snapshot.users[ALICE]?.displayName === "Alice" &&
      client.snapshot.users[BOB]?.displayName === "Bob",
    "both Alice and Bob synced after coalesced follow-up",
  );
  assert.equal(calls, 2);
  assert.equal(maxConcurrent, 1);
});

test("revoked access and notAdmitted hide cached Page profiles, and null-owner agents never project", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const aliceKey = await userProfileKey(ALICE);
  const agentKey = await agentProfileKey(AGENT_1);

  // Pre-seed cache with Alice (from another Page) and a tombstoned agent with null ownerPrincipal.
  await mergeCachedProfileRecords(store, READER, [
    {
      key: aliceKey,
      kind: "user",
      version: 2,
      displayName: "Alice From Other Page",
      pictureUrl: null,
      removed: false,
    },
    {
      key: agentKey,
      kind: "agent",
      version: 1,
      ownerPrincipal: null,
      displayName: "Orphan Agent",
      pictureUrl: null,
      removed: true,
    },
  ]);

  const h = createHarness(t, { admittedUsers: [], admittedActors: [] });
  await seedUserProfile(h.fixture, { principal: READER, displayName: "Reader Self" });

  const client = new ProfileSyncClient({
    pageId: "page-restricted",
    readerPrincipal: READER,
    includeSelf: true,
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({
    principals: [ALICE],
    actors: [{ principal: ALICE, actorId: AGENT_1 }],
  });

  // Once server returns Alice in notAdmitted, cached Alice must be hidden while self stays visible.
  await waitFor(
    () =>
      client.notAdmitted.principals.includes(ALICE) &&
      client.snapshot.users[READER]?.displayName === "Reader Self",
    "notAdmitted applied",
  );
  assert.equal(client.snapshot.users[ALICE], undefined);
  assert.equal(client.snapshot.agentPairs?.[JSON.stringify([ALICE, AGENT_1])], undefined);

  // On 403 revocation, previously admitted Page users disappear immediately while self stays.
  let revoke = false;
  const h2 = createHarness(t, { admittedUsers: [ALICE] });
  await seedUserProfile(h2.fixture, { principal: READER, displayName: "Reader Self" });
  await seedUserProfile(h2.fixture, { principal: ALICE, displayName: "Alice Page" });
  const c2 = new ProfileSyncClient({
    pageId: "page-revoked",
    readerPrincipal: READER,
    includeSelf: true,
    fetch: async (url, init) => {
      if (revoke) return new Response("forbidden", { status: 403 });
      return h2.mockFetch(url, init);
    },
    createSocket: h2.createSocket,
    store,
  });
  t.after(() => c2.stop());
  c2.start();
  c2.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => c2.snapshot.users[ALICE]?.displayName === "Alice Page", "Alice admitted");

  revoke = true;
  c2.setTargets({ principals: [ALICE, "user:authsu:trigger"], actors: [] });
  await waitFor(() => c2.grantState.status === "revoked", "grant revoked");
  assert.equal(c2.snapshot.users[ALICE], undefined, "revoked Page author must be hidden");
  assert.equal(c2.snapshot.users[READER]?.displayName, "Reader Self", "self remains visible");
});

test("setPage switches Page scope cleanly while reusing one WebSocket and keeping self+org live", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const BOB = "user:authsu:019c0000-0000-7000-8000-000000000003";
  const h = createHarness(t, { admittedUsers: [ALICE, BOB] });

  await seedUserProfile(h.fixture, { principal: READER, displayName: "Reader" });
  await seedOrganizationProfile(h.fixture, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_1,
    displayName: "Acme Org",
  });
  await seedUserProfile(h.fixture, { principal: ALICE, displayName: "Alice" });
  await seedUserProfile(h.fixture, { principal: BOB, displayName: "Bob" });

  const client = new ProfileSyncClient({
    readerPrincipal: READER,
    includeSelf: true,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1 }],
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();

  await waitFor(
    () =>
      client.snapshot.users[READER]?.displayName === "Reader" &&
      client.snapshot.organizations?.[ORG_1]?.displayName === "Acme Org",
    "Home self+org loaded",
  );
  assert.equal(h.socketCount, 1);

  // Navigate Home -> Page 1 (Alice).
  client.setPage("page-1");
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.snapshot.users[ALICE]?.displayName === "Alice", "Page 1 Alice loaded");
  assert.equal(h.socketCount, 1, "must reuse existing shard WebSocket across Home -> Page");

  // Navigate Page 1 -> Page 2 (Bob): Alice disappears immediately, self+org stay, same WS reused.
  client.setPage("page-2");
  assert.equal(client.snapshot.users[ALICE], undefined);
  assert.equal(client.snapshot.users[READER]?.displayName, "Reader");
  assert.equal(client.snapshot.organizations?.[ORG_1]?.displayName, "Acme Org");

  client.setTargets({ principals: [BOB], actors: [] });
  await waitFor(() => client.snapshot.users[BOB]?.displayName === "Bob", "Page 2 Bob loaded");
  assert.equal(h.socketCount, 1, "must reuse existing shard WebSocket across Page -> Page");

  // Removing organization drops it from snapshot cleanly.
  client.setOrganizations([]);
  await waitFor(() => client.snapshot.organizations === undefined, "org removed from snapshot");
});

test("malformed 200 grant payload retries instead of permanently revoking", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    fetch: async () => Response.json({ invalid: true }),
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.grantState.status === "retrying", "malformed 200 enters retrying");
});

test("negative admission TTL automatically retries and resolves when subject becomes admitted", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  let admitAlice = false;
  const h = createHarness(t, { admittedUsers: [ALICE] });
  await seedUserProfile(h.fixture, { principal: ALICE, displayName: "Alice Newly Visible" });

  const client = new ProfileSyncClient({
    pageId: "page-neg-retry",
    readerPrincipal: READER,
    negativeAdmissionTtlMs: 80,
    fetch: async (url, init) => {
      if (!admitAlice) {
        return Response.json({
          readerPrincipal: READER,
          shard: DEFAULT_PROFILE_SHARD,
          grant: null,
          exp: null,
          keys: { users: {}, agentPairs: {} },
          admittedActors: [],
          notAdmitted: { principals: [ALICE], actors: [], agents: [] },
        });
      }
      return h.mockFetch(url, init);
    },
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });

  await waitFor(() => client.notAdmitted.principals.includes(ALICE), "Alice initially notAdmitted");
  // Become admissible before TTL expires; timer automatically retries without any target change.
  admitAlice = true;
  await waitFor(
    () => client.snapshot.users[ALICE]?.displayName === "Alice Newly Visible",
    "Alice resolved after negative TTL retry",
  );
});

test("snapshot.missing evicts stale cached records from memory and IndexedDB", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const aliceKey = await userProfileKey(ALICE);
  await mergeCachedProfileRecords(store, READER, [
    {
      key: aliceKey,
      kind: "user",
      version: 5,
      displayName: "Stale Ghost Alice",
      pictureUrl: null,
      removed: false,
    },
  ]);

  // Fixture has NO row for ALICE, so subscribe snapshot returns `missing: [aliceKey]`.
  const h = createHarness(t, { admittedUsers: [ALICE] });
  const client = new ProfileSyncClient({
    pageId: "page-missing",
    readerPrincipal: READER,
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });

  await waitFor(
    () => client.grantState.status === "granted" && client.snapshot.users[ALICE] === undefined,
    "missing key evicted from snapshot",
  );
  await waitFor(
    async () => (await readCachedProfileRecord(store, READER, aliceKey)) === null,
    "missing key deleted from IndexedDB",
  );
});

test("removing a target unsubscribes it on the DO and revokes local admission", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const BOB = "user:authsu:019c0000-0000-7000-8000-000000000003";
  const h = createHarness(t, { admittedUsers: [ALICE, BOB] });
  await seedUserProfile(h.fixture, { principal: ALICE, displayName: "Alice" });
  await seedUserProfile(h.fixture, { principal: BOB, displayName: "Bob" });
  const aliceKey = await userProfileKey(ALICE);
  const bobKey = await userProfileKey(BOB);

  const client = new ProfileSyncClient({
    pageId: "page-drop",
    readerPrincipal: READER,
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE, BOB], actors: [] });
  await waitFor(
    () =>
      client.snapshot.users[ALICE]?.displayName === "Alice" &&
      client.snapshot.users[BOB]?.displayName === "Bob",
    "Alice and Bob subscribed",
  );

  // Drop ALICE from targets -> server unsubscribes aliceKey while keeping bobKey,
  // discards the partial [ALICE, BOB] grant, and reacquires a clean [BOB] grant so
  // reconnecting the WebSocket never re-subscribes ALICE.
  const callsBeforeDrop = h.grantCalls;
  client.setTargets({ principals: [BOB], actors: [] });
  assert.equal(client.snapshot.users[ALICE], undefined);
  await waitFor(() => {
    const keys = h.fixture.storage
      .rows("SELECT subject_key FROM profile_subscriptions")
      .map((r) => r.subject_key);
    return !keys.includes(aliceKey) && keys.includes(bobKey) && h.grantCalls > callsBeforeDrop;
  }, "aliceKey unsubscribed and Bob grant reacquired");
  await waitFor(() => client.grantState.status === "granted", "clean Bob grant settled");

  // Force a WebSocket drop & reconnect (non-fatal close code 4000).
  const socketsBefore = h.socketCount;
  h.sockets.at(-1).server.close(4000, "simulated_drop");
  await waitFor(
    () => h.socketCount > socketsBefore && client.shardState().status === "connected",
    "reconnected after drop",
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  const keysAfterReconnect = h.fixture.storage
    .rows("SELECT subject_key FROM profile_subscriptions")
    .map((r) => r.subject_key);
  assert.equal(
    keysAfterReconnect.includes(aliceKey),
    false,
    "removed Alice must not replay on reconnect",
  );
  assert.equal(keysAfterReconnect.includes(bobKey), true, "Bob remains subscribed after reconnect");
});

test("navigation during response.json() aborts and fences stale Page A admission (resolve and reject)", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t, { admittedUsers: [ALICE] });
  await seedUserProfile(h.fixture, { principal: ALICE, displayName: "Alice" });
  const aliceKey = await userProfileKey(ALICE);

  let releaseJsonA;
  let signalA;
  let pageBCalls = 0;
  const delayedBodyFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname.includes("/page-a/")) {
      signalA = init.signal;
      const real = await h.mockFetch(url, init);
      const payload = await real.json();
      return {
        ok: true,
        status: 200,
        json: () =>
          new Promise((resolve) => {
            releaseJsonA = () => resolve(payload);
          }),
      };
    }
    if (pathname.includes("/page-b/")) {
      pageBCalls++;
      // Page B refuses ALICE (notAdmitted).
      return Response.json({
        shard: DEFAULT_PROFILE_SHARD,
        grant: null,
        exp: null,
        keys: { users: {}, agentPairs: {} },
        readerPrincipal: READER,
        admittedActors: [],
        notAdmitted: { principals: [ALICE], actors: [] },
      });
    }
    return h.mockFetch(url, init);
  };

  const client = new ProfileSyncClient({
    pageId: "page-a",
    readerPrincipal: READER,
    includeSelf: true,
    fetch: delayedBodyFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => typeof releaseJsonA === "function", "Page A response.json() suspended");

  // Navigate from Page A to Page B while Page A's body is still loading.
  client.setPage("page-b");
  assert.equal(signalA.aborted, true, "Page A AbortController aborted on setPage");

  // Now Page A's body finally resolves -> must NOT attach A's grant or mark Alice admitted on B.
  releaseJsonA();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const subKeys = h.fixture.storage
    .rows("SELECT subject_key FROM profile_subscriptions")
    .map((r) => r.subject_key);
  assert.equal(
    subKeys.includes(aliceKey),
    false,
    "Page A grant must not attach after navigating to B",
  );

  // Setting ALICE as a target on Page B must make Page B's own admission request.
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => pageBCalls === 1, "Page B issues its own admission request");
  await waitFor(
    () => client.notAdmitted.principals.includes(ALICE),
    "Page B enforces its own notAdmitted",
  );

  // Error path: rejecting body from Page B after navigating to Page C must not put Page C in retrying.
  let rejectJsonB;
  const rejectBodyFetch = async (url) => {
    if (new URL(url).pathname.includes("/page-c/")) {
      return {
        ok: true,
        status: 200,
        json: () =>
          new Promise((_, reject) => {
            rejectJsonB = () => reject(new Error("aborted body"));
          }),
      };
    }
    return h.mockFetch(url);
  };
  const client2 = new ProfileSyncClient({
    pageId: "page-c",
    readerPrincipal: READER,
    fetch: rejectBodyFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client2.stop());
  client2.start();
  client2.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => typeof rejectJsonB === "function", "Page C body suspended");
  client2.setPage("page-d");
  rejectJsonB();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(client2.grantState.status, "idle", "stale body rejection must not fail Page D");
});

test("recoverable subscribe_failed reconnects and recovers; invalid_message fails closed and surfaces error", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  await seedUserProfile(h.fixture, { principal: READER, displayName: "Reader Live" });

  // 1. First socket replies with subscribe_failed instead of forwarding to DO; second succeeds.
  const errors = [];
  let attempt = 0;
  const flakySocket = (url) => {
    attempt++;
    if (attempt === 1) {
      const pair = new WebSocketPair();
      pair[1].addEventListener("message", () => {
        pair[1].send(
          JSON.stringify({
            type: "error",
            code: "subscribe_failed",
            message: "Transient storage error",
          }),
        );
      });
      return pair[0];
    }
    return h.createSocket(url);
  };

  const client = new ProfileSyncClient({
    readerPrincipal: READER,
    includeSelf: true,
    fetch: h.mockFetch,
    createSocket: flakySocket,
    store,
    onError: (err) => errors.push(err),
  });
  t.after(() => client.stop());
  client.start();

  await waitFor(
    () => attempt >= 2 && client.snapshot.users[READER]?.displayName === "Reader Live",
    "recovered after subscribe_failed reconnect",
    3_000,
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "subscribe_failed");
  assert.equal(errors[0].recoverable, true);
  assert.equal(client.lastError, null, "recoverable lastError clears after healthy snapshot");

  // 2. Permanent invalid_message transitions shard to protocol-fatal without reconnecting.
  const protoErrors = [];
  let protoSockets = 0;
  const invalidMsgSocket = () => {
    protoSockets++;
    const pair = new WebSocketPair();
    pair[1].addEventListener("message", () => {
      pair[1].send(
        JSON.stringify({
          type: "error",
          code: "invalid_message",
          message: "Malformed profile sync message",
        }),
      );
    });
    return pair[0];
  };

  const client2 = new ProfileSyncClient({
    readerPrincipal: READER,
    includeSelf: true,
    fetch: h.mockFetch,
    createSocket: invalidMsgSocket,
    store,
    onError: (err) => protoErrors.push(err),
  });
  t.after(() => client2.stop());
  client2.start();

  await waitFor(
    () => client2.shardState().status === "fatal" && client2.shardState().reason === "protocol",
    "protocol-fatal shard on invalid_message",
  );
  assert.equal(protoErrors.length, 1);
  assert.equal(protoErrors[0].code, "invalid_message");
  assert.equal(protoErrors[0].recoverable, false);
  assert.equal(client2.lastError?.code, "invalid_message");
  assert.notEqual(
    client2.grantState.status,
    "revoked",
    "protocol error does not claim auth revocation",
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(protoSockets, 1, "must not reconnect after permanent invalid_message");
});

test("setOrganizations re-subscribes auto when an existing org lease expiresAt renews", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  await seedOrganizationProfile(h.fixture, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_1,
    displayName: "Acme Org",
  });

  const sentFrames = [];
  const spyCreateSocket = (url) => {
    const ws = h.createSocket(url);
    const origSend = ws.send.bind(ws);
    ws.send = (data) => {
      sentFrames.push(JSON.parse(String(data)));
      return origSend(data);
    };
    return ws;
  };

  const client = new ProfileSyncClient({
    readerPrincipal: READER,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1, expiresAt: 1_000_000 }],
    fetch: h.mockFetch,
    createSocket: spyCreateSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();

  await waitFor(
    () => client.snapshot.organizations?.[ORG_1]?.displayName === "Acme Org",
    "initial org synced",
  );
  const autoCountBefore = sentFrames.filter(
    (f) => f.type === "subscribe" && f.auto === true,
  ).length;
  assert.equal(autoCountBefore, 1);

  // Same org ID, same expiresAt -> no redundant subscribe.
  client.setOrganizations([
    { provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1, expiresAt: 1_000_000 },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(
    sentFrames.filter((f) => f.type === "subscribe" && f.auto === true).length,
    autoCountBefore,
  );

  // Same org ID, renewed expiresAt -> sends a fresh subscribe { auto: true }.
  client.setOrganizations([
    { provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1, expiresAt: 2_000_000 },
  ]);
  await waitFor(
    () =>
      sentFrames.filter((f) => f.type === "subscribe" && f.auto === true).length > autoCountBefore,
    "auto resubscribe sent on org lease renewal",
  );
});

test("negative retry expiring while another admission is in flight still runs a follow-up pass", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  // 51 targets -> 2 admission batches (PROFILE_GRANT_BATCH = 50).
  // Batch 1 returns ALICE notAdmitted (60ms TTL) and schedules the negative retry timer while
  // batch 2 is still in flight (`grantState.status === "admitting"`).
  const others = Array.from(
    { length: 50 },
    (_, i) => `user:authsu:019c0000-0000-7000-8000-${String(i + 100).padStart(12, "0")}`,
  );
  const admitted = new Set(others);
  const h = createHarness(t, { admittedUsers: [ALICE, ...others] });
  await seedUserProfile(h.fixture, { principal: ALICE, displayName: "Alice Newly Admitted" });

  let releaseBatch2;
  let batch2Started = false;
  let callCount = 0;
  const customFetch = async (_url, init) => {
    callCount++;
    const body = JSON.parse(init.body);
    if (callCount === 2) {
      batch2Started = true;
      await new Promise((resolve) => {
        releaseBatch2 = resolve;
      });
    }
    const users = {};
    const notAdmittedPrincipals = [];
    for (const p of body.principals ?? []) {
      if (admitted.has(p)) users[p] = await userProfileKey(p);
      else notAdmittedPrincipals.push(p);
    }
    const docs = Object.values(users);
    let grant = null;
    let exp = null;
    if (docs.length > 0) {
      const signed = await signProfileGrant(
        h.fixture.env,
        { reader: READER, pageId: "page-neg-race", shard: DEFAULT_PROFILE_SHARD, docs },
        Date.now(),
      );
      grant = signed.token;
      exp = signed.exp;
    }
    return Response.json({
      shard: DEFAULT_PROFILE_SHARD,
      grant,
      exp,
      keys: { users, agentPairs: {} },
      readerPrincipal: READER,
      admittedActors: [],
      notAdmitted: { principals: notAdmittedPrincipals, actors: [] },
    });
  };

  const client = new ProfileSyncClient({
    pageId: "page-neg-race",
    readerPrincipal: READER,
    fetch: customFetch,
    createSocket: h.createSocket,
    store,
    negativeAdmissionTtlMs: 60,
  });
  t.after(() => client.stop());
  client.start();

  client.setTargets({ principals: [ALICE, ...others], actors: [] });
  await waitFor(() => batch2Started && typeof releaseBatch2 === "function", "batch 2 in flight");
  assert.equal(client.grantState.status, "admitting");

  // Wait past ALICE's 60ms negative TTL while batch 2 is still in flight so the
  // negative-retry timer fires during `admitting` and sets `dirty: true`.
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(client.grantState.status, "admitting");
  assert.equal(
    client.grantState.dirty,
    true,
    "expired negative retry marks in-flight admission dirty",
  );

  // Now admit ALICE on the server and release batch 2: follow-up admission runs automatically.
  admitted.add(ALICE);
  releaseBatch2();

  await waitFor(
    () =>
      client.snapshot.users[ALICE]?.displayName === "Alice Newly Admitted" &&
      client.grantState.status === "granted",
    "Alice resolved in automatic follow-up pass after in-flight batch settled",
  );
  assert.equal(callCount, 3, "batch 1 + batch 2 + automatic follow-up for expired negative retry");
});

test("a subject an older grant covers is granted again when its renewal is discarded", async (t) => {
  // RxJS timers run on setInterval; waitFor keeps the real setTimeout.
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 1_700_000_000_000;
  const BOB = "user:authsu:019c0000-0000-7000-8000-000000000003";
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t, { admittedUsers: [ALICE, BOB], admittedActors: [], now: () => now });
  const requests = [];
  let hold = null;
  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    fetch: async (url, init) => {
      requests.push(JSON.parse(init.body).principals);
      const response = await h.mockFetch(url, init);
      if (hold) await hold;
      return response;
    },
    createSocket: h.createSocket,
    store,
    now: () => now,
  });
  t.after(() => client.stop());
  client.start();
  // Two grants: one for Alice, then one for Bob.
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.grantState.status === "granted", "Alice's grant");
  client.setTargets({ principals: [ALICE, BOB], actors: [] });
  await waitFor(
    () => requests.length === 2 && client.grantState.status === "granted",
    "Bob's grant",
  );
  // The renewal covers both, and Bob leaves while it is in flight.
  let release;
  hold = new Promise((resolve) => {
    release = resolve;
  });
  now += 13 * 60_000 + 1_000;
  t.mock.timers.tick(13 * 60_000 + 1_000);
  await waitFor(() => requests.length === 3, "the renewal request");
  assert.deepEqual([...requests[2]].sort(), [ALICE, BOB].sort());
  client.setTargets({ principals: [ALICE], actors: [] });
  hold = null;
  release();
  await waitFor(() => requests.length === 4, "a follow-up for Alice");
  assert.deepEqual(requests[3], [ALICE]);
  await waitFor(() => client.grantState.status === "granted", "Alice's new grant");
  assert.ok(client.grantState.exp > now + 10 * 60_000, "the state follows the new grant");
});

test("updates delivered after a sign-out clear are never cached, and a later client caches again", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  const readerKey = await userProfileKey(READER);
  const cachedName = async () =>
    (await readCachedProfileRecord(store, READER, readerKey))?.displayName ?? null;
  const untilCached = async (name) => {
    for (let i = 0; i < 200; i++) {
      if ((await cachedName()) === name) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`${name} was not cached`);
  };
  const start = () => {
    const client = new ProfileSyncClient({
      readerPrincipal: READER,
      includeSelf: true,
      fetch: h.mockFetch,
      createSocket: h.createSocket,
      store,
    });
    t.after(() => client.stop());
    client.start();
    return client;
  };
  await seedUserProfile(h.fixture, { principal: READER, displayName: "Before" });
  const client = start();
  await untilCached("Before");

  // Signing out clears the cache while this client's socket is still open.
  assert.equal(await clearProfileLocalCache({ store }), true);
  await upsertProfiles(h.fixture.env, { users: [{ principal: READER, displayName: "After" }] });
  await waitFor(() => client.snapshot.users[READER]?.displayName === "After", "the live update");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await cachedName(), null);

  client.stop();
  start();
  await untilCached("After");
});

test("a rejected grant backs off, then asks again for the refused subjects", async (t) => {
  const aliceKey = await userProfileKey(ALICE);
  const requests = [];
  let rejecting = true;
  const createSocket = () => {
    const socket = new EventTarget();
    socket.readyState = 1;
    socket.close = () => {};
    socket.send = (data) => {
      const { type, grants } = JSON.parse(data);
      if (type !== "subscribe") return;
      const frame = {
        type: "snapshot",
        epoch: "e1",
        profiles: rejecting
          ? []
          : [
              {
                key: aliceKey,
                kind: "user",
                version: 1,
                displayName: "Alice",
                pictureUrl: null,
                removed: false,
              },
            ],
        ...(rejecting && { rejectedGrants: grants }),
      };
      queueMicrotask(() =>
        socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })),
      );
    };
    return socket;
  };
  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    store: null,
    createSocket,
    fetch: async (_url, init) => {
      requests.push(JSON.parse(init.body).principals);
      return Response.json({
        shard: DEFAULT_PROFILE_SHARD,
        grant: `grant-${requests.length}`,
        exp: Date.now() + 15 * 60_000,
        keys: { users: { [ALICE]: aliceKey }, agentPairs: {} },
        readerPrincipal: READER,
        admittedActors: [],
      });
    },
  });
  t.after(() => client.stop());
  client.setTargets({ principals: [ALICE], actors: [] });
  client.start();

  await waitFor(() => client.grantState.status === "retrying", "backoff after rejection");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(requests.length, 1, "a rejection does not ask again at once");
  assert.equal(client.grantState.delayMs, 1_000);

  rejecting = false;
  await waitFor(() => client.snapshot.users[ALICE]?.displayName === "Alice", "recovery", 3_000);
  assert.deepEqual(requests, [[ALICE], [ALICE]]);
  assert.equal(client.grantState.status, "granted");
});

for (const [name, skewMs] of [
  ["fast", 16 * 60_000],
  ["slow", -16 * 60_000],
])
  test(`a ${name} browser clock neither discards a fresh grant nor delays its renewal`, async (t) => {
    // RxJS timers run on setInterval; waitFor keeps the real setTimeout.
    t.mock.timers.enable({ apis: ["setInterval"] });
    let serverNow = 1_700_000_000_000;
    const ttlMs = 15 * 60_000;
    const aliceKey = await userProfileKey(ALICE);
    const sent = [];
    let requests = 0;
    const client = new ProfileSyncClient({
      pageId: "page-1",
      readerPrincipal: READER,
      store: null,
      now: () => serverNow + skewMs,
      createSocket: () => {
        const socket = new EventTarget();
        socket.readyState = 1;
        socket.close = () => {};
        socket.send = (data) => sent.push(...(JSON.parse(data).grants ?? []));
        return socket;
      },
      fetch: async () =>
        Response.json({
          shard: DEFAULT_PROFILE_SHARD,
          grant: `grant-${++requests}`,
          exp: serverNow + ttlMs,
          expiresInMs: ttlMs,
          keys: { users: { [ALICE]: aliceKey }, agentPairs: {} },
          readerPrincipal: READER,
          admittedActors: [],
        }),
    });
    t.after(() => client.stop());
    client.setTargets({ principals: [ALICE], actors: [] });
    client.start();
    await waitFor(() => sent.length === 1, "the first grant on the socket");
    const advance = (ms) => {
      serverNow += ms;
      t.mock.timers.tick(ms);
    };
    advance(12 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(requests, 1, "not renewed early");
    advance(60_000 + 1_000);
    await waitFor(() => sent.length === 2, "the renewed grant before the first expires");
    assert.deepEqual(sent, ["grant-1", "grant-2"]);
  });

test("a WebSocket stalled in CONNECTING times out, backs off, and recovers on retry", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let attempts = 0;
  const sockets = [];
  const client = new ProfileSyncClient({
    readerPrincipal: READER,
    includeSelf: true,
    store: null,
    connectTimeoutMs: 500,
    fetch: async () => {
      throw new Error("no grant fetch expected");
    },
    createSocket: () => {
      attempts++;
      const socket = new EventTarget();
      socket.readyState = attempts === 1 ? 0 : 1;
      socket.closed = false;
      socket.close = (code, reason) => {
        socket.closed = true;
        socket.closeCode = code;
        socket.closeReason = reason;
        socket.readyState = 3;
      };
      socket.send = (data) => {
        const msg = JSON.parse(data);
        if (msg.type === "subscribe") {
          queueMicrotask(() =>
            socket.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({ type: "snapshot", epoch: "e1", profiles: [] }),
              }),
            ),
          );
        }
      };
      sockets.push(socket);
      return socket;
    },
  });
  t.after(() => client.stop());
  client.start();

  await waitFor(() => attempts === 1, "initial connecting attempt");
  assert.equal(client.shardState(DEFAULT_PROFILE_SHARD).status, "connecting");

  t.mock.timers.tick(500);
  assert.equal(sockets[0].closed, true, "stalled CONNECTING socket is closed on timeout");
  assert.equal(sockets[0].closeCode, 4000);
  assert.equal(client.shardState(DEFAULT_PROFILE_SHARD).status, "reconnecting");

  t.mock.timers.tick(1_000);
  await waitFor(() => {
    const state = client.shardState(DEFAULT_PROFILE_SHARD);
    return state.status === "connected" && state.attempt === 0;
  }, "second socket connects and syncs");
  assert.equal(attempts, 2);
});

test("partial multi-batch admission failure preserves earlier batch grant expiry on retry", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 1_700_000_000_000;
  const ttlMs = 15 * 60_000;
  const principals = Array.from(
    { length: 55 },
    (_, i) => `user:authsu:019c0000-0000-7000-8000-${String(i + 1).padStart(12, "0")}`,
  );
  const keyMap = Object.fromEntries(
    await Promise.all(principals.map(async (p) => [p, await userProfileKey(p)])),
  );
  let batch2Calls = 0;
  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    store: null,
    now: () => now,
    createSocket: () => {
      const socket = new EventTarget();
      socket.readyState = 1;
      socket.close = () => {};
      socket.send = (data) => {
        const msg = JSON.parse(data);
        if (msg.type === "subscribe") {
          queueMicrotask(() =>
            socket.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({ type: "snapshot", epoch: "e1", profiles: [] }),
              }),
            ),
          );
        }
      };
      return socket;
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.principals.length === 50) {
        const users = Object.fromEntries(body.principals.map((p) => [p, keyMap[p]]));
        return Response.json({
          shard: DEFAULT_PROFILE_SHARD,
          grant: "batch-0-grant",
          exp: now + ttlMs,
          expiresInMs: ttlMs,
          keys: { users, agentPairs: {} },
          readerPrincipal: READER,
          admittedActors: [],
        });
      }
      batch2Calls++;
      if (batch2Calls === 1) {
        return Response.json({ error: "transient" }, { status: 503 });
      }
      return Response.json({
        shard: DEFAULT_PROFILE_SHARD,
        grant: null,
        exp: null,
        keys: { users: {}, agentPairs: {} },
        readerPrincipal: READER,
        admittedActors: [],
        notAdmitted: { principals: body.principals },
      });
    },
  });
  t.after(() => client.stop());
  client.setTargets({ principals, actors: [] });
  client.start();

  await waitFor(() => client.grantState.status === "retrying", "enters retrying after batch 2 503");
  now += 1_000;
  t.mock.timers.tick(1_000);
  await waitFor(() => client.grantState.status === "granted", "preserves batch 0 grant expiry");
  assert.equal(client.grantState.exp, 1_700_000_000_000 + ttlMs);
});

test("pruning an expired grant on reconnect unmarks and re-admits stranded subjects", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 1_700_000_000_000;
  const ttlMs = 15 * 60_000;
  const aliceKey = await userProfileKey(ALICE);
  const sockets = [];
  let grantRequests = 0;

  const client = new ProfileSyncClient({
    pageId: "page-1",
    readerPrincipal: READER,
    store: null,
    now: () => now,
    createSocket: () => {
      const socket = new EventTarget();
      socket.readyState = 1;
      socket.close = () => {
        socket.readyState = 3;
      };
      socket.send = (data) => {
        const msg = JSON.parse(data);
        if (msg.type === "subscribe") {
          queueMicrotask(() =>
            socket.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({ type: "snapshot", epoch: "e1", profiles: [] }),
              }),
            ),
          );
        }
      };
      sockets.push(socket);
      return socket;
    },
    fetch: async () => {
      grantRequests++;
      return Response.json({
        shard: DEFAULT_PROFILE_SHARD,
        grant: `grant-${grantRequests}`,
        exp: now + ttlMs,
        expiresInMs: ttlMs,
        keys: { users: { [ALICE]: aliceKey }, agentPairs: {} },
        readerPrincipal: READER,
        admittedActors: [],
      });
    },
  });
  t.after(() => client.stop());
  client.setTargets({ principals: [ALICE], actors: [] });
  client.start();

  await waitFor(
    () => grantRequests === 1 && client.grantState.status === "granted",
    "initial grant",
  );

  // Simulate device sleep past grant expiry (without firing renewal timer first) followed by socket close.
  now += ttlMs + 60_000;
  sockets[0].dispatchEvent(new CloseEvent("close", { code: 1006, reason: "sleep" }));
  t.mock.timers.tick(1_000);

  await waitFor(() => grantRequests === 2, "re-admits Alice after expired grant is pruned");
  assert.equal(client.grantState.status, "granted");
  assert.equal(client.grantState.exp, now + ttlMs);
});
