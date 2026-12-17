import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { authenticate } from "./auth.ts";
import { authsuClientDocument, authsuPrincipal, authsuSignIn } from "./authsu-config.ts";
import { authsuDirectory } from "./authsu-directory.ts";
import { storeGrant } from "./authsu-grant.ts";
import { authsuProfiles } from "./authsu-profiles.ts";
import {
  PROFILE_UNAVAILABLE,
  resetProfileCache,
  resolveProfiles,
  resolveProfilesDetailed,
  subjectKey,
} from "./profiles.ts";
import { authorOf } from "../model/author.ts";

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

beforeEach(() => resetProfileCache());

const PAGES = "https://pages.example";
const CLIENT_SECRET = "pages-authsu-client-secret-fixture-0123456789";
const ORG = "org-acme";
const ada = { id: "0190a0b0-0000-7000-8000-00000000a001", name: "Ada Lovelace", orgId: ORG };
const bob = { id: "0190a0b0-0000-7000-8000-00000000a002", name: "Bob Ng", orgId: ORG };
const cyd = { id: "0190a0b0-0000-7000-8000-00000000a003", name: "Cyd", orgId: "org-other" };
const principalOf = (account) => authsuPrincipal("user:authsu", account.id);

/** A fixture authsu with seeded accounts, agents and organizations, and a
 * stored grant for each account in `signedIn`. */
async function world(t, { accounts = [ada, bob], signedIn = accounts, agents, orgs } = {}) {
  const authsu = await startLocalAuthsu({
    appClientSecret: CLIENT_SECRET,
    appOrigin: PAGES,
    agents,
    orgs,
  });
  const db = new SqliteD1();
  const env = {
    DB: db,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: PAGES,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-profiles-fixture-secret-".repeat(3),
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: CLIENT_SECRET,
  };
  const config = authsuSignIn(env, { url: PAGES });
  t.after(async () => {
    await authsu.close();
    db.sqlite.close();
  });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) =>
    String(url) === config.clientId
      ? Promise.resolve(Response.json(authsuClientDocument(config)))
      : realFetch(url, init),
  );
  const signIn = async (account) => {
    authsu.signIn(account);
    const authorize = new URL(`${authsu.origin}/oauth/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: config.clientId,
      redirect_uri: config.callback,
      scope: "openid email profile offline_access",
      resource: config.resource,
      state: "s".repeat(43),
      nonce: "n".repeat(43),
      code_challenge_method: "S256",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    }).toString();
    const redirect = await realFetch(authorize, { redirect: "manual" });
    const code = new URL(redirect.headers.get("location")).searchParams.get("code");
    const answer = await realFetch(`${authsu.origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        code,
        redirect_uri: config.callback,
        code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        resource: config.resource,
      }),
    });
    const tokens = await answer.json();
    assert.equal(answer.status, 200, JSON.stringify(tokens));
    await storeGrant(env, config, principalOf(account), account.id, tokens);
  };
  for (const account of signedIn) await signIn(account);
  const source = authsuProfiles(env);
  return { authsu, env, db, config, source, signIn };
}

const person = (account) => ({ kind: "person", principal: principalOf(account) });
const agentOf = (owner, actorId) => ({
  kind: "agent",
  principal: principalOf(owner),
  actorId,
});
const orgVia = (id, via) => ({ kind: "organization", id, via: principalOf(via) });
const grantRows = (w) => w.db.sqlite.prepare("SELECT * FROM authsu_user_grants").all();

test("the source's ttl is five minutes", async (t) => {
  const w = await world(t);
  assert.equal(w.source.ttlMs, 300_000);
  assert.equal(authsuDirectory(w.env).profiles.ttlMs, 300_000);
});

test("a person, their agent and their organization are each read with the right grant", async (t) => {
  const w = await world(t, {
    agents: [{ id: "agent-1", ownerId: ada.id, name: "Helper", picture: undefined }],
    orgs: { [ORG]: "Acme Inc" },
  });
  const got = await w.source.fetch([
    person(ada),
    person(bob),
    agentOf(ada, "agent-1"),
    orgVia(ORG, bob),
  ]);
  assert.deepEqual(got.get(subjectKey(person(ada))), { name: "Ada Lovelace", picture: null });
  assert.deepEqual(got.get(subjectKey(person(bob))), { name: "Bob Ng", picture: null });
  assert.deepEqual(got.get(subjectKey(agentOf(ada, "agent-1"))), { name: "Helper", picture: null });
  assert.deepEqual(got.get(subjectKey(orgVia(ORG, bob))), { name: "Acme Inc", picture: null });

  const reads = w.authsu.apiRequests();
  assert.deepEqual(reads.map((r) => r.path).sort(), [
    "/api/agent/agent-1",
    `/api/org/${ORG}`,
    "/api/profile",
    "/api/profile",
  ]);
  // Every read carried an exchanged token.
  assert.ok(reads.every((r) => r.authorization.startsWith("Bearer susu_at_")));
  assert.ok(w.authsu.exchanges().some((e) => e.grant_type.includes("token-exchange")));
  // The exchange asked for the two new scopes.
  assert.ok(
    w.authsu
      .exchanges()
      .every(
        (e) =>
          e.grant_type !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
          e.scope === "org:read directory:read profile:read agent:read",
      ),
  );
});

test("an organization is read with the member named by via, not the viewer", async (t) => {
  const w = await world(t, { orgs: { [ORG]: "Acme Inc" } });
  // cyd is in another organization: authsu refuses her the read (403), which
  // is skipped without dropping anything else.
  await w.signIn(cyd);
  const got = await w.source.fetch([orgVia(ORG, cyd), orgVia(ORG, ada)]);
  assert.equal(got.has(subjectKey(orgVia(ORG, cyd))), true, "key is the org, not the via");
  assert.equal(got.get("org:" + ORG).name, "Acme Inc");
});

test("an owner without a grant is unavailable, and the rest are still read", async (t) => {
  const w = await world(t, { signedIn: [ada] }); // bob never signed in
  const got = await w.source.fetch([person(bob), person(ada), agentOf(bob, "agent-9")]);
  assert.equal(got.get(subjectKey(person(bob))), PROFILE_UNAVAILABLE);
  assert.equal(got.get(subjectKey(agentOf(bob, "agent-9"))), PROFILE_UNAVAILABLE);
  assert.equal(got.get(subjectKey(person(ada))).name, "Ada Lovelace");
  assert.equal(
    w.authsu.apiRequests().filter((r) => r.path.startsWith("/api/agent/")).length,
    0,
    "no call was made for an owner with no grant",
  );
});

test("a missing grant is final for this lookup without caching the absence", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  const first = await resolveProfilesDetailed(w.env, [person(bob)], { source: w.source });
  assert.equal(first.complete, true);
  assert.deepEqual(first.unavailable, [person(bob)]);
  assert.deepEqual(first.absent, []);
  assert.deepEqual(first.failed, []);
  assert.equal(first.retryAfterMs, undefined);

  await w.signIn(bob);
  const next = await resolveProfilesDetailed(w.env, [person(bob)], { source: w.source });
  assert.equal(next.profiles.get(subjectKey(person(bob))).name, "Bob Ng");
});

test("a revoked account is skipped", async (t) => {
  const w = await world(t);
  w.authsu.revoke(bob.id);
  const got = await w.source.fetch([person(ada), person(bob)]);
  assert.deepEqual([...got.keys()], [subjectKey(person(ada))]);
});

test("a 401 drops the cached API token and skips the subject; the next read exchanges again", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  const exchanges = () =>
    w.authsu.exchanges().filter((e) => e.grant_type.includes("token-exchange")).length;
  await w.source.fetch([person(ada)]);
  assert.equal(exchanges(), 1);
  assert.ok(grantRows(w)[0].api_sealed, "the API token is cached");

  w.authsu.respondApi((_req, res) => res.writeHead(401).end("{}"));
  assert.equal((await w.source.fetch([person(ada)])).size, 0);
  assert.equal(grantRows(w)[0].api_sealed, null, "the refused token was dropped");

  const got = await w.source.fetch([person(ada)]);
  assert.equal(got.get(subjectKey(person(ada))).name, "Ada Lovelace");
  assert.equal(exchanges(), 2);
});

test("a 403 also drops the token and skips", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  await w.source.fetch([person(ada)]);
  w.authsu.respondApi((_req, res) => res.writeHead(403).end("{}"));
  assert.equal((await w.source.fetch([person(ada)])).size, 0);
  assert.equal(grantRows(w)[0].api_sealed, null);
});

test("an agent that is not the owner's, or is gone, is absent (404)", async (t) => {
  const w = await world(t, {
    agents: [{ id: "agent-1", ownerId: bob.id, name: "Bob's helper" }],
  });
  const mine = agentOf(ada, "agent-1"); // exists, but bob's: authsu says 404
  const nobody = agentOf(ada, "agent-404");
  const got = await w.source.fetch([mine, nobody]);
  assert.equal(got.get(subjectKey(mine)), null);
  assert.equal(got.get(subjectKey(nobody)), null);
  assert.equal(got.size, 2);
  // The person and organization 404s are not "gone": they are skipped.
  w.authsu.respondApi((_req, res) => res.writeHead(404).end("{}"));
  assert.equal((await w.source.fetch([person(ada)])).size, 0);
});

test("a 5xx or a network failure skips the subject and is not remembered", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  w.authsu.respondApi((_req, res) => res.writeHead(503).end("{}"));
  assert.equal((await w.source.fetch([person(ada)])).size, 0);
  assert.ok(grantRows(w)[0].api_sealed, "a 5xx leaves the token alone");

  w.authsu.respondApi((req) => req.socket.destroy());
  assert.equal((await w.source.fetch([person(ada)])).size, 0);

  assert.equal(
    (await w.source.fetch([person(ada)])).get(subjectKey(person(ada))).name,
    "Ada Lovelace",
  );
});

test("invalid JSON is omitted; a response naming nothing is unavailable", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  for (const body of [
    "not json",
    "[]",
    "{}",
    JSON.stringify({ name: "  " }),
    JSON.stringify({ name: "a@b.example" }),
  ]) {
    w.authsu.respondApi((_req, res) => res.writeHead(200).end(body));
    const got = await w.source.fetch([person(ada)]);
    assert.equal(
      got.get(subjectKey(person(ada))),
      body === "not json" ? undefined : PROFILE_UNAVAILABLE,
      body,
    );
  }
});

test("a picture is kept only on the issuer's origin; sprites and monograms are null", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  const issuer = w.authsu.origin;
  const cases = [
    [`${issuer}/api/pictures/ada.png?size=256`, `${issuer}/api/pictures/ada.png?size=256`],
    ["https://elsewhere.example/ada.png", null],
    ["http://elsewhere.example/ada.png", null],
    [`${issuer.replace("127.0.0.1", "localhost")}/ada.png`, null],
    ["sprite:fox", null],
    ["monogram:blue:AL", null],
    ["", null],
    [7, null],
  ];
  for (const [picture, expected] of cases) {
    w.authsu.respondApi((_req, res) =>
      res.writeHead(200).end(JSON.stringify({ id: ada.id, name: "Ada", picture })),
    );
    const got = await w.source.fetch([person(ada)]);
    assert.deepEqual(
      got.get(subjectKey(person(ada))),
      { name: "Ada", picture: expected },
      String(picture),
    );
  }
});

test("an account picture served by the fixture reaches the profile", async (t) => {
  const picture = (origin) => `${origin}/api/pictures/ada/256`;
  const w = await world(t, { signedIn: [] });
  const account = { ...ada, picture: picture(w.authsu.origin) };
  await w.signIn(account);
  const got = await w.source.fetch([person(account)]);
  assert.deepEqual(got.get(subjectKey(person(account))), {
    name: "Ada Lovelace",
    picture: picture(w.authsu.origin),
  });
});

test("a seeded sprite or monogram picture reaches the profile as authsu's public image URL", async (t) => {
  const w = await world(t, { signedIn: [] });
  const issuer = w.authsu.origin;
  const account = { ...ada, picture: "sprite:courier" };
  await w.signIn(account);
  const got = await w.source.fetch([person(account)]);
  assert.deepEqual(got.get(subjectKey(person(account))), {
    name: "Ada Lovelace",
    picture: `${issuer}/picture/sprite?variant=courier`,
  });
});

test("a seeded agent sprite or monogram picture reaches its owner's read as a public image URL", async (t) => {
  const issuerFor = (w) => w.authsu.origin;
  const w = await world(t, {
    agents: [
      { id: "agent-1", ownerId: ada.id, name: "Helper", picture: "sprite:cape" },
      { id: "agent-2", ownerId: ada.id, name: "Painter", picture: "monogram:cobalt:AK" },
    ],
  });
  const issuer = issuerFor(w);
  const got = await w.source.fetch([agentOf(ada, "agent-1"), agentOf(ada, "agent-2")]);
  assert.deepEqual(got.get(subjectKey(agentOf(ada, "agent-1"))), {
    name: "Helper",
    picture: `${issuer}/picture/sprite?variant=cape`,
  });
  assert.deepEqual(got.get(subjectKey(agentOf(ada, "agent-2"))), {
    name: "Painter",
    picture: `${issuer}/picture/monogram?text=AK&theme=cobalt`,
  });
});

test("an actor or organization id that is not a safe path segment is never requested", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  const got = await w.source.fetch([
    agentOf(ada, "../org/x"),
    agentOf(ada, "a/b"),
    orgVia("a?b", ada),
    orgVia("", ada),
  ]);
  assert.equal(got.size, 4);
  assert.ok([...got.values()].every((value) => value === PROFILE_UNAVAILABLE));
  assert.equal(w.authsu.apiRequests().length, 0);
});

test("reads run at most six at a time", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  await w.source.fetch([person(ada)]); // exchange once so each probe is a bare read
  let active = 0;
  let peak = 0;
  const release = [];
  const fetcher = async (url, init) => {
    if (!String(url).includes("/api/agent/")) return fetch(url, init);
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => release.push(resolve));
    active--;
    return new Response("{}", { status: 404 });
  };
  const source = authsuProfiles(w.env, fetcher);
  const agents = Array.from({ length: 14 }, (_, i) => agentOf(ada, `agent-${i}`));
  const pending = source.fetch(agents);
  // Wait, without releasing anything, until the lanes have all started.
  for (let round = 0; round < 500 && active < 6; round++)
    await new Promise((resolve) => setTimeout(resolve, 2));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(active, 6, "six reads in flight, the rest queued");
  let done = false;
  pending.then(() => (done = true));
  for (let round = 0; round < 500 && !done; round++) {
    release.splice(0).forEach((fn) => fn());
    await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(active <= 6);
  }
  assert.equal(peak, 6);
  assert.equal((await pending).size, 14);
});

test("a deployment with no usable origin, or no client secret, resolves nothing", async (t) => {
  const w = await world(t, { signedIn: [ada] });
  const { NOTEBOOK_CLOUD_PUBLIC_ORIGIN, ...noOrigin } = w.env;
  assert.ok(NOTEBOOK_CLOUD_PUBLIC_ORIGIN);
  assert.equal((await authsuProfiles(noOrigin).fetch([person(ada)])).size, 0);
  const noSecret = { ...w.env, PAGES_AUTHSU_CLIENT_SECRET: undefined };
  assert.equal(
    (await authsuProfiles(noSecret).fetch([person(ada)])).get(subjectKey(person(ada))),
    PROFILE_UNAVAILABLE,
  );
  assert.equal(w.authsu.apiRequests().length, 0);
});

test("resolveProfiles reaches authsu through the deployment's directory", async (t) => {
  const w = await world(t, { orgs: { [ORG]: "Acme Inc" } });
  // PAGES_AUTHSU_URL alone selects authsu; no source is passed.
  const got = await resolveProfiles(w.env, [person(ada), orgVia(ORG, ada)]);
  assert.equal(got.get(subjectKey(person(ada))).name, "Ada Lovelace");
  assert.equal(got.get("org:" + ORG).name, "Acme Inc");
  // A second call is served from the cache.
  const before = w.authsu.apiRequests().length;
  await resolveProfiles(w.env, [person(ada), orgVia(ORG, ada)]);
  assert.equal(w.authsu.apiRequests().length, before);
});

/** A bearer `/mcp` request authenticated as `account`'s agent, same shape as
 * authsu-resource.test.mjs's `mcp()`. */
const mcpRequest = (token) =>
  new Request(`${PAGES}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

test("an authsu OAuth/agent identity gets the live name authenticate() resolves, absent when the profile can't be read", async (t) => {
  const w = await world(t, { signedIn: [ada] }); // bob never signed in
  // ada signed in, so a stored grant can read her name.
  const { token } = w.authsu.appToken(ada, { agentId: "agent-7", scope: "pages:read" });
  const identity = await authenticate(mcpRequest(token), w.env);
  assert.equal(identity.principal, principalOf(ada));
  assert.equal(identity.driver, "Agent");
  assert.equal(identity.displayName, "Ada Lovelace");
  // A comment the identity writes stores that live name as author.displayName,
  // never the principal (model/author.ts authorOf).
  const author = authorOf(identity);
  assert.equal(author.displayName, "Ada Lovelace");
  assert.notEqual(author.displayName, identity.principal);
  assert.deepEqual(author, {
    principal: principalOf(ada),
    displayName: "Ada Lovelace",
    driver: "Agent",
    actor: { id: "agent-7" },
  });

  // bob never signed in, so authsuProfiles has no grant to read his name
  // with: the identity carries no displayName, never the principal.
  const { token: bobToken } = w.authsu.appToken(bob, { agentId: "agent-9", scope: "pages:read" });
  const bobIdentity = await authenticate(mcpRequest(bobToken), w.env);
  assert.equal(bobIdentity.principal, principalOf(bob));
  assert.equal("displayName" in bobIdentity, false);
  assert.equal("displayName" in authorOf(bobIdentity), false);
});

test("the gateway's 50 people and 50 agents resolve together through authsu, none dropped", async (t) => {
  const accounts = Array.from({ length: 50 }, (_, i) => ({
    id: `0190a0b0-0000-7000-8000-${String(i + 1).padStart(12, "0")}`,
    name: `Person ${i}`,
    orgId: ORG,
  }));
  const agents = accounts.map((owner, i) => ({
    id: `agent-${i}`,
    ownerId: owner.id,
    name: `Agent ${i}`,
  }));
  const w = await world(t, { accounts, agents });
  const subjects = [
    ...accounts.map(person),
    ...accounts.map((owner, i) => agentOf(owner, `agent-${i}`)),
  ];
  const result = await resolveProfilesDetailed(w.env, subjects);
  assert.equal(result.profiles.size, 100);
  assert.equal(result.complete, true);
  assert.deepEqual(result.omitted, []);
  assert.equal(result.profiles.get(subjectKey(agentOf(accounts[49], "agent-49"))).name, "Agent 49");
  assert.equal(result.profiles.get(subjectKey(person(accounts[49]))).name, "Person 49");
});

test("resolving 100 subjects keeps at most six authsu profile reads in flight in total", async (t) => {
  const accounts = Array.from({ length: 50 }, (_, i) => ({
    id: `0190a0b0-0000-7000-8000-${String(i + 100).padStart(12, "0")}`,
    name: `Person ${i}`,
    orgId: ORG,
  }));
  const agents = accounts.map((owner, i) => ({
    id: `agent-${i}`,
    ownerId: owner.id,
    name: `A${i}`,
  }));
  const w = await world(t, { accounts, agents });
  // Warm every owner's API token so each subject is exactly one profile read.
  await w.source.fetch(accounts.map(person));
  resetProfileCache();
  let active = 0;
  let peak = 0;
  const fetcher = async (url, init) => {
    if (!/\/api\/(profile|agent\/)/.test(String(url))) return fetch(url, init);
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 3));
      return await fetch(url, init);
    } finally {
      active--;
    }
  };
  const source = authsuProfiles(w.env, fetcher);
  const subjects = [
    ...accounts.map(person),
    ...accounts.map((owner, i) => agentOf(owner, `agent-${i}`)),
  ];
  const result = await resolveProfilesDetailed(w.env, subjects, { source, budgetMs: 10_000 });
  assert.equal(result.profiles.size, 100);
  assert.ok(peak <= 6, `${peak} profile reads were in flight at once`);
});
