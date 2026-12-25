import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { profileDisplayChanged, userProfileKey } from "../model/profile-subject.ts";
import { AuthsuConfigError, authsuPrincipal } from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import {
  authsuRetryDelaySeconds,
  handleAuthsuSyncQueue,
  handleLocalAuthsuSync,
  LOCAL_AUTHSU_SYNC_PATH,
} from "./authsu-sync-queue.ts";
import {
  getOrganizationProfiles,
  getUserProfile,
  getVerifiedAgentProfiles,
} from "./profiles-client.ts";
import { createProfilesFixture, seedUserProfile } from "./profiles-fixture.mjs";

const AUDIENCE = "https://app.susu.dev";

function makeSigner(issuer) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256" };
  const signHint = (kind, id, changes = {}) => {
    const header = encode({ alg: "RS256", kid: "key" });
    const payload = encode({
      typ: "authsu.change",
      v: 2,
      iss: issuer,
      aud: AUDIENCE,
      kind,
      id,
      ...changes,
    });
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
    env: {
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: key,
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
    },
    installWebSocket: false,
  });
  const { jwk, signHint } = makeSigner(issuer);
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
              "SELECT display_name, version FROM users WHERE principal = ?",
              principal,
            );
            assert.equal(rows[0]?.display_name, "Ada");
            assert.equal(rows[0]?.version, 1);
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
  // Verify the normative SQLite row persisted with opaque subject_key and version 1.
  const subjectKey = await userProfileKey(principal);
  const storedRows = profiles.storage.rows(
    "SELECT subject_key, version, display_name, picture_url, removed FROM users WHERE principal = ?",
    principal,
  );
  assert.deepEqual(storedRows, [
    { subject_key: subjectKey, version: 1, display_name: "Ada", picture_url: null, removed: 0 },
  ]);
});

test("invalid signed claims and signatures retry without joining a valid subject refresh", async (t) => {
  const issuer = "https://queue-claims.auth.example";
  const id = "11111111-1111-4111-8111-111111111111";
  const profiles = createProfilesFixture(t, {
    env: {
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
    },
    installWebSocket: false,
  });
  const { jwk, signHint } = makeSigner(issuer);
  const good = signHint("user", id);
  const [header, payload, signature] = good.split(".");
  const tamperedPayload = Buffer.from(
    JSON.stringify({
      typ: "authsu.change",
      v: 2,
      iss: issuer,
      aud: AUDIENCE,
      kind: "user",
      id: "22222222-2222-4222-8222-222222222222",
    }),
  ).toString("base64url");
  const bodies = [
    ["issuer", signHint("user", id, { iss: "https://other.auth.example" })],
    ["audience", signHint("user", id, { aud: "https://other.example" })],
    ["missing-audience", signHint("user", id, { aud: undefined })],
    ["version", signHint("user", id, { v: 1 })],
    ["type", signHint("user", id, { typ: "authsu.change.v1" })],
    ["signature", `${header}.${tamperedPayload}.${signature}`],
    ["valid", `${header}.${payload}.${signature}`],
  ];
  const reads = [];
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    reads.push(url);
    return Response.json({ id, name: "Ada", status: "active" });
  });
  const actions = [];
  await handleAuthsuSyncQueue(
    {
      messages: bodies.map(([label, body]) => ({
        body,
        ack: () => actions.push(`ack:${label}`),
        retry: () => actions.push(`retry:${label}`),
      })),
    },
    profiles.env,
  );
  assert.deepEqual(actions, [
    "retry:issuer",
    "retry:audience",
    "retry:missing-audience",
    "retry:version",
    "retry:type",
    "retry:signature",
    "ack:valid",
  ]);
  assert.deepEqual(reads, [`${issuer}/api/user/${id}`]);
  assert.deepEqual(await getUserProfile(profiles.env, authsuPrincipal("user:authsu", id)), {
    principal: authsuPrincipal("user:authsu", id),
    displayName: "Ada",
    pictureUrl: null,
    removed: false,
  });
});

test("legacy messages are acknowledged independently of mixed v2 refresh outcomes", async (t) => {
  const issuer = "https://queue-legacy.auth.example";
  const goodId = "11111111-1111-4111-8111-111111111111";
  const failingId = "22222222-2222-4222-8222-222222222222";
  const legacyOnlyId = "33333333-3333-4333-8333-333333333333";
  const profiles = createProfilesFixture(t, {
    env: {
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
    },
    installWebSocket: false,
  });
  const { jwk, signHint } = makeSigner(issuer);
  const legacy = (id) =>
    signHint("user", id, { typ: "authsu.change.v1", v: 1, iss: undefined, aud: undefined });
  const [header, , signature] = legacy(goodId).split(".");
  const [, tamperedPayload] = legacy(legacyOnlyId).split(".");
  const bodies = [
    ["legacy-failing-subject", legacy(failingId)],
    ["v2-good", signHint("user", goodId)],
    ["legacy-only", legacy(legacyOnlyId)],
    ["tampered-legacy", `${header}.${tamperedPayload}.${signature}`],
    ["v2-invalid", signHint("user", goodId, { aud: "https://other.example" })],
    ["v2-failing", signHint("user", failingId)],
    ["legacy-good-subject", legacy(goodId)],
  ];
  const reads = [];
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    reads.push(url);
    if (url === `${issuer}/api/user/${failingId}`)
      return new Response("unavailable", { status: 503 });
    assert.equal(url, `${issuer}/api/user/${goodId}`);
    return Response.json({ id: goodId, name: "Ada", status: "active" });
  });
  const actions = [];
  await handleAuthsuSyncQueue(
    {
      messages: bodies.map(([label, body]) => ({
        body,
        ack: () => actions.push(`ack:${label}`),
        retry: () => actions.push(`retry:${label}`),
      })),
    },
    profiles.env,
  );
  assert.deepEqual(actions, [
    "ack:legacy-failing-subject",
    "ack:legacy-only",
    "retry:tampered-legacy",
    "retry:v2-invalid",
    "ack:legacy-good-subject",
    "ack:v2-good",
    "retry:v2-failing",
  ]);
  assert.deepEqual(reads, [`${issuer}/api/user/${goodId}`, `${issuer}/api/user/${failingId}`]);
  assert.equal(
    await getUserProfile(profiles.env, authsuPrincipal("user:authsu", legacyOnlyId)),
    null,
  );
});

test("missing queue audience still drops verified legacy messages and retries v2", async (t) => {
  const issuer = "https://queue-no-audience.auth.example";
  const { jwk, signHint } = makeSigner(issuer);
  const id = "11111111-1111-4111-8111-111111111111";
  const legacy = signHint("user", id, {
    typ: "authsu.change.v1",
    v: 1,
    iss: undefined,
    aud: undefined,
  });
  const [header, , signature] = legacy.split(".");
  const [, changedPayload] = signHint("user", "22222222-2222-4222-8222-222222222222", {
    typ: "authsu.change.v1",
    v: 1,
    iss: undefined,
    aud: undefined,
  }).split(".");
  const actions = [];
  const logs = [];
  const reads = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  t.mock.method(globalThis, "fetch", async (url) => {
    reads.push(url);
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    throw new Error("unexpected fetch");
  });
  await handleAuthsuSyncQueue(
    {
      messages: [
        {
          body: legacy,
          ack: () => actions.push("ack:legacy"),
          retry: () => actions.push("retry:legacy"),
        },
        {
          body: `${header}.${changedPayload}.${signature}`,
          ack: () => actions.push("ack:tampered"),
          retry: () => actions.push("retry:tampered"),
        },
        {
          body: signHint("user", id),
          ack: () => actions.push("ack:v2"),
          retry: () => actions.push("retry:v2"),
        },
      ],
    },
    { PAGES_AUTHSU_URL: issuer },
  );
  assert.deepEqual(actions, ["ack:legacy", "retry:tampered", "retry:v2"]);
  assert.deepEqual(
    logs.map(([, entry]) => entry.reason),
    ["protocol_error", "config_invalid"],
  );
  assert.deepEqual(reads, [`${issuer}/.well-known/openid-configuration`, `${issuer}/keys`]);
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
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
    },
    installWebSocket: false,
  });
  const env = profiles.env;
  const { jwk, signHint } = makeSigner(issuer);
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
    profiles.storage.rows("SELECT agent_id FROM agents WHERE agent_id = ?", qualifiedAgentId),
    [{ agent_id: qualifiedAgentId }],
  );
  assert.deepEqual(
    profiles.storage.rows(
      "SELECT provider FROM organizations WHERE organization_id = ?",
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
    env: {
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
    },
    installWebSocket: false,
  });
  await seedUserProfile(profiles, {
    principal: existingPrincipal,
    displayName: "Ada",
    pictureUrl,
    removed: false,
  });
  const { jwk, signHint } = makeSigner(issuer);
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
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
    },
    installWebSocket: false,
  });
  const { jwk, signHint } = makeSigner(issuer);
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
  const env = {
    PAGES_AUTHSU_URL: issuer,
    PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
  };
  const { jwk, signHint } = makeSigner(issuer);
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

test("failed notifications back off by their own delivery count, up to an hour", async (t) => {
  assert.deepEqual(
    [1, 2, 3, 7, 8, 24, 100].map(authsuRetryDelaySeconds),
    [30, 60, 120, 1920, 3600, 3600, 3600],
  );

  const issuer = "https://queue-backoff.auth.example";
  const profiles = createProfilesFixture(t, {
    env: {
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
    },
    installWebSocket: false,
  });
  const { jwk, signHint } = makeSigner(issuer);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
    return new Response("unavailable", { status: 503 });
  });
  const retries = [];
  const message = (label, body, attempts) => ({
    body,
    attempts,
    ack: () => assert.fail(`${label} must not be acknowledged`),
    retry: (options) => retries.push([label, options]),
  });
  const hint = signHint("user", "11111111-1111-4111-8111-111111111111");
  // Two deliveries share one failed refresh but keep their own delays.
  await handleAuthsuSyncQueue(
    {
      messages: [
        message("unverified", "not-a-jws", 2),
        message("new", hint, 1),
        message("old", hint, 5),
      ],
    },
    profiles.env,
  );
  assert.deepEqual(retries, [
    ["unverified", { delaySeconds: 60 }],
    ["new", { delaySeconds: 30 }],
    ["old", { delaySeconds: 480 }],
  ]);
});

test("handleLocalAuthsuSync is loopback-only and gated by NOTEBOOK_CLOUD_LOCAL_OIDC", async (t) => {
  const { env } = createProfilesFixture(t, { installWebSocket: false });
  const localEnv = { ...env, NOTEBOOK_CLOUD_LOCAL_OIDC: "true" };
  const url = `http://localhost:9894${LOCAL_AUTHSU_SYNC_PATH}`;
  const req = (target, init = {}) =>
    new Request(target, {
      method: "POST",
      headers: { "content-type": "application/json", ...init.headers },
      body: JSON.stringify({ messages: [] }),
      ...init,
    });

  assert.equal(await handleLocalAuthsuSync(req(url), env), null);
  assert.equal(
    await handleLocalAuthsuSync(req(`https://app.susu.dev${LOCAL_AUTHSU_SYNC_PATH}`), localEnv),
    null,
  );
  assert.equal(await handleLocalAuthsuSync(req("http://localhost:9894/health"), localEnv), null);

  const methodNotAllowed = await handleLocalAuthsuSync(
    new Request(url, { method: "GET" }),
    localEnv,
  );
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get("allow"), "POST");

  const crossOrigin = await handleLocalAuthsuSync(
    req(url, { headers: { "content-type": "application/json", Origin: "https://evil.example" } }),
    localEnv,
  );
  assert.equal(crossOrigin.status, 403);
});

test("handleLocalAuthsuSync validates payloads and returns per-message ack/retry decisions", async (t) => {
  const issuer = "https://local-sync.auth.example";
  const userId = "11111111-1111-4111-8111-111111111111";
  const failId = "22222222-2222-4222-8222-222222222222";
  const origin = "http://localhost:9894";
  const profiles = createProfilesFixture(t, {
    env: {
      NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    },
    installWebSocket: false,
  });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const localJwk = { ...publicKey.export({ format: "jwk" }), kid: "local", alg: "RS256" };
  const signLocal = (kind, id) => {
    const header = encode({ alg: "RS256", kid: "local" });
    const payload = encode({ typ: "authsu.change", v: 2, iss: issuer, aud: origin, kind, id });
    const input = `${header}.${payload}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  };

  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (target) => {
    if (target === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (target === `${issuer}/keys`) return Response.json({ keys: [localJwk] });
    if (target === `${issuer}/api/user/${failId}`)
      return new Response("unavailable", { status: 503 });
    assert.equal(target, `${issuer}/api/user/${userId}`);
    return Response.json({ id: userId, name: "Grace", status: "active" });
  });

  const url = `${origin}${LOCAL_AUTHSU_SYNC_PATH}`;
  const badJson = await handleLocalAuthsuSync(
    new Request(url, { method: "POST", body: "{not-json" }),
    profiles.env,
  );
  assert.equal(badJson.status, 400);

  const badShape = await handleLocalAuthsuSync(
    new Request(url, {
      method: "POST",
      body: JSON.stringify({ messages: [{ id: "m1" }] }),
    }),
    profiles.env,
  );
  assert.equal(badShape.status, 400);

  const empty = await handleLocalAuthsuSync(
    new Request(url, {
      method: "POST",
      body: JSON.stringify({ messages: [] }),
    }),
    profiles.env,
  );
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { results: [] });

  const response = await handleLocalAuthsuSync(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [
          { id: "m1", body: signLocal("user", userId), attempts: 1 },
          { id: "m2", body: "not-a-jws", attempts: 2 },
          { id: "m3", body: signLocal("user", failId), attempts: 3 },
        ],
      }),
    }),
    profiles.env,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    results: [
      { action: "ack" },
      { action: "retry", delaySeconds: 60 },
      { action: "retry", delaySeconds: 120 },
    ],
  });
  assert.deepEqual(await getUserProfile(profiles.env, authsuPrincipal("user:authsu", userId)), {
    principal: authsuPrincipal("user:authsu", userId),
    displayName: "Grace",
    pictureUrl: null,
    removed: false,
  });
});
