import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { revokeServerSession, SERVER_SESSION_COOKIE } from "@nteract/session";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId } from "../model/agent-id.ts";
import {
  orgProfileKey,
  parseProfileServerMessage,
  userProfileKey,
} from "../model/profile-subject.ts";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { authsuClientDocument, authsuSignIn, AUTHSU_CLIENT_PATH } from "./authsu-config.ts";
import { handleAuthsuSignIn } from "./authsu-signin.ts";
import { OIDC_REAUTH_MS } from "./hibernation.ts";
import worker from "./index.ts";
import { recordOrganizationMemberships, resetMembershipCache } from "./organization-memberships.ts";
import {
  DEFAULT_PROFILE_SHARD,
  PROFILE_GRANT_TTL_MS,
  verifyProfileGrant,
} from "./profile-grants.ts";
import { refreshAuthsuSubject, upsertProfiles } from "./profiles-client.ts";
import {
  createProfilesFixture,
  seedOrganizationProfile,
  seedVerifiedAgentProfile,
} from "./profiles-fixture.mjs";
import { world } from "./projects-fixture.mjs";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CAROL_ID = "33333333-3333-4333-8333-333333333333";
const AGENT_UUID = "55555555-5555-4555-8555-555555555555";
const OTHER_AGENT_UUID = "66666666-6666-4666-8666-666666666666";
const ORG_ID = "77777777-7777-4777-8777-777777777777";
const OTHER_ORG_ID = "88888888-8888-4888-8888-888888888888";

const ADMIN_API_KEY = "authsu-admin-key-gateway-test-0123456789";
const CLIENT_SECRET = "pages-authsu-client-secret-gateway-0123456789";
const SESSION_SECRET = "gateway-profile-sync-session-secret-0123456789abcdef";

const ALICE = { id: ALICE_ID, name: "Alice Original", email: "alice@example.test", orgId: ORG_ID };
const BOB = { id: BOB_ID, name: "Bob Reader", email: "bob@example.test", orgId: ORG_ID };
const CAROL = {
  id: CAROL_ID,
  name: "Carol Outsider",
  email: "carol@example.test",
  orgId: OTHER_ORG_ID,
};

const principalFor = (account) => `user:authsu:${encodeURIComponent(account.id)}`;
const ALICE_PRINCIPAL = principalFor(ALICE);
const BOB_PRINCIPAL = principalFor(BOB);
const AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, AGENT_UUID);
const OTHER_AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, OTHER_AGENT_UUID);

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

async function createGatewayFixture(t) {
  resetMembershipCache();
  let now = Date.now();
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

  let aliceName = ALICE.name;
  const w = await world(t, { authsu: baseAuthsu });
  const profiles = createProfilesFixture(t, {
    now: () => now,
    env: { ...w.env },
    fetcher: async (url) => {
      if (String(url).endsWith(`/api/user/${ALICE_ID}`)) {
        return Response.json({ id: ALICE_ID, name: aliceName, status: "active" });
      }
      return fetch(url);
    },
  });

  w.env.PROFILES = profiles.namespace;
  profiles.env.DB = w.env.DB;
  envRef = w.env;

  const signIn = async (account) => {
    authsu.signIn(account);
    resetMembershipCache();
    const login = await handleAuthsuSignIn(
      new Request(`${pagesDoc.origin}/api/auth/login?return_to=%2Fpages`),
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

  return {
    env: w.env,
    origin: pagesDoc.origin,
    authsu,
    profiles,
    w,
    signIn,
    setAliceName: (name) => {
      aliceName = name;
    },
    advanceNow: (ms) => {
      now += ms;
    },
  };
}

test("gateway profile grants + in-band WS sync + live Authsu push + OIDC session revocation end-to-end", async (t) => {
  const fx = await createGatewayFixture(t);
  const aliceCookie = await fx.signIn(ALICE);
  const bobCookie = await fx.signIn(BOB);
  const carolCookie = await fx.signIn(CAROL);

  await seedOrganizationProfile(fx.profiles, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_ID,
    displayName: "Acme Org",
  });
  await seedVerifiedAgentProfile(fx.profiles, {
    agentId: AGENT_ID,
    ownerPrincipal: ALICE_PRINCIPAL,
    displayName: "Alice Agent",
    pictureUrl: "sprite:fox",
  });
  await seedVerifiedAgentProfile(fx.profiles, {
    agentId: OTHER_AGENT_ID,
    ownerPrincipal: BOB_PRINCIPAL,
    displayName: "Bob Agent",
  });

  // Create a private Project + Page owned by Alice, then share the Project with Alice & Bob's org (not Carol's org).
  const createProjRes = await worker.fetch(
    new Request(`${fx.origin}/api/tools`, {
      method: "POST",
      headers: {
        cookie: aliceCookie,
        origin: fx.origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        operation: "create_project",
        arguments: { title: "Profile Sync Project", visibility: "private", nonce: "n-proj-1" },
      }),
    }),
    fx.env,
  );
  assert.equal(createProjRes.status, 200);
  const createdProj = await createProjRes.json();
  const projectId = createdProj.project_id ?? createdProj.result?.project_id;
  assert.ok(projectId, JSON.stringify(createdProj));

  const createRes = await worker.fetch(
    new Request(`${fx.origin}/api/tools`, {
      method: "POST",
      headers: {
        cookie: aliceCookie,
        origin: fx.origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        operation: "create_page",
        arguments: {
          title: "Profile Sync Page",
          project_id: projectId,
          nonce: "n-1",
          markdown: "Hello world",
        },
      }),
    }),
    fx.env,
  );
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  const pageId = created.page_id ?? created.result?.page_id;
  assert.ok(pageId, JSON.stringify(created));

  const accessRead = await worker.fetch(
    new Request(`${fx.origin}/api/tools`, {
      method: "POST",
      headers: {
        cookie: aliceCookie,
        origin: fx.origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        operation: "get_project_access",
        arguments: { project_id: projectId },
      }),
    }),
    fx.env,
  );
  assert.equal(accessRead.status, 200);
  const accessBody = await accessRead.json();

  // The change commits and answers while Profiles is down.
  const shareRes = await worker.fetch(
    new Request(`${fx.origin}/api/tools`, {
      method: "POST",
      headers: {
        cookie: aliceCookie,
        origin: fx.origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        operation: "manage_project_access",
        arguments: {
          project_id: projectId,
          action: "set_organization_access",
          organization_id: ORG_ID,
          role: "viewer",
          expected_revision: accessBody.revision,
          nonce: "n-share-org",
        },
      }),
    }),
    {
      ...fx.env,
      PROFILES: {
        getByName: () => ({
          fetch: async () => {
            throw new Error("Profiles is down");
          },
        }),
      },
    },
  );
  assert.equal(shareRes.status, 200);
  assert.deepEqual(await shareRes.json(), { revision: accessBody.revision + 1 });

  // Carol (no Page access) gets 403 on profile-grants.
  const carolRes = await worker.fetch(
    new Request(`${fx.origin}/api/pages/${pageId}/profile-grants`, {
      method: "POST",
      headers: {
        cookie: carolCookie,
        origin: fx.origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ principals: [ALICE_PRINCIPAL], actors: [] }),
    }),
    fx.env,
  );
  assert.equal(carolRes.status, 403);

  // Bob gets a signed grant for Alice (page creator/writer), while forged owner/actor is rejected.
  const bobGrantsRes = await worker.fetch(
    new Request(`${fx.origin}/api/pages/${pageId}/profile-grants`, {
      method: "POST",
      headers: {
        cookie: bobCookie,
        origin: fx.origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedPrincipal: BOB_PRINCIPAL,
        principals: [ALICE_PRINCIPAL, "user:authsu:stranger"],
        actors: [{ principal: ALICE_PRINCIPAL, actorId: OTHER_AGENT_ID }],
      }),
    }),
    fx.env,
  );
  assert.equal(bobGrantsRes.status, 200);
  const bobGrants = await bobGrantsRes.json();
  const aliceKey = await userProfileKey(ALICE_PRINCIPAL);
  const bobKey = await userProfileKey(BOB_PRINCIPAL);
  const orgKey = await orgProfileKey(IDENTITY_PROVIDER.AUTHSU, ORG_ID);
  assert.equal(bobGrants.shard, DEFAULT_PROFILE_SHARD);
  assert.equal(bobGrants.expiresInMs, PROFILE_GRANT_TTL_MS);
  assert.equal(bobGrants.keys.users[ALICE_PRINCIPAL], aliceKey);
  assert.equal(bobGrants.keys.users["user:authsu:stranger"], undefined);
  assert.deepEqual(bobGrants.notAdmitted.principals, ["user:authsu:stranger"]);

  const claims = await verifyProfileGrant(
    fx.env,
    bobGrants.grant,
    BOB_PRINCIPAL,
    Date.now(),
    DEFAULT_PROFILE_SHARD,
  );
  assert.ok(claims);
  assert.deepEqual(claims.docs, [aliceKey]);

  // Cross-origin WS upgrade to /api/profiles/sync is refused.
  const badOrigin = await worker.fetch(
    new Request(`${fx.origin}/api/profiles/sync`, {
      headers: {
        cookie: bobCookie,
        origin: "https://evil.example",
        upgrade: "websocket",
      },
    }),
    fx.env,
  );
  assert.equal(badOrigin.status, 403);

  // Same-origin WS upgrade succeeds and delivers auto (Bob + Org) + granted (Alice) profiles in-band.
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
  const frames = collectJsonFrames(ws);

  ws.send(JSON.stringify({ type: "subscribe", auto: true, grants: [bobGrants.grant] }));
  await fx.profiles.flush();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "snapshot");
  const snapMap = new Map(frames[0].profiles.map((p) => [p.key, p]));
  assert.equal(snapMap.get(aliceKey)?.displayName, "Alice Original");
  assert.equal(snapMap.get(bobKey)?.displayName, "Bob Reader");
  assert.equal(snapMap.get(orgKey)?.displayName, "Acme Org");

  // Live Authsu profile refresh for Alice pushes immediately over the open WebSocket.
  fx.setAliceName("Alice Renamed");
  const refreshed = await refreshAuthsuSubject(fx.env, { kind: "user", id: ALICE_ID });
  assert.equal(refreshed.changed, true);
  await fx.profiles.flush();
  const last = frames.at(-1);
  assert.equal(last?.type, "update");
  assert.equal(last?.profiles[0]?.key, aliceKey);
  assert.equal(last?.profiles[0]?.displayName, "Alice Renamed");

  // Revoking Bob's server session closes his profile WS with 4401 on alarm revalidation.
  let closedCode = null;
  ws.addEventListener("close", (event) => {
    closedCode = event.code;
  });
  await revokeServerSession(
    fx.env,
    new Request(`${fx.origin}/api/auth/logout`, { headers: { cookie: bobCookie } }),
  );
  fx.advanceNow(OIDC_REAUTH_MS + 1_000);
  await fx.profiles.profiles.alarm();
  await fx.profiles.flush();
  assert.equal(closedCode, 4401);
});

test("retired /api/profiles/grants route returns 404", async (t) => {
  const fx = await createGatewayFixture(t);
  const aliceCookie = await fx.signIn(ALICE);
  const res = await worker.fetch(
    new Request(`${fx.origin}/api/profiles/grants`, {
      method: "POST",
      headers: {
        cookie: aliceCookie,
        origin: fx.origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ senderId: "x", grants: ["ppg1.a"] }),
    }),
    fx.env,
  );
  assert.equal(res.status, 404);
});

test("organization auto subscriptions refresh newly joined, renewed, and removed memberships without reconnect", async (t) => {
  const fx = await createGatewayFixture(t);
  const bobCookie = await fx.signIn(BOB);
  const ORG_2_ID = "88888888-8888-4888-8888-888888888888";

  await seedOrganizationProfile(fx.profiles, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_ID,
    displayName: "Acme Org",
  });
  await seedOrganizationProfile(fx.profiles, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: ORG_2_ID,
    displayName: "Beta Org",
  });

  // /api/auth/session exposes organizationRefs with lease expiresAt.
  const sessionRes = await worker.fetch(
    new Request(`${fx.origin}/api/auth/session`, { headers: { cookie: bobCookie } }),
    fx.env,
  );
  assert.equal(sessionRes.status, 200);
  const sessionBody = await sessionRes.json();
  assert.equal(sessionBody.organizationRefs?.length, 1);
  assert.equal(sessionBody.organizationRefs[0].id, ORG_ID);
  assert.equal(typeof sessionBody.organizationRefs[0].expiresAt, "number");

  const org1Key = await orgProfileKey(IDENTITY_PROVIDER.AUTHSU, ORG_ID);
  const org2Key = await orgProfileKey(IDENTITY_PROVIDER.AUTHSU, ORG_2_ID);

  // Open WS while Bob only belongs to ORG_ID.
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
  const frames = collectJsonFrames(ws);

  ws.send(JSON.stringify({ type: "subscribe", auto: true }));
  await fx.profiles.flush();
  assert.equal(frames.length, 1);
  const initialKeys = frames[0].profiles.map((p) => p.key);
  assert.equal(initialKeys.includes(org1Key), true);
  assert.equal(initialKeys.includes(org2Key), false);

  const initialOrg1Sub = fx.profiles.storage.rows(
    "SELECT expires_at FROM profile_subscriptions WHERE subject_key = ?",
    org1Key,
  );
  assert.equal(initialOrg1Sub.length, 1);

  // Bob joins ORG_2 and renews evidence in D1 -> re-subscribing auto: true subscribes ORG_2
  // immediately and extends ORG_1's lease without reconnecting the WebSocket.
  fx.advanceNow(5_000);
  const renewedAt = Date.now() + 5_000;
  await recordOrganizationMemberships(
    fx.env,
    BOB_PRINCIPAL,
    [
      { id: ORG_ID, name: "Acme Org" },
      { id: ORG_2_ID, name: "Beta Org" },
    ],
    renewedAt,
  );
  resetMembershipCache();

  ws.send(JSON.stringify({ type: "subscribe", auto: true, epoch: frames[0].epoch }));
  await fx.profiles.flush();
  assert.equal(frames.length, 2);
  const joinedKeys = frames[1].profiles.map((p) => p.key);
  assert.equal(joinedKeys.includes(org2Key), true, "newly joined org delivered on open socket");

  const extendedOrg1Sub = fx.profiles.storage.rows(
    "SELECT expires_at FROM profile_subscriptions WHERE subject_key = ?",
    org1Key,
  );
  assert.ok(
    extendedOrg1Sub[0].expires_at >= initialOrg1Sub[0].expires_at,
    "org1 lease refreshed on auto resubscribe",
  );

  // Live update to ORG_2 fans out on the same socket.
  await upsertProfiles(fx.env, {
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_2_ID, displayName: "Beta Renamed" },
    ],
  });
  await fx.profiles.flush();
  assert.equal(frames.at(-1)?.type, "update");
  assert.equal(frames.at(-1)?.profiles[0]?.key, org2Key);
  assert.equal(frames.at(-1)?.profiles[0]?.displayName, "Beta Renamed");

  // Bob leaves ORG_2 -> 60s alarm revalidation drops ORG_2 from profile_subscriptions so
  // subsequent updates to ORG_2 no longer push to this socket.
  await recordOrganizationMemberships(
    fx.env,
    BOB_PRINCIPAL,
    [{ id: ORG_ID, name: "Acme Org" }],
    renewedAt + OIDC_REAUTH_MS + 1_000,
  );
  resetMembershipCache();
  fx.advanceNow(OIDC_REAUTH_MS + 1_000);
  await fx.profiles.profiles.alarm();
  await fx.profiles.flush();

  const countBefore = frames.length;
  await upsertProfiles(fx.env, {
    organizations: [
      { provider: IDENTITY_PROVIDER.AUTHSU, organizationId: ORG_2_ID, displayName: "Beta Secret" },
    ],
  });
  await fx.profiles.flush();
  assert.equal(frames.length, countBefore, "removed org must not push live updates after alarm");
});
