import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { authenticate } from "./auth.mjs";
import { handleOAuth, oauthProtectedResourceMetadata } from "./oauth.mjs";
import {
  AuthsuActorInvalid,
  AuthsuIntrospectionUnavailable,
  authsuResource,
  introspectAccessToken,
  isAuthsuAccessToken,
} from "./authsu-resource.mjs";
import { authsuIdentity } from "./authsu-config.mjs";
import { membershipRecord, resetMembershipCache } from "./organization-memberships.mjs";
import worker from "./index.mjs";

const origin = "https://app.example";
const resource = `${origin}/mcp`;
const ada = { id: "0190a0b0-c0d0-7e0f-8a0b-0c0d0e0f1011", name: "Ada", orgId: "org-ada" };

class SqliteD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }
  prepare(sql) {
    const build = (values = []) => ({
      bind: (...next) => build(next),
      first: async () => this.sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ success: true, results: this.sqlite.prepare(sql).all(...values) }),
      run: async () => ({
        success: true,
        meta: { changes: Number(this.sqlite.prepare(sql).run(...values).changes) },
      }),
    });
    return build();
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const result = [];
      for (const statement of statements) result.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

async function fixture(t, extra = {}) {
  const authsu = await startLocalAuthsu();
  resetMembershipCache();
  const env = {
    DB: new SqliteD1(),
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-resource-fixture-secret-".repeat(3),
    PAGES_AUTHSU_URL: authsu.origin,
    ...extra,
  };
  const quiet = t.mock.method(console, "info", () => {});
  t.after(async () => {
    quiet.mock.restore();
    await authsu.close();
    env.DB.sqlite.close();
  });
  const config = authsuResource(env, new Request(`${origin}/`));
  return { env, authsu, config };
}

function mcp(token, { path = "/mcp", headers = {}, body } = {}) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: JSON.stringify(body ?? { jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

test("protected resource metadata names authsu as the authorization server", async (t) => {
  const f = await fixture(t);
  const expected = {
    resource,
    authorization_servers: [f.authsu.origin],
    scopes_supported: ["mcp:read", "mcp:write"],
    bearer_methods_supported: ["header"],
    resource_name: "Pages",
    resource_documentation: `${origin}/connect`,
  };
  assert.deepEqual(oauthProtectedResourceMetadata(f.env), expected);
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const response = await handleOAuth(new Request(origin + path), f.env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await response.json(), expected);
  }
});

test("a deployment without authsu keeps Pages as its own authorization server", async () => {
  const env = { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin };
  assert.deepEqual(oauthProtectedResourceMetadata(env).authorization_servers, [origin]);
  assert.equal(
    (await handleOAuth(new Request(`${origin}/.well-known/oauth-authorization-server`), env))
      .status,
    200,
  );
});

test("an authsu deployment serves no authorization server endpoints of its own", async (t) => {
  const f = await fixture(t);
  for (const [method, path] of [
    ["GET", "/.well-known/oauth-authorization-server"],
    ["GET", "/oauth/authorize"],
    ["POST", "/oauth/token"],
    ["POST", "/oauth/revoke"],
  ]) {
    const response = await handleOAuth(new Request(origin + path, { method }), f.env);
    assert.equal(response.status, 404, `${method} ${path}`);
  }
});

test("unauthenticated /mcp is challenged with the protected resource metadata", async (t) => {
  const f = await fixture(t);
  t.mock.method(globalThis, "fetch", () => assert.fail("a challenge must stay local"));
  const response = await worker.fetch(
    mcp(undefined, {
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      },
    }),
    f.env,
  );
  assert.equal(response.status, 401);
  assert.equal(
    response.headers.get("www-authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
  );
});

test("a live token is introspected for the MCP resource and becomes the person's identity", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.mcpToken(ada, { resource, agentId: "agent-7" });
  const identity = await authenticate(mcp(token), f.env);
  const asked = f.authsu.introspections();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].token, token);
  assert.equal(asked[0].resource, resource);
  assert.equal(asked[0].headers.authorization, undefined, "introspection sends no credential");
  assert.match(asked[0].headers["content-type"], /^application\/x-www-form-urlencoded/);
  // The person's own principal, the one a browser sign-in makes.
  assert.equal(
    identity.principal,
    authsuIdentity({ namespace: "user:authsu" }, { sub: ada.id }).principal,
  );
  assert.equal(identity.namespace, "user:authsu");
  assert.equal(identity.credentialKind, "oauth");
  assert.equal(identity.canWrite, true);
  assert.equal(identity.canShare, false);
  assert.ok(identity.expiresAt > Date.now());
  // The organization is recorded as evidence for the person.
  const record = await membershipRecord(f.env, identity.principal);
  assert.deepEqual(
    record.organizations.map(({ id }) => id),
    [ada.orgId],
  );
});

test("read-only tokens cannot write, and a token with no Pages scope is refused", async (t) => {
  const f = await fixture(t);
  const reader = f.authsu.mcpToken(ada, { resource, scope: "mcp:read" });
  assert.equal((await authenticate(mcp(reader.token), f.env)).canWrite, false);
  const unrelated = f.authsu.mcpToken(ada, { resource, scope: "profile org:read" });
  await assert.rejects(authenticate(mcp(unrelated.token), f.env), {
    status: 403,
    code: "oauth_insufficient_scope",
  });
});

test("a token for another resource, a revoked grant and an expired token are refused with 401", async (t) => {
  const f = await fixture(t);
  const other = f.authsu.mcpToken(ada, { resource: `${origin}` });
  await assert.rejects(authenticate(mcp(other.token), f.env), {
    status: 401,
    code: "oauth_invalid_token",
  });
  const revoked = f.authsu.mcpToken(ada, { resource });
  await authenticate(mcp(revoked.token), f.env);
  revoked.revoke();
  await assert.rejects(authenticate(mcp(revoked.token), f.env), {
    status: 401,
    code: "oauth_invalid_token",
  });
  const account = f.authsu.mcpToken({ ...ada, id: "gone" }, { resource });
  await authenticate(mcp(account.token), f.env);
  f.authsu.revoke("gone");
  await assert.rejects(authenticate(mcp(account.token), f.env), { status: 401 });
  const short = f.authsu.mcpToken(ada, { resource, seconds: -1 });
  await assert.rejects(authenticate(mcp(short.token), f.env), { status: 401 });
});

test("every request asks authsu again, so revoking takes effect at once", async (t) => {
  const f = await fixture(t);
  const { token, revoke } = f.authsu.mcpToken(ada, { resource });
  await authenticate(mcp(token), f.env);
  await authenticate(mcp(token), f.env);
  assert.equal(f.authsu.introspections().length, 2);
  revoke();
  await assert.rejects(authenticate(mcp(token), f.env), { status: 401 });
  assert.equal(f.authsu.introspections().length, 3);
});

test("a bearer that isn't shaped like an authsu token is never sent to authsu", async (t) => {
  const f = await fixture(t);
  for (const bad of ["susu_at_short", "susu_key_" + "a".repeat(43), "susu_at_" + "!".repeat(43)])
    assert.equal(isAuthsuAccessToken(bad), false, bad);
  await assert.rejects(authenticate(mcp("susu_at_short"), f.env), { status: 401 });
  assert.equal(f.authsu.introspections().length, 0);
});

test("an authsu token reaches the MCP routes and nothing else", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.mcpToken(ada, { resource });
  for (const path of ["/api/sync", "/api/connect", "/api/auth/grants", "/api/pages/x/assets"]) {
    await assert.rejects(authenticate(mcp(token, { path }), f.env), {
      status: 403,
      reason: "credential_scope",
    });
  }
  assert.equal(f.authsu.introspections().length, 0, "refused before authsu is asked");
  for (const path of ["/mcp", "/internal/catalog", "/internal/tool"])
    assert.equal((await authenticate(mcp(token, { path }), f.env)).credentialKind, "oauth");
});

test("an authsu outage is a retryable 503, never a verdict on the token", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.mcpToken(ada, { resource });
  for (const answer of [
    (_req, res) => res.writeHead(500).end("boom"),
    (_req, res) => res.writeHead(302, { location: "https://evil.example/" }).end(),
    (_req, res) => res.writeHead(200).end("not json"),
    (_req, res) => res.writeHead(200).end(JSON.stringify({ active: "yes" })),
    (_req, res) => res.writeHead(200).end(JSON.stringify([])),
    (_req, res) => res.writeHead(200).end("x".repeat(64 * 1024)),
  ]) {
    f.authsu.respondIntrospection(answer);
    await assert.rejects(authenticate(mcp(token), f.env), {
      status: 503,
      code: "sign_in_unavailable",
      retryable: true,
    });
  }
  // The token was fine all along.
  assert.equal((await authenticate(mcp(token), f.env)).credentialKind, "oauth");
});

test("an active answer that doesn't match the question is not trusted", async (t) => {
  const f = await fixture(t);
  const base = {
    active: true,
    sub: ada.id,
    act: { sub: "a" },
    scope: "mcp:read",
    aud: resource,
    iss: f.authsu.origin,
    exp: Math.floor(Date.now() / 1000) + 300,
  };
  for (const answer of [
    { ...base, aud: origin },
    { ...base, iss: "https://elsewhere.example" },
    { ...base, sub: "" },
    { ...base, sub: undefined },
    { ...base, exp: Math.floor(Date.now() / 1000) - 1 },
    { ...base, exp: undefined },
  ]) {
    f.authsu.respondIntrospection((_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer)),
    );
    await assert.rejects(introspectAccessToken(f.config, "susu_at_" + "a".repeat(43)), (error) => {
      assert.ok(error instanceof AuthsuIntrospectionUnavailable);
      return true;
    });
  }
});

const liveAnswer = (f, extra) => ({
  active: true,
  sub: ada.id,
  scope: "mcp:read mcp:write",
  aud: resource,
  iss: f.authsu.origin,
  exp: Math.floor(Date.now() / 1000) + 300,
  ...extra,
});

test("a live token that names no usable agent is refused as an auth failure, not an outage", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.mcpToken(ada, { resource });
  // The (user, agent) pair is a hard boundary: one half is never enough. Every
  // grant has an agent, so an answer without a usable `act.sub` is not the
  // person alone, and a retry cannot repair it.
  for (const act of [
    undefined,
    {},
    { sub: "" },
    { sub: 7 },
    { sub: null },
    "agent-1",
    ["agent-1"],
    { sub: "x".repeat(257) },
    // The old extension member is not an actor.
    { agent_id: "agent-1" },
  ]) {
    const body = liveAnswer(f, { act, agent_id: "agent-1" });
    // The override answers one question, so it is set again before each.
    const answerWith = () =>
      f.authsu.respondIntrospection((_req, res) =>
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body)),
      );
    answerWith();
    await assert.rejects(
      introspectAccessToken(f.config, "susu_at_" + "a".repeat(43)),
      (error) => {
        assert.ok(error instanceof AuthsuActorInvalid, JSON.stringify(act));
        assert.ok(!(error instanceof AuthsuIntrospectionUnavailable));
        return true;
      },
      JSON.stringify(act),
    );
    answerWith();
    await assert.rejects(
      authenticate(mcp(token), f.env),
      { status: 401, code: "oauth_invalid_token", reason: "credential_invalid" },
      JSON.stringify(act),
    );
    answerWith();
    const response = await worker.fetch(mcp(token), f.env);
    assert.equal(response.status, 401, JSON.stringify(act));
    assert.match(response.headers.get("www-authenticate"), /^Bearer resource_metadata="/);
  }
  // An answer for another audience is checked first: it is authsu failing the
  // question, whatever its actor says.
  const wrong = liveAnswer(f, { aud: origin, act: undefined });
  f.authsu.respondIntrospection((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(wrong)),
  );
  await assert.rejects(introspectAccessToken(f.config, "susu_at_" + "a".repeat(43)), {
    name: "AuthsuIntrospectionUnavailable",
  });
});

test("a missing organization doesn't make a live token unusable, and the actor is act.sub", async (t) => {
  const f = await fixture(t);
  f.authsu.respondIntrospection((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        active: true,
        sub: ada.id,
        act: { sub: "agent-7", act: { sub: "earlier-actor" } },
        // The old extension member is not read.
        agent_id: "agent-old",
        scope: "mcp:read mcp:write openid",
        aud: resource,
        iss: f.authsu.origin,
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    ),
  );
  const answer = await introspectAccessToken(f.config, "susu_at_" + "a".repeat(43));
  assert.equal(answer.active, true);
  assert.equal(answer.actorId, "agent-7");
  assert.equal("agentId" in answer, false);
  assert.equal(answer.organizationId, null);
  // Only the scopes this resource defines are kept.
  assert.deepEqual([...answer.scopes].sort(), ["mcp:read", "mcp:write"]);
});

test("the agent authsu names is the identity's actor, and the person stays the principal", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.mcpToken(ada, { resource, agentId: "agent-7" });
  const identity = await authenticate(mcp(token), f.env);
  assert.deepEqual(identity.actor, { id: "agent-7" });
  assert.equal(
    identity.principal,
    authsuIdentity({ namespace: "user:authsu" }, { sub: ada.id }).principal,
  );
  // Two agents of one person are two actors under one principal.
  const other = f.authsu.mcpToken(ada, { resource, agentId: "agent-8" });
  const second = await authenticate(mcp(other.token), f.env);
  assert.deepEqual(second.actor, { id: "agent-8" });
  assert.equal(second.principal, identity.principal);
});

test("what the client says about itself never sets or changes the actor", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.mcpToken(ada, { resource, agentId: "agent-7" });
  const spoofed = await authenticate(
    mcp(token, {
      headers: {
        "x-pages-agent": "agent-99",
        "x-pages-actor": "agent-99",
        "x-pages-driver": "Browser",
      },
    }),
    f.env,
  );
  assert.deepEqual(spoofed.actor, { id: "agent-7" });
  // The header is the client's word: it is not read, not kept, and the driver
  // is the host's label for an agent token.
  assert.equal(spoofed.agent, undefined);
  assert.equal(spoofed.driver, "Agent");
  assert.equal(spoofed.clientProvenance, undefined);
});

test("the gateway answers an invalid token with the reconnect challenge", async (t) => {
  const f = await fixture(t);
  const { token, revoke } = f.authsu.mcpToken(ada, { resource });
  revoke();
  const response = await worker.fetch(mcp(token), f.env);
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate"), /^Bearer resource_metadata="/);
});

/** The tool names `tools/list` returned over the gateway for `token`. */
async function listedToolNames(f, token) {
  const response = await worker.fetch(mcp(token), f.env);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result.tools.map((tool) => tool.name);
}

const SHARE_TOOLS = [
  "get_page_access",
  "manage_page_access",
  "get_project_access",
  "manage_project_access",
];

test("an authsu token never sees the share-gated tools: no mcp:* scope shares", async (t) => {
  const f = await fixture(t);
  // The scope authsu defines for /mcp stops at read and write, so canShare is
  // false whichever of them a token holds, and tools/list omits sharing tools
  // exactly as for a Pages OAuth token without pages:share.
  for (const scope of ["mcp:read", "mcp:read mcp:write"]) {
    const { token } = f.authsu.mcpToken(ada, { resource, scope });
    const names = await listedToolNames(f, token);
    assert.ok(names.includes("read_page"), scope);
    for (const name of SHARE_TOOLS) assert.ok(!names.includes(name), `${scope} lists ${name}`);
    assert.equal((await authenticate(mcp(token), f.env)).canShare, false, scope);
  }
});

test("calling a hidden sharing tool with an authsu token is refused with the authsu challenge", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.mcpToken(ada, { resource, scope: "mcp:read mcp:write" });
  const response = await worker.fetch(
    mcp(token, {
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "get_page_access",
          arguments: { page_id: "33333333-3333-4333-8333-333333333333" },
        },
      },
    }),
    f.env,
  );
  const { result } = await response.json();
  assert.equal(result.isError, true);
  const challenge = result._meta["mcp/www_authenticate"][0];
  assert.match(challenge, /error="insufficient_scope"/);
  // authsu defines no sharing scope here, so the challenge asks only for the
  // mcp:* scopes it does define.
  assert.match(challenge, /scope="mcp:read"/);
  assert.doesNotMatch(challenge, /pages:share/);
});

test("an unusable authsu setting answers a named 500 before any token is read, not a retryable 503", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.mcpToken(ada, { resource });
  const logged = t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", () => assert.fail("a misconfigured deployment asks no one"));
  for (const bad of [
    { PAGES_AUTHSU_URL: "not a url" },
    { PAGES_AUTHSU_URL: "http://auth.example" },
    { PAGES_AUTHSU_RESOURCE: "https://elsewhere.example" },
  ]) {
    const response = await worker.fetch(mcp(token), { ...f.env, ...bad });
    // A setting only the operator can repair is a 500 that names the setting
    // in the log. A 503 `sign_in_unavailable` is for an authsu outage, which a
    // client retries; retrying this one never helps.
    assert.equal(response.status, 500, JSON.stringify(bad));
    assert.equal((await response.json()).code, "server_misconfigured");
  }
  const events = logged.mock.calls.map((call) => call.arguments[1]?.event);
  assert.deepEqual(events, Array(3).fill("config.authsu_invalid"));
  assert.equal(f.authsu.introspections().length, 0);
});
