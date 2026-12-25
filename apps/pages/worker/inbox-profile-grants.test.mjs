import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { SERVER_SESSION_COOKIE } from "@nteract/session";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { actorPairKey, formatAgentId } from "../model/agent-id.ts";
import {
  agentProfileKey,
  parseProfileServerMessage,
  userProfileKey,
} from "../model/profile-subject.ts";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { agentPictureKey } from "../shared/agent-avatars.ts";
import { readyAgentProfiles } from "./agent-profiles-store.ts";
import { authsuClientDocument, authsuSignIn, AUTHSU_CLIENT_PATH } from "./authsu-config.ts";
import { handleAuthsuSignIn } from "./authsu-signin.ts";
import { SqlStorage } from "./catalog-fixture.mjs";
import worker from "./index.ts";
import { resetMembershipCache } from "./organization-memberships.ts";
import { SUBJECT_PROFILE_LIMIT } from "./profile-display.ts";
import { DEFAULT_PROFILE_SHARD, verifyProfileGrant } from "./profile-grants.ts";
import { INBOX_PROFILE_GRANT_SCOPE, INBOX_PROFILE_GRANTS_PATH } from "./profile-routes.ts";
import { upsertProfiles } from "./profiles-client.ts";
import {
  createProfilesFixture,
  seedUserProfile,
  seedVerifiedAgentProfile,
} from "./profiles-fixture.mjs";
import { world } from "./projects-fixture.mjs";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CAROL_ID = "33333333-3333-4333-8333-333333333333";
const DAVE_ID = "44444444-4444-4444-8444-444444444444";
const ALICE_AGENT_UUID = "55555555-5555-4555-8555-555555555555";
const BOB_AGENT_UUID = "66666666-6666-4666-8666-666666666666";
const MISSING_AGENT_UUID = "77777777-7777-4777-8777-777777777777";
const ORG_ID = "88888888-8888-4888-8888-888888888888";

const ADMIN_API_KEY = "authsu-admin-key-inbox-grants-0123456789";
const CLIENT_SECRET = "pages-authsu-client-secret-inbox-grants-0123456789";
const SESSION_SECRET = "inbox-profile-grants-session-secret-0123456789abcdef";

const ALICE = { id: ALICE_ID, name: "Alice Owner", email: "alice@example.test", orgId: ORG_ID };
const BOB = { id: BOB_ID, name: "Bob Reader", email: "bob@example.test", orgId: ORG_ID };
const CAROL = { id: CAROL_ID, name: "Carol Writer", email: "carol@example.test", orgId: ORG_ID };
const DAVE = { id: DAVE_ID, name: "Dave Outsider", email: "dave@example.test", orgId: ORG_ID };

const principalFor = (account) => `user:authsu:${encodeURIComponent(account.id)}`;
const ALICE_PRINCIPAL = principalFor(ALICE);
const BOB_PRINCIPAL = principalFor(BOB);
const CAROL_PRINCIPAL = principalFor(CAROL);
const DAVE_PRINCIPAL = principalFor(DAVE);
const ALICE_AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, ALICE_AGENT_UUID);
const BOB_AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, BOB_AGENT_UUID);
const MISSING_AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, MISSING_AGENT_UUID);

const setCookie = (response, name) =>
  response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(";", 1)[0];

function collectJsonFrames(ws) {
  const frames = [];
  ws.addEventListener("message", (event) => {
    const parsed = parseProfileServerMessage(String(event.data));
    if (parsed) frames.push(parsed);
  });
  return frames;
}

async function startPagesClientDocument(getEnv) {
  const server = createServer((req, res) => {
    const env = getEnv();
    const request = new Request(`http://127.0.0.1:${server.address().port}${req.url}`);
    const config = authsuSignIn(env, request);
    if (!config || req.url !== AUTHSU_CLIENT_PATH) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(authsuClientDocument(config)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

async function createInboxGrantFixture(t) {
  resetMembershipCache();
  let envRef;
  const authsu = await startLocalAuthsu({ appClientSecret: CLIENT_SECRET });
  t.after(() => authsu.close());

  const pagesDoc = await startPagesClientDocument(() => envRef);
  t.after(() => pagesDoc.close());

  const baseAuthsu = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: pagesDoc.origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: CLIENT_SECRET,
    PAGES_AUTHSU_ADMIN_API_KEY: ADMIN_API_KEY,
  };

  const w = await world(t, { authsu: baseAuthsu, storage: () => new SqlStorage(t) });
  delete w.env.PAGES_COMMENT_INBOX;
  const profiles = createProfilesFixture(t, {
    env: { ...w.env },
  });

  w.env.PROFILES = profiles.namespace;
  profiles.env.DB = w.env.DB;
  envRef = w.env;

  const signIn = async (account) => {
    authsu.signIn(account);
    resetMembershipCache();
    const login = await handleAuthsuSignIn(
      new Request(`${pagesDoc.origin}/api/auth/login?return_to=%2Finbox`),
      w.env,
    );
    assert.equal(login.status, 302);
    const cookie = login.headers.getSetCookie()[0].split(";", 1)[0];
    const authorize = await fetch(login.headers.get("location"), { redirect: "manual" });
    assert.equal(authorize.status, 302);
    const callback = await handleAuthsuSignIn(
      new Request(authorize.headers.get("location"), {
        headers: { cookie },
      }),
      w.env,
    );
    assert.equal(callback.status, 303);
    const sessionCookie = setCookie(callback, SERVER_SESSION_COOKIE);
    assert.ok(sessionCookie);
    return sessionCookie;
  };

  const pushInbox = async (
    principal,
    { source, pageId, title = "Page", threads, revision = 1 },
  ) => {
    const res = await w.env.CATALOGS.getByName(principal).fetch(
      new Request("https://pages.internal/internal/comment-inbox-push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source,
          push: {
            page_id: pageId,
            title,
            acl_revision: 1,
            lifecycle_revision: 1,
            revision,
            truncated: false,
            threads,
          },
        }),
      }),
    );
    assert.equal(res.status, 200, await res.text());
  };

  const toolCall = async (cookie, operation, args) => {
    const res = await worker.fetch(
      new Request(`${pagesDoc.origin}/api/tools`, {
        method: "POST",
        headers: {
          cookie,
          origin: pagesDoc.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation, arguments: args }),
      }),
      w.env,
    );
    return { status: res.status, body: await res.json() };
  };

  const sharePage = async (ownerCookie, pageId, targetPrincipal, role, nonce) => {
    const accessRead = await worker.fetch(
      new Request(`${pagesDoc.origin}/api/access?page=${pageId}`, {
        headers: { cookie: ownerCookie, origin: pagesDoc.origin },
      }),
      w.env,
    );
    assert.equal(accessRead.status, 200);
    const accessBody = await accessRead.json();
    const res = await worker.fetch(
      new Request(`${pagesDoc.origin}/api/access?page=${pageId}`, {
        method: "POST",
        headers: {
          cookie: ownerCookie,
          origin: pagesDoc.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "set_role",
          principal: targetPrincipal,
          role,
          expected_revision: accessBody.access.revision,
          nonce,
        }),
      }),
      w.env,
    );
    assert.equal(res.status, 200, await res.text());
  };

  const postInboxGrants = async (cookie, body, env = w.env) => {
    const res = await worker.fetch(
      new Request(`${pagesDoc.origin}${INBOX_PROFILE_GRANTS_PATH}`, {
        method: "POST",
        headers: {
          ...(cookie ? { cookie } : {}),
          origin: pagesDoc.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      env,
    );
    return { status: res.status, body: await res.json() };
  };

  return {
    env: w.env,
    origin: pagesDoc.origin,
    authsu,
    profiles,
    w,
    signIn,
    pushInbox,
    toolCall,
    sharePage,
    postInboxGrants,
  };
}

const threadRow = (threadId, actors, lastAuthor = actors.at(-1)) => ({
  thread_id: threadId,
  status: "open",
  quote: "",
  opening: "Opening note",
  message_count: actors.length,
  participating: true,
  actors,
  last: {
    message_id: `${threadId}-last`,
    created_at: "2026-12-24T12:00:00.000Z",
    author: lastAuthor,
    preview: "Latest reply",
  },
});

test("POST /api/inbox/profile-grants enforces OIDC auth, method, validation, shard, and batch caps", async (t) => {
  const fx = await createInboxGrantFixture(t);
  const bobCookie = await fx.signIn(BOB);

  // Unauthenticated request -> 401.
  const noAuth = await fx.postInboxGrants(null, { users: [ALICE_PRINCIPAL] });
  assert.equal(noAuth.status, 401);

  // Non-OIDC OAuth bearer token -> 403.
  const { token: bearerToken } = fx.authsu.appToken(BOB, { resource: fx.origin });
  const apiKeyRes = await worker.fetch(
    new Request(`${fx.origin}${INBOX_PROFILE_GRANTS_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearerToken}`,
        origin: fx.origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ users: [ALICE_PRINCIPAL] }),
    }),
    fx.env,
  );
  assert.equal(apiKeyRes.status, 403);

  // Wrong HTTP method -> 405.
  const getRes = await worker.fetch(
    new Request(`${fx.origin}${INBOX_PROFILE_GRANTS_PATH}`, {
      method: "GET",
      headers: { cookie: bobCookie, origin: fx.origin },
    }),
    fx.env,
  );
  assert.equal(getRes.status, 405);

  // expectedPrincipal mismatch -> 409 reader_changed.
  const wrongReader = await fx.postInboxGrants(bobCookie, {
    expectedPrincipal: ALICE_PRINCIPAL,
    principals: [ALICE_PRINCIPAL],
    actors: [],
  });
  assert.equal(wrongReader.status, 409);
  assert.equal(wrongReader.body.code, "reader_changed");

  // Invalid shard -> 400 invalid_arguments.
  const badShard = await fx.postInboxGrants(bobCookie, {
    users: [ALICE_PRINCIPAL],
    shard: "shard-2",
  });
  assert.equal(badShard.status, 400);
  assert.equal(badShard.body.code, "invalid_arguments");

  // Providing both principals and users -> 400 invalid_arguments.
  const bothAliases = await fx.postInboxGrants(bobCookie, {
    principals: [ALICE_PRINCIPAL],
    users: [ALICE_PRINCIPAL],
  });
  assert.equal(bothAliases.status, 400);
  assert.equal(bothAliases.body.code, "invalid_arguments");

  // Exceeding SUBJECT_PROFILE_LIMIT -> 400 invalid_arguments.
  const tooManyUsers = Array.from(
    { length: SUBJECT_PROFILE_LIMIT + 1 },
    (_, i) => `user:authsu:user-${i}`,
  );
  const capped = await fx.postInboxGrants(bobCookie, { users: tooManyUsers });
  assert.equal(capped.status, 400);
  assert.equal(capped.body.code, "invalid_arguments");

  const tooManyActors = Array.from({ length: SUBJECT_PROFILE_LIMIT + 1 }, (_, i) => ({
    principal: ALICE_PRINCIPAL,
    actorId: `actor-${i}`,
  }));
  const cappedActors = await fx.postInboxGrants(bobCookie, { actors: tooManyActors });
  assert.equal(cappedActors.status, 400);
  assert.equal(cappedActors.body.code, "invalid_arguments");
});

test("POST /api/inbox/profile-grants admits owned and confirmed shared inbox subjects, refuses lost access and unverified/mismatched agents, and syncs live over WS", async (t) => {
  const fx = await createInboxGrantFixture(t);
  const aliceCookie = await fx.signIn(ALICE);
  const bobCookie = await fx.signIn(BOB);
  await fx.signIn(CAROL);
  await fx.signIn(DAVE);

  await seedUserProfile(fx.profiles, {
    principal: ALICE_PRINCIPAL,
    displayName: "Alice Live",
    pictureUrl: "https://example.test/alice.png",
  });
  await seedUserProfile(fx.profiles, {
    principal: CAROL_PRINCIPAL,
    displayName: "Carol Live",
  });
  await seedUserProfile(fx.profiles, {
    principal: DAVE_PRINCIPAL,
    displayName: "Dave Secret",
  });
  await seedVerifiedAgentProfile(fx.profiles, {
    agentId: ALICE_AGENT_ID,
    ownerPrincipal: ALICE_PRINCIPAL,
    displayName: "Alice Bot",
    pictureUrl: "sprite:fox",
  });
  await seedVerifiedAgentProfile(fx.profiles, {
    agentId: BOB_AGENT_ID,
    ownerPrincipal: BOB_PRINCIPAL,
    displayName: "Bob Bot",
  });

  // Seed an unverified custom D1 avatar for Carol's Claude agent.
  await readyAgentProfiles(fx.env.DB);
  const avatarId = "av_1234567890123456789012";
  await fx.env.DB.prepare(
    `INSERT INTO pages_agent_profiles (principal, slug, display_name, avatar_id, avatar_mime, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(CAROL_PRINCIPAL, "claude", "Claude", avatarId, "image/png", Date.now())
    .run();

  // Create Page 1 (owned by Bob) and Page 2 (owned by Alice, shared with Bob)
  // and Page 3 (owned by Alice, shared with Bob then revoked).
  const bobOwned = await fx.toolCall(bobCookie, "create_page", {
    title: "Bob Owned",
    nonce: "inbox-grant-p1",
    markdown: "Owned page",
  });
  assert.equal(bobOwned.status, 200);
  const ownedPageId = bobOwned.body.page_id ?? bobOwned.body.result?.page_id;

  const sharedActive = await fx.toolCall(aliceCookie, "create_page", {
    title: "Alice Shared Active",
    nonce: "inbox-grant-p2",
    markdown: "Shared active page",
  });
  assert.equal(sharedActive.status, 200);
  const sharedPageId = sharedActive.body.page_id ?? sharedActive.body.result?.page_id;
  await fx.sharePage(aliceCookie, sharedPageId, BOB_PRINCIPAL, "commenter", "share-p2");

  const sharedRevoked = await fx.toolCall(aliceCookie, "create_page", {
    title: "Alice Shared Revoked",
    nonce: "inbox-grant-p3",
    markdown: "Shared revoked page",
  });
  assert.equal(sharedRevoked.status, 200);
  const revokedPageId = sharedRevoked.body.page_id ?? sharedRevoked.body.result?.page_id;
  await fx.sharePage(aliceCookie, revokedPageId, BOB_PRINCIPAL, "viewer", "share-p3-grant");

  // Push inbox rows into Bob's Catalog:
  // - ownedPageId: Carol (with unverified Claude agent) + forged actor claiming Alice owns Bob's agent + missing actor
  await fx.pushInbox(BOB_PRINCIPAL, {
    source: "owned",
    pageId: ownedPageId,
    title: "Bob Owned",
    threads: [
      threadRow("t-owned", [
        {
          principal: CAROL_PRINCIPAL,
          displayName: "Carol",
          driver: "Claude",
          agent: { name: "Claude" },
        },
        {
          principal: ALICE_PRINCIPAL,
          displayName: "Alice",
          driver: "Agent",
          actor: { id: BOB_AGENT_ID },
        },
        {
          principal: ALICE_PRINCIPAL,
          displayName: "Alice",
          driver: "Agent",
          actor: { id: MISSING_AGENT_ID },
        },
      ]),
    ],
  });

  // - sharedPageId: Alice + Alice's verified agent
  await fx.pushInbox(BOB_PRINCIPAL, {
    source: "shared",
    pageId: sharedPageId,
    title: "Alice Shared Active",
    threads: [
      threadRow("t-shared", [
        {
          principal: ALICE_PRINCIPAL,
          displayName: "Alice",
          driver: "Agent",
          actor: { id: ALICE_AGENT_ID },
        },
      ]),
    ],
  });

  // - revokedPageId: Dave (before revoking Bob's access)
  await fx.pushInbox(BOB_PRINCIPAL, {
    source: "shared",
    pageId: revokedPageId,
    title: "Alice Shared Revoked",
    threads: [
      threadRow("t-revoked", [
        {
          principal: DAVE_PRINCIPAL,
          displayName: "Dave",
          driver: "Browser",
        },
      ]),
    ],
  });

  // Revoke Bob's access to revokedPageId (leave stale shared row in inbox to simulate lapsed access).
  await fx.sharePage(aliceCookie, revokedPageId, BOB_PRINCIPAL, "none", "share-p3-revoke");

  // Request inbox grants as Bob using `{ users, actors, agents, shard }`.
  const grantRes = await fx.postInboxGrants(bobCookie, {
    expectedPrincipal: BOB_PRINCIPAL,
    users: [ALICE_PRINCIPAL, CAROL_PRINCIPAL, DAVE_PRINCIPAL],
    actors: [
      { principal: ALICE_PRINCIPAL, actorId: ALICE_AGENT_ID },
      { principal: ALICE_PRINCIPAL, actorId: BOB_AGENT_ID }, // owner mismatch!
      { principal: ALICE_PRINCIPAL, actorId: MISSING_AGENT_ID }, // missing in Profiles DO!
    ],
    agents: [{ principal: CAROL_PRINCIPAL, agent: "claude" }],
    shard: DEFAULT_PROFILE_SHARD,
  });

  assert.equal(grantRes.status, 200, JSON.stringify(grantRes.body));
  assert.equal(grantRes.body.shard, DEFAULT_PROFILE_SHARD);
  assert.equal(grantRes.body.readerPrincipal, BOB_PRINCIPAL);
  assert.ok(grantRes.body.grant?.startsWith("ppg1."));

  // Admitted users: Alice (confirmed shared) & Carol (owned). Dave (revoked shared) MUST NOT be admitted.
  const aliceKey = await userProfileKey(ALICE_PRINCIPAL);
  const carolKey = await userProfileKey(CAROL_PRINCIPAL);
  const aliceAgentKey = await agentProfileKey(ALICE_AGENT_ID);
  assert.deepEqual(grantRes.body.keys.users, {
    [ALICE_PRINCIPAL]: aliceKey,
    [CAROL_PRINCIPAL]: carolKey,
  });
  assert.deepEqual(grantRes.body.notAdmitted.principals, [DAVE_PRINCIPAL]);

  // Admitted actors: ONLY Alice's verified agent. Mismatched and missing agents MUST be refused!
  assert.deepEqual(grantRes.body.admittedActors, [
    { principal: ALICE_PRINCIPAL, actorId: ALICE_AGENT_ID },
  ]);
  assert.deepEqual(grantRes.body.keys.agentPairs, {
    [actorPairKey(ALICE_PRINCIPAL, ALICE_AGENT_ID)]: aliceAgentKey,
  });
  assert.deepEqual(grantRes.body.notAdmitted.actors, [
    { principal: ALICE_PRINCIPAL, actorId: BOB_AGENT_ID },
    { principal: ALICE_PRINCIPAL, actorId: MISSING_AGENT_ID },
  ]);

  // Admitted unverified registered agent avatar from D1.
  assert.deepEqual(grantRes.body.admittedAgents, [{ principal: CAROL_PRINCIPAL, agent: "claude" }]);
  assert.equal(
    grantRes.body.agentAvatars[agentPictureKey(CAROL_PRINCIPAL, "claude")],
    `/api/agent-avatars/${avatarId}`,
  );

  // Verify the signed ppg1 grant claims.
  const claims = await verifyProfileGrant(fx.env, grantRes.body.grant, BOB_PRINCIPAL);
  assert.ok(claims);
  assert.equal(claims.pageId, INBOX_PROFILE_GRANT_SCOPE);
  assert.deepEqual(claims.docs, [aliceKey, carolKey, aliceAgentKey].sort());

  // Use the minted inbox grant on the live /api/profiles/sync WebSocket and verify real-time push.
  const wsRes = await worker.fetch(
    new Request(`${fx.origin}/api/profiles/sync`, {
      headers: {
        cookie: bobCookie,
        origin: fx.origin,
        upgrade: "websocket",
      },
    }),
    fx.env,
  );
  assert.equal(wsRes.status, 101);
  const ws = wsRes.webSocket;
  assert.ok(ws);
  const frames = collectJsonFrames(ws);

  ws.send(
    JSON.stringify({
      type: "subscribe",
      auto: true,
      grants: [grantRes.body.grant],
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 25));

  const snapshot = frames.find((frame) => frame.type === "snapshot");
  assert.ok(snapshot, `expected snapshot frame, got ${JSON.stringify(frames)}`);
  const snapByKey = new Map(snapshot.profiles.map((p) => [p.key, p]));
  assert.equal(snapByKey.get(aliceKey)?.displayName, "Alice Live");
  assert.equal(snapByKey.get(carolKey)?.displayName, "Carol Live");
  assert.equal(snapByKey.get(aliceAgentKey)?.displayName, "Alice Bot");

  // Push a live profile update for Alice and confirm Bob receives it immediately.
  await upsertProfiles(fx.env, {
    users: [{ principal: ALICE_PRINCIPAL, displayName: "Alice Renamed Live" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 25));

  const update = frames.find(
    (frame) =>
      frame.type === "update" &&
      frame.profiles.some((p) => p.key === aliceKey && p.displayName === "Alice Renamed Live"),
  );
  assert.ok(update, `expected live update frame, got ${JSON.stringify(frames)}`);
  ws.close(1000, "done");
});

test("POST /api/inbox/profile-grants returns 503 profile_unavailable on DO outage and 404 when inbox is disabled", async (t) => {
  const fx = await createInboxGrantFixture(t);
  const bobCookie = await fx.signIn(BOB);

  // Unbound PROFILES -> 503 profile_unavailable.
  const noProfiles = await fx.postInboxGrants(
    bobCookie,
    { users: [ALICE_PRINCIPAL] },
    { ...fx.env, PROFILES: undefined },
  );
  assert.equal(noProfiles.status, 503);
  assert.equal(noProfiles.body.code, "profile_unavailable");

  // Catalog DO throwing -> 503 profile_unavailable.
  const brokenCatalogs = {
    getByName: () => ({
      fetch: async () => {
        throw new Error("catalog down");
      },
    }),
  };
  const catalogDown = await fx.postInboxGrants(
    bobCookie,
    { users: [ALICE_PRINCIPAL] },
    { ...fx.env, CATALOGS: brokenCatalogs },
  );
  assert.equal(catalogDown.status, 503);
  assert.equal(catalogDown.body.code, "profile_unavailable");

  // Profiles DO throwing during agent ownership verification -> 503 profile_unavailable.
  const ownedPage = await fx.toolCall(bobCookie, "create_page", {
    title: "Outage Page",
    nonce: "inbox-outage-p1",
    markdown: "Hi",
  });
  const ownedPageId = ownedPage.body.page_id ?? ownedPage.body.result?.page_id;
  await fx.pushInbox(BOB_PRINCIPAL, {
    source: "owned",
    pageId: ownedPageId,
    threads: [
      threadRow("t-outage", [
        {
          principal: ALICE_PRINCIPAL,
          displayName: "Alice",
          driver: "Agent",
          actor: { id: ALICE_AGENT_ID },
        },
      ]),
    ],
  });
  const brokenProfiles = {
    getByName: () => ({
      fetch: async () => new Response("boom", { status: 503 }),
    }),
  };
  const profilesDown = await fx.postInboxGrants(
    bobCookie,
    {
      users: [],
      actors: [{ principal: ALICE_PRINCIPAL, actorId: ALICE_AGENT_ID }],
    },
    { ...fx.env, PROFILES: brokenProfiles },
  );
  assert.equal(profilesDown.status, 503);
  assert.equal(profilesDown.body.code, "profile_unavailable");

  // A shared Page's host not answering -> 503, never a 200 with `notAdmitted`.
  const aliceCookie = await fx.signIn(ALICE);
  const shared = await fx.toolCall(aliceCookie, "create_page", {
    title: "Unreachable",
    nonce: "inbox-outage-p2",
    markdown: "Hi",
  });
  const sharedPageId = shared.body.page_id ?? shared.body.result?.page_id;
  await fx.sharePage(aliceCookie, sharedPageId, BOB_PRINCIPAL, "viewer", "share-outage");
  await fx.pushInbox(BOB_PRINCIPAL, {
    source: "shared",
    pageId: sharedPageId,
    threads: [
      threadRow("t-unreachable", [
        { principal: DAVE_PRINCIPAL, displayName: "Dave", driver: "Browser" },
      ]),
    ],
  });
  fx.w.faults.set(sharedPageId, "before");
  const pageDown = await fx.postInboxGrants(bobCookie, { users: [DAVE_PRINCIPAL] });
  assert.equal(pageDown.status, 503, JSON.stringify(pageDown.body));
  assert.equal(pageDown.body.code, "profile_unavailable");
  assert.equal(pageDown.body.retryable, true);
  const recovered = await fx.postInboxGrants(bobCookie, { users: [DAVE_PRINCIPAL] });
  assert.equal(recovered.status, 200);
  assert.deepEqual(Object.keys(recovered.body.keys.users), [DAVE_PRINCIPAL]);

  // Inbox disabled -> 404 comment_inbox_unavailable.
  fx.env.PAGES_COMMENT_INBOX = "false";
  const disabled = await fx.postInboxGrants(bobCookie, { users: [ALICE_PRINCIPAL] });
  assert.equal(disabled.status, 404);
  assert.equal(disabled.body.code, "comment_inbox_unavailable");
});
