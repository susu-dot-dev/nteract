import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { AuthsuConfigError, authsuPrincipal } from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import {
  handleAuthsuSyncQueue,
  profileDisplayChanged,
  ProfileSyncConflictError,
} from "./authsu-sync-queue.ts";
import {
  compareAndSetProfile,
  getOrganizationProfile,
  getUserProfile,
  getVerifiedAgentProfile,
  insertUserProfileIfAbsent,
  readProfileRevision,
  upsertUserProfile,
} from "./principal-profiles-store.ts";

test("a signed Authsu notification refreshes the Pages profile before acknowledgement", async (t) => {
  const issuer = "https://queue-test.auth.example";
  const id = "11111111-1111-4111-8111-111111111111";
  const key = "admin-key-for-test";
  const db = sqliteD1(t).open();
  const env = { DB: db, PAGES_AUTHSU_URL: issuer, PAGES_AUTHSU_ADMIN_API_KEY: key };
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", kid: "key" });
  const payload = encode({ typ: "authsu.change.v1", v: 1, kind: "user", id });
  const input = `${header}.${payload}`;
  const body = `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) {
      return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256" }],
      });
    }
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
            const rows = db.rows(
              "SELECT display_name FROM pages_users WHERE principal = ?",
              authsuPrincipal("user:authsu", id),
            );
            assert.equal(rows[0]?.display_name, "Ada");
            actions.push("ack");
          },
          retry: () => actions.push("retry"),
        },
      ],
    },
    env,
  );
  assert.deepEqual(actions, ["ack"]);
  assert.deepEqual(await getUserProfile(db, authsuPrincipal("user:authsu", id)), {
    principal: authsuPrincipal("user:authsu", id),
    displayName: "Ada",
    pictureUrl: null,
    removed: false,
  });
});

test("Authsu agent profile IDs are qualified independently of the user principal namespace", async (t) => {
  const issuer = "https://queue-custom.auth.example";
  const namespace = "user:authsu-custom";
  const userId = "11111111-1111-4111-8111-111111111111";
  const agentId = "22222222-2222-4222-8222-222222222222";
  const organizationId = "33333333-3333-4333-8333-333333333333";
  const db = sqliteD1(t).open();
  const env = {
    DB: db,
    PAGES_AUTHSU_URL: issuer,
    PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
    PAGES_AUTHSU_PRINCIPAL_NAMESPACE: namespace,
  };
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signedHint = (kind, id) => {
    const header = encode({ alg: "RS256", kid: "key" });
    const payload = encode({ typ: "authsu.change.v1", v: 1, kind, id });
    const input = `${header}.${payload}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`)
      return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256" }],
      });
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
    body: signedHint(kind, id),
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
  assert.deepEqual(await getUserProfile(db, principal), {
    principal,
    displayName: "Ada",
    pictureUrl: null,
    removed: false,
  });
  const qualifiedAgentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, agentId);
  assert.deepEqual(await getVerifiedAgentProfile(db, qualifiedAgentId), {
    agentId: qualifiedAgentId,
    ownerPrincipal: principal,
    displayName: "Assistant",
    pictureUrl: null,
    removed: false,
  });
  assert.deepEqual(await getOrganizationProfile(db, IDENTITY_PROVIDER.AUTHSU, organizationId), {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId,
    displayName: "Team",
    pictureUrl: null,
    removed: false,
  });
  assert.deepEqual(
    db.rows("SELECT agent_id FROM pages_agents WHERE agent_id = ?", qualifiedAgentId),
    [{ agent_id: qualifiedAgentId }],
  );
  assert.deepEqual(
    db.rows("SELECT provider FROM pages_organizations WHERE organization_id = ?", organizationId),
    [{ provider: IDENTITY_PROVIDER.AUTHSU }],
  );
});

test("a conflict discards the fetched response and reads Authsu again", async (t) => {
  const issuer = "https://queue-conflict.auth.example";
  const loginId = "11111111-1111-4111-8111-111111111111";
  const deletedId = "22222222-2222-4222-8222-222222222222";
  const busyId = "33333333-3333-4333-8333-333333333333";
  const db = sqliteD1(t).open();
  const env = {
    DB: db,
    PAGES_AUTHSU_URL: issuer,
    PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
  };
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signedHint = (id) => {
    const header = encode({ alg: "RS256", kid: "key" });
    const payload = encode({ typ: "authsu.change.v1", v: 1, kind: "user", id });
    const input = `${header}.${payload}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  };
  const reads = new Map();
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) {
      return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256" }],
      });
    }
    const id = url.slice(`${issuer}/api/user/`.length);
    const count = (reads.get(id) ?? 0) + 1;
    reads.set(id, count);
    const principal = authsuPrincipal("user:authsu", id);
    if (id === busyId) {
      await upsertUserProfile(db, { principal, displayName: `Concurrent ${count}` });
      return Response.json({ id, name: "Stale", status: "active" });
    }
    if (id === loginId) {
      if (count === 1) {
        assert.equal(
          await insertUserProfileIfAbsent(db, { principal, displayName: "Login" }),
          true,
        );
        return Response.json({ id, name: "Stale", status: "active" });
      }
      return Response.json({ id, name: "Current", status: "active" });
    }
    assert.equal(id, deletedId);
    if (count === 1) {
      assert.equal(
        await compareAndSetProfile(
          db,
          { kind: "user", principal, displayName: null, pictureUrl: null, removed: true },
          null,
        ),
        true,
      );
      return Response.json({ id, name: "Deleted", status: "active" });
    }
    return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
  });
  const actions = [];
  const message = (id) => ({
    body: signedHint(id),
    ack: () => actions.push(`ack:${id}`),
    retry: () => actions.push(`retry:${id}`),
  });
  await handleAuthsuSyncQueue(
    { messages: [message(loginId), message(deletedId), message(busyId)] },
    env,
  );
  assert.deepEqual(actions, [`ack:${loginId}`, `ack:${deletedId}`, `retry:${busyId}`]);
  assert.equal(reads.get(loginId), 2);
  assert.equal(reads.get(deletedId), 2);
  assert.equal(reads.get(busyId), 3);
  assert.equal(
    (await getUserProfile(db, authsuPrincipal("user:authsu", loginId))).displayName,
    "Current",
  );
  assert.equal((await getUserProfile(db, authsuPrincipal("user:authsu", deletedId))).removed, true);
  assert.equal(
    (await getUserProfile(db, authsuPrincipal("user:authsu", busyId))).displayName,
    "Concurrent 3",
  );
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
  const db = sqliteD1(t).open();
  const env = {
    DB: db,
    PAGES_AUTHSU_URL: issuer,
    PAGES_AUTHSU_ADMIN_API_KEY: "admin-key-for-test",
  };
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signedHint = (id) => {
    const input = `${encode({ alg: "RS256", kid: "key" })}.${encode({ typ: "authsu.change.v1", v: 1, kind: "user", id })}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  };
  await upsertUserProfile(db, {
    principal: authsuPrincipal("user:authsu", userId),
    displayName: "Preserved Name",
  });
  const reads = new Map();
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`)
      return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256" }],
      });
    const id = url.slice(`${issuer}/api/user/`.length);
    reads.set(id, (reads.get(id) ?? 0) + 1);
    if (id === failId) return new Response("unavailable", { status: 503 });
    // Revoked user with blank name must preserve existing displayName rather than overwriting with "".
    return Response.json({ id, name: "   ", status: "revoked" });
  });

  const actions = [];
  const holds = [];
  const makeMsg = (label, body) => ({
    body,
    ack: () => actions.push(`ack:${label}`),
    retry: () => actions.push(`retry:${label}`),
  });
  await handleAuthsuSyncQueue(
    {
      messages: [
        makeMsg("u1", signedHint(userId)),
        makeMsg("bad", "not-a-jws"),
        makeMsg("u2", signedHint(userId)),
        makeMsg("f1", signedHint(failId)),
        makeMsg("f2", signedHint(failId)),
      ],
    },
    env,
    undefined,
    { waitUntil: (promise) => holds.push(promise) },
  );
  await Promise.all(holds);

  assert.deepEqual(actions, ["retry:bad", "ack:u1", "ack:u2", "retry:f1", "retry:f2"]);
  assert.equal(reads.get(userId), 1);
  assert.equal(reads.get(failId), 1);
  assert.equal(
    await readProfileRevision(db, {
      kind: "user",
      principal: authsuPrincipal("user:authsu", userId),
    }),
    2,
  );
  assert.deepEqual(await getUserProfile(db, authsuPrincipal("user:authsu", userId)), {
    principal: authsuPrincipal("user:authsu", userId),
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

test("failure logs classify fixed reason codes without leaking error messages", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const secret = "super-secret-value-never-logged";
  const cases = [
    [new AuthsuConfigError(secret), "config_invalid"],
    [new AuthsuUnavailable(503), "upstream_unavailable"],
    [new AuthsuProtocolError(secret), "protocol_error"],
    [new ProfileSyncConflictError(), "revision_conflict"],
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
  const active = {
    revision: 1,
    profile: { displayName: "Ada", pictureUrl: "https://img/a.png", removed: false },
  };
  assert.equal(profileDisplayChanged(null, active.profile), true);
  assert.equal(profileDisplayChanged(active, { ...active.profile }), false);
  assert.equal(
    profileDisplayChanged(active, { ...active.profile, displayName: "Ada Lovelace" }),
    true,
  );
  assert.equal(profileDisplayChanged(active, { ...active.profile, pictureUrl: null }), true);
  const tombstoned = { revision: 2, profile: { ...active.profile, removed: true } };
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
