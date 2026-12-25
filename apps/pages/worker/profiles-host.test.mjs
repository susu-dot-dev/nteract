import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import {
  OIDC_SESSION_SCHEMA,
  SERVER_SESSION_COOKIE,
  createServerAppSession,
  randomSecret,
  revokeServerSession,
  sealServerSecret,
  serverSessionContext,
  serverSessionId,
  serverSessionLookup,
} from "@nteract/session";
import { DatabaseSync } from "node:sqlite";
import { IDENTITY_PROVIDER } from "../identity-provider-id.ts";
import { formatAgentId } from "../model/agent-id.ts";
import {
  agentProfileTreeId,
  orgProfileTreeId,
  readProfileDoc,
  userProfileTreeId,
} from "../model/profile-doc.ts";
import { decodeFrame, encodeFrame } from "../sync/wire.ts";
import { authsuPrincipal } from "./authsu-config.ts";
import { ATTACHMENT_MAX_BYTES, OIDC_REAUTH_MS } from "./hibernation.ts";
import { signProfileGrant } from "./profile-grants.ts";
import {
  PROFILES_IDENTITY_HEADER,
  PROFILES_SENDER_HEADER,
  applyProfileGrants,
  getOrganizationProfiles,
  getUserProfile,
  getUserProfiles,
  getVerifiedAgentProfiles,
  initializeProfiles,
  openProfilesSync,
  organizationProfileMapKey,
  profileAutoDocs,
  readProfiles,
  refreshAuthsuSubject,
} from "./profiles-client.ts";
import { concat } from "../sync/doc-store.ts";
import { createProfilesFixture } from "./profiles-fixture.mjs";
import { profileSocketKey } from "./profiles-host.ts";

const SESSION_SECRET = "test-profiles-session-secret-0123456789abcdef0123456789";
const AUTHSU_ORIGIN = "https://auth.example.test";
const ADMIN_API_KEY = "authsu-admin-key-0123456789abcdef";
const NAMESPACE = "user:authsu";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CAROL_ID = "33333333-3333-4333-8333-333333333333";
const BOT_ID = "44444444-4444-4444-8444-444444444444";
const ORG_ID = "55555555-5555-4555-8555-555555555555";

const ALICE = authsuPrincipal(NAMESPACE, ALICE_ID);
const BOB = authsuPrincipal(NAMESPACE, BOB_ID);
const CAROL = authsuPrincipal(NAMESPACE, CAROL_ID);
const BOT = formatAgentId(IDENTITY_PROVIDER.AUTHSU, BOT_ID);

const baseAuthsuEnv = () => ({
  PAGES_AUTHSU_URL: AUTHSU_ORIGIN,
  PAGES_AUTHSU_ADMIN_API_KEY: ADMIN_API_KEY,
  NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
});

/** Small Automerge sync client helper over a FixtureWebSocket client end. */
class TestProfileClient {
  constructor(clientWs, flush) {
    this.ws = clientWs;
    this.flush = flush;
    this.docs = new Map();
    this.states = new Map();
    this.replies = [];
    this.reqSeq = 1;
    this.cursor = 0;
  }

  /** Drain all newly received binary frames from the host and apply sync messages. */
  async drain({ reply = true, maxRounds = 16 } = {}) {
    await this.flush();
    let rounds = 0;
    while (this.cursor < this.ws.sent.length && rounds++ < maxRounds) {
      const raw = this.ws.sent[this.cursor++];
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      const frame = decodeFrame(bytes);
      assert.ok(frame, "host sent valid CBOR wire frame");
      this.replies.push(frame);
      if (frame.t === "sync" && frame.has && frame.m) {
        let doc = this.docs.get(frame.doc) ?? A.init();
        let state = this.states.get(frame.doc) ?? A.initSyncState();
        [doc, state] = A.receiveSyncMessage(doc, state, frame.m);
        let replyMsg;
        [state, replyMsg] = A.generateSyncMessage(doc, state);
        this.docs.set(frame.doc, doc);
        this.states.set(frame.doc, state);
        if (reply && replyMsg) {
          this.ws.send(encodeFrame({ t: "sync", doc: frame.doc, m: replyMsg, r: this.reqSeq++ }));
          await this.flush();
        }
      }
    }
  }

  /** Initiate a sync round for `docId` and converge with the host. */
  async syncDoc(docId) {
    let doc = this.docs.get(docId) ?? A.init();
    let state = this.states.get(docId) ?? A.initSyncState();
    let msg;
    [state, msg] = A.generateSyncMessage(doc, state);
    this.docs.set(docId, doc);
    this.states.set(docId, state);
    const r = this.reqSeq++;
    this.ws.send(encodeFrame({ t: "sync", doc: docId, m: msg ?? null, r }));
    await this.drain();
    return this.replies.find((frame) => frame.r === r);
  }

  profileOf(docId) {
    const doc = this.docs.get(docId);
    return doc ? readProfileDoc(doc) : null;
  }
}

async function openSyncSocket(fixture, identity, request) {
  const response = await openProfilesSync(fixture.env, identity, { ...(request && { request }) });
  assert.equal(response.status, 101);
  const senderId = response.headers.get(PROFILES_SENDER_HEADER);
  assert.ok(senderId, "101 upgrade carries assigned senderId");
  return {
    ws: response.webSocket,
    senderId,
    client: new TestProfileClient(response.webSocket, fixture.flush),
  };
}

class OidcSqliteD1 {
  sqlite = new DatabaseSync(":memory:");
  constructor() {
    for (const sql of OIDC_SESSION_SCHEMA) this.sqlite.exec(sql);
  }
  prepare(sql) {
    const stmt = this.sqlite.prepare(sql);
    const wrap = (values) => ({
      bind: (...next) => wrap(next),
      first: async () => {
        const row = stmt.get(...values);
        return row ? { ...row } : null;
      },
      all: async () => ({ results: stmt.all(...values).map((row) => ({ ...row })) }),
      run: async () => {
        const result = stmt.run(...values);
        return { meta: { changes: Number(result.changes) } };
      },
    });
    return wrap([]);
  }
  close() {
    this.sqlite.close();
  }
}

test("initialize inserts users, verified agents, and orgs once, skips empty entries, enforces agent owner, and unloads idle docs", async (t) => {
  const fixture = createProfilesFixture(t, { env: baseAuthsuEnv() });
  const { env } = fixture;

  const first = await initializeProfiles(env, {
    users: [
      { principal: ALICE, displayName: "  Alice  ", pictureUrl: `${AUTHSU_ORIGIN}/p/alice.png` },
      { principal: BOB, displayName: "   ", pictureUrl: null }, // skipped: empty
      { principal: CAROL }, // skipped: no display fields
    ],
    agents: [
      {
        agentId: BOT,
        ownerPrincipal: ALICE,
        displayName: "Release Bot",
        pictureUrl: `${AUTHSU_ORIGIN}/p/bot.png`,
      },
    ],
    organizations: [
      {
        provider: IDENTITY_PROVIDER.AUTHSU,
        organizationId: ORG_ID,
        displayName: "Acme Corp",
        pictureUrl: null,
      },
      {
        provider: IDENTITY_PROVIDER.AUTHSU,
        organizationId: "empty-org",
        displayName: "",
      },
    ],
  });
  assert.deepEqual(first, { users: 1, agents: 1, organizations: 1 });

  // Idle Automerge docs are unloaded right after commit, while durable bytes exist.
  const aliceDocId = await userProfileTreeId(ALICE);
  const botDocId = await agentProfileTreeId(BOT);
  const orgDocId = await orgProfileTreeId(IDENTITY_PROVIDER.AUTHSU, ORG_ID);
  assert.equal(fixture.profiles.host.doc(aliceDocId), null);
  assert.equal(fixture.profiles.host.doc(botDocId), null);
  assert.equal(fixture.profiles.host.doc(orgDocId), null);
  assert.ok(await fixture.profiles.host.store.open(aliceDocId));
  assert.ok(await fixture.profiles.host.store.open(botDocId));
  assert.ok(await fixture.profiles.host.store.open(orgDocId));

  // Re-initializing existing records never overwrites them.
  const second = await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Overwritten Name", pictureUrl: null }],
    agents: [{ agentId: BOT, ownerPrincipal: BOB, displayName: "Hijacked Bot" }],
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_ID, displayName: "Other Corp" },
    ],
  });
  assert.deepEqual(second, { users: 0, agents: 0, organizations: 0 });

  const read = await readProfiles(env, {
    principals: [ALICE, BOB],
    agentIds: [BOT],
    organizations: { provider: IDENTITY_PROVIDER.AUTHSU, ids: [ORG_ID, "empty-org"] },
  });
  assert.deepEqual(read.users.get(ALICE), {
    principal: ALICE,
    displayName: "Alice",
    pictureUrl: `${AUTHSU_ORIGIN}/p/alice.png`,
    removed: false,
  });
  assert.equal(read.users.has(BOB), false);
  assert.deepEqual(read.agents.get(BOT), {
    agentId: BOT,
    ownerPrincipal: ALICE,
    displayName: "Release Bot",
    pictureUrl: `${AUTHSU_ORIGIN}/p/bot.png`,
    removed: false,
  });
  assert.deepEqual(read.organizations.get(ORG_ID), {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_ID,
    displayName: "Acme Corp",
    pictureUrl: null,
    removed: false,
  });
  assert.equal(read.organizations.has("empty-org"), false);

  // Reading from SQLite never loads Automerge documents.
  assert.equal(fixture.profiles.host.doc(aliceDocId), null);
  assert.equal(fixture.profiles.host.doc(botDocId), null);
  assert.equal(fixture.profiles.host.doc(orgDocId), null);

  // Enforces agent ownerPrincipal constraint when removed is false.
  await assert.rejects(
    () =>
      initializeProfiles(env, {
        agents: [
          {
            agentId: formatAgentId(
              IDENTITY_PROVIDER.AUTHSU,
              "99999999-9999-4999-8999-999999999999",
            ),
            ownerPrincipal: null,
            displayName: "Orphan Bot",
          },
        ],
      }),
    (error) => error.status === 400 && error.code === "invalid_arguments",
  );

  // Never overwrites a tombstone either.
  const tombstonedId = "66666666-6666-4666-8666-666666666666";
  const tombstonedPrincipal = authsuPrincipal(NAMESPACE, tombstonedId);
  await initializeProfiles(env, {
    users: [{ principal: tombstonedPrincipal, displayName: "Gone", removed: true }],
  });
  const afterTombstone = await initializeProfiles(env, {
    users: [{ principal: tombstonedPrincipal, displayName: "Revived", removed: false }],
  });
  assert.deepEqual(afterTombstone, { users: 0, agents: 0, organizations: 0 });
  const gone = await getUserProfile(env, tombstonedPrincipal);
  assert.deepEqual(gone, {
    principal: tombstonedPrincipal,
    displayName: "Gone",
    pictureUrl: null,
    removed: true,
  });
});

test("profiles-client degrades cleanly when PROFILES binding is absent", async () => {
  const emptyEnv = {};
  const batch = await readProfiles(emptyEnv, { principals: [ALICE], agentIds: [BOT] });
  assert.equal(batch.users.size, 0);
  assert.equal(batch.agents.size, 0);
  assert.equal(batch.organizations.size, 0);
  assert.equal(await getUserProfile(emptyEnv, ALICE), null);
  assert.deepEqual(await getUserProfiles(emptyEnv, [ALICE]), []);
  assert.deepEqual(await getVerifiedAgentProfiles(emptyEnv, [BOT]), []);
  assert.deepEqual(await getOrganizationProfiles(emptyEnv, IDENTITY_PROVIDER.AUTHSU, [ORG_ID]), []);
  assert.deepEqual(
    await initializeProfiles(emptyEnv, { users: [{ principal: ALICE, displayName: "Alice" }] }),
    { users: 0, agents: 0, organizations: 0 },
  );
  await assert.rejects(
    () => refreshAuthsuSubject(emptyEnv, { kind: "user", id: ALICE_ID }),
    /not configured/,
  );
});

test("read supports multi-provider org queries, convenience helpers, and >90-key chunking without loading Automerge", async (t) => {
  const fixture = createProfilesFixture(t, { env: baseAuthsuEnv() });
  const { env } = fixture;

  const manyUsers = Array.from({ length: 105 }, (_, i) => ({
    principal: `user:test:u-${i}`,
    displayName: `User ${i}`,
  }));
  const init = await initializeProfiles(env, {
    users: manyUsers,
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: "org-1", displayName: "Authsu Org" },
      { provider: IDENTITY_PROVIDER.KILO, organizationId: "org-1", displayName: "Kilo Org" },
    ],
  });
  assert.equal(init.users, 105);
  assert.equal(init.organizations, 2);

  const usersArr = await getUserProfiles(
    env,
    manyUsers.map((u) => u.principal),
  );
  assert.equal(usersArr.length, 105);

  const multiOrg = await readProfiles(env, {
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: "org-1" },
      { provider: IDENTITY_PROVIDER.KILO, organizationId: "org-1" },
    ],
  });
  assert.equal(
    multiOrg.organizations.get(organizationProfileMapKey(IDENTITY_PROVIDER.AUTHSU, "org-1"))
      ?.displayName,
    "Authsu Org",
  );
  assert.equal(
    multiOrg.organizations.get(organizationProfileMapKey(IDENTITY_PROVIDER.KILO, "org-1"))
      ?.displayName,
    "Kilo Org",
  );

  const singleOrgArr = await getOrganizationProfiles(env, IDENTITY_PROVIDER.KILO, ["org-1"]);
  assert.equal(singleOrgArr.length, 1);
  assert.equal(singleOrgArr[0].displayName, "Kilo Org");

  const sampleDocId = await userProfileTreeId("user:test:u-0");
  assert.equal(fixture.profiles.host.doc(sampleDocId), null);
});

test("refresh-authsu fetches from Authsu, suppresses no-ops, preserves fields on 404 tombstone, and returns 502 on 5xx", async (t) => {
  let mode = "active";
  let fetchCalls = 0;
  const seenUrls = [];

  const fetcher = async (url, init) => {
    fetchCalls++;
    seenUrls.push(String(url));
    assert.equal(init.headers.Authorization, `Bearer ${ADMIN_API_KEY}`);
    if (String(url).endsWith(`/api/user/${ALICE_ID}`)) {
      if (mode === "active") {
        return Response.json({
          id: ALICE_ID,
          name: "Alice Authsu",
          picture: `${AUTHSU_ORIGIN}/avatars/alice-1.png`,
          status: "active",
        });
      }
      if (mode === "404") {
        return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
      }
      if (mode === "500") {
        return new Response("upstream boom", { status: 503 });
      }
    }
    if (String(url).endsWith(`/api/admin/agent/${BOT_ID}`)) {
      return Response.json({
        id: BOT_ID,
        userId: ALICE_ID,
        name: "Deploy Bot",
        picture: `${AUTHSU_ORIGIN}/avatars/bot.png`,
        status: "active",
      });
    }
    if (String(url).endsWith(`/api/admin/org/${ORG_ID}`)) {
      return Response.json({
        id: ORG_ID,
        kind: "standard",
        name: "Susu Labs",
        status: "active",
      });
    }
    return new Response("not found", { status: 404 });
  };

  const fixture = createProfilesFixture(t, { env: baseAuthsuEnv(), fetcher });
  const { env } = fixture;

  // 1. Initial user refresh writes Automerge + SQLite.
  const first = await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  const aliceDocId = await userProfileTreeId(ALICE);
  assert.deepEqual(first, { changed: true, docId: aliceDocId });
  assert.equal(fixture.profiles.host.doc(aliceDocId), null);

  const headsAfterFirst = (await fixture.profiles.host.store.open(aliceDocId)).heads;
  assert.equal(headsAfterFirst.length, 1);

  // 2. Identical refresh is suppressed as a no-op (same Automerge heads).
  const noop = await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  assert.deepEqual(noop, { changed: false, docId: aliceDocId });
  const headsAfterNoop = (await fixture.profiles.host.store.open(aliceDocId)).heads;
  assert.deepEqual(headsAfterNoop, headsAfterFirst);

  // 3. 5xx returns 502 and leaves stored state intact + writeState back to idle.
  mode = "500";
  await assert.rejects(
    () => refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID }),
    (error) => error.status === 502 && error.code === "upstream_unavailable",
  );
  assert.equal(fixture.profiles.writeState(aliceDocId), "idle");
  assert.deepEqual(await getUserProfile(env, ALICE), {
    principal: ALICE,
    displayName: "Alice Authsu",
    pictureUrl: `${AUTHSU_ORIGIN}/avatars/alice-1.png`,
    removed: false,
  });

  // 4. 404 writes tombstone preserving prior displayName and pictureUrl.
  mode = "404";
  const tombstone = await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  assert.deepEqual(tombstone, { changed: true, docId: aliceDocId });
  assert.deepEqual(await getUserProfile(env, ALICE), {
    principal: ALICE,
    displayName: "Alice Authsu",
    pictureUrl: `${AUTHSU_ORIGIN}/avatars/alice-1.png`,
    removed: true,
  });

  // 5. Repeat 404 is a no-op.
  const tombstoneNoop = await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  assert.deepEqual(tombstoneNoop, { changed: false, docId: aliceDocId });

  // 6. Agent and Org refreshes work end-to-end too.
  const agentRes = await refreshAuthsuSubject(env, { kind: "agent", id: BOT_ID });
  assert.equal(agentRes.changed, true);
  assert.deepEqual(await getVerifiedAgentProfiles(env, [BOT]), [
    {
      agentId: BOT,
      ownerPrincipal: ALICE,
      displayName: "Deploy Bot",
      pictureUrl: `${AUTHSU_ORIGIN}/avatars/bot.png`,
      removed: false,
    },
  ]);

  const orgRes = await refreshAuthsuSubject(env, { kind: "org", id: ORG_ID });
  assert.equal(orgRes.changed, true);
  assert.deepEqual(await getOrganizationProfiles(env, IDENTITY_PROVIDER.AUTHSU, [ORG_ID]), [
    {
      provider: IDENTITY_PROVIDER.AUTHSU,
      organizationId: ORG_ID,
      displayName: "Susu Labs",
      pictureUrl: null,
      removed: false,
    },
  ]);

  assert.equal(fetchCalls, 7);
  assert.ok(seenUrls.some((u) => u.endsWith(`/api/user/${ALICE_ID}`)));
  assert.ok(seenUrls.some((u) => u.endsWith(`/api/admin/agent/${BOT_ID}`)));
  assert.ok(seenUrls.some((u) => u.endsWith(`/api/admin/org/${ORG_ID}`)));
});

test("refresh-authsu coalesces concurrent hints via profileWriteStep into one follow-up fetch", async (t) => {
  let fetchCount = 0;
  let releaseFirstFetch;
  const firstFetchStarted = new Promise((resolve) => {
    releaseFirstFetch = resolve;
  });
  let continueFirstFetch;
  const firstFetchGate = new Promise((resolve) => {
    continueFirstFetch = resolve;
  });

  const fetcher = async () => {
    const attempt = ++fetchCount;
    if (attempt === 1) {
      releaseFirstFetch();
      await firstFetchGate;
      return Response.json({ id: ALICE_ID, name: "Alice v1", status: "active" });
    }
    return Response.json({ id: ALICE_ID, name: "Alice v2", status: "active" });
  };

  const fixture = createProfilesFixture(t, { env: baseAuthsuEnv(), fetcher });
  const { env } = fixture;
  const aliceDocId = await userProfileTreeId(ALICE);

  const p1 = refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  await firstFetchStarted;
  assert.equal(fixture.profiles.writeState(aliceDocId), "fetching");

  // Two more hints arrive while Fetch 1 is still in flight -> coalesced into one follow-up fetch.
  const p2 = refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  const p3 = refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  // Wait a microtask so both requests reach the DO fetch handler.
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fixture.profiles.writeState(aliceDocId), "fetching-dirty");

  continueFirstFetch();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(fetchCount, 2, "3 concurrent hints coalesce to exactly 2 Authsu fetches");
  assert.equal(r1.changed, true);
  assert.equal(r2.changed, true);
  assert.equal(r3.changed, true);
  assert.equal(fixture.profiles.writeState(aliceDocId), "idle");

  assert.deepEqual(await getUserProfile(env, ALICE), {
    principal: ALICE,
    displayName: "Alice v2",
    pictureUrl: null,
    removed: false,
  });
});

test("live WebSocket sync enforces grants, blocks browser writes, and streams genesis + delta to waiting subscribers", async (t) => {
  let bobName = "Bob Live";
  const fetcher = async (url) => {
    if (String(url).endsWith(`/api/user/${BOB_ID}`)) {
      return Response.json({
        id: BOB_ID,
        name: bobName,
        picture: `${AUTHSU_ORIGIN}/avatars/bob.png`,
        status: "active",
      });
    }
    return new Response("not found", { status: 404 });
  };

  const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
  const fixture = createProfilesFixture(t, {
    env: baseAuthsuEnv(),
    fetcher,
    now: () => nowMs,
  });
  const { env } = fixture;

  // Seed Alice's own profile and org profile before connecting.
  await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Alice Self" }],
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_ID, displayName: "Alice Org" },
    ],
  });

  // Pure auto-doc derivation returns deterministic selfDocId + orgDocIds without waking the DO.
  const discovery = await profileAutoDocs(ALICE, [
    { provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_ID },
  ]);
  const aliceDocId = await userProfileTreeId(ALICE);
  const orgDocId = await orgProfileTreeId(IDENTITY_PROVIDER.AUTHSU, ORG_ID);
  const bobDocId = await userProfileTreeId(BOB);
  assert.equal(discovery.selfDocId, aliceDocId);
  assert.equal(discovery.orgDocIds[ORG_ID], orgDocId);
  assert.deepEqual(discovery.autoDocs.sort(), [aliceDocId, orgDocId].sort());

  // Open WebSocket for Alice, verifying openProfilesSync ignores spoofed client headers.
  const spoofedClientReq = new Request("https://pages.invalid/api/profiles/sync", {
    headers: {
      upgrade: "websocket",
      [PROFILES_IDENTITY_HEADER]: JSON.stringify({ principal: CAROL }),
    },
  });
  const requestedSender = "p-alice-tab-1";
  const { senderId, client } = await openSyncSocket(
    fixture,
    {
      principal: ALICE,
      senderId: requestedSender,
      organizations: [{ provider: IDENTITY_PROVIDER.AUTHSU, id: ORG_ID }],
      expiresAt: nowMs + 3_600_000,
    },
    spoofedClientReq,
  );
  assert.equal(senderId, requestedSender);

  // 1. Alice automatically syncs her own profile doc & own org doc.
  const selfReply = await client.syncDoc(aliceDocId);
  assert.equal(selfReply.has, true);
  assert.deepEqual(client.profileOf(aliceDocId), {
    displayName: "Alice Self",
    pictureUrl: null,
    removed: false,
  });

  const orgReply = await client.syncDoc(orgDocId);
  assert.equal(orgReply.has, true);
  assert.deepEqual(client.profileOf(orgDocId), {
    displayName: "Alice Org",
    pictureUrl: null,
    removed: false,
  });

  // 2. Browser writes are stripped (host-only writes).
  const tampered = A.change(A.clone(client.docs.get(aliceDocId)), (draft) => {
    draft.displayName = "Hacked Name";
  });
  const [afterWriteState, writeMsg] = A.generateSyncMessage(
    tampered,
    client.states.get(aliceDocId),
  );
  assert.ok(writeMsg, "client generated a change sync message");
  assert.ok(A.decodeSyncMessage(writeMsg).changes.length > 0, "message carries tampered change");
  client.states.set(aliceDocId, afterWriteState);
  client.ws.send(encodeFrame({ t: "sync", doc: aliceDocId, m: writeMsg, r: 99 }));
  await client.drain({ reply: false });
  assert.equal(fixture.profiles.host.stats.stripped > 0, true);
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice Self");

  // 3. Ungranted peer doc (Bob) is refused (`has: false`).
  const refusedPeer = await client.syncDoc(bobDocId);
  assert.equal(refusedPeer.has, false);
  assert.deepEqual(refusedPeer.heads, []);

  // 4. Invalid/wrong-reader/wrong-shard/expired grants are rejected with 403.
  const wrongReaderGrant = await signProfileGrant(
    env,
    { reader: CAROL, pageId: "page-1", docs: [bobDocId] },
    nowMs,
  );
  await assert.rejects(
    () => applyProfileGrants(env, { senderId, principal: ALICE, grant: wrongReaderGrant.token }),
    (error) => error.status === 403 && error.code === "invalid_profile_grant",
  );
  const wrongShardGrant = await signProfileGrant(
    env,
    { reader: ALICE, pageId: "page-1", shard: "shard-2", docs: [bobDocId] },
    nowMs,
  );
  await assert.rejects(
    () => applyProfileGrants(env, { senderId, principal: ALICE, grant: wrongShardGrant.token }),
    (error) => error.status === 403 && error.code === "invalid_profile_grant",
  );
  const expiredGrant = await signProfileGrant(
    env,
    { reader: ALICE, pageId: "page-1", docs: [bobDocId], ttlMs: 1_000 },
    nowMs - 5_000,
  );
  await assert.rejects(
    () => applyProfileGrants(env, { senderId, principal: ALICE, grant: expiredGrant.token }),
    (error) => error.status === 403 && error.code === "invalid_profile_grant",
  );
  await assert.rejects(
    () => applyProfileGrants(env, { senderId, principal: ALICE, grant: "ppg1.tampered.bad.sig" }),
    (error) => error.status === 403 && error.code === "invalid_profile_grant",
  );

  // 5. Valid signed grant lets Alice subscribe to Bob's UNINITIALIZED doc (`A.init()`).
  const validGrant = await signProfileGrant(
    env,
    { reader: ALICE, pageId: "page-1", docs: [bobDocId] },
    nowMs,
  );
  const applied = await applyProfileGrants(env, {
    senderId,
    principal: ALICE,
    grant: validGrant.token,
  });
  assert.deepEqual(applied, { ok: true, granted: [bobDocId], exp: validGrant.exp });

  const uninitReply = await client.syncDoc(bobDocId);
  assert.equal(uninitReply.has, true);
  assert.deepEqual(uninitReply.heads, [], "uninitialized peer doc opens with empty heads");
  assert.equal(client.profileOf(bobDocId), null);

  // 6. Authsu refresh commits deterministic genesis + values -> live delta fans out automatically!
  await refreshAuthsuSubject(env, { kind: "user", id: BOB_ID });
  await client.drain();
  assert.deepEqual(client.profileOf(bobDocId), {
    displayName: "Bob Live",
    pictureUrl: `${AUTHSU_ORIGIN}/avatars/bob.png`,
    removed: false,
  });

  // 7. Subsequent Authsu update fans out incrementally too.
  bobName = "Bob Renamed";
  await refreshAuthsuSubject(env, { kind: "user", id: BOB_ID });
  await client.drain();
  assert.deepEqual(client.profileOf(bobDocId), {
    displayName: "Bob Renamed",
    pictureUrl: `${AUTHSU_ORIGIN}/avatars/bob.png`,
    removed: false,
  });
});

test("hibernation cold wake restores grants, prunes expired ones, fans out updates, and unloads idle docs on expiry/close", async (t) => {
  let nowMs = Date.UTC(2026, 11, 24, 14, 0, 0);
  let bobName = "Bob Before Hibernation";
  let carolName = "Carol Before Hibernation";

  const fetcher = async (url) => {
    if (String(url).endsWith(`/api/user/${BOB_ID}`)) {
      return Response.json({ id: BOB_ID, name: bobName, status: "active" });
    }
    if (String(url).endsWith(`/api/user/${CAROL_ID}`)) {
      return Response.json({ id: CAROL_ID, name: carolName, status: "active" });
    }
    return new Response("not found", { status: 404 });
  };

  const fixture = createProfilesFixture(t, {
    env: baseAuthsuEnv(),
    fetcher,
    now: () => nowMs,
  });
  const { env } = fixture;

  const aliceDocId = await userProfileTreeId(ALICE);
  const bobDocId = await userProfileTreeId(BOB);
  const carolDocId = await userProfileTreeId(CAROL);

  await initializeProfiles(env, {
    users: [
      { principal: ALICE, displayName: "Alice" },
      { principal: BOB, displayName: bobName },
      { principal: CAROL, displayName: carolName },
    ],
  });

  const { ws, senderId, client } = await openSyncSocket(fixture, {
    principal: ALICE,
    expiresAt: nowMs + 3_600_000,
  });

  // Verify compact attachment fits comfortably below Cloudflare's 2 KiB cap.
  const serverWs = ws.other;
  const attachmentBytes = new TextEncoder().encode(
    JSON.stringify(serverWs.deserializeAttachment()),
  ).byteLength;
  assert.ok(attachmentBytes > 0 && attachmentBytes < ATTACHMENT_MAX_BYTES);

  // Grant Bob with a short TTL (10 s) and Carol with a longer TTL (60 s).
  const shortGrant = await signProfileGrant(
    env,
    { reader: ALICE, pageId: "page-short", docs: [bobDocId], ttlMs: 10_000 },
    nowMs,
  );
  const longGrant = await signProfileGrant(
    env,
    { reader: ALICE, pageId: "page-long", docs: [carolDocId], ttlMs: 60_000 },
    nowMs,
  );
  await applyProfileGrants(env, {
    senderId,
    principal: ALICE,
    grants: [shortGrant.token, longGrant.token],
  });

  // Subscribe to Alice, Bob, and Carol before hibernation.
  await client.syncDoc(aliceDocId);
  await client.syncDoc(bobDocId);
  await client.syncDoc(carolDocId);
  assert.equal(client.profileOf(bobDocId)?.displayName, "Bob Before Hibernation");
  assert.equal(client.profileOf(carolDocId)?.displayName, "Carol Before Hibernation");

  // Stored socket record exists in DO storage.
  const storedBefore = await fixture.storage.get(profileSocketKey(senderId));
  assert.deepEqual(storedBefore.joined.sort(), [aliceDocId, bobDocId, carolDocId].sort());
  assert.equal(fixture.storage.alarmAt, shortGrant.exp);

  // Simulate DO hibernation + cold wake (brand new Profiles instance, same storage + surviving WS).
  await fixture.restart();
  assert.equal(fixture.profiles.host.doc(carolDocId), null);

  // Advance clock past Bob's 10 s grant, while Carol's 60 s grant is still active.
  nowMs += 20_000;

  // Update Carol via Authsu on the cold-woken DO -> rehydrates socket, prunes Bob, fans out Carol!
  carolName = "Carol After Wake";
  await refreshAuthsuSubject(env, { kind: "user", id: CAROL_ID });
  await client.drain();
  assert.equal(client.profileOf(carolDocId)?.displayName, "Carol After Wake");

  // Update Bob (whose grant expired) -> must NOT fan out to Alice's socket!
  const sentCountBeforeBob = ws.sent.length;
  bobName = "Bob Secret Update";
  await refreshAuthsuSubject(env, { kind: "user", id: BOB_ID });
  await client.drain();
  assert.equal(ws.sent.length, sentCountBeforeBob, "expired peer doc must not fan out");
  assert.equal(client.profileOf(bobDocId)?.displayName, "Bob Before Hibernation");
  assert.equal(fixture.profiles.host.doc(bobDocId), null, "expired peer doc unloaded after write");

  // Advance clock past Carol's 60 s grant and run alarm -> detaches Carol and unloads her doc.
  nowMs += 50_000;
  assert.ok(fixture.profiles.host.doc(carolDocId) !== null, "Carol was live while subscribed");
  await fixture.profiles.alarm();
  assert.equal(
    fixture.profiles.host.doc(carolDocId),
    null,
    "alarm unloads peer doc once its grant expires",
  );

  // Close the client socket -> cleans up stored socket state, unloads Alice's doc, clears alarm.
  ws.close(1000, "done");
  await fixture.flush();
  assert.equal(await fixture.storage.get(profileSocketKey(senderId)), undefined);
  assert.equal(fixture.profiles.host.doc(aliceDocId), null);
  assert.equal(fixture.storage.alarmAt, null);
});

test("alarm revalidates OIDC sessions every OIDC_REAUTH_MS and closes revoked sockets", async (t) => {
  let nowMs = Date.UTC(2026, 11, 24, 15, 0, 0);
  const oidcDb = new OidcSqliteD1();
  t.after(() => oidcDb.close());

  const envExtra = {
    DB: oidcDb,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    NOTEBOOK_CLOUD_OIDC_ISSUER: "https://oidc.invalid",
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "pages-test",
  };
  const fixture = createProfilesFixture(t, {
    env: envExtra,
    now: () => nowMs,
  });

  // Seed a real server OIDC session in D1.
  const nowSec = Math.floor(nowMs / 1000);
  const expirySec = nowSec + 3600;
  const rawToken = randomSecret();
  const id = await serverSessionId(fixture.env, rawToken);
  const sessionCtx = serverSessionContext(fixture.env, "https://pages.invalid");
  const session = await createServerAppSession(
    fixture.env,
    {
      principal: ALICE,
      scope: "editor",
      metadata: { principalNamespace: NAMESPACE, displayName: "Alice", emailVerified: false },
    },
    `cache-${id}`,
    expirySec,
    nowSec,
  );
  const sealed = await sealServerSecret(
    fixture.env,
    { refreshToken: "rt-1" },
    `session:${id}:${sessionCtx}`,
  );
  oidcDb.sqlite
    .prepare(
      `INSERT INTO oidc_server_sessions
      (id, context, session_json, sealed, access_expires_at, idle_expires_at, absolute_expires_at, generation, lease, lease_until, retry_after)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, 0, 0)`,
    )
    .run(id, sessionCtx, JSON.stringify(session), sealed, expirySec, expirySec, expirySec);

  const cookieRequest = new Request("https://pages.invalid/api/profiles/sync", {
    headers: { cookie: `${SERVER_SESSION_COOKIE}=${rawToken}` },
  });
  const sessionCheck = await serverSessionLookup(fixture.env, cookieRequest);
  assert.ok(sessionCheck, "derived non-secret OIDC session lookup");

  const { ws, senderId } = await openSyncSocket(fixture, {
    principal: ALICE,
    sessionCheck,
    expiresAt: expirySec * 1000,
  });
  assert.equal(fixture.storage.alarmAt, nowMs + OIDC_REAUTH_MS);

  // First re-check at +60 s: session is still valid -> socket stays open and reauthAt advances.
  nowMs += OIDC_REAUTH_MS;
  await fixture.profiles.alarm();
  assert.equal(ws.readyState, 1);
  assert.equal(fixture.storage.alarmAt, nowMs + OIDC_REAUTH_MS);

  // Revoke the session in D1, hibernate, then trigger the next +60 s alarm -> socket closes!
  await revokeServerSession(fixture.env, cookieRequest);
  await fixture.restart();
  nowMs += OIDC_REAUTH_MS;
  await fixture.profiles.alarm();
  await fixture.flush();

  assert.equal(ws.readyState, 3);
  assert.equal(ws.closed?.code, 4401);
  assert.equal(await fixture.storage.get(profileSocketKey(senderId)), undefined);
  assert.equal(fixture.storage.alarmAt, null);
});

test("POST /internal/profiles/grants rejects cross-user senderId attachment and preserves target socket", async (t) => {
  const nowMs = Date.UTC(2026, 11, 24, 16, 0, 0);
  const fixture = createProfilesFixture(t, {
    env: baseAuthsuEnv(),
    now: () => nowMs,
  });
  const { env } = fixture;

  await initializeProfiles(env, {
    users: [
      { principal: ALICE, displayName: "Alice" },
      { principal: BOB, displayName: "Bob" },
      { principal: CAROL, displayName: "Carol" },
    ],
  });
  const carolDocId = await userProfileTreeId(CAROL);

  const { senderId: aliceSender, client: aliceClient } = await openSyncSocket(fixture, {
    principal: ALICE,
    expiresAt: nowMs + 3_600_000,
  });

  // Bob signs a valid grant for himself, then attempts to attach it to Alice's senderId.
  const bobGrantForCarol = await signProfileGrant(
    env,
    { reader: BOB, pageId: "page-1", docs: [carolDocId] },
    nowMs,
  );
  await assert.rejects(
    () =>
      applyProfileGrants(env, {
        senderId: aliceSender,
        principal: BOB,
        grant: bobGrantForCarol.token,
      }),
    (error) => error.status === 404 && error.code === "socket_not_found",
  );
  await assert.rejects(
    () =>
      applyProfileGrants(env, {
        senderId: aliceSender,
        principal: ALICE,
        grant: bobGrantForCarol.token,
      }),
    (error) => error.status === 403 && error.code === "invalid_profile_grant",
  );

  // Alice still cannot read Carol's profile doc.
  const refused = await aliceClient.syncDoc(carolDocId);
  assert.equal(refused.has, false);
  assert.deepEqual(refused.heads, []);
});

test("cold restarts continue linear Automerge seq with the same fixed host actor and never duplicate genesis", async (t) => {
  let aliceName = "Alice v1";
  const fetcher = async (url) => {
    if (String(url).endsWith(`/api/user/${ALICE_ID}`)) {
      return Response.json({ id: ALICE_ID, name: aliceName, status: "active" });
    }
    return new Response("not found", { status: 404 });
  };

  const nowMs = Date.UTC(2026, 11, 24, 17, 0, 0);
  const fixture = createProfilesFixture(t, {
    env: baseAuthsuEnv(),
    fetcher,
    now: () => nowMs,
  });
  const { env } = fixture;
  const aliceDocId = await userProfileTreeId(ALICE);

  // 1. Seed initial profile and open a live client synced at v1.
  await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  const { client } = await openSyncSocket(fixture, {
    principal: ALICE,
    expiresAt: nowMs + 3_600_000,
  });
  await client.syncDoc(aliceDocId);
  assert.equal(client.profileOf(aliceDocId)?.displayName, "Alice v1");

  const readChanges = async () => {
    const stored = await fixture.profiles.host.store.read(aliceDocId);
    assert.ok(stored);
    const parts = [stored.snapshot, ...stored.chunks].filter(Boolean);
    const doc = A.load(concat(parts));
    try {
      return A.getAllChanges(doc).map((bytes) => A.decodeChange(bytes));
    } finally {
      A.free(doc);
    }
  };

  const c1 = await readChanges();
  assert.equal(c1.length, 2, "genesis + first host write");
  const genesisActor = c1[0].actor;
  const hostActor = c1[1].actor;
  assert.equal(c1[0].seq, 1);
  assert.equal(c1[1].seq, 1);
  assert.notEqual(hostActor, genesisActor);
  assert.ok(hostActor.endsWith("0000000000000000"));

  // 2. Cold restart -> second write continues with the SAME hostActor at seq 2.
  await fixture.restart();
  aliceName = "Alice v2";
  await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  await client.drain();
  assert.equal(client.profileOf(aliceDocId)?.displayName, "Alice v2");

  const c2 = await readChanges();
  assert.equal(c2.length, 3);
  assert.equal(c2[0].actor, genesisActor);
  assert.equal(c2[2].actor, hostActor);
  assert.equal(c2[2].seq, 2);
  assert.deepEqual(c2[2].deps, [c2[1].hash]);

  // 3. Another cold restart -> third write continues at seq 3 with single linear head.
  await fixture.restart();
  aliceName = "Alice v3";
  await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  await client.drain();
  assert.equal(client.profileOf(aliceDocId)?.displayName, "Alice v3");

  const c3 = await readChanges();
  assert.equal(c3.length, 4);
  assert.equal(c3[3].actor, hostActor);
  assert.equal(c3[3].seq, 3);
  assert.deepEqual(c3[3].deps, [c3[2].hash]);
  assert.equal((await fixture.profiles.host.store.open(aliceDocId)).heads.length, 1);
});

test("same-principal reconnect replaces old socket without deleting new stored state across hibernation", async (t) => {
  const nowMs = Date.UTC(2026, 11, 24, 18, 0, 0);
  const fixture = createProfilesFixture(t, {
    env: baseAuthsuEnv(),
    now: () => nowMs,
  });
  const { env } = fixture;

  await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Alice" }],
  });
  const aliceDocId = await userProfileTreeId(ALICE);
  const sharedSender = "p-reconnect-tab-1";

  const first = await openSyncSocket(fixture, {
    principal: ALICE,
    senderId: sharedSender,
    expiresAt: nowMs + 3_600_000,
  });
  await first.client.syncDoc(aliceDocId);

  // Reconnect with the exact same senderId -> old closes 4409, new keeps stored socket record!
  const second = await openSyncSocket(fixture, {
    principal: ALICE,
    senderId: sharedSender,
    expiresAt: nowMs + 3_600_000,
  });
  await fixture.flush();

  assert.equal(second.senderId, sharedSender);
  assert.equal(first.ws.readyState, 3);
  assert.equal(first.ws.closed?.code, 4409);
  assert.equal(second.ws.readyState, 1);
  assert.ok(await fixture.storage.get(profileSocketKey(sharedSender)));

  // Replacement socket survives hibernation cold wake and keeps syncing cleanly.
  await fixture.restart();
  const reply = await second.client.syncDoc(aliceDocId);
  assert.equal(reply.has, true);
  assert.equal(second.client.profileOf(aliceDocId)?.displayName, "Alice");
});

test("cold wake closes sockets with malformed attachment or corrupt storage and sweeps orphaned keys", async (t) => {
  const nowMs = Date.UTC(2026, 11, 24, 19, 0, 0);
  const fixture = createProfilesFixture(t, {
    env: baseAuthsuEnv(),
    now: () => nowMs,
  });

  const s1 = await openSyncSocket(fixture, {
    principal: ALICE,
    senderId: "p-bad-att-1",
    expiresAt: nowMs + 3_600_000,
  });
  const s2 = await openSyncSocket(fixture, {
    principal: BOB,
    senderId: "p-bad-store-2",
    expiresAt: nowMs + 3_600_000,
  });

  // Corrupt s1's attachment, corrupt s2's stored socket record, and add an orphan key.
  s1.ws.other.serializeAttachment({ v: 99, broken: true });
  await fixture.storage.put(profileSocketKey("p-bad-store-2"), { autoDocs: "not-an-array" });
  await fixture.storage.put(profileSocketKey("p-orphan-3"), {
    autoDocs: [],
    grants: {},
    joined: [],
  });

  await fixture.restart();
  // Trigger rehydration via initialize (or any write/sync/alarm).
  await initializeProfiles(fixture.env, {
    users: [{ principal: CAROL, displayName: "Carol" }],
  });
  await fixture.flush();

  assert.equal(s1.ws.readyState, 3);
  assert.equal(s1.ws.closed?.code, 4503);
  assert.equal(s2.ws.readyState, 3);
  assert.equal(s2.ws.closed?.code, 4503);
  assert.equal(await fixture.storage.get(profileSocketKey("p-bad-att-1")), undefined);
  assert.equal(await fixture.storage.get(profileSocketKey("p-bad-store-2")), undefined);
  assert.equal(await fixture.storage.get(profileSocketKey("p-orphan-3")), undefined);
});

test("initialize self-heals missing SQLite row from normative DocStore without overwriting Automerge history", async (t) => {
  const fixture = createProfilesFixture(t, { env: baseAuthsuEnv() });
  const { env, storage } = fixture;

  await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Normative Alice" }],
  });
  const aliceDocId = await userProfileTreeId(ALICE);
  const headsBefore = (await fixture.profiles.host.store.open(aliceDocId)).heads;

  // Simulate lost SQLite projection row while normative Automerge DocStore remains intact.
  storage.sql.exec("DELETE FROM users_current WHERE principal = ?", ALICE);
  assert.equal(await getUserProfile(env, ALICE), null);

  // Subsequent initialize must restore SQLite from DocStore, not overwrite with stale values.
  const initRes = await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Stale Overwrite" }],
  });
  assert.deepEqual(initRes, { users: 0, agents: 0, organizations: 0 });
  assert.deepEqual(await getUserProfile(env, ALICE), {
    principal: ALICE,
    displayName: "Normative Alice",
    pictureUrl: null,
    removed: false,
  });
  assert.deepEqual((await fixture.profiles.host.store.open(aliceDocId)).heads, headsBefore);
});

test("atomic commit rolls back both profiles_bytes and users_current on seed failure", async (t) => {
  const fixture = createProfilesFixture(t, { env: baseAuthsuEnv() });
  const { env, storage } = fixture;
  await fixture.profiles.ready;

  const bobDocId = await userProfileTreeId(BOB);
  storage.sql.exec(`
    CREATE TRIGGER fail_bob_insert
    BEFORE INSERT ON users_current
    BEGIN
      SELECT RAISE(ABORT, 'injected seed projection failure');
    END
  `);

  await assert.rejects(
    () =>
      initializeProfiles(env, {
        users: [{ principal: BOB, displayName: "Bob" }],
      }),
    /500|failed|error/i,
  );

  // Neither SQLite projection nor normative Automerge bytes survived the aborted commit.
  assert.equal(await getUserProfile(env, BOB), null);
  assert.equal(await fixture.profiles.host.store.open(bobDocId), null);
  assert.equal(
    storage.rows("SELECT key FROM profiles_bytes WHERE key LIKE ?", `sync/${bobDocId}/%`).length,
    0,
  );

  storage.sql.exec("DROP TRIGGER fail_bob_insert");
  const retry = await initializeProfiles(env, {
    users: [{ principal: BOB, displayName: "Bob" }],
  });
  assert.deepEqual(retry, { users: 1, agents: 0, organizations: 0 });
  assert.equal((await getUserProfile(env, BOB))?.displayName, "Bob");
  assert.ok(await fixture.profiles.host.store.open(bobDocId));
});

test("atomic commit rolls back both profiles_bytes and users_current on update failure without splitting live clients", async (t) => {
  let upstreamName = "Alice V2";
  const nowMs = Date.UTC(2026, 11, 24, 20, 0, 0);
  const fixture = createProfilesFixture(t, {
    env: baseAuthsuEnv(),
    now: () => nowMs,
    fetcher: async () =>
      new Response(JSON.stringify({ id: ALICE_ID, status: "active", name: upstreamName }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const { env, storage } = fixture;

  await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Alice" }],
  });
  const aliceDocId = await userProfileTreeId(ALICE);
  const headsBefore = (await fixture.profiles.host.store.open(aliceDocId)).heads;

  const readStoredDisplayName = async () => {
    const stored = await fixture.profiles.host.store.read(aliceDocId);
    assert.ok(stored);
    const loaded = A.load(concat([stored.snapshot, ...stored.chunks].filter(Boolean)));
    try {
      return readProfileDoc(loaded)?.displayName ?? null;
    } finally {
      A.free(loaded);
    }
  };

  const subscriber = await openSyncSocket(fixture, {
    principal: ALICE,
    senderId: "p-atomic-sub-1",
    expiresAt: nowMs + 3_600_000,
  });
  await subscriber.client.syncDoc(aliceDocId);
  assert.equal(subscriber.client.profileOf(aliceDocId)?.displayName, "Alice");

  storage.sql.exec(`
    CREATE TRIGGER fail_alice_update
    BEFORE UPDATE ON users_current
    BEGIN
      SELECT RAISE(ABORT, 'injected update projection failure');
    END
  `);

  await assert.rejects(
    () => refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID }),
    /500|failed|error/i,
  );
  await subscriber.client.drain();

  // Both representations and the live subscriber remain cleanly at "Alice".
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice");
  assert.equal(await readStoredDisplayName(), "Alice");
  assert.deepEqual((await fixture.profiles.host.store.open(aliceDocId)).heads, headsBefore);
  assert.equal(subscriber.client.profileOf(aliceDocId)?.displayName, "Alice");

  // Cold wake after the failed update still sees both stores in agreement.
  await fixture.restart();
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice");
  assert.equal(await readStoredDisplayName(), "Alice");

  storage.sql.exec("DROP TRIGGER fail_alice_update");

  // A refresh back to "Alice" stays a no-op with both stores aligned; then "Alice V2" commits both.
  upstreamName = "Alice";
  const same = await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  assert.equal(same.changed, false);
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice");
  assert.equal(await readStoredDisplayName(), "Alice");

  upstreamName = "Alice V2";
  const updated = await refreshAuthsuSubject(env, { kind: "user", id: ALICE_ID });
  assert.equal(updated.changed, true);
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice V2");
  assert.equal(await readStoredDisplayName(), "Alice V2");
});

test("atomic commit stays aligned across SyncHost pending retry when the follow-up mutation fails", async (t) => {
  const fixture = createProfilesFixture(t, { env: baseAuthsuEnv() });
  const { env, storage } = fixture;

  await initializeProfiles(env, {
    users: [{ principal: ALICE, displayName: "Alice" }],
  });
  const aliceDocId = await userProfileTreeId(ALICE);

  const readStoredDisplayName = async () => {
    const stored = await fixture.profiles.host.store.read(aliceDocId);
    assert.ok(stored);
    const loaded = A.load(concat([stored.snapshot, ...stored.chunks].filter(Boolean)));
    try {
      return readProfileDoc(loaded)?.displayName ?? null;
    } finally {
      A.free(loaded);
    }
  };

  // Fail V2 so SyncHost retains V2 in pending durability without restarting the DO.
  storage.sql.exec(`
    CREATE TRIGGER fail_v2_update
    BEFORE UPDATE ON users_current
    WHEN NEW.display_name = 'Alice V2'
    BEGIN
      SELECT RAISE(ABORT, 'injected v2 failure');
    END
  `);
  await assert.rejects(() =>
    fixture.profiles.upsertProfile({ kind: "user", principal: ALICE }, { displayName: "Alice V2" }),
  );
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice");
  assert.equal(await readStoredDisplayName(), "Alice");

  // Allow pending V2 retry to commit, but fail the new V3 mutation.
  storage.sql.exec("DROP TRIGGER fail_v2_update");
  storage.sql.exec(`
    CREATE TRIGGER fail_v3_update
    BEFORE UPDATE ON users_current
    WHEN NEW.display_name = 'Alice V3'
    BEGIN
      SELECT RAISE(ABORT, 'injected v3 failure');
    END
  `);
  await assert.rejects(() =>
    fixture.profiles.upsertProfile({ kind: "user", principal: ALICE }, { displayName: "Alice V3" }),
  );

  // V2 committed atomically across both stores while V3 rolled back cleanly.
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice V2");
  assert.equal(await readStoredDisplayName(), "Alice V2");

  // Drop the trigger and confirm V3 now commits both stores together.
  storage.sql.exec("DROP TRIGGER fail_v3_update");
  await fixture.profiles.upsertProfile(
    { kind: "user", principal: ALICE },
    { displayName: "Alice V3" },
  );
  assert.equal((await getUserProfile(env, ALICE))?.displayName, "Alice V3");
  assert.equal(await readStoredDisplayName(), "Alice V3");
});

test("Profiles DO validates pictureUrl schemes, credentials, and length at the write boundary", async (t) => {
  const fixture = createProfilesFixture(t, { env: baseAuthsuEnv() });
  const { env } = fixture;

  for (const invalidUrl of [
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "http://evil.example/avatar.png",
    "https://user:pass@cdn.example/avatar.png",
    "file:///etc/passwd",
    `https://cdn.example/${"a".repeat(2048)}`,
    "https://cdn.example/bad\nline",
  ]) {
    await assert.rejects(
      () =>
        initializeProfiles(env, {
          users: [{ principal: ALICE, displayName: "Alice", pictureUrl: invalidUrl }],
        }),
      /Invalid pictureUrl/i,
      `expected initializeProfiles to reject ${invalidUrl.slice(0, 40)}`,
    );
    await assert.rejects(
      () =>
        fixture.profiles.upsertProfile(
          { kind: "user", principal: ALICE },
          { pictureUrl: invalidUrl },
        ),
      /Invalid pictureUrl/i,
      `expected upsertProfile to reject ${invalidUrl.slice(0, 40)}`,
    );
  }

  // Safe https, loopback http, and built-in sprite/monogram tokens are accepted.
  for (const [principal, pictureUrl] of [
    [ALICE, "https://cdn.example/alice.png"],
    [BOB, "http://127.0.0.1:8787/picture/bob.png"],
    ["user:authsu:carol", "sprite:robot"],
    ["user:authsu:dave", "monogram:blue:DL"],
  ]) {
    await initializeProfiles(env, { users: [{ principal, displayName: "Valid", pictureUrl }] });
    assert.equal((await getUserProfile(env, principal))?.pictureUrl, pictureUrl);
  }
});
