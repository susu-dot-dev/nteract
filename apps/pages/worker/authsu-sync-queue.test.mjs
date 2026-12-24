import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { profileDisplayChanged, readProfileDoc, userProfileTreeId } from "../model/profile-doc.ts";
import { concat } from "../sync/doc-store.ts";
import { AuthsuConfigError, authsuPrincipal } from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import { handleAuthsuSyncQueue } from "./authsu-sync-queue.ts";
import {
  getOrganizationProfiles,
  getUserProfile,
  getVerifiedAgentProfiles,
} from "./profiles-client.ts";
import { createProfilesFixture, seedUserProfile } from "./profiles-fixture.mjs";

function makeSigner() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256" };
  const signHint = (kind, id) => {
    const header = encode({ alg: "RS256", kid: "key" });
    const payload = encode({ typ: "authsu.change.v1", v: 1, kind, id });
    const input = `${header}.${payload}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  };
  return { jwk, signHint };
}

test("a signed Authsu notification refreshes the Pages profile before acknowledgement", async (t) => {
  const issuer = "https://queue-test.auth.example";
  const id = "11111111-1111-4111-8111-111111111111";
  const key = "admin-key-for-test";
  const principal = authsuPrincipal("user:authsu", id);
  const profiles = createProfilesFixture(t, {
    env: { PAGES_AUTHSU_URL: issuer, PAGES_AUTHSU_ADMIN_API_KEY: key },
    installWebSocket: false,
  });
  const { jwk, signHint } = makeSigner();
  const body = signHint("user", id);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    assert.equal(url, `${issuer}/api/user/${id}`);
    assert.equal(init.headers.Authorization, `Bearer ${key}`);
    return Response.json({ id, name: "Ada", status: "active" });
  });
  const actions = [];
  await handleAuthsuSyncQueue(
    {
      messages: [
        {
          body,
          ack: () => {
            const rows = profiles.storage.rows(
              "SELECT display_name FROM users_current WHERE principal = ?",
              principal,
            );
            assert.equal(rows[0]?.display_name, "Ada");
            actions.push("ack");
          },
          retry: () => actions.push("retry"),
        },
      ],
    },
    profiles.env,
  );
  assert.deepEqual(actions, ["ack"]);
  assert.deepEqual(await getUserProfile(profiles.env, principal), {
    principal,
    displayName: "Ada",
    pictureUrl: null,
    removed: false,
  });
  // Verify the normative Automerge ProfileDoc persisted in Profiles DO storage.
  const docId = await userProfileTreeId(principal);
  const stored = await profiles.profiles.host.store.read(docId);
  assert.ok(stored, "expected normative Automerge ProfileDoc to be persisted");
  const parts = [stored.snapshot, ...stored.chunks].filter((part) => part !== null);
  const loaded = A.load(concat(parts));
  try {
    assert.deepEqual(readProfileDoc(loaded), {
      displayName: "Ada",
      pictureUrl: null,
      removed: false,
    });
  } finally {
    A.free(loaded);
  }
});

test("Authsu agent profile IDs are qualified independently of the user principal namespace", async (t) => {
  const issuer = "https://queue-custom.auth.example";
  const namespace = "user:authsu-custom";
  const userId = "11111111-1111-4111-8111-111111111111";
  const agentId = "22222222-2222-4222-8222-222222222222";
  const organizationId = "33333333-3333-4333-8333-333333333333";
  const profiles = createProfilesFixture(t, {
    env: {
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
      PAGES_AUTHSU_PRINCIPAL_NAMESPACE: namespace,
    },
    installWebSocket: false,
  });
  const env = profiles.env;
  const { jwk, signHint } = makeSigner();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    assert.equal(init.headers.Authorization, `Bearer ${env.PAGES_AUTHSU_ADMIN_API_KEY}`);
    if (url === `${issuer}/api/user/${userId}`)
      return Response.json({ id: userId, name: "Ada", status: "active" });
    if (url === `${issuer}/api/admin/agent/${agentId}`)
      return Response.json({ id: agentId, userId, name: "Assistant", status: "active" });
    assert.equal(url, `${issuer}/api/admin/org/${organizationId}`);
    return Response.json({ id: organizationId, kind: "standard", name: "Team", status: "active" });
  });
  const actions = [];
  const message = (kind, id) => ({
    body: signHint(kind, id),
    ack: () => actions.push(`ack:${kind}`),
    retry: () => actions.push(`retry:${kind}`),
  });
  await handleAuthsuSyncQueue(
    {
      messages: [
        message("user", userId),
        message("agent", agentId),
        message("org", organizationId),
      ],
    },
    env,
  );
  assert.deepEqual(actions, ["ack:user", "ack:agent", "ack:org"]);
  const principal = authsuPrincipal(namespace, userId);
  assert.deepEqual(await getUserProfile(env, principal), {
    principal,
    displayName: "Ada",
    pictureUrl: null,
    removed: false,
  });
  const qualifiedAgentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, agentId);
  assert.deepEqual(await getVerifiedAgentProfiles(env, [qualifiedAgentId]), [
    {
      agentId: qualifiedAgentId,
      ownerPrincipal: principal,
      displayName: "Assistant",
      pictureUrl: null,
      removed: false,
    },
  ]);
  assert.deepEqual(await getOrganizationProfiles(env, IDENTITY_PROVIDER.AUTHSU, [organizationId]), [
    {
      provider: IDENTITY_PROVIDER.AUTHSU,
      organizationId,
      displayName: "Team",
      pictureUrl: null,
      removed: false,
    },
  ]);
  assert.deepEqual(
    profiles.storage.rows(
      "SELECT agent_id FROM agents_current WHERE agent_id = ?",
      qualifiedAgentId,
    ),
    [{ agent_id: qualifiedAgentId }],
  );
  assert.deepEqual(
    profiles.storage.rows(
      "SELECT provider FROM organizations_current WHERE organization_id = ?",
      organizationId,
    ),
    [{ provider: IDENTITY_PROVIDER.AUTHSU }],
  );
});

test("a 404 from Authsu tombstones profiles while preserving existing display fields", async (t) => {
  const issuer = "https://queue-tombstone.auth.example";
  const existingId = "11111111-1111-4111-8111-111111111111";
  const unseenId = "22222222-2222-4222-8222-222222222222";
  const existingPrincipal = authsuPrincipal("user:authsu", existingId);
  const unseenPrincipal = authsuPrincipal("user:authsu", unseenId);
  const pictureUrl = `${issuer}/api/pictures/ada`;
  const profiles = createProfilesFixture(t, {
    env: { PAGES_AUTHSU_URL: issuer, PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test" },
    installWebSocket: false,
  });
  await seedUserProfile(profiles, {
    principal: existingPrincipal,
    displayName: "Ada",
    pictureUrl,
    removed: false,
  });
  const { jwk, signHint } = makeSigner();
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
  });
  const actions = [];
  const makeMsg = (label, id) => ({
    body: signHint("user", id),
    ack: () => actions.push(`ack:${label}`),
    retry: () => actions.push(`retry:${label}`),
  });
  await handleAuthsuSyncQueue(
    { messages: [makeMsg("existing", existingId), makeMsg("unseen", unseenId)] },
    profiles.env,
  );
  assert.deepEqual(actions, ["ack:existing", "ack:unseen"]);
  assert.deepEqual(await getUserProfile(profiles.env, existingPrincipal), {
    principal: existingPrincipal,
    displayName: "Ada",
    pictureUrl,
    removed: true,
  });
  assert.deepEqual(await getUserProfile(profiles.env, unseenPrincipal), {
    principal: unseenPrincipal,
    displayName: null,
    pictureUrl: null,
    removed: true,
  });
});

test("the queue acknowledges only completed refreshes and retries failures independently", async (t) => {
  const events = [];
  t.mock.method(console, "error", () => {});
  const message = (body) => ({
    body,
    ack: () => events.push(`ack:${body}`),
    retry: () => events.push(`retry:${body}`),
  });
  const batch = { messages: [message("first"), message("failure"), message("last")] };
  const env = {};
  await handleAuthsuSyncQueue(batch, env, async (actualEnv, body) => {
    assert.equal(actualEnv, env);
    events.push(`refresh:${body}`);
    if (body === "failure") throw new Error("private details");
  });
  assert.deepEqual(events, [
    "refresh:first",
    "ack:first",
    "refresh:failure",
    "retry:failure",
    "refresh:last",
    "ack:last",
  ]);
});

test("duplicate notifications for the same subject in one batch coalesce into one refresh", async (t) => {
  const issuer = "https://queue-coalesce.auth.example";
  const userId = "11111111-1111-4111-8111-111111111111";
  const failId = "22222222-2222-4222-8222-222222222222";
  const principal = authsuPrincipal("user:authsu", userId);
  const profiles = createProfilesFixture(t, {
    env: {
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
    },
    installWebSocket: false,
  });
  const { jwk, signHint } = makeSigner();
  await seedUserProfile(profiles, {
    principal,
    displayName: "Preserved Name",
  });
  const reads = new Map();
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    const id = url.slice(`${issuer}/api/user/`.length);
    reads.set(id, (reads.get(id) ?? 0) + 1);
    if (id === failId) return new Response("unavailable", { status: 503 });
    // Revoked user with blank name must preserve existing displayName rather than overwriting with "".
    return Response.json({ id, name: "   ", status: "revoked" });
  });

  const actions = [];
  const makeMsg = (label, body) => ({
    body,
    ack: () => actions.push(`ack:${label}`),
    retry: () => actions.push(`retry:${label}`),
  });
  await handleAuthsuSyncQueue(
    {
      messages: [
        makeMsg("u1", signHint("user", userId)),
        makeMsg("bad", "not-a-jws"),
        makeMsg("u2", signHint("user", userId)),
        makeMsg("f1", signHint("user", failId)),
        makeMsg("f2", signHint("user", failId)),
      ],
    },
    profiles.env,
  );

  assert.deepEqual(actions, ["retry:bad", "ack:u1", "ack:u2", "retry:f1", "retry:f2"]);
  assert.equal(reads.get(userId), 1);
  assert.equal(reads.get(failId), 1);
  assert.deepEqual(await getUserProfile(profiles.env, principal), {
    principal,
    displayName: "Preserved Name",
    pictureUrl: null,
    removed: true,
  });
  assert.deepEqual(
    logs.map(([, entry]) => entry.reason),
    ["protocol_error", "upstream_unavailable"],
  );
  assert.equal(JSON.stringify(logs).includes("admin-key-for-test"), false);
});

test("missing PROFILES binding retries verified notifications with config_invalid", async (t) => {
  const issuer = "https://queue-no-profiles.auth.example";
  const userId = "11111111-1111-4111-8111-111111111111";
  const env = { PAGES_AUTHSU_URL: issuer, PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test" };
  const { jwk, signHint } = makeSigner();
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const fetched = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    fetched.push(url);
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    throw new Error(`unexpected fetch: ${url}`);
  });
  const actions = [];
  await handleAuthsuSyncQueue(
    {
      messages: [
        {
          body: signHint("user", userId),
          ack: () => actions.push("ack"),
          retry: () => actions.push("retry"),
        },
      ],
    },
    env,
  );
  assert.deepEqual(actions, ["retry"]);
  assert.deepEqual(
    logs.map(([, entry]) => entry.reason),
    ["config_invalid"],
  );
  assert.equal(
    fetched.some((url) => url.includes(`/api/user/${userId}`)),
    false,
  );
});

test("failure logs classify fixed reason codes without leaking error messages", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const secret = "super-secret-value-never-logged";
  const cases = [
    [new AuthsuConfigError(secret), "config_invalid"],
    [new AuthsuUnavailable(503), "upstream_unavailable"],
    [new AuthsuProtocolError(secret), "protocol_error"],
    [Object.assign(new Error(secret), { code: "server_misconfigured" }), "config_invalid"],
    [Object.assign(new Error(secret), { code: "upstream_unavailable" }), "upstream_unavailable"],
    [Object.assign(new Error(secret), { code: "upstream_protocol_error" }), "protocol_error"],
    [new Error(secret), "sync_failed"],
  ];
  await handleAuthsuSyncQueue(
    {
      messages: cases.map(([error]) => ({ body: error, ack() {}, retry() {} })),
    },
    {},
    async (_env, error) => {
      throw error;
    },
  );
  assert.deepEqual(
    logs.map(([, entry]) => entry.reason),
    cases.map(([, reason]) => reason),
  );
  assert.equal(JSON.stringify(logs).includes(secret), false);
});

test("profileDisplayChanged detects display transitions and respects tombstone field preservation", () => {
  const active = { displayName: "Ada", pictureUrl: "https://img/a.png", removed: false };
  assert.equal(profileDisplayChanged(null, active), true);
  assert.equal(profileDisplayChanged(active, { ...active }), false);
  assert.equal(profileDisplayChanged(active, { ...active, displayName: "Ada Lovelace" }), true);
  assert.equal(profileDisplayChanged(active, { ...active, pictureUrl: null }), true);
  const tombstoned = { ...active, removed: true };
  assert.equal(
    profileDisplayChanged(active, { displayName: null, pictureUrl: null, removed: true }),
    true,
    "transitioning to removed is a display change even when fields are omitted",
  );
  assert.equal(
    profileDisplayChanged(tombstoned, { displayName: null, pictureUrl: null, removed: true }),
    false,
    "repeating a null-field tombstone preserves prior display fields and does not report a change",
  );
  assert.equal(
    profileDisplayChanged(tombstoned, { displayName: "Renamed", pictureUrl: null, removed: true }),
    true,
  );
});
