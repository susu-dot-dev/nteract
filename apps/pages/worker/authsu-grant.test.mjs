import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openServerSecret, sealServerSecret } from "@nteract/session";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { authsuSignIn, authsuClientDocument } from "./authsu-config.ts";
import {
  ACCESS_MIN_REMAINING_MS,
  API_MIN_REMAINING_MS,
  LEASE_MS,
  POLL_MS,
  WAIT_MS,
  authsuApiToken,
  dropApiToken,
  grantAccessToken,
  adoptGrant,
  refreshStep,
  storeGrant,
} from "./authsu-grant.ts";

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

// --- the transition function ---------------------------------------------

const row = (overrides = {}) => ({
  generation: 3,
  accessFresh: false,
  leaseFree: true,
  ...overrides,
});
const reading = (overrides = {}) => ({
  name: "reading",
  waitedMs: 0,
  baseline: null,
  ...overrides,
});
const GRANT = { refreshToken: "r", accessToken: "a", accessExpiresAtMs: 1, subject: "s" };
const NEXT = { ...GRANT, accessToken: "a2" };
const STATES = {
  reading: reading(),
  readingAfterWait: reading({ waitedMs: 300, baseline: 3 }),
  claiming: { name: "claiming", generation: 3, grant: GRANT },
  refreshing: { name: "refreshing", generation: 3, grant: GRANT },
  waiting: { name: "waiting", waitedMs: 0, baseline: 3 },
  ready: { name: "ready", generation: 3, grant: GRANT },
  missing: { name: "missing" },
  revoked: { name: "revoked" },
  unavailable: { name: "unavailable" },
};
const BOOM = new Error("boom");
const read = (overrides) => ({ type: "read", row: row(overrides), grant: GRANT });
const EVENTS = {
  readNone: { type: "read", row: null },
  readStale: read(),
  readFresh: read({ accessFresh: true }),
  readHeld: read({ leaseFree: false }),
  readMoved: read({ generation: 4, accessFresh: true }),
  readMovedStale: read({ generation: 4 }),
  claimWon: { type: "claim", won: true },
  claimLost: { type: "claim", won: false },
  refreshedStored: { type: "refreshed", stored: true, grant: NEXT },
  refreshedFenced: { type: "refreshed", stored: false },
  refused: { type: "refused" },
  failed: { type: "failed", error: BOOM },
  slept: { type: "slept", ms: POLL_MS },
  sleptLast: { type: "slept", ms: WAIT_MS },
};

/** Every state against every event: the expected next state, or "rejected" for
 * an event that does not apply and leaves the state as it is. */
const TABLE = {
  reading: {
    readNone: { name: "missing" },
    readStale: { name: "claiming", generation: 3, grant: GRANT },
    readFresh: { name: "ready", generation: 3, grant: GRANT },
    readHeld: { name: "waiting", waitedMs: 0, baseline: 3 },
    // A first read has no baseline to have moved from: fresh is simply fresh.
    readMoved: { name: "ready", generation: 4, grant: GRANT },
    readMovedStale: { name: "claiming", generation: 4, grant: GRANT },
  },
  readingAfterWait: {
    readNone: { name: "missing" },
    // The holder let go without writing (it failed, or its lease ran out):
    // the waiter takes over instead of waiting out its five seconds.
    readStale: { name: "claiming", generation: 3, grant: GRANT },
    readFresh: { name: "ready", generation: 3, grant: GRANT },
    readHeld: { name: "waiting", waitedMs: 300, baseline: 3 },
    readMoved: { name: "ready", generation: 4, grant: GRANT },
    readMovedStale: { name: "claiming", generation: 4, grant: GRANT },
  },
  claiming: {
    claimWon: { name: "refreshing", generation: 3, grant: GRANT },
    claimLost: { name: "reading", waitedMs: 0, baseline: 3 },
  },
  refreshing: {
    refreshedStored: { name: "ready", generation: 4, grant: NEXT },
    refreshedFenced: { name: "reading", waitedMs: 0, baseline: 3 },
    refused: { name: "revoked" },
    failed: { name: "unavailable", error: BOOM },
  },
  waiting: {
    slept: { name: "reading", waitedMs: POLL_MS, baseline: 3 },
    sleptLast: { name: "unavailable" },
  },
};

test("the refresh machine: every state against every event", () => {
  const seen = new Set();
  for (const [stateName, state] of Object.entries(STATES)) {
    for (const [eventName, event] of Object.entries(EVENTS)) {
      const key = `${stateName} x ${eventName}`;
      seen.add(key);
      const expected = TABLE[stateName]?.[eventName];
      const result = refreshStep(state, event);
      if (expected === undefined) {
        // An event that doesn't apply, and every event in a final state, is
        // rejected and changes nothing.
        assert.ok(result.rejected, key);
        assert.deepEqual(result.state, state, key);
      } else {
        assert.equal(result.rejected, undefined, key);
        assert.deepEqual(result.state, expected, key);
      }
    }
  }
  assert.equal(seen.size, Object.keys(STATES).length * Object.keys(EVENTS).length);
  for (const final of ["ready", "missing", "revoked", "unavailable"])
    for (const event of Object.values(EVENTS))
      assert.ok(refreshStep(STATES[final], event).rejected, final);
});

test("a waiter's budget is five seconds of 100 ms polls", () => {
  let state = { name: "waiting", waitedMs: 0, baseline: 3 };
  let polls = 0;
  for (;;) {
    state = refreshStep(state, { type: "slept", ms: POLL_MS }).state;
    polls++;
    if (state.name === "unavailable") break;
    state = refreshStep(state, read({ leaseFree: false })).state;
    assert.equal(state.name, "waiting");
    assert.ok(polls < 1000);
  }
  assert.equal(polls * POLL_MS, WAIT_MS);
});

// --- the driver ----------------------------------------------------------

const PRINCIPAL_OF = (id) => `user:authsu:${encodeURIComponent(id)}`;
const person = { id: "0190a0b0-c0d0-7e0f-8a0b-0c0d0e0f1011", name: "Ada", orgId: "org-ada" };
const CLIENT_SECRET = "pages-authsu-client-secret-fixture-0123456789";
const PAGES = "https://pages.example";

/** A fake clock that the fixture, the grant driver and sleeps all share. */
function clockAt(start = Date.parse("2026-01-01T00:00:00Z")) {
  const clock = {
    ms: start,
    sleeps: [],
    now: () => clock.ms,
    lease: (() => {
      let n = 0;
      return () => `lease-${++n}`;
    })(),
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.ms += ms;
    },
  };
  return clock;
}

async function world(t, { directoryMembers, ...options } = {}) {
  const clock = clockAt();
  const authsu = await startLocalAuthsu({
    now: clock.now,
    appClientSecret: CLIENT_SECRET,
    directoryMembers,
    appOrigin: PAGES,
    ...options,
  });
  authsu.signIn(person);
  const db = new SqliteD1();
  const env = {
    DB: db,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: PAGES,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-grant-fixture-secret-".repeat(3),
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: CLIENT_SECRET,
  };
  const config = authsuSignIn(env, { url: PAGES });
  t.after(async () => {
    await authsu.close();
    db.sqlite.close();
  });
  // The fixture fetches Pages' client document: answer it from memory.
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) =>
    String(url) === config.clientId
      ? Promise.resolve(Response.json(authsuClientDocument(config)))
      : realFetch(url, init),
  );
  const principal = PRINCIPAL_OF(person.id);
  /** What a browser sign-in's callback ends with: the fixture's code
   * exchange, then `storeGrant` under the fake clock. */
  const signIn = async () => {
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
    await storeGrant(env, config, principal, person.id, tokens, clock.now());
    return tokens;
  };
  const rows = () => db.sqlite.prepare("SELECT * FROM authsu_user_grants").all();
  const refreshes = () => authsu.exchanges().filter((e) => e.grant_type === "refresh_token");
  const exchanges = () =>
    authsu
      .exchanges()
      .filter((e) => e.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange");
  const stored = async () => {
    const [r] = rows();
    return openServerSecret(
      env,
      r.sealed,
      JSON.stringify(["authsu-grant", config.issuer, principal]),
    );
  };
  const access = (fetcher = fetch, options = {}) =>
    grantAccessToken(env, config, principal, fetcher, { runtime: clock, ...options });
  const api = (fetcher = fetch) => authsuApiToken(env, config, principal, fetcher, clock);
  return {
    clock,
    authsu,
    db,
    env,
    config,
    principal,
    signIn,
    rows,
    refreshes,
    exchanges,
    stored,
    access,
    api,
  };
}

const minutes = (n) => n * 60 * 1000;

test("a fresh access token is reused and authsu is not asked", async (t) => {
  const w = await world(t);
  const tokens = await w.signIn();
  w.clock.ms += minutes(10);
  const first = await w.access();
  assert.equal(first.accessToken, tokens.access_token);
  assert.equal(first.generation, 1);
  assert.equal(first.subject, person.id);
  assert.equal(w.refreshes().length, 0);
  // Right up to the 60 second floor.
  w.clock.ms += minutes(5) - ACCESS_MIN_REMAINING_MS - 1;
  assert.equal((await w.access()).accessToken, tokens.access_token);
  assert.equal(w.refreshes().length, 0);
});

test("expiry triggers exactly one refresh, and the next caller reuses its result", async (t) => {
  const w = await world(t);
  const tokens = await w.signIn();
  // 60 s before the end, the token no longer counts.
  w.clock.ms += minutes(15) - ACCESS_MIN_REMAINING_MS;
  const refreshed = await w.access();
  assert.notEqual(refreshed.accessToken, tokens.access_token);
  assert.equal(refreshed.generation, 2);
  assert.equal(w.refreshes().length, 1);
  assert.equal(w.refreshes()[0].refresh_token, tokens.refresh_token);
  assert.equal(w.refreshes()[0].resource, PAGES);
  const again = await w.access();
  assert.equal(again.accessToken, refreshed.accessToken);
  assert.equal(w.refreshes().length, 1);
  const [r] = w.rows();
  assert.equal(r.lease, null);
  assert.equal(r.lease_until_ms, 0);
  const held = await w.stored();
  assert.notEqual(held.refreshToken, tokens.refresh_token, "the rotated token replaced it");
  assert.equal(held.subject, person.id);
  // Nothing readable in the row: both tokens are sealed.
  assert.equal(JSON.stringify(r).includes("susu_"), false);
});

test("two concurrent callers spend the refresh token once", async (t) => {
  const w = await world(t);
  await w.signIn();
  w.clock.ms += minutes(20);
  // Count real spends: a second spend of the same token is refused by authsu.
  const results = await Promise.all([w.access(), w.access(), w.access(), w.access()]);
  assert.equal(w.refreshes().length, 1, "authsu saw one spend");
  assert.equal(new Set(results.map((r) => r.accessToken)).size, 1);
  assert.deepEqual(
    results.map((r) => r.generation),
    [2, 2, 2, 2],
  );
  assert.equal(w.rows().length, 1);
  assert.equal(w.rows()[0].lease, null);
});

test("a caller that finds the lease held waits for the holder's result", async (t) => {
  const w = await world(t);
  await w.signIn();
  w.clock.ms += minutes(20);
  // Another worker holds the lease right now.
  const base = w.rows()[0];
  w.db.sqlite
    .prepare("UPDATE authsu_user_grants SET lease = ?, lease_until_ms = ?")
    .run("someone-else", w.clock.ms + LEASE_MS);
  // The holder finishes during the waiter's second sleep: it writes a fresh
  // grant, as the real holder's fenced update does.
  const holder = await w.stored();
  const sleep = w.clock.sleep;
  let sleeps = 0;
  w.clock.sleep = async (ms) => {
    await sleep(ms);
    if (++sleeps === 2) {
      const sealed = await sealServerSecret(
        w.env,
        {
          ...holder,
          accessToken: "susu_at_from_holder",
          accessExpiresAtMs: w.clock.ms + minutes(14),
        },
        JSON.stringify(["authsu-grant", w.config.issuer, w.principal]),
      );
      w.db.sqlite
        .prepare(
          "UPDATE authsu_user_grants SET sealed = ?, generation = generation + 1, lease = NULL, lease_until_ms = 0",
        )
        .run(sealed);
    }
  };
  const result = await w.access();
  assert.equal(result.accessToken, "susu_at_from_holder");
  assert.equal(result.generation, base.generation + 1);
  assert.equal(sleeps, 2);
  assert.deepEqual(w.clock.sleeps, [POLL_MS, POLL_MS]);
  assert.equal(w.refreshes().length, 0, "a waiter never spends the refresh token");
});

test("a waiter gives up after five seconds with AuthsuUnavailable and leaves the row alone", async (t) => {
  const w = await world(t);
  await w.signIn();
  w.clock.ms += minutes(20);
  w.db.sqlite
    .prepare("UPDATE authsu_user_grants SET lease = ?, lease_until_ms = ?")
    .run("someone-else", w.clock.ms + minutes(10));
  const before = w.rows()[0];
  await assert.rejects(w.access(), { name: "AuthsuUnavailable" });
  assert.equal(
    w.clock.sleeps.reduce((a, b) => a + b, 0),
    WAIT_MS,
  );
  assert.equal(w.refreshes().length, 0);
  assert.deepEqual(w.rows()[0], before);
});

test("an expired lease is taken over: a holder that died does not strand the grant", async (t) => {
  const w = await world(t);
  const tokens = await w.signIn();
  w.clock.ms += minutes(20);
  // The holder claimed 31 seconds ago and never finished.
  w.db.sqlite
    .prepare("UPDATE authsu_user_grants SET lease = ?, lease_until_ms = ?")
    .run("dead", w.clock.ms - 1);
  const result = await w.access();
  assert.equal(result.generation, 2);
  assert.equal(w.refreshes().length, 1);
  assert.equal(w.refreshes()[0].refresh_token, tokens.refresh_token);
  assert.equal(w.rows()[0].lease, null);
  assert.deepEqual(w.clock.sleeps, []);
});

test("invalid_grant deletes the row, and a later caller finds no grant", async (t) => {
  const w = await world(t);
  await w.signIn();
  w.clock.ms += minutes(20);
  w.authsu.revoke(person.id);
  await assert.rejects(w.access(), { name: "AuthsuGrantRevoked" });
  assert.deepEqual(w.rows(), []);
  await assert.rejects(w.access(), { name: "AuthsuGrantMissing" });
  assert.equal(w.refreshes().length, 1, "the second caller had nothing to spend");
});

test("a sign-in that raced a refusal is not deleted by it", async (t) => {
  const w = await world(t);
  await w.signIn();
  w.clock.ms += minutes(20);
  w.authsu.revoke(person.id);
  // A new sign-in replaces the row while the refresh is in flight at authsu.
  const fetcher = async (url, init) => {
    const answer = await fetch(url, init);
    if (String(init?.body).includes("refresh_token"))
      await storeGrant(
        w.env,
        w.config,
        w.principal,
        person.id,
        {
          refresh_token: "susu_rt_new",
          access_token: "susu_at_new",
          expires_in: 900,
        },
        w.clock.now(),
      );
    return answer;
  };
  await assert.rejects(w.access(fetcher), { name: "AuthsuGrantRevoked" });
  assert.equal(w.rows().length, 1, "the newer grant stays: the delete is fenced on generation");
  assert.equal((await w.stored()).refreshToken, "susu_rt_new");
});

test("a failure that isn't invalid_grant keeps the grant and frees the lease", async (t) => {
  const w = await world(t);
  await w.signIn();
  w.clock.ms += minutes(20);
  w.authsu.respond((_req, res) => res.writeHead(503).end());
  await assert.rejects(w.access(), { name: "AuthsuUnavailable" });
  assert.equal(w.rows()[0].lease, null);
  assert.equal(w.rows()[0].generation, 1);
  // The refresh token was not spent: the next caller refreshes it.
  assert.equal((await w.access()).generation, 2);
  // A deployment fault (invalid_target, say) is a protocol error, also kept.
  w.clock.ms += minutes(20);
  w.authsu.respond((_req, res) =>
    res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid_target"}'),
  );
  await assert.rejects(w.access(), { name: "AuthsuProtocolError" });
  assert.equal(w.rows()[0].lease, null);
  assert.equal(w.rows().length, 1);
});

test("a success that omits the replacement refresh token ends the grant", async (t) => {
  const w = await world(t);
  await w.signIn();
  w.clock.ms += minutes(20);
  w.authsu.respond((_req, res) =>
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ access_token: "a", token_type: "Bearer", expires_in: 900 })),
  );
  await assert.rejects(w.access(), { name: "AuthsuGrantRevoked" });
  assert.deepEqual(w.rows(), []);
});

test("a refresh answer whose ID token names another person ends the grant", async (t) => {
  const w = await world(t);
  await w.signIn();
  w.clock.ms += minutes(20);
  const at = Math.floor(w.clock.now() / 1000);
  w.authsu.respond((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        access_token: "a",
        token_type: "Bearer",
        expires_in: 900,
        refresh_token: "susu_rt_x",
        id_token: w.authsu.sign({
          iss: w.authsu.origin,
          aud: w.config.clientId,
          sub: "someone-else",
          iat: at,
          exp: at + 300,
        }),
      }),
    ),
  );
  await assert.rejects(w.access(), { name: "AuthsuGrantRevoked" });
  assert.deepEqual(w.rows(), []);
});

test("a grant for another issuer or client, or one the key can't open, is missing", async (t) => {
  const w = await world(t);
  await w.signIn();
  const original = w.rows()[0];
  const set = (column, value) =>
    w.db.sqlite.prepare(`UPDATE authsu_user_grants SET ${column} = ?`).run(value);
  set("issuer", "https://other.example");
  await assert.rejects(w.access(), { name: "AuthsuGrantMissing" });
  set("issuer", original.issuer);
  set("client", JSON.stringify({ clientId: "x", resource: "y", namespace: "z" }));
  await assert.rejects(w.access(), { name: "AuthsuGrantMissing" });
  set("client", original.client);
  // Sealed for another principal: the binding does not open.
  set("sealed", await sealServerSecret(w.env, { refreshToken: "r" }, '["authsu-grant","x","y"]'));
  await assert.rejects(w.access(), { name: "AuthsuGrantMissing" });
  set("sealed", "not-sealed");
  await assert.rejects(w.access(), { name: "AuthsuGrantMissing" });
  assert.equal(w.refreshes().length, 0);
  // No row at all.
  w.db.sqlite.prepare("DELETE FROM authsu_user_grants").run();
  await assert.rejects(w.access(), { name: "AuthsuGrantMissing" });
});

test("a new sign-in replaces the grant: generation moves, the lease and cached API token clear", async (t) => {
  const w = await world(t, {
    directoryMembers: [{ id: "m", name: "Dana", orgId: person.orgId }],
  });
  await w.signIn();
  assert.equal(w.rows()[0].generation, 1);
  const api = await w.api();
  assert.equal(api.generation, 1);
  assert.ok(w.rows()[0].api_sealed);
  w.db.sqlite.prepare("UPDATE authsu_user_grants SET lease = 'x', lease_until_ms = 99").run();
  const second = await w.signIn();
  const [r] = w.rows();
  assert.equal(w.rows().length, 1, "one grant per person");
  assert.equal(r.generation, 2);
  assert.equal(r.lease, null);
  assert.equal(r.lease_until_ms, 0);
  assert.equal(r.api_sealed, null);
  assert.equal((await w.stored()).refreshToken, second.refresh_token);
  assert.equal((await w.access()).accessToken, second.access_token);
});

test("the API token is exchanged once, cached, and replaced inside its last 30 seconds", async (t) => {
  const w = await world(t);
  await w.signIn();
  const first = await w.api();
  assert.equal(first.scope, "org:read directory:read");
  assert.equal(w.exchanges().length, 1);
  assert.equal(w.exchanges()[0].subject_token, (await w.stored()).accessToken);
  const again = await w.api();
  assert.equal(again.token, first.token);
  assert.equal(w.exchanges().length, 1);
  // The exchanged token lives five minutes: 30 seconds before that it goes.
  w.clock.ms += minutes(5) - API_MIN_REMAINING_MS - 1;
  assert.equal((await w.api()).token, first.token);
  w.clock.ms += 2;
  const next = await w.api();
  assert.notEqual(next.token, first.token);
  assert.equal(w.exchanges().length, 2);
  assert.equal(next.generation, 1);
  assert.equal(w.refreshes().length, 0, "the access token was still good");
});

test("a cached API token never survives a refresh or a new sign-in (generation fence)", async (t) => {
  const w = await world(t);
  await w.signIn();
  const first = await w.api();
  // A refresh replaces the access token, so the cached exchange is cleared.
  w.clock.ms += minutes(16);
  const second = await w.api();
  assert.notEqual(second.token, first.token);
  assert.equal(second.generation, 2);
  assert.equal(w.refreshes().length, 1);
  assert.equal(w.exchanges().length, 2);
  // A cache written under an older generation is refused even if it is
  // still in the row: the sealed binding names the generation.
  const [r] = w.rows();
  const stale = await sealServerSecret(
    w.env,
    { token: "stale", scope: "org:read directory:read", expiresAtMs: w.clock.now() + minutes(5) },
    JSON.stringify(["authsu-api", r.issuer, w.principal, 1]),
  );
  w.db.sqlite.prepare("UPDATE authsu_user_grants SET api_sealed = ?").run(stale);
  const third = await w.api();
  assert.notEqual(third.token, "stale");
  // And a write fenced on a generation that has moved changes nothing.
  await dropApiToken(w.env, w.principal, 1);
  assert.ok(w.rows()[0].api_sealed);
  await dropApiToken(w.env, w.principal, 2);
  assert.equal(w.rows()[0].api_sealed, null);
});

test("an exchange that races a refresh is retried once from a re-read row", async (t) => {
  const w = await world(t);
  await w.signIn();
  // The first exchange is refused (as it is when a refresh replaced the
  // subject a moment ago); the retry reads the row again and succeeds.
  let refused = false;
  const fetcher = async (url, init) => {
    if (!refused && String(init?.body).includes("token-exchange")) {
      refused = true;
      return new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    return fetch(url, init);
  };
  const token = await w.api(fetcher);
  assert.ok(token.token);
  assert.equal(refused, true);
  assert.equal(w.exchanges().length, 1, "the refused attempt never reached the fixture");
  // Twice refused is an error: no endless loop.
  const always = async (url, init) =>
    String(init?.body).includes("token-exchange")
      ? new Response('{"error":"invalid_grant"}', { status: 400 })
      : fetch(url, init);
  w.db.sqlite.prepare("UPDATE authsu_user_grants SET api_sealed = NULL").run();
  await assert.rejects(w.api(always), { name: "AuthsuProtocolError" });
});

test("the API token needs the client secret, and an unavailable authsu is retryable", async (t) => {
  const w = await world(t);
  await w.signIn();
  await assert.rejects(
    authsuApiToken(
      { ...w.env, PAGES_AUTHSU_CLIENT_SECRET: undefined },
      w.config,
      w.principal,
      fetch,
      w.clock,
    ),
    { name: "AuthsuGrantMissing" },
  );
  w.authsu.respond((_req, res) => res.writeHead(503).end());
  await assert.rejects(w.api(), { name: "AuthsuUnavailable" });
  assert.equal(w.rows()[0].api_sealed, null);
  assert.equal((await w.api()).scope, "org:read directory:read");
});

test("an account revoked at authsu leaves no API token", async (t) => {
  const w = await world(t);
  await w.signIn();
  await w.api();
  w.authsu.revoke(person.id);
  w.clock.ms += minutes(20);
  await assert.rejects(w.api(), { name: "AuthsuGrantRevoked" });
  assert.deepEqual(w.rows(), []);
});

test("storeGrant adopts a bare refresh token whose access token is unknown", async (t) => {
  const w = await world(t);
  const tokens = await w.signIn();
  w.db.sqlite.prepare("DELETE FROM authsu_user_grants").run();
  await storeGrant(w.env, w.config, w.principal, person.id, {
    refresh_token: tokens.refresh_token,
  });
  const held = await w.stored();
  assert.equal(held.accessToken, "");
  assert.equal(held.accessExpiresAtMs, 0);
  // Unknown reads as stale: the first use refreshes it with the adopted token.
  const result = await w.access();
  assert.equal(w.refreshes().length, 1);
  assert.equal(w.refreshes()[0].refresh_token, tokens.refresh_token);
  assert.ok(result.accessToken);
});

test("a waiter takes over when the holder fails without writing", async (t) => {
  const w = await world(t);
  const tokens = await w.signIn();
  w.clock.ms += minutes(20);
  w.db.sqlite
    .prepare("UPDATE authsu_user_grants SET lease = ?, lease_until_ms = ?")
    .run("holder", w.clock.ms + LEASE_MS);
  // The holder gives up (an outage) after the waiter's first sleep: it frees
  // the lease and writes nothing.
  const sleep = w.clock.sleep;
  w.clock.sleep = async (ms) => {
    await sleep(ms);
    w.db.sqlite.prepare("UPDATE authsu_user_grants SET lease = NULL, lease_until_ms = 0").run();
  };
  const result = await w.access();
  assert.equal(result.generation, 2);
  assert.equal(w.refreshes().length, 1);
  assert.equal(w.refreshes()[0].refresh_token, tokens.refresh_token);
  assert.deepEqual(w.clock.sleeps, [POLL_MS]);
});

test("adopting a legacy token never replaces a usable grant, and replaces one for another client", async (t) => {
  const w = await world(t);
  // No row: adopted, access token unknown.
  await adoptGrant(w.env, w.config, w.principal, person.id, "legacy-1");
  assert.equal(w.rows().length, 1);
  assert.equal(w.rows()[0].generation, 1);
  // A second legacy token (a concurrent renewal) leaves the first in place.
  await adoptGrant(w.env, w.config, w.principal, person.id, "legacy-2");
  assert.equal(w.rows()[0].generation, 1);
  const opened = await openServerSecret(
    w.env,
    w.rows()[0].sealed,
    JSON.stringify(["authsu-grant", w.config.issuer, w.principal]),
  );
  assert.equal(opened.refreshToken, "legacy-1");
  // A row bound to another client is unusable here: adoption replaces it.
  w.db.sqlite
    .prepare("UPDATE authsu_user_grants SET client = ?")
    .run(JSON.stringify({ clientId: "x", resource: "y", namespace: "z" }));
  await adoptGrant(w.env, w.config, w.principal, person.id, "legacy-3");
  assert.equal(w.rows()[0].generation, 2);
});

test("grant preserves pages_page_limit across refreshes and updates it when refresh returns an ID token", async (t) => {
  const w = await world(t);
  const tokens = await w.signIn();
  await storeGrant(
    w.env,
    w.config,
    w.principal,
    person.id,
    { ...tokens, pageLimit: 25 },
    w.clock.ms,
  );
  assert.equal((await w.access()).pageLimit, 25);

  // Refresh without an ID token preserves the stored limit.
  w.clock.ms += minutes(20);
  const renewed = await w.access();
  assert.equal(renewed.pageLimit, 25);

  // Refresh with an ID token carrying a new pages_page_limit updates the grant.
  w.clock.ms += minutes(20);
  const at = Math.floor(Date.now() / 1000);
  w.authsu.respond((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        access_token: "susu_at_updated",
        token_type: "Bearer",
        expires_in: 900,
        refresh_token: "susu_rt_updated",
        id_token: w.authsu.sign({
          iss: w.authsu.origin,
          aud: w.config.clientId,
          sub: person.id,
          pages_page_limit: 500,
          iat: at,
          exp: at + 300,
        }),
      }),
    ),
  );
  const raised = await w.access();
  assert.equal(raised.pageLimit, 500);
  assert.equal((await w.stored()).pageLimit, 500);

  // Refresh with an ID token omitting pages_page_limit clears it to null.
  w.clock.ms += minutes(20);
  const later = Math.floor(Date.now() / 1000);
  w.authsu.respond((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        access_token: "susu_at_cleared",
        token_type: "Bearer",
        expires_in: 900,
        refresh_token: "susu_rt_cleared",
        id_token: w.authsu.sign({
          iss: w.authsu.origin,
          aud: w.config.clientId,
          sub: person.id,
          iat: later,
          exp: later + 300,
        }),
      }),
    ),
  );
  const cleared = await w.access();
  assert.equal(cleared.pageLimit, null);
  assert.equal((await w.stored()).pageLimit, null);
});
