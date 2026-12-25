import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { IDENTITY_PROVIDER } from "../identity-provider-id.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { agentProfileTreeId, userProfileTreeId } from "../model/profile-doc.ts";
import { DEFAULT_PROFILE_SHARD, signProfileGrant } from "../worker/profile-grants.ts";
import { applyProfileGrants, openProfilesSync } from "../worker/profiles-client.ts";
import {
  createProfilesFixture,
  seedOrganizationProfile,
  seedUserProfile,
  seedVerifiedAgentProfile,
} from "../worker/profiles-fixture.mjs";
import { LocalStore } from "./local-store.ts";
import { readCachedProfileDocBytes, readCachedProfileSnapshots } from "./profile-local-cache.ts";
import {
  EMPTY_SUBJECT_PROFILES,
  PROFILE_GRANT_BATCH,
  ProfileSyncClient,
  actorPairKey,
} from "./profile-sync-client.ts";

const SESSION_SECRET = "profile-sync-client-test-secret-0123456789abcdef";
const READER = "user:authsu:reader-1";
const ALICE = "user:authsu:alice-1";
const BOB = "user:authsu:bob-1";
const AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "11111111-1111-4111-8111-111111111111");

let dbCounter = 0;
const makeStore = () => new LocalStore({ database: `profile-sync-client-test-${++dbCounter}` });

function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 10, label = "condition" } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = async () => {
      try {
        const value = await predicate();
        if (value) return resolve(value);
      } catch (error) {
        return reject(error);
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${label}`));
      }
      setTimeout(() => void check(), intervalMs);
    };
    void check();
  });
}

/**
 * Create a full in-process gateway harness backed by a real `Profiles` DO
 * fixture (`createProfilesFixture`), real HMAC grant signing, and real
 * hibernatable Automerge WebSocket sync.
 */
function createProfileGatewayHarness(
  t,
  {
    reader = READER,
    organizations = [],
    admit = ({ principals, actors, agents }) => ({ principals, actors, agents: agents ?? [] }),
    agentAvatars = {},
    onPageGrants,
    onProfilesGrants,
  } = {},
) {
  const fixture = createProfilesFixture(t, {
    env: {
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({
        active: "k1",
        keys: { k1: SESSION_SECRET },
      }),
    },
  });
  const env = fixture.env;

  const pageGrantRequests = [];
  const profileGrantRequests = [];
  const sockets = [];

  const mockFetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const body = init.body ? JSON.parse(String(init.body)) : {};

    const pageMatch = /^\/api\/pages\/([^/]+)\/profile-grants$/.exec(url);
    if (pageMatch) {
      const pageId = decodeURIComponent(pageMatch[1]);
      pageGrantRequests.push({ pageId, body });
      if (onPageGrants) {
        const override = await onPageGrants({ pageId, body, attempt: pageGrantRequests.length });
        if (override) return override;
      }
      if (body.expectedPrincipal && body.expectedPrincipal !== reader) {
        return Response.json(
          { error: "Browser session principal does not match", code: "reader_changed" },
          { status: 409 },
        );
      }
      const admitted = admit({
        pageId,
        principals: body.principals ?? [],
        actors: body.actors ?? [],
        agents: body.agents ?? [],
      });
      const admittedUsers = new Set(admitted.principals);
      const admittedPairs = new Set(
        admitted.actors.map((a) => actorPairKey(a.principal, a.actorId)),
      );
      const admittedAgentKeys = new Set(
        (admitted.agents ?? []).map((a) => `${a.principal}\0${a.agent}`),
      );

      const users = (body.principals ?? []).filter((p) => admittedUsers.has(p));
      const notAdmittedPrincipals = (body.principals ?? []).filter((p) => !admittedUsers.has(p));
      const admittedActors = (body.actors ?? []).filter((a) =>
        admittedPairs.has(actorPairKey(a.principal, a.actorId)),
      );
      const notAdmittedActors = (body.actors ?? []).filter(
        (a) => !admittedPairs.has(actorPairKey(a.principal, a.actorId)),
      );
      const requestedAgents = body.agents ?? [];
      const admittedAgents = requestedAgents.filter((a) =>
        admittedAgentKeys.has(`${a.principal}\0${a.agent}`),
      );
      const notAdmittedAgents = requestedAgents.filter(
        (a) => !admittedAgentKeys.has(`${a.principal}\0${a.agent}`),
      );
      const resolvedAgentAvatars = Object.fromEntries(
        admittedAgents
          .map((a) => {
            const key = `${a.principal}\0${a.agent}`;
            return [key, agentAvatars[key]];
          })
          .filter(([, url]) => typeof url === "string"),
      );

      const userEntries = await Promise.all(
        users.map(async (p) => [p, await userProfileTreeId(p)]),
      );
      const agentEntries = await Promise.all(
        admittedActors.map(async ({ principal, actorId }) => [
          `${principal}\0${actorId}`,
          await agentProfileTreeId(actorId),
        ]),
      );
      const uniqueDocs = [
        ...new Set([...userEntries.map(([, id]) => id), ...agentEntries.map(([, id]) => id)]),
      ];

      let grant = null;
      let exp = null;
      if (uniqueDocs.length > 0) {
        const signed = await signProfileGrant(env, {
          reader,
          pageId,
          shard: DEFAULT_PROFILE_SHARD,
          docs: uniqueDocs,
        });
        grant = signed.token;
        exp = signed.exp;
      }

      return Response.json({
        shard: DEFAULT_PROFILE_SHARD,
        grant,
        exp,
        docs: {
          users: Object.fromEntries(userEntries),
          agents: Object.fromEntries(agentEntries),
        },
        readerPrincipal: reader,
        admittedActors,
        ...(requestedAgents.length > 0 && {
          admittedAgents,
          agentAvatars: resolvedAgentAvatars,
        }),
        notAdmitted: {
          principals: notAdmittedPrincipals,
          actors: notAdmittedActors,
          ...(requestedAgents.length > 0 && { agents: notAdmittedAgents }),
        },
      });
    }

    if (url === "/api/profiles/grants") {
      profileGrantRequests.push(body);
      if (onProfilesGrants) {
        const override = await onProfilesGrants({ body, attempt: profileGrantRequests.length });
        if (override) return override;
      }
      try {
        const applied = await applyProfileGrants(
          env,
          { principal: reader, senderId: body.senderId, grants: body.grants },
          body.shard ?? DEFAULT_PROFILE_SHARD,
        );
        return Response.json(applied);
      } catch (error) {
        return Response.json(
          { error: error?.message ?? "Grant failed", code: error?.code },
          { status: error?.status ?? 500 },
        );
      }
    }

    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const createSocket = async (wsUrl) => {
    const parsed = new URL(wsUrl);
    const senderId = parsed.searchParams.get("sender");
    const shard = parsed.searchParams.get("shard") ?? DEFAULT_PROFILE_SHARD;
    const response = await openProfilesSync(
      env,
      { principal: reader, senderId, organizations },
      {
        request: new Request("https://pages.test/api/profiles/sync", {
          headers: { upgrade: "websocket" },
        }),
        shard,
      },
    );
    assert.equal(response.status, 101);
    const clientWs = response.webSocket;
    sockets.push({ senderId, shard, clientWs });
    return clientWs;
  };

  return {
    fixture,
    fetch: mockFetch,
    createSocket,
    pageGrantRequests,
    profileGrantRequests,
    sockets,
  };
}

test("mints grants, syncs live Automerge profiles, pushes renames without re-minting, and hydrates offline from LocalStore", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const harness = createProfileGatewayHarness(t);
  await seedUserProfile(harness.fixture, {
    principal: ALICE,
    displayName: "Alice Original",
    pictureUrl: "https://cdn.example/alice-v1.png",
  });
  await seedVerifiedAgentProfile(harness.fixture, {
    agentId: AGENT_ID,
    ownerPrincipal: ALICE,
    displayName: "Code Reviewer",
    pictureUrl: "sprite:robot",
  });

  const client = new ProfileSyncClient({
    pageId: "page-live",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  client.setTargets({
    principals: [ALICE],
    actors: [{ principal: ALICE, actorId: AGENT_ID }],
  });

  await waitFor(
    () =>
      client.snapshot().users[ALICE]?.displayName === "Alice Original" &&
      client.snapshot().agentPairs?.[actorPairKey(ALICE, AGENT_ID)]?.displayName ===
        "Code Reviewer",
    { label: "initial synced user + agent profiles" },
  );

  assert.equal(harness.pageGrantRequests.length, 1);
  assert.equal(harness.pageGrantRequests[0].body.expectedPrincipal, READER);
  assert.equal(harness.profileGrantRequests.length, 1);
  assert.equal(harness.profileGrantRequests[0].shard, DEFAULT_PROFILE_SHARD);
  assert.equal(harness.sockets.length, 1);
  assert.equal(client.snapshot().users[ALICE].pictureUrl, "https://cdn.example/alice-v1.png");
  assert.equal(
    client.snapshot().agentPairs[actorPairKey(ALICE, AGENT_ID)].pictureUrl,
    "sprite:robot",
  );

  const aliceDocId = await userProfileTreeId(ALICE);
  const agentDocId = await agentProfileTreeId(AGENT_ID);
  await waitFor(async () => (await readCachedProfileDocBytes(store, READER, aliceDocId)) !== null, {
    label: "initial LocalStore persistence",
  });

  // Live update push: commit a rename directly on Profiles DO.
  await seedUserProfile(harness.fixture, {
    principal: ALICE,
    displayName: "Alice Renamed",
    pictureUrl: "https://cdn.example/alice-v2.png",
  });
  await harness.fixture.flush();

  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice Renamed", {
    label: "live Automerge push update",
  });
  assert.equal(client.snapshot().users[ALICE].pictureUrl, "https://cdn.example/alice-v2.png");
  assert.equal(
    harness.pageGrantRequests.length,
    1,
    "live profile updates must arrive over Automerge sync with zero extra /profile-grants calls",
  );

  // Wait for merged CRDT bytes to persist in LocalStore.
  await waitFor(
    async () => {
      const cached = await readCachedProfileSnapshots(store, READER, [aliceDocId, agentDocId]);
      return cached.get(aliceDocId)?.displayName === "Alice Renamed";
    },
    { label: "LocalStore updated with live rename" },
  );

  client.close();

  // Offline hydration: fresh client with failing network renders cached names immediately.
  let offlineSocketCalls = 0;
  const offlineClient = new ProfileSyncClient({
    pageId: "page-live",
    readerPrincipal: READER,
    fetch: async () => {
      throw new TypeError("Failed to fetch");
    },
    createSocket: async () => {
      offlineSocketCalls++;
      throw new Error("Offline");
    },
    store,
  });
  t.after(() => offlineClient.close());

  offlineClient.setTargets({
    principals: [ALICE],
    actors: [{ principal: ALICE, actorId: AGENT_ID }],
  });

  await waitFor(
    () =>
      offlineClient.snapshot().users[ALICE]?.displayName === "Alice Renamed" &&
      offlineClient.snapshot().agentPairs?.[actorPairKey(ALICE, AGENT_ID)]?.displayName ===
        "Code Reviewer",
    { label: "offline hydration from LocalStore" },
  );
  assert.equal(offlineSocketCalls, 0);
  assert.equal(offlineClient.grantState.status, "retrying");
});

test("revocation on 403 and 409 reader_changed clears Page profiles, closes handles, and stops renewing", async (t) => {
  for (const refusal of [
    {
      name: "403 forbidden",
      response: () => Response.json({ error: "Access denied" }, { status: 403 }),
    },
    {
      name: "409 reader_changed",
      response: () =>
        Response.json({ error: "Session changed", code: "reader_changed" }, { status: 409 }),
    },
  ]) {
    await t.test(refusal.name, async (st) => {
      const store = makeStore();
      st.after(() => store.close());

      let shouldRevoke = false;
      const harness = createProfileGatewayHarness(st, {
        onPageGrants: () => (shouldRevoke ? refusal.response() : null),
      });
      await seedUserProfile(harness.fixture, {
        principal: ALICE,
        displayName: "Alice Active",
      });

      const client = new ProfileSyncClient({
        pageId: "page-revoke",
        readerPrincipal: READER,
        fetch: harness.fetch,
        createSocket: harness.createSocket,
        store,
      });
      st.after(() => client.close());

      client.setTargets({ principals: [ALICE], actors: [] });
      await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice Active", {
        label: "initial profile before revocation",
      });

      shouldRevoke = true;
      client.setTargets({ principals: [ALICE, BOB], actors: [] });

      await waitFor(() => client.grantState.status === "revoked", {
        label: `revoked state after ${refusal.name}`,
      });
      assert.deepEqual(client.snapshot(), EMPTY_SUBJECT_PROFILES);

      const requestsBefore = harness.pageGrantRequests.length;
      client.setTargets({ principals: [ALICE, BOB, "user:authsu:carol-1"], actors: [] });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        harness.pageGrantRequests.length,
        requestsBefore,
        "revoked client must not mint further grants",
      );
    });
  }
});

test("reconnect re-attaches active grants on a new socket and resumes live Automerge push", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const harness = createProfileGatewayHarness(t);
  await seedUserProfile(harness.fixture, {
    principal: ALICE,
    displayName: "Alice v1",
  });

  const client = new ProfileSyncClient({
    pageId: "page-reconnect",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice v1", {
    label: "initial sync before disconnect",
  });
  assert.equal(harness.sockets.length, 1);
  assert.equal(harness.profileGrantRequests.length, 1);

  const firstSender = harness.sockets[0].senderId;

  // Drop the first socket from the server end with a non-fatal transport close.
  harness.sockets[0].clientWs.other.close(1006, "network_drop");
  await harness.fixture.flush();

  // Wait for automatic backoff reconnect (~1s) and grant re-attachment.
  await waitFor(() => harness.sockets.length >= 2 && harness.profileGrantRequests.length >= 2, {
    timeoutMs: 4_000,
    label: "shard reconnect + grant re-attachment",
  });

  const secondSender = harness.sockets[1].senderId;
  assert.notEqual(secondSender, firstSender, "reconnect generates a fresh senderId");
  assert.equal(harness.profileGrantRequests[1].senderId, secondSender);
  assert.equal(harness.pageGrantRequests.length, 1, "reconnect reuses existing unexpired grant");

  // Commit a profile update on Profiles DO and confirm the reconnected socket receives it live.
  await seedUserProfile(harness.fixture, {
    principal: ALICE,
    displayName: "Alice After Reconnect",
  });
  await harness.fixture.flush();

  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice After Reconnect", {
    label: "live push after reconnect",
  });
  assert.equal(harness.pageGrantRequests.length, 1);
});

test("agent pair isolation exposes only admitted (principal, agentId) pairs", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const harness = createProfileGatewayHarness(t, {
    admit: ({ principals, actors }) => ({
      principals,
      // Admit (ALICE, AGENT_ID), reject (BOB, AGENT_ID).
      actors: actors.filter((a) => a.principal === ALICE && a.actorId === AGENT_ID),
    }),
  });
  await seedVerifiedAgentProfile(harness.fixture, {
    agentId: AGENT_ID,
    ownerPrincipal: ALICE,
    displayName: "Scoped Agent",
    pictureUrl: null,
  });

  const client = new ProfileSyncClient({
    pageId: "page-pair-isolation",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  client.setTargets({
    principals: [],
    actors: [
      { principal: ALICE, actorId: AGENT_ID },
      { principal: BOB, actorId: AGENT_ID },
    ],
  });

  await waitFor(
    () =>
      client.snapshot().agentPairs?.[actorPairKey(ALICE, AGENT_ID)]?.displayName === "Scoped Agent",
    { label: "admitted agent pair synced" },
  );

  assert.equal(
    client.snapshot().agentPairs?.[actorPairKey(BOB, AGENT_ID)],
    undefined,
    "unadmitted (principal, agentId) pair must never appear in SubjectProfiles",
  );
  assert.deepEqual(Object.keys(client.snapshot().agents), []);
});

test("batches grant requests by 50 targets and retains synced profiles on 503", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  let failSecondBatch = true;
  const harness = createProfileGatewayHarness(t, {
    onPageGrants: ({ attempt }) => {
      if (attempt === 2 && failSecondBatch) {
        return Response.json(
          { error: "Temporarily unavailable", code: "profiles_unavailable", retryable: true },
          { status: 503 },
        );
      }
      return null;
    },
  });

  const principals = Array.from(
    { length: PROFILE_GRANT_BATCH + 10 },
    (_, i) => `user:authsu:person-${String(i).padStart(2, "0")}`,
  );
  await seedUserProfile(harness.fixture, {
    principal: principals[0],
    displayName: "Person Zero",
  });
  await seedUserProfile(harness.fixture, {
    principal: principals[PROFILE_GRANT_BATCH],
    displayName: "Person Fifty",
  });

  const client = new ProfileSyncClient({
    pageId: "page-batch",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  client.setTargets({ principals, actors: [] });

  await waitFor(
    () =>
      harness.pageGrantRequests.length === 2 &&
      client.snapshot().users[principals[0]]?.displayName === "Person Zero",
    { label: "first batch synced and second batch hit 503" },
  );

  assert.equal(harness.pageGrantRequests[0].body.principals.length, PROFILE_GRANT_BATCH);
  assert.equal(harness.pageGrantRequests[1].body.principals.length, 10);
  assert.equal(client.snapshot().users[principals[PROFILE_GRANT_BATCH]], undefined);
  assert.equal(
    client.grantState.status,
    "retrying",
    "transient 503 enters retrying without revoking synced profiles",
  );

  // Adding a new target (or coming online) retries only the uncovered 10 + 1 principals.
  failSecondBatch = false;
  client.setTargets({ principals: [...principals, "user:authsu:person-extra"], actors: [] });

  await waitFor(
    () => client.snapshot().users[principals[PROFILE_GRANT_BATCH]]?.displayName === "Person Fifty",
    { label: "uncovered batch synced on retry" },
  );
  assert.equal(harness.pageGrantRequests.length, 3);
  assert.equal(harness.pageGrantRequests[2].body.principals.length, 11);
  assert.equal(client.snapshot().users[principals[0]]?.displayName, "Person Zero");
});

function installMockOnlineWindow(t) {
  const target = new EventTarget();
  const prev = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: target,
  });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, "window", prev);
    else delete globalThis.window;
  });
  return target;
}

test("offline-to-online transition retries grant minting, seeds cached heads, and catches up via WS", async (t) => {
  const win = installMockOnlineWindow(t);
  const store = makeStore();
  t.after(() => store.close());

  const harness = createProfileGatewayHarness(t);
  await seedUserProfile(harness.fixture, {
    principal: ALICE,
    displayName: "Alice Cached v1",
    pictureUrl: "https://cdn.example/v1.png",
  });

  // Prime LocalStore with v1 via an initial online client.
  const primer = new ProfileSyncClient({
    pageId: "page-offline-online",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  primer.setTargets({ principals: [ALICE], actors: [] });
  const aliceDocId = await userProfileTreeId(ALICE);
  await waitFor(async () => (await readCachedProfileDocBytes(store, READER, aliceDocId)) !== null, {
    label: "primed v1 cached in LocalStore",
  });
  primer.close();

  // Server advances to v2 while the browser is offline.
  await seedUserProfile(harness.fixture, {
    principal: ALICE,
    displayName: "Alice Online v2",
    pictureUrl: "https://cdn.example/v2.png",
  });
  await harness.fixture.flush();

  let online = false;
  const requestsBefore = harness.pageGrantRequests.length;
  const socketsBefore = harness.sockets.length;
  const client = new ProfileSyncClient({
    pageId: "page-offline-online",
    readerPrincipal: READER,
    fetch: async (input, init) => {
      if (!online) throw new TypeError("Failed to fetch");
      return harness.fetch(input, init);
    },
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  // Open offline: immediately hydrates v1 from LocalStore with no socket opened.
  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice Cached v1", {
    label: "offline hydration of v1",
  });
  await waitFor(() => client.grantState.status === "retrying", {
    label: "offline grant attempt settled to retrying",
  });
  assert.equal(harness.sockets.length, socketsBefore);

  // Come back online: firing window "online" automatically mints grants, opens WS,
  // seeds cached v1 heads into SyncClient, and pulls v2 delta.
  online = true;
  win.dispatchEvent(new Event("online"));

  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice Online v2", {
    label: "caught up to v2 after online event",
  });
  assert.equal(client.snapshot().users[ALICE]?.pictureUrl, "https://cdn.example/v2.png");
  assert.equal(harness.pageGrantRequests.length, requestsBefore + 1);
  assert.equal(harness.sockets.length, socketsBefore + 1);
  await waitFor(
    async () =>
      (await readCachedProfileSnapshots(store, READER, [aliceDocId])).get(aliceDocId)
        ?.displayName === "Alice Online v2",
    { label: "LocalStore updated to v2 after catch-up" },
  );
});

test("online event fired while an offline grant request is still in flight retries once it fails", async (t) => {
  const win = installMockOnlineWindow(t);
  const store = makeStore();
  t.after(() => store.close());

  const harness = createProfileGatewayHarness(t);
  await seedUserProfile(harness.fixture, {
    principal: ALICE,
    displayName: "Alice Recovered",
  });

  let rejectFirstFetch;
  let attempts = 0;
  const client = new ProfileSyncClient({
    pageId: "page-online-inflight",
    readerPrincipal: READER,
    fetch: (input, init) => {
      attempts++;
      if (attempts === 1) {
        return new Promise((_, reject) => {
          rejectFirstFetch = reject;
        });
      }
      return harness.fetch(input, init);
    },
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => typeof rejectFirstFetch === "function", {
    label: "initial offline fetch in flight",
  });

  // Network returns while the stuck offline fetch is still pending.
  win.dispatchEvent(new Event("online"));
  rejectFirstFetch(new TypeError("Failed to fetch"));

  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice Recovered", {
    label: "automatic retry after in-flight offline fetch failed",
  });
});

test("stale grant and LocalStore hydration responses after close() or revocation never mutate state or open sockets", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const harness = createProfileGatewayHarness(t);
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice Stale" });

  // 1. Stale grant response resolving after close()
  let releaseGrant;
  const delayedHarness = createProfileGatewayHarness(t, {
    onPageGrants: () =>
      new Promise((resolve) => {
        releaseGrant = () => resolve(null);
      }),
  });
  await seedUserProfile(delayedHarness.fixture, { principal: ALICE, displayName: "Alice Delayed" });

  const closingClient = new ProfileSyncClient({
    pageId: "page-stale-close",
    readerPrincipal: READER,
    fetch: delayedHarness.fetch,
    createSocket: delayedHarness.createSocket,
    store,
  });
  closingClient.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => typeof releaseGrant === "function", { label: "delayed grant in flight" });

  closingClient.close();
  releaseGrant();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(closingClient.snapshot(), EMPTY_SUBJECT_PROFILES);
  assert.equal(delayedHarness.sockets.length, 0, "closed client must never open a socket");

  // 2. Stale LocalStore read resolving after close()
  let releaseRead;
  const delayedStore = {
    run(mode, op) {
      if (mode === "readonly") {
        return new Promise((resolve, reject) => {
          releaseRead = () => store.run(mode, op).then(resolve, reject);
        });
      }
      return store.run(mode, op);
    },
  };
  const aliceDocId = await userProfileTreeId(ALICE);
  const seeder = new ProfileSyncClient({
    pageId: "page-seed",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  seeder.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(async () => (await readCachedProfileDocBytes(store, READER, aliceDocId)) !== null, {
    label: "seeded LocalStore for stale read test",
  });
  seeder.close();

  const raceClient = new ProfileSyncClient({
    pageId: "page-stale-read",
    readerPrincipal: READER,
    fetch: async () => {
      throw new TypeError("Offline");
    },
    createSocket: harness.createSocket,
    store: delayedStore,
  });
  raceClient.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => typeof releaseRead === "function", {
    label: "delayed LocalStore read started",
  });
  raceClient.close();
  releaseRead();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(raceClient.snapshot(), EMPTY_SUBJECT_PROFILES);
});

test("revocation closes the shard WebSocket and stops reconnecting", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  let deny = false;
  const harness = createProfileGatewayHarness(t, {
    onPageGrants: () => (deny ? Response.json({ error: "Forbidden" }, { status: 403 }) : null),
  });
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice" });

  const client = new ProfileSyncClient({
    pageId: "page-revoke-ws",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice", {
    label: "synced before revocation",
  });
  assert.equal(harness.sockets.length, 1);

  deny = true;
  client.setTargets({ principals: [ALICE, BOB], actors: [] });
  await waitFor(() => client.grantState.status === "revoked", { label: "revoked" });
  assert.equal(harness.sockets[0].clientWs.readyState, 3, "shard WebSocket closed on revocation");
  assert.ok(harness.sockets[0].clientWs.closed !== null);

  // Wait past reconnect backoff window — no new socket opens.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(harness.sockets.length, 1, "revoked client must not reconnect shard socket");
});

test("offline hydration enforces agent ownerPrincipal isolation and ignores non-profile corrupt LocalStore bytes", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const harness = createProfileGatewayHarness(t);
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice Real" });
  await seedVerifiedAgentProfile(harness.fixture, {
    agentId: AGENT_ID,
    ownerPrincipal: ALICE,
    displayName: "Alice Bot",
    pictureUrl: null,
  });

  const primer = new ProfileSyncClient({
    pageId: "page-owner-prime",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  primer.setTargets({
    principals: [ALICE],
    actors: [{ principal: ALICE, actorId: AGENT_ID }],
  });
  const agentDocId = await agentProfileTreeId(AGENT_ID);
  await waitFor(async () => (await readCachedProfileDocBytes(store, READER, agentDocId)) !== null, {
    label: "agent doc cached in LocalStore",
  });
  primer.close();

  // Offline client asking for (BOB, AGENT_ID) must NOT hydrate ALICE's cached agent doc.
  const offlineWrongOwner = new ProfileSyncClient({
    pageId: "page-wrong-owner",
    readerPrincipal: READER,
    fetch: async () => {
      throw new TypeError("Offline");
    },
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => offlineWrongOwner.close());
  offlineWrongOwner.setTargets({
    principals: [ALICE],
    actors: [
      { principal: ALICE, actorId: AGENT_ID },
      { principal: BOB, actorId: AGENT_ID },
    ],
  });
  await waitFor(
    () =>
      offlineWrongOwner.snapshot().agentPairs?.[actorPairKey(ALICE, AGENT_ID)]?.displayName ===
      "Alice Bot",
    { label: "valid owner hydrated offline" },
  );
  assert.equal(
    offlineWrongOwner.snapshot().agentPairs?.[actorPairKey(BOB, AGENT_ID)],
    undefined,
    "offline hydration must never expose cached agent doc under non-owner principal",
  );

  // Overwrite ALICE's LocalStore entry with valid non-profile Automerge bytes;
  // SyncClient must skip seeding it and cold-sync ALICE cleanly from Profiles DO.
  const aliceDocId = await userProfileTreeId(ALICE);
  const keys = await store.list("profiles-am/v1/");
  const aliceKey = keys.find((k) => k.endsWith(`/${aliceDocId}`));
  assert.ok(aliceKey);
  const bogus = A.from({ unrelated: "not a profile" });
  t.after(() => A.free(bogus));
  await store.save(aliceKey, A.save(bogus));

  const healingClient = new ProfileSyncClient({
    pageId: "page-heal-seed",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => healingClient.close());
  healingClient.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => healingClient.snapshot().users[ALICE]?.displayName === "Alice Real", {
    label: "cold sync recovers cleanly from non-profile Automerge bytes in LocalStore",
  });
});

test("socket_not_found closes browser WebSocket with a valid close code and reconnects cleanly", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  let returnNotFound = true;
  const harness = createProfileGatewayHarness(t, {
    onProfilesGrants: () => {
      if (returnNotFound) {
        returnNotFound = false;
        return Response.json(
          { error: "Socket missing", code: "socket_not_found" },
          { status: 404 },
        );
      }
      return null;
    },
  });
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice Reconnected" });

  const client = new ProfileSyncClient({
    pageId: "page-socket-not-found",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
    retryBackoffMs: () => 20,
  });
  t.after(() => client.close());

  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice Reconnected", {
    label: "reconnected after socket_not_found",
  });

  assert.equal(harness.sockets.length, 2);
  assert.equal(
    harness.sockets[0].clientWs.readyState,
    3,
    "first underlying browser WebSocket must actually close",
  );
  assert.equal(harness.sockets[0].clientWs.closed?.code, 4000);
});

test("transient grant-attach 503 on reconnect retries on timer and re-subscribes held docs", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  let failReconnectGrantAttach = false;
  const harness = createProfileGatewayHarness(t, {
    onProfilesGrants: () => {
      if (failReconnectGrantAttach) {
        failReconnectGrantAttach = false;
        return Response.json({ error: "Temporarily unavailable" }, { status: 503 });
      }
      return null;
    },
  });
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice Before Drop" });

  const client = new ProfileSyncClient({
    pageId: "page-reconnect-grant-503",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
    retryBackoffMs: () => 25,
  });
  t.after(() => client.close());

  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice Before Drop", {
    label: "initial sync before drop",
  });

  failReconnectGrantAttach = true;
  harness.sockets[0].clientWs.other.close(1006, "network_drop");
  await harness.fixture.flush();

  // Wait for reconnect + failed grant attach + automatic timer retry to succeed.
  await waitFor(() => harness.sockets.length === 2 && harness.profileGrantRequests.length >= 3, {
    label: "grant attach retried automatically after 503 on reconnect",
  });

  // Push a live update on Profiles DO; the held doc must be subscribed on the new socket.
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice After 503 Retry" });
  await harness.fixture.flush();

  await waitFor(() => client.snapshot().users[ALICE]?.displayName === "Alice After 503 Retry", {
    label: "live push received after reconnect grant-attach retry",
  });
});

test("initial admission 503 retries automatically while staying online and notAdmitted recovers when evidence appears", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  let failInitialAdmit = true;
  let bobChecks = 0;
  const harness = createProfileGatewayHarness(t, {
    onPageGrants: () => {
      if (failInitialAdmit) {
        failInitialAdmit = false;
        return Response.json({ error: "Temporarily unavailable" }, { status: 503 });
      }
      return null;
    },
    admit: ({ principals, actors }) => {
      const hasBob = principals.includes(BOB);
      if (hasBob) bobChecks++;
      // First check after 503 recovery returns BOB as notAdmitted; the automatic
      // negative-admission retry then sees BOB admitted once evidence arrives.
      return {
        principals: principals.filter((p) => p !== BOB || bobChecks >= 2),
        actors,
      };
    },
  });
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice Timer Retry" });
  await seedUserProfile(harness.fixture, { principal: BOB, displayName: "Bob Appeared Later" });

  const client = new ProfileSyncClient({
    pageId: "page-retry-and-not-admitted",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
    retryBackoffMs: () => 25,
    notAdmittedRetryDelaysMs: [40, 80, 160],
  });
  t.after(() => client.close());

  client.setTargets({ principals: [ALICE, BOB], actors: [] });

  // Automatic retry timer recovers from initial 503 and bounded negative-admission
  // retry picks up BOB automatically once evidence arrives on the Page host.
  await waitFor(
    () =>
      client.snapshot().users[ALICE]?.displayName === "Alice Timer Retry" &&
      client.snapshot().users[BOB]?.displayName === "Bob Appeared Later",
    {
      label: "automatic 503 retry and negative-admission retry both recover",
    },
  );
  assert.ok(bobChecks >= 2, "BOB required at least one negative-admission retry");
});

test("401 on POST /api/profiles/grants revokes grantState and stops further shard activity", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const harness = createProfileGatewayHarness(t, {
    onProfilesGrants: () =>
      Response.json({ error: "Unauthorized", code: "credential_expired" }, { status: 401 }),
  });
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice Secret" });

  const client = new ProfileSyncClient({
    pageId: "page-401-grant-attach",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
    retryBackoffMs: () => 20,
  });
  t.after(() => client.close());

  client.setTargets({ principals: [ALICE], actors: [] });
  await waitFor(() => client.grantState.status === "revoked", {
    label: "grantState revoked on 401 from /api/profiles/grants",
  });
  assert.deepEqual(client.snapshot(), EMPTY_SUBJECT_PROFILES);

  const socketsAfterRevoke = harness.sockets.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(harness.sockets.length, socketsAfterRevoke, "must not reconnect after 401");
});

test("includeSelf and organizations sync live via autoDocs without Page grants", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const orgRef = { provider: IDENTITY_PROVIDER.AUTHSU, id: "org-live-1" };
  const harness = createProfileGatewayHarness(t, {
    organizations: [orgRef],
  });
  await seedUserProfile(harness.fixture, {
    principal: READER,
    displayName: "Reader V1",
    pictureUrl: "https://cdn.example/reader-v1.png",
  });
  await seedOrganizationProfile(harness.fixture, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: orgRef.id,
    displayName: "Acme V1",
  });

  const client = new ProfileSyncClient({
    pageId: "page-auto-self-org",
    readerPrincipal: READER,
    includeSelf: true,
    organizations: [orgRef],
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  await waitFor(
    () =>
      client.snapshot().users[READER]?.displayName === "Reader V1" &&
      client.snapshot().organizations?.[orgRef.id]?.displayName === "Acme V1",
    { label: "initial self and org sync via autoDocs" },
  );
  assert.equal(harness.pageGrantRequests.length, 0, "autoDocs need no Page grant request");
  assert.equal(harness.profileGrantRequests.length, 0, "autoDocs need no grant attachment");

  // Push live rename + avatar removal for self and live rename for org.
  await seedUserProfile(harness.fixture, {
    principal: READER,
    displayName: "Reader V2",
    pictureUrl: null,
  });
  await seedOrganizationProfile(harness.fixture, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: orgRef.id,
    displayName: "Acme V2",
  });

  await waitFor(
    () =>
      client.snapshot().users[READER]?.displayName === "Reader V2" &&
      client.snapshot().users[READER]?.pictureUrl === null &&
      client.snapshot().organizations?.[orgRef.id]?.displayName === "Acme V2",
    { label: "live push updates for self and org profiles" },
  );
});

test("unverified registered agent targets resolve agentAvatars through profile-grants", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const validAvatar = `/api/agent-avatars/av_${"C".repeat(22)}`;
  const harness = createProfileGatewayHarness(t, {
    admit: ({ principals, actors, agents }) => ({
      principals,
      actors,
      agents: agents.filter((a) => a.principal === ALICE && a.agent === "voice-scribe"),
    }),
    agentAvatars: {
      [`${ALICE}\0voice-scribe`]: validAvatar,
      [`${BOB}\0other-bot`]: `/api/agent-avatars/av_${"D".repeat(22)}`,
    },
  });
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice" });

  const client = new ProfileSyncClient({
    pageId: "page-unverified-agent-avatars",
    readerPrincipal: READER,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.close());

  client.setTargets({
    principals: [ALICE],
    actors: [],
    agents: [
      { principal: ALICE, agent: "voice-scribe" },
      { principal: BOB, agent: "other-bot" },
    ],
  });

  await waitFor(
    () =>
      client.snapshot().users[ALICE]?.displayName === "Alice" &&
      client.snapshot().agentAvatars?.[`${ALICE}\0voice-scribe`] === validAvatar,
    { label: "unverified registered agent avatar resolved" },
  );
  assert.equal(client.snapshot().agentAvatars?.[`${BOB}\0other-bot`], undefined);
});
