import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createServerAppSession,
  oidcDatabase,
  randomSecret,
  sealServerSecret,
  serverSessionContext,
  serverSessionId,
  SERVER_SESSION_COOKIE,
} from "@nteract/session";
import {
  AUTH_ACTIONS,
  AUTH_EVENT,
  authEvent,
  authRef,
  logAuthEvent,
  recordOidcEvent,
} from "./auth-events.ts";
import { SECRET_SHAPES, captureConsole, secretLines } from "./auth-events-fixture.mjs";
import worker from "./index.ts";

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
      execute: () => ({
        success: true,
        meta: { changes: Number(this.sqlite.prepare(sql).run(...values).changes) },
      }),
    });
    return build();
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const results = statements.map((s) => s.execute());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

const origin = "https://pages-auth-events.example";
const principal = "user:authsu:person";

function fixture(t) {
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_AUTHSU_URL: "https://auth.example",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "auth-events-fixture-".repeat(3),
    DB: new SqliteD1(),
  };
  t.after(() => env.DB.sqlite.close());
  return env;
}

async function signIn(env) {
  await oidcDatabase(env);
  const now = Math.floor(Date.now() / 1000);
  const token = randomSecret(),
    id = await serverSessionId(env, token);
  const context = serverSessionContext(env, origin);
  const app = await createServerAppSession(
    env,
    {
      principal,
      metadata: {
        provider: "oidc",
        principalNamespace: "user:authsu",
        displayName: "Example Person",
        email: "person@example.invalid",
        emailVerified: false,
      },
    },
    id,
    now + 3600,
    now,
  );
  await env.DB.prepare(
    "INSERT INTO oidc_server_sessions (id,context,session_json,sealed,access_expires_at,idle_expires_at,absolute_expires_at) VALUES (?,?,?,?,?,?,?)",
  )
    .bind(
      id,
      context,
      JSON.stringify({ ...app, bundleKind: "authsu" }),
      await sealServerSecret(env, { kind: "authsu" }, `session:${id}:${context}`),
      now + 3600,
      now + 7200,
      now + 86400,
    )
    .run();
  return { cookie: `${SERVER_SESSION_COOKIE}=${token}`, token };
}

test("an auth record has a fixed shape and drops anything outside its allowlists", () => {
  const record = authEvent({
    action: "oauth.token_refused",
    principal,
    credential: "oauth",
    scope: "pages:write pages:read pages:read",
    reason: "invalid_token",
    organizations: 3,
    now: new Date("2026-11-06T00:00:00Z"),
  });
  assert.deepEqual(record, {
    service: "nteract-pages-native",
    event: AUTH_EVENT,
    action: "oauth.token_refused",
    principal,
    credential: "oauth",
    scope: "pages:read pages:write",
    reason: "invalid_token",
    organizations: 3,
    timestamp: "2026-11-06T00:00:00.000Z",
  });
  assert.deepEqual(
    authEvent({
      action: "sign_in.failed",
      principal: "user:authsu:person@example.invalid",
      clientId: "https://evil.example/client.json",
      grant: "pages_at_" + "a".repeat(43),
      scope: "admin pages:read",
      reason: "Bearer secret",
      projectId: "not-a-project",
      role: "owner",
      revokedBy: "attacker",
      now: new Date("2026-11-06T00:00:00Z"),
    }),
    {
      service: "nteract-pages-native",
      event: AUTH_EVENT,
      action: "sign_in.failed",
      timestamp: "2026-11-06T00:00:00.000Z",
    },
  );
  assert.throws(() => authEvent({ action: "oauth.unknown" }), TypeError);
  assert.equal(AUTH_ACTIONS.length, new Set(AUTH_ACTIONS).size);
});

test("only a sign-out carries the scope all, and a sign-out carries no OAuth scope", () => {
  const scope = (action, value) => authEvent({ action, principal, scope: value }).scope;
  assert.equal(scope("sign_out", "all"), "all");
  assert.equal(scope("sign_out", "pages:read"), undefined);
  assert.equal(scope("sign_out", "everything"), undefined);
  assert.equal(scope("oauth.token_refused", "all"), undefined);
  assert.equal(scope("oauth.token_refused", "pages:read"), "pages:read");
});

test("authRef hashes opaque identifiers into short SHA-256 references", async () => {
  const secretId = randomSecret();
  const expected = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secretId))).slice(
      0,
      6,
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  assert.equal(await authRef(secretId), expected);
  assert.equal(await authRef(""), undefined);
});

test("a record that can't be built is counted on the next line and never throws", async (t) => {
  const capture = captureConsole(t);
  assert.equal(await logAuthEvent({ action: "not.an.action" }), undefined);
  const next = await logAuthEvent({ action: "sign_out", principal });
  assert.equal(next.dropped, 1);
  assert.equal((await logAuthEvent({ action: "sign_out", principal })).dropped, undefined);
  assert.deepEqual(capture.actions(), ["sign_out", "sign_out"]);
});

test("shared sign-in callbacks map onto Pages auth actions", (t) => {
  const capture = captureConsole(t);
  recordOidcEvent({ type: "sign_in", principal });
  recordOidcEvent({
    type: "sign_in_failed",
    phase: "callback_transaction",
    kind: "callback_rejected",
    reason: "login_binding_missing",
    outcome: "failure_page",
  });
  recordOidcEvent({ type: "session_expired", principal, reason: "refresh_rejected" });
  recordOidcEvent({ type: "unknown" });
  recordOidcEvent(null);
  assert.deepEqual(
    capture.events.map(({ timestamp, ...rest }) => (assert.ok(timestamp), rest)),
    [
      {
        service: "nteract-pages-native",
        event: AUTH_EVENT,
        action: "sign_in.succeeded",
        principal,
        credential: "oidc",
      },
      {
        service: "nteract-pages-native",
        event: AUTH_EVENT,
        action: "sign_in.failed",
        credential: "oidc",
        reason: "login_binding_missing",
        phase: "callback_transaction",
        kind: "callback_rejected",
        outcome: "failure_page",
      },
      {
        service: "nteract-pages-native",
        event: AUTH_EVENT,
        action: "session.expired",
        principal,
        credential: "oidc",
        reason: "refresh_rejected",
      },
    ],
  );
});

test("sign-out names the person who signed out and nothing else", async (t) => {
  const env = fixture(t);
  const login = await signIn(env);
  const capture = captureConsole(t);
  const response = await worker.fetch(
    new Request(origin + "/api/auth/logout", {
      method: "POST",
      headers: { Origin: origin, cookie: login.cookie },
    }),
    env,
  );
  assert.equal(response.status, 200);
  // A second sign-out with the same cookie has no session to name.
  await worker.fetch(
    new Request(origin + "/api/auth/logout", {
      method: "POST",
      headers: { Origin: origin, cookie: login.cookie },
    }),
    env,
  );
  assert.deepEqual(
    capture.events.map(({ action, principal: who, credential }) => ({ action, who, credential })),
    [{ action: "sign_out", who: principal, credential: "oidc" }],
  );
  assert.deepEqual(secretLines(capture.lines, [login.token]), []);
});

test("a refused sign-in callback records its coded reason and no callback values", async (t) => {
  const env = fixture(t);
  const capture = captureConsole(t);
  const state = "s".repeat(43);
  const response = await worker.fetch(
    new Request(`${origin}/oidc?state=${state}&code=provider-code`),
    env,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(
    capture.find("sign_in.failed").map(({ reason, phase, kind, outcome }) => ({
      reason,
      phase,
      kind,
      outcome,
    })),
    [
      {
        reason: "transaction_missing",
        phase: "authsu",
        kind: "authsu",
        outcome: "failure_page",
      },
    ],
  );
  assert.deepEqual(secretLines(capture.lines, [state, "provider-code"]), []);
});

test("the secret scan flags every forbidden shape", () => {
  const samples = [
    `{"token":"pages_at_${"a".repeat(43)}"}`,
    `{"token":"pages_rt_${"a".repeat(43)}"}`,
    "authorization: Bearer abc",
    "https://pages.example/oidc?code=abc",
    "https://pages.example/oidc?state=abc",
    '{"principal":"person@example.invalid"}',
    `{"sealed":"${"i".repeat(16)}.${"c".repeat(24)}"}`,
  ];
  assert.equal(samples.length, SECRET_SHAPES.length);
  for (const sample of samples) assert.deepEqual(secretLines([sample]), [sample]);
  assert.deepEqual(
    secretLines(['{"event":"pages.auth.v1","action":"sign_out","principal":"user:authsu:p"}']),
    [],
  );
});
