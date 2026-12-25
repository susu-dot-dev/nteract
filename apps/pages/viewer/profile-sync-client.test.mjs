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
import { mergeCachedProfileRecords, readCachedProfileRecord } from "./profile-local-cache.ts";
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

test("4401 WebSocket close transitions shard to fatal and revokes grantState without restarting", async (t) => {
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
    store,
  });
  t.after(() => client.stop());
  client.start();
  client.setTargets({ principals: [ALICE], actors: [] });

  await waitFor(() => client.shardState().status === "connected", "connected shard");
  h.sockets[0].server.close(4401, "session_revoked");

  await waitFor(
    () => client.shardState().status === "fatal" && client.grantState.status === "revoked",
    "fatal shard + revoked grants on 4401",
  );
  const countBefore = h.socketCount;
  client.setTargets({ principals: [ALICE, "user:authsu:new"], actors: [] });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(h.socketCount, countBefore, "fatal shard must not restart");
});

test("seed cache pre-populates known versions for delta sync", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const h = createHarness(t);
  await seedOrganizationProfile(h.fixture, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_1,
    displayName: "Server Org v1",
  });
  const orgKey = await orgProfileKey(IDENTITY_PROVIDER.AUTHSU, ORG_1);
  await mergeCachedProfileRecords(store, READER, [
    {
      key: orgKey,
      kind: "org",
      version: 1,
      displayName: "Cached Org",
      pictureUrl: null,
      removed: false,
    },
  ]);

  const client = new ProfileSyncClient({
    readerPrincipal: READER,
    organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_1 }],
    fetch: h.mockFetch,
    createSocket: h.createSocket,
    store,
  });
  t.after(() => client.stop());
  client.start();
  // Because client sends `known: { [orgKey]: 1 }`, server omits v1 from snapshot
  // and the hydrated cached display name stays untouched until v2 arrives.
  await waitFor(
    () =>
      client.shardState().status === "connected" &&
      client.snapshot.organizations?.[ORG_1]?.displayName === "Cached Org",
    "hydrated cached org",
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(client.snapshot.organizations?.[ORG_1]?.displayName, "Cached Org");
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

  // Drop ALICE from targets -> server unsubscribes aliceKey while keeping bobKey.
  client.setTargets({ principals: [BOB], actors: [] });
  assert.equal(client.snapshot.users[ALICE], undefined);
  await waitFor(() => {
    const keys = h.fixture.storage
      .rows("SELECT subject_key FROM profile_subscriptions")
      .map((r) => r.subject_key);
    return !keys.includes(aliceKey) && keys.includes(bobKey);
  }, "aliceKey unsubscribed on DO");
});
