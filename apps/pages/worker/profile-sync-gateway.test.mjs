import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { revokeServerSession, SERVER_SESSION_COOKIE } from "@nteract/session";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { newCommentsDoc } from "../model/comments-test-support.mjs";
import {
  agentProfileTreeId,
  orgProfileTreeId,
  readProfileDoc,
  userProfileTreeId,
} from "../model/profile-doc.ts";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { decodeFrame, encodeFrame } from "../sync/wire.ts";
import { authsuClientDocument, authsuSignIn, AUTHSU_CLIENT_PATH } from "./authsu-config.ts";
import { handleAuthsuSignIn } from "./authsu-signin.ts";
import { handleAuthsuSyncQueue } from "./authsu-sync-queue.ts";
import { OIDC_REAUTH_MS } from "./hibernation.ts";
import worker from "./index.ts";
import { resetMembershipCache } from "./organization-memberships.ts";
import { DEFAULT_PROFILE_SHARD, verifyProfileGrant } from "./profile-grants.ts";
import { PROFILES_SENDER_HEADER } from "./profiles-client.ts";
import {
  createProfilesFixture,
  seedOrganizationProfile,
  seedVerifiedAgentProfile,
} from "./profiles-fixture.mjs";
import { world } from "./projects-fixture.mjs";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CAROL_ID = "33333333-3333-4333-8333-333333333333";
const DAVE_ID = "44444444-4444-4444-8444-444444444444";
const AGENT_UUID = "55555555-5555-4555-8555-555555555555";
const OTHER_AGENT_UUID = "66666666-6666-4666-8666-666666666666";
const ORG_ID = "77777777-7777-4777-8777-777777777777";

const ADMIN_API_KEY = "authsu-admin-key-gateway-test-0123456789";
const CLIENT_SECRET = "pages-authsu-client-secret-gateway-0123456789";
const SESSION_SECRET = "gateway-profile-sync-session-secret-0123456789abcdef";

const ALICE = { id: ALICE_ID, name: "Alice Original", email: "alice@example.test", orgId: ORG_ID };
const BOB = { id: BOB_ID, name: "Bob Reader", email: "bob@example.test", orgId: ORG_ID };
const CAROL = { id: CAROL_ID, name: "Carol Outsider", email: "carol@example.test", orgId: ORG_ID };

const principalFor = (account) => `user:authsu:${encodeURIComponent(account.id)}`;
const ALICE_PRINCIPAL = principalFor(ALICE);
const BOB_PRINCIPAL = principalFor(BOB);
const DAVE_PRINCIPAL = `user:authsu:${DAVE_ID}`;
const AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, AGENT_UUID);
const OTHER_AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, OTHER_AGENT_UUID);

const setCookie = (response, name) =>
  response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(";", 1)[0];

/** Small Automerge sync client over a FixtureWebSocket client end. */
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

async function startPagesClientDocument(getEnv) {
  const server = createServer((req, res) => {
    const env = getEnv();
    const config = authsuSignIn(env, new Request(`http://127.0.0.1:${server.address().port}/`));
    if (req.url === AUTHSU_CLIENT_PATH) {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(authsuClientDocument(config)));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function createGatewayEnv(t, { authsuFetcher, now } = {}) {
  const authsu = await startLocalAuthsu({ appClientSecret: CLIENT_SECRET });
  let env;
  const pagesDoc = await startPagesClientDocument(() => env);
  const origin = `http://127.0.0.1:${pagesDoc.address().port}`;
  t.after(async () => {
    await authsu.close();
    await new Promise((resolve) => pagesDoc.close(resolve));
  });

  const baseAuthsu = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: CLIENT_SECRET,
    PAGES_AUTHSU_ADMIN_API_KEY: ADMIN_API_KEY,
  };

  const w = await world(t, { authsu: baseAuthsu });
  const profiles = createProfilesFixture(t, {
    env: { ...w.env },
    ...(authsuFetcher ? { fetcher: authsuFetcher } : {}),
    ...(now ? { now } : {}),
    installWebSocket: true,
  });
  // Point both gateway/world and Profiles DO to the same D1 & Profiles namespace.
  w.env.PROFILES = profiles.namespace;
  profiles.env.DB = w.env.DB;
  env = w.env;

  const signIn = async (account) => {
    authsu.signIn(account);
    resetMembershipCache();
    const start = await handleAuthsuSignIn(
      new Request(new URL("/api/auth/login?return_to=%2Fpages", origin)),
      env,
    );
    assert.equal(start.status, 302);
    const loginCookie = start.headers.getSetCookie()[0].split(";", 1)[0];
    const authRes = await fetch(start.headers.get("location"), { redirect: "manual" });
    assert.equal(authRes.status, 302);
    const done = await handleAuthsuSignIn(
      new Request(authRes.headers.get("location"), { headers: { cookie: loginCookie } }),
      env,
    );
    assert.equal(done.status, 303);
    const cookie = setCookie(done, SERVER_SESSION_COOKIE);
    assert.ok(cookie);
    return cookie;
  };

  const callJson = async (cookie, path, body, { method, headers = {} } = {}) => {
    const response = await worker.fetch(
      new Request(new URL(path, origin), {
        method: method ?? (body !== undefined ? "POST" : "GET"),
        headers: {
          ...(cookie ? { cookie } : {}),
          origin,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
    const data = response.status === 204 ? null : await response.json();
    return { status: response.status, headers: response.headers, data };
  };

  const tool = (cookie, operation, args) =>
    callJson(cookie, "/api/tools", { operation, arguments: args });

  const openSync = async (cookie, query = "", { headers = {}, method = "GET" } = {}) => {
    const path = query ? `/api/profiles/sync?${query}` : "/api/profiles/sync";
    return worker.fetch(
      new Request(new URL(path, origin), {
        method,
        headers: {
          upgrade: "websocket",
          origin,
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
      }),
      env,
    );
  };

  /** Create a Page owned by Alice, shared with Bob, with comments from Alice & Alice's agent. */
  const seedSharedPageWithAuthors = async (aliceCookie) => {
    const created = await tool(aliceCookie, "create_page", {
      title: "Shared Profile Sync Page",
      markdown: "Initial body",
      nonce: w.key(),
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const pageId = created.data.page_id;

    // Share with Bob as viewer.
    const accessPath = `/api/access?page=${pageId}`;
    const currentAccess = await callJson(aliceCookie, accessPath);
    const shared = await callJson(aliceCookie, accessPath, {
      action: "set_role",
      principal: BOB_PRINCIPAL,
      role: "viewer",
      expected_revision: currentAccess.data.access.revision,
      nonce: w.key(),
    });
    assert.equal(shared.status, 200, JSON.stringify(shared.data));

    // Attach in-memory comments doc to the Page host so comments work in the unit world.
    const host = w.page(pageId);
    host.commentsUuid = crypto.randomUUID();
    let comments = newCommentsDoc(host.commentsUuid);
    host.commentsHandle = {
      doc: () => comments,
      async update(fn) {
        comments = fn(comments);
      },
      broadcast() {},
    };
    const doc = host.handle.doc();
    const node_id = nodeAddresses(doc, Object.keys(doc.blocks)[0])[0];

    // Alice adds a browser comment.
    const aliceComment = await tool(aliceCookie, "manage_page_comment", {
      page_id: pageId,
      nonce: w.key(),
      action: "add",
      node_id,
      body: "Comment from Alice",
    });
    assert.equal(aliceComment.status, 200, JSON.stringify(aliceComment.data));

    // Alice's verified Authsu agent adds a comment via MCP.
    const { token: agentToken } = authsu.appToken(ALICE, {
      resource: origin,
      scope: "pages:read pages:write",
      agentId: AGENT_UUID,
    });
    const mcpRes = await worker.fetch(
      new Request(new URL("/mcp", origin), {
        method: "POST",
        headers: {
          authorization: `Bearer ${agentToken}`,
          origin,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "manage_page_comment",
            arguments: {
              page_id: pageId,
              nonce: w.key(),
              action: "add",
              node_id,
              body: "Comment from Alice's agent",
            },
          },
        }),
      }),
      env,
    );
    assert.equal(mcpRes.status, 200);
    const mcpBody = await mcpRes.json();
    assert.equal(mcpBody.result.isError, undefined, JSON.stringify(mcpBody));

    return { pageId, agentToken };
  };

  return {
    authsu,
    env,
    origin,
    profiles,
    world: w,
    signIn,
    callJson,
    tool,
    openSync,
    seedSharedPageWithAuthors,
  };
}

test("POST /api/pages/:id/profile-grants enforces admission, pair isolation, OIDC, expectedPrincipal 409, and opaque doc IDs", async (t) => {
  const gw = await createGatewayEnv(t);
  const aliceCookie = await gw.signIn(ALICE);
  const bobCookie = await gw.signIn(BOB);
  const carolCookie = await gw.signIn(CAROL);
  const { pageId, agentToken } = await gw.seedSharedPageWithAuthors(aliceCookie);

  // Old D1-era /subject-profiles route is removed (404).
  const legacyRes = await gw.callJson(bobCookie, `/api/pages/${pageId}/subject-profiles`, {
    principals: [ALICE_PRINCIPAL],
    actors: [],
  });
  assert.equal(legacyRes.status, 404);

  const grantsPath = `/api/pages/${pageId}/profile-grants`;

  // Unauthenticated (401), non-OIDC bearers (403), CSRF (403), and non-reader Carol (403).
  assert.equal(
    (await gw.callJson(null, grantsPath, { principals: [ALICE_PRINCIPAL], actors: [] })).status,
    401,
  );
  for (const bearer of [agentToken, "pages_non_oidc_oauth_token"]) {
    assert.equal(
      (
        await gw.callJson(
          null,
          grantsPath,
          { principals: [ALICE_PRINCIPAL], actors: [] },
          { headers: { authorization: `Bearer ${bearer}` } },
        )
      ).status,
      403,
    );
  }
  for (const csrfHeaders of [
    { origin: "https://evil.invalid" },
    { origin: "" },
    { "sec-fetch-site": "cross-site" },
  ]) {
    assert.equal(
      (
        await gw.callJson(
          bobCookie,
          grantsPath,
          { principals: [ALICE_PRINCIPAL], actors: [] },
          { headers: csrfHeaders },
        )
      ).status,
      403,
      JSON.stringify(csrfHeaders),
    );
  }
  assert.equal(
    (await gw.callJson(carolCookie, grantsPath, { principals: [ALICE_PRINCIPAL], actors: [] }))
      .status,
    403,
  );

  // expectedPrincipal mismatch fails closed with 409 reader_changed.
  const wrongReader = await gw.callJson(bobCookie, grantsPath, {
    expectedPrincipal: ALICE_PRINCIPAL,
    principals: [ALICE_PRINCIPAL],
    actors: [],
  });
  assert.equal(wrongReader.status, 409);
  assert.equal(wrongReader.data.code, "reader_changed");
  assert.equal(wrongReader.headers.get("cache-control"), "no-store");

  // Bob requests Alice + unreferenced Dave, plus valid (Alice, AGENT_ID), wrong-owner (Bob, AGENT_ID), and unreferenced (Alice, OTHER_AGENT_ID).
  const res = await gw.callJson(bobCookie, grantsPath, {
    expectedPrincipal: BOB_PRINCIPAL,
    principals: [ALICE_PRINCIPAL, DAVE_PRINCIPAL],
    actors: [
      { principal: ALICE_PRINCIPAL, actorId: AGENT_ID },
      { principal: BOB_PRINCIPAL, actorId: AGENT_ID },
      { principal: ALICE_PRINCIPAL, actorId: OTHER_AGENT_ID },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.data.shard, DEFAULT_PROFILE_SHARD);
  assert.equal(res.data.readerPrincipal, BOB_PRINCIPAL);

  const expectedAliceDoc = await userProfileTreeId(ALICE_PRINCIPAL);
  const expectedAgentDoc = await agentProfileTreeId(AGENT_ID);
  assert.deepEqual(res.data.docs, {
    users: { [ALICE_PRINCIPAL]: expectedAliceDoc },
    agents: { [`${ALICE_PRINCIPAL}\0${AGENT_ID}`]: expectedAgentDoc },
  });
  // Derived doc IDs are opaque 32-hex strings with no raw emails or principals.
  for (const docId of [
    ...Object.values(res.data.docs.users),
    ...Object.values(res.data.docs.agents),
  ]) {
    assert.match(docId, /^[0-9a-f]{32}$/);
    assert.equal(docId.includes(ALICE_ID), false);
    assert.equal(docId.includes("alice"), false);
    assert.equal(docId.includes(AGENT_UUID), false);
  }

  assert.deepEqual(res.data.admittedActors, [{ principal: ALICE_PRINCIPAL, actorId: AGENT_ID }]);
  assert.deepEqual(res.data.notAdmitted, {
    principals: [DAVE_PRINCIPAL],
    actors: [
      { principal: ALICE_PRINCIPAL, actorId: OTHER_AGENT_ID },
      { principal: BOB_PRINCIPAL, actorId: AGENT_ID },
    ],
  });

  // Verify HMAC capability token.
  assert.equal(typeof res.data.grant, "string");
  assert.equal(typeof res.data.exp, "number");
  const claims = await verifyProfileGrant(
    gw.env,
    res.data.grant,
    BOB_PRINCIPAL,
    Date.now(),
    DEFAULT_PROFILE_SHARD,
  );
  assert.ok(claims);
  assert.equal(claims.reader, BOB_PRINCIPAL);
  assert.equal(claims.pageId, pageId);
  assert.equal(claims.shard, DEFAULT_PROFILE_SHARD);
  assert.equal(claims.exp, res.data.exp);
  assert.deepEqual(claims.docs, [expectedAliceDoc, expectedAgentDoc].sort());

  // Legacy unqualified Authsu actor ID normalizes to canonical AgentId in admittedActors and docs.agents.
  const legacyActorRes = await gw.callJson(bobCookie, grantsPath, {
    principals: [],
    actors: [{ principal: ALICE_PRINCIPAL, actorId: AGENT_UUID }],
  });
  assert.equal(legacyActorRes.status, 200);
  assert.equal(legacyActorRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(legacyActorRes.data.admittedActors, [
    { principal: ALICE_PRINCIPAL, actorId: AGENT_ID },
  ]);
  assert.deepEqual(legacyActorRes.data.docs, {
    users: {},
    agents: { [`${ALICE_PRINCIPAL}\0${AGENT_ID}`]: expectedAgentDoc },
  });
  assert.deepEqual(legacyActorRes.data.notAdmitted, { principals: [], actors: [] });

  // Pair isolation: requesting only (Bob, AGENT_ID) admits nothing and signs no grant.
  const pairOnly = await gw.callJson(bobCookie, grantsPath, {
    principals: [],
    actors: [{ principal: BOB_PRINCIPAL, actorId: AGENT_ID }],
  });
  assert.equal(pairOnly.status, 200);
  assert.equal(pairOnly.headers.get("cache-control"), "no-store");
  assert.deepEqual(pairOnly.data, {
    shard: DEFAULT_PROFILE_SHARD,
    grant: null,
    exp: null,
    docs: { users: {}, agents: {} },
    readerPrincipal: BOB_PRINCIPAL,
    admittedActors: [],
    notAdmitted: {
      principals: [],
      actors: [{ principal: BOB_PRINCIPAL, actorId: AGENT_ID }],
    },
  });
});

test("live end-to-end profile sync: upgrade, self/org auto-docs, grant flow, Authsu queue rename fanout, and OIDC reauth", async (t) => {
  let aliceUpstreamName = "Alice Renamed Live";
  let nowMs = Date.now();
  let authsuOrigin = "";

  const authsuFetcher = async (url, init) => {
    const href = String(url);
    if (href.endsWith(`/api/user/${ALICE_ID}`)) {
      assert.equal(init.headers.Authorization, `Bearer ${ADMIN_API_KEY}`);
      return Response.json({
        id: ALICE_ID,
        name: aliceUpstreamName,
        picture: `${authsuOrigin}/avatars/alice-v2.png`,
        status: "active",
      });
    }
    return new Response("not found", { status: 404 });
  };

  const gw = await createGatewayEnv(t, { authsuFetcher, now: () => nowMs });
  authsuOrigin = gw.authsu.origin;
  const aliceCookie = await gw.signIn(ALICE);
  const bobCookie = await gw.signIn(BOB);
  const { pageId, agentToken } = await gw.seedSharedPageWithAuthors(aliceCookie);

  // Seed verified agent and organization profiles in Profiles DO.
  await seedVerifiedAgentProfile(gw.env, {
    agentId: AGENT_ID,
    ownerPrincipal: ALICE_PRINCIPAL,
    displayName: "Release Helper",
  });
  await seedOrganizationProfile(gw.env, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_ID,
    displayName: "Acme Engineering",
  });

  // Step 2: Unauthenticated, non-OIDC, missing/cross-origin, non-upgrade, bad sender/shard are refused.
  assert.equal((await gw.openSync(null, "sender=bob_browser_tab_0001")).status, 401);
  for (const bearer of [agentToken, "pages_non_oidc_oauth_token"]) {
    assert.equal(
      (
        await gw.openSync(null, "sender=bob_browser_tab_0001", {
          headers: { authorization: `Bearer ${bearer}` },
        })
      ).status,
      403,
    );
  }
  for (const csrfHeaders of [
    { origin: "https://evil.invalid" },
    { origin: "" },
    { "sec-fetch-site": "cross-site" },
    { origin: "https://evil.invalid", upgrade: "" },
  ]) {
    assert.equal(
      (
        await gw.openSync(bobCookie, "sender=bob_browser_tab_0001", {
          headers: csrfHeaders,
        })
      ).status,
      403,
      JSON.stringify(csrfHeaders),
    );
  }
  assert.equal(
    (
      await gw.openSync(bobCookie, "sender=bob_browser_tab_0001", {
        headers: { upgrade: "" },
      })
    ).status,
    426,
  );
  for (const badQuery of [
    "sender=",
    "sender=short",
    "sender=bad!chars!1234567890",
    "sender=bob_tab_%00_12345678",
    "sender=bob%20browser%20tab%2001",
    `sender=${"a".repeat(65)}`,
    "sender=bob_browser_tab_0001&shard=other",
    "sender=bob_browser_tab_0001&shard=",
  ]) {
    assert.equal((await gw.openSync(bobCookie, badQuery)).status, 400, badQuery);
  }

  // Profiles DO 5xx on sync upgrade is normalized to retryable 503 profiles_unavailable.
  const failingProfiles = {
    getByName: () => ({
      fetch: async () => new Response("internal stack trace", { status: 500 }),
    }),
  };
  const savedProfiles = gw.env.PROFILES;
  gw.env.PROFILES = failingProfiles;
  const sync500 = await gw.openSync(bobCookie, "sender=bob_browser_tab_0001");
  assert.equal(sync500.status, 503);
  assert.equal(sync500.headers.get("cache-control"), "no-store");
  assert.deepEqual(await sync500.json(), {
    error: "Profile service is temporarily unavailable",
    code: "profiles_unavailable",
    retryable: true,
  });

  // Unbound PROFILES returns 503 profiles_unavailable on both /api/profiles/sync and /api/profiles/grants.
  gw.env.PROFILES = undefined;
  const syncUnbound = await gw.openSync(bobCookie, "sender=bob_browser_tab_0001");
  assert.equal(syncUnbound.status, 503);
  assert.equal((await syncUnbound.json()).code, "profiles_unavailable");
  const grantsUnbound = await gw.callJson(bobCookie, "/api/profiles/grants", {
    senderId: "bob_browser_tab_0001",
    grant: "ppg1.k.p.s",
  });
  assert.equal(grantsUnbound.status, 503);
  assert.equal(grantsUnbound.headers.get("cache-control"), "no-store");
  assert.equal(grantsUnbound.data.code, "profiles_unavailable");
  gw.env.PROFILES = savedProfiles;

  // Omitting ?sender generates a valid UUID fallback senderId.
  const fallbackUpgrade = await gw.openSync(bobCookie);
  assert.equal(fallbackUpgrade.status, 101);
  assert.match(
    fallbackUpgrade.headers.get(PROFILES_SENDER_HEADER),
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  fallbackUpgrade.webSocket.close(1000, "done");
  await gw.profiles.flush();

  // Step 1: Bob opens GET /api/profiles/sync?sender=<id> and automatically syncs self & org docs.
  const bobSender = "bob_browser_tab_0001";
  const upgrade = await gw.openSync(bobCookie, `sender=${bobSender}`);
  assert.equal(upgrade.status, 101);
  assert.equal(upgrade.headers.get(PROFILES_SENDER_HEADER), bobSender);
  const bobClient = new TestProfileClient(upgrade.webSocket, gw.profiles.flush);

  const bobDocId = await userProfileTreeId(BOB_PRINCIPAL);
  const orgDocId = await orgProfileTreeId(IDENTITY_PROVIDER.AUTHSU, ORG_ID);
  const aliceDocId = await userProfileTreeId(ALICE_PRINCIPAL);
  const agentDocId = await agentProfileTreeId(AGENT_ID);

  const selfReply = await bobClient.syncDoc(bobDocId);
  assert.equal(selfReply.has, true);
  assert.equal(bobClient.profileOf(bobDocId)?.displayName, "Bob Reader");

  const orgReply = await bobClient.syncDoc(orgDocId);
  assert.equal(orgReply.has, true);
  assert.equal(bobClient.profileOf(orgDocId)?.displayName, "Acme Engineering");

  // Step 3: Attempting to sync ungranted peer docs (Alice & her agent) is refused (has: false).
  const ungrantedAlice = await bobClient.syncDoc(aliceDocId);
  assert.equal(ungrantedAlice.has, false);
  assert.deepEqual(ungrantedAlice.heads, []);
  const ungrantedAgent = await bobClient.syncDoc(agentDocId);
  assert.equal(ungrantedAgent.has, false);
  assert.deepEqual(ungrantedAgent.heads, []);

  // Step 4: Bob calls POST /api/pages/:id/profile-grants -> POST /api/profiles/grants -> syncs Alice & agent!
  const grantRes = await gw.callJson(bobCookie, `/api/pages/${pageId}/profile-grants`, {
    expectedPrincipal: BOB_PRINCIPAL,
    principals: [ALICE_PRINCIPAL],
    actors: [{ principal: ALICE_PRINCIPAL, actorId: AGENT_ID }],
  });
  assert.equal(grantRes.status, 200);
  assert.equal(grantRes.data.docs.users[ALICE_PRINCIPAL], aliceDocId);
  assert.equal(grantRes.data.docs.agents[`${ALICE_PRINCIPAL}\0${AGENT_ID}`], agentDocId);

  const attachRes = await gw.callJson(bobCookie, "/api/profiles/grants", {
    senderId: bobSender,
    shard: grantRes.data.shard,
    grant: grantRes.data.grant,
  });
  assert.equal(attachRes.status, 200);
  assert.equal(attachRes.headers.get("cache-control"), "no-store");
  assert.equal(attachRes.data.ok, true);
  assert.deepEqual(attachRes.data.granted.sort(), [aliceDocId, agentDocId].sort());
  assert.equal(attachRes.data.exp, grantRes.data.exp);

  const aliceSynced = await bobClient.syncDoc(aliceDocId);
  assert.equal(aliceSynced.has, true);
  assert.equal(bobClient.profileOf(aliceDocId)?.displayName, "Alice Original");

  const agentSynced = await bobClient.syncDoc(agentDocId);
  assert.equal(agentSynced.has, true);
  assert.equal(bobClient.profileOf(agentDocId)?.displayName, "Release Helper");

  // Step 5: Authsu queue delivers a signed profile rename hint -> Profiles DO commits Automerge delta -> live WS fanout!
  const acked = [];
  const retried = [];
  await handleAuthsuSyncQueue(
    {
      messages: [
        {
          body: gw.authsu.sign({ typ: "authsu.change.v1", v: 1, kind: "user", id: ALICE_ID }),
          ack: () => acked.push(ALICE_ID),
          retry: () => retried.push(ALICE_ID),
        },
      ],
    },
    gw.env,
  );

  assert.deepEqual(acked, [ALICE_ID]);
  assert.deepEqual(retried, []);

  // Drain Bob's WebSocket -> receives Alice's live renamed displayName & pictureUrl without polling!
  await bobClient.drain();
  assert.deepEqual(bobClient.profileOf(aliceDocId), {
    displayName: "Alice Renamed Live",
    pictureUrl: `${gw.authsu.origin}/avatars/alice-v2.png`,
    removed: false,
  });

  // Step 6: Verify sessionCheck was forwarded on upgrade: revoking Bob's OIDC session closes the socket on alarm!
  await revokeServerSession(
    gw.env,
    new Request(new URL("/api/profiles/sync", gw.origin), { headers: { cookie: bobCookie } }),
  );
  nowMs += OIDC_REAUTH_MS + 1;
  await gw.profiles.profiles.alarm();
  await gw.profiles.flush();
  assert.equal(upgrade.webSocket.readyState, 3);
  assert.equal(upgrade.webSocket.closed?.code, 4401);
});

test("POST /api/profiles/grants blocks cross-user senderId attachment, cross-user grant tokens, and invalid inputs", async (t) => {
  const gw = await createGatewayEnv(t);
  const aliceCookie = await gw.signIn(ALICE);
  const bobCookie = await gw.signIn(BOB);
  const { pageId, agentToken } = await gw.seedSharedPageWithAuthors(aliceCookie);

  const aliceSender = "alice_browser_tab_01";
  const bobSender = "bob_browser_tab_0002";
  const aliceUpgrade = await gw.openSync(aliceCookie, `sender=${aliceSender}`);
  const bobUpgrade = await gw.openSync(bobCookie, `sender=${bobSender}`);
  assert.equal(aliceUpgrade.status, 101);
  assert.equal(bobUpgrade.status, 101);
  const bobClient = new TestProfileClient(bobUpgrade.webSocket, gw.profiles.flush);

  // Alice and Bob each request valid grants for Alice's doc on the shared page.
  const aliceGrantRes = await gw.callJson(aliceCookie, `/api/pages/${pageId}/profile-grants`, {
    principals: [ALICE_PRINCIPAL],
    actors: [],
  });
  const bobGrantRes = await gw.callJson(bobCookie, `/api/pages/${pageId}/profile-grants`, {
    principals: [ALICE_PRINCIPAL],
    actors: [],
  });
  assert.equal(aliceGrantRes.status, 200);
  assert.equal(bobGrantRes.status, 200);

  // 1. Bob tries to attach his valid grant to Alice's senderId -> 404 socket_not_found.
  const crossSender = await gw.callJson(bobCookie, "/api/profiles/grants", {
    senderId: aliceSender,
    grant: bobGrantRes.data.grant,
  });
  assert.equal(crossSender.status, 404);
  assert.equal(crossSender.data.code, "socket_not_found");
  assert.equal(crossSender.headers.get("cache-control"), "no-store");

  // 2. Bob tries to present Alice's grant token on Bob's own senderId -> 403 invalid_profile_grant.
  const stolenToken = await gw.callJson(bobCookie, "/api/profiles/grants", {
    senderId: bobSender,
    grants: [aliceGrantRes.data.grant],
  });
  assert.equal(stolenToken.status, 403);
  assert.equal(stolenToken.data.code, "invalid_profile_grant");
  assert.equal(stolenToken.headers.get("cache-control"), "no-store");

  // Bob still cannot sync Alice's doc over his WebSocket.
  const aliceDocId = await userProfileTreeId(ALICE_PRINCIPAL);
  const refused = await bobClient.syncDoc(aliceDocId);
  assert.equal(refused.has, false);

  // 3. Auth, CSRF, and input validation checks on POST /api/profiles/grants.
  assert.equal(
    (await gw.callJson(null, "/api/profiles/grants", { senderId: bobSender, grant: "x" })).status,
    401,
  );
  for (const bearer of [agentToken, "pages_non_oidc_oauth_token"]) {
    assert.equal(
      (
        await gw.callJson(
          null,
          "/api/profiles/grants",
          { senderId: bobSender, grant: "x" },
          { headers: { authorization: `Bearer ${bearer}` } },
        )
      ).status,
      403,
    );
  }
  for (const csrfHeaders of [
    { origin: "https://evil.invalid" },
    { origin: "" },
    { "sec-fetch-site": "cross-site" },
  ]) {
    assert.equal(
      (
        await gw.callJson(
          bobCookie,
          "/api/profiles/grants",
          { senderId: bobSender, grant: "x" },
          { headers: csrfHeaders },
        )
      ).status,
      403,
      JSON.stringify(csrfHeaders),
    );
  }
  for (const badBody of [
    {},
    { senderId: "short", grant: bobGrantRes.data.grant },
    { senderId: "bob_tab_\x00_12345678", grant: bobGrantRes.data.grant },
    { senderId: "bob browser tab 001", grant: bobGrantRes.data.grant },
    { senderId: "a".repeat(65), grant: bobGrantRes.data.grant },
    { senderId: bobSender },
    { senderId: bobSender, grants: [] },
    { senderId: bobSender, grants: Array(33).fill(bobGrantRes.data.grant) },
    { senderId: bobSender, grant: "" },
    { senderId: bobSender, grant: bobGrantRes.data.grant, shard: "other" },
    { senderId: bobSender, grant: bobGrantRes.data.grant, shard: null },
  ]) {
    const invalid = await gw.callJson(bobCookie, "/api/profiles/grants", badBody);
    assert.equal(invalid.status, 400, JSON.stringify(badBody));
  }

  // 4. Signed-out OIDC session is refused immediately on POST /api/profiles/grants.
  const logoutRes = await gw.callJson(bobCookie, "/api/auth/logout", undefined, { method: "POST" });
  assert.equal(logoutRes.status, 200);
  const revokedRes = await gw.callJson(bobCookie, "/api/profiles/grants", {
    senderId: bobSender,
    grant: bobGrantRes.data.grant,
  });
  assert.equal(revokedRes.status, 401);
});
