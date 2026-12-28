import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createServerAppSession,
  oidcDatabase,
  randomSecret,
  secretHash,
  sealServerSecret,
  serverSessionContext,
  serverSessionId,
  SERVER_SESSION_COOKIE,
} from "@nteract/session";
import worker from "./index.ts";
import { PRODUCT_NAME } from "../shared/product.ts";

const origin = "https://page10.example";
const LOGIN_COOKIE = "__Host-pages_authsu_login";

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
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

function fixture(t) {
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_AUTHSU_URL: "https://issuer.example",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "sign-in-failure-fixture-".repeat(3),
    DB: new SqliteD1(),
  };
  t.after(() => env.DB.sqlite.close());
  return env;
}

async function signedIn(env) {
  await oidcDatabase(env);
  const now = Math.floor(Date.now() / 1000);
  const token = randomSecret(),
    id = await serverSessionId(env, token);
  const context = serverSessionContext(env, origin);
  const app = await createServerAppSession(
    env,
    {
      principal: "user:authsu:person",
      metadata: { provider: "oidc", principalNamespace: "user:authsu" },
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
  return `${SERVER_SESSION_COOKIE}=${token}`;
}

// The shape of the callback Kyle hit on iOS Safari: a provider redirect that
// arrives in a browser context holding no login cookie for this sign-in.
const state = "s".repeat(43);
const callback = (cookie) =>
  new Request(`${origin}/oidc?state=${state}&code=provider-code`, {
    headers: {
      "Sec-Fetch-Site": "cross-site",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
      ...(cookie ? { cookie } : {}),
    },
  });

test("a refused sign-in callback is a Pages HTML page with a same-origin retry, not a download", async (t) => {
  const env = fixture(t);
  const records = [];
  t.mock.method(console, "info", (line) => records.push(JSON.parse(line)));
  const stateHash = await secretHash(state);
  const cookieName = `${LOGIN_COOKIE}_${stateHash}`;
  for (const cookie of [undefined, `${cookieName}=${"b".repeat(43)}`]) {
    if (cookie) {
      await env.DB.prepare(
        "INSERT INTO authsu_login_transactions (state_hash, binding_hash, sealed, expires_at) VALUES (?, ?, ?, ?)",
      )
        .bind(
          stateHash,
          `state:${await secretHash("a".repeat(43))}`,
          "unused",
          Math.floor(Date.now() / 1000) + 600,
        )
        .run();
    }
    const response = await worker.fetch(callback(cookie), env);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("content-disposition"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    if (cookie)
      assert.match(
        response.headers.getSetCookie().join("\n"),
        new RegExp(`${cookieName}=;.*Max-Age=0`),
      );
    const body = await response.text();
    assert.match(body, /^<!doctype html>/);
    assert.ok(body.includes(`<title>Sign-in didn&#39;t finish · ${PRODUCT_NAME}</title>`));
    assert.match(body, /<p class="setup-actions"><a class="primary setup-action"/);
    assert.match(
      body,
      /<a class="primary setup-action" href="\/api\/auth\/login\?return_to=%2F">Try again<\/a>/,
    );
    assert.doesNotMatch(body, /notebook site/);
    for (const detail of [state, "provider-code", "login_", "callback_"])
      assert.equal(body.includes(detail), false, `the page must not reveal ${detail}`);
  }
  assert.deepEqual(
    records
      .filter((record) => record.action === "sign_in.failed")
      .map(({ phase, kind, reason }) => ({ phase, kind, reason })),
    [
      { phase: "authsu", kind: "authsu", reason: "transaction_missing" },
      { phase: "authsu", kind: "authsu", reason: "binding_mismatch" },
    ],
  );
});

test("a stale callback in a browser that is already signed in goes to the Pages home", async (t) => {
  const env = fixture(t);
  t.mock.method(console, "warn", () => {});
  const session = await signedIn(env);
  const cookieName = `${LOGIN_COOKIE}_${await secretHash(state)}`;
  for (const cookie of [session, `${cookieName}=${"b".repeat(43)}; ${session}`]) {
    const response = await worker.fetch(callback(cookie), env);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/");
    assert.equal(
      response.headers
        .getSetCookie()
        .some((value) => value.startsWith(SERVER_SESSION_COOKIE + "=")),
      false,
      "a stale callback never replaces the session",
    );
  }
});

test("a same-origin tool call with an expired or unrelated cookie is 401 auth_required", async (t) => {
  const env = fixture(t);
  const expired = await signedIn(env);
  const past = Math.floor(Date.now() / 1000) - 10;
  await env.DB.prepare("UPDATE oidc_server_sessions SET access_expires_at = ?").bind(past).run();
  for (const cookie of [expired, "theme=dark"]) {
    const response = await worker.fetch(
      new Request(`${origin}/api/tools`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ operation: "list_pages", arguments: {} }),
      }),
      env,
    );
    assert.equal(response.status, 401, cookie);
    assert.deepEqual(await response.json(), { error: "Sign in to Pages", code: "auth_required" });
  }
});
