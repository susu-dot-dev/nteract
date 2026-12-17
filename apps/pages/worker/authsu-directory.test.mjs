import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { authsuDirectory, AUTHSU_GRANT_CREDENTIAL } from "./authsu-directory.ts";
import { authsuSignIn } from "./authsu-config.ts";
import { storeGrant } from "./authsu-grant.ts";
import { authsuClientSecret, exchangeForDirectoryToken } from "./authsu-http.ts";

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

const ISSUER = "https://auth.example";
const PAGES = "https://pages.example";
const PRINCIPAL = "user:authsu:owner";
const ORG = "0190a0b0-0000-7000-8000-00000000a001";
const MEMBER = "0190a0b0-0000-7000-8000-00000000a002";
const CLIENT_SECRET = "directory-client-secret-0123456789abcdef";

/** An environment with a stored grant whose access token is good, and a
 * scripted authsu: the token exchange answers a fixed token, the directory
 * answers `directory()`. */
async function directoryEnv(t, overrides = {}) {
  const env = {
    DB: new SqliteD1(),
    PAGES_AUTHSU_URL: ISSUER,
    PAGES_AUTHSU_CLIENT_SECRET: CLIENT_SECRET,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: PAGES,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "directory-test-secret-".repeat(3),
    ...overrides,
  };
  t.after(() => env.DB.sqlite.close());
  const config = authsuSignIn(env, { url: PAGES });
  await storeGrant(env, config, PRINCIPAL, "owner", {
    refresh_token: "susu_rt_1",
    access_token: "susu_at_1",
    expires_in: 900,
  });
  const calls = [];
  const state = {
    directory: () => Response.json({ members: [] }),
    exchange: () =>
      Response.json({
        access_token: "exchanged-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 300,
        scope: "org:read directory:read",
      }),
  };
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init });
    return String(url).endsWith("/oauth/token") ? state.exchange() : state.directory();
  };
  return { env, fetcher, calls, state, config };
}
const input = { principal: PRINCIPAL, organizationId: ORG, memberId: MEMBER };

test("only this person's live grant, with the marker, reaches authsu's directory", async (t) => {
  const f = await directoryEnv(t);
  const directory = authsuDirectory(f.env, f.fetcher);
  const credential = AUTHSU_GRANT_CREDENTIAL;
  // Anything but the marker is not a credential this adapter issued.
  for (const other of ["opaque", "authsu-grant:v2", " authsu-grant:v1"])
    assert.deepEqual(await directory.resolve({ ...input, credential: other }), {
      refused: "credential",
    });
  // A person with no grant, or a grant for another issuer or client, is refused.
  assert.deepEqual(
    await directory.resolve({ ...input, principal: "user:authsu:other", credential }),
    { refused: "credential" },
  );
  assert.deepEqual(
    await authsuDirectory(
      { ...f.env, PAGES_AUTHSU_URL: "https://other.example" },
      f.fetcher,
    ).resolve({ ...input, credential }),
    { refused: "credential" },
  );
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await directory.resolve({ ...input, credential }), { member: null });
  const [exchange, ask] = f.calls;
  assert.equal(exchange.url, `${ISSUER}/oauth/token`);
  assert.equal(Object.fromEntries(exchange.init.body).subject_token, "susu_at_1");
  assert.equal(ask.url, `${ISSUER}/api/org/${ORG}/directory`);
  assert.equal(ask.init.headers.authorization, "Bearer exchanged-token");
  assert.equal(ask.init.redirect, "manual");
  assert.deepEqual(JSON.parse(ask.init.body), { memberId: MEMBER });
  for (const picture of [
    undefined,
    "https://elsewhere.example/one",
    ISSUER + "/api/pictures/one",
  ]) {
    f.state.directory = () => Response.json({ members: [{ id: MEMBER, name: "Ada", picture }] });
    const { member } = await directory.resolve({ ...input, credential });
    assert.equal(member.imageUrl, picture?.startsWith(ISSUER) ? picture : null);
  }
  for (const body of [
    {},
    { members: [{ id: ORG, name: "Wrong person" }] },
    { members: [{ id: MEMBER, name: "hidden@example.test" }] },
  ]) {
    f.state.directory = () => Response.json(body);
    await assert.rejects(directory.resolve({ ...input, credential }), {
      name: "DirectoryProtocolError",
    });
  }
  f.state.directory = () =>
    new Response(null, { status: 307, headers: { location: "https://other.example" } });
  await assert.rejects(directory.resolve({ ...input, credential }), {
    name: "DirectoryUnavailable",
  });
  // The exchange ran once: every call above reused the cached token.
  assert.equal(f.calls.filter((c) => c.url.endsWith("/oauth/token")).length, 1);
});

test("a 401 from the directory refuses the credential and drops the cached token fenced on its generation", async (t) => {
  const f = await directoryEnv(t);
  const directory = authsuDirectory(f.env, f.fetcher);
  const credential = AUTHSU_GRANT_CREDENTIAL;
  const cached = () => f.env.DB.sqlite.prepare("SELECT api_sealed FROM authsu_user_grants").get();
  assert.deepEqual(await directory.resolve({ ...input, credential }), { member: null });
  assert.ok(cached().api_sealed);
  f.state.directory = () => new Response(null, { status: 401 });
  assert.deepEqual(await directory.resolve({ ...input, credential }), { refused: "credential" });
  assert.equal(cached().api_sealed, null);
  // A 403 is the same.
  f.state.directory = () => Response.json({ members: [] });
  assert.deepEqual(await directory.resolve({ ...input, credential }), { member: null });
  f.state.directory = () => new Response(null, { status: 403 });
  assert.deepEqual(await directory.resolve({ ...input, credential }), { refused: "credential" });
  assert.equal(cached().api_sealed, null);
  assert.equal(f.calls.filter((c) => c.url.endsWith("/oauth/token")).length, 2);
});

test("a grant authsu ended refuses the credential, an outage is unavailable", async (t) => {
  const f = await directoryEnv(t);
  const credential = AUTHSU_GRANT_CREDENTIAL;
  // A grant whose access token is unknown must refresh before anything else.
  await storeGrant(f.env, f.config, PRINCIPAL, "owner", { refresh_token: "susu_rt_2" });
  let token = () => Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  const fetcher = async (url) =>
    String(url).endsWith("openid-configuration")
      ? Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth/authorize`,
          token_endpoint: `${ISSUER}/oauth/token`,
        })
      : token();
  const directory = authsuDirectory(f.env, fetcher);
  const rows = () =>
    f.env.DB.sqlite.prepare("SELECT count(*) AS n FROM authsu_user_grants").get().n;
  await assert.rejects(directory.resolve({ ...input, credential }), {
    name: "DirectoryUnavailable",
  });
  assert.equal(rows(), 1, "an outage keeps the grant");
  token = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  assert.deepEqual(await directory.resolve({ ...input, credential }), { refused: "credential" });
  assert.equal(rows(), 0, "authsu ended the grant, so Pages drops its copy");
  // With the row gone the person has no grant at all: refused, nothing sent.
  assert.deepEqual(await directory.resolve({ ...input, credential }), { refused: "credential" });
});

test("misconfigured PAGES_AUTHSU_URL or origin surfaces DirectoryUnavailable instead of TypeError", async (t) => {
  const f = await directoryEnv(t);
  const fetcher = () => {
    throw new Error("should not fetch when the deployment is misconfigured");
  };
  const credential = AUTHSU_GRANT_CREDENTIAL;
  for (const change of [
    { PAGES_AUTHSU_URL: undefined },
    { PAGES_AUTHSU_URL: "not a url" },
    { PAGES_AUTHSU_URL: "http://auth.example" },
    { PAGES_AUTHSU_URL: "https://auth.example/path" },
    // A grant is bound to the Pages origin, which has to be configured.
    { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: undefined },
  ]) {
    const directory = authsuDirectory({ ...f.env, ...change }, fetcher);
    await assert.rejects(
      directory.resolve({ ...input, credential }),
      { name: "DirectoryUnavailable" },
      JSON.stringify(change),
    );
  }
});

test("429 Retry-After is validated and capped at 3600 seconds and non-200 bodies are cancelled", async (t) => {
  const f = await directoryEnv(t);
  const credential = AUTHSU_GRANT_CREDENTIAL;
  let nextResponse;
  const fetcher = async (url) =>
    String(url).endsWith("/oauth/token") ? f.state.exchange() : nextResponse;
  const directory = authsuDirectory(f.env, fetcher);
  for (const [header, expected] of [
    ["30", 30_000],
    ["9999", 3_600_000],
    ["99999", undefined],
    ["0", undefined],
    ["-5", undefined],
    ["Wed, 21 Oct 2026 07:28:00 GMT", undefined],
    [null, undefined],
  ]) {
    let canceled = false;
    nextResponse = {
      ok: false,
      status: 429,
      headers: new Headers(header === null ? {} : { "retry-after": header }),
      body: {
        cancel: async () => {
          canceled = true;
        },
      },
    };
    await assert.rejects(
      directory.resolve({ ...input, credential }),
      (error) => error.name === "DirectoryRateLimited" && error.retryAfterMs === expected,
      String(header),
    );
    assert.equal(canceled, true, `body canceled for retry-after=${header}`);
  }
});

test("memberships offers member search only with an organization and a usable client secret", () => {
  const base = { PAGES_AUTHSU_URL: ISSUER };
  const known = { organizationId: ORG };
  const withSecret = authsuDirectory({ ...base, PAGES_AUTHSU_CLIENT_SECRET: CLIENT_SECRET });
  assert.deepEqual(withSecret.memberships(known), {
    organizations: [{ id: ORG, name: "Your organization" }],
    credential: AUTHSU_GRANT_CREDENTIAL,
    capabilities: ["member_search"],
  });
  // A credential passed in is not a credential: the marker is not copied from input.
  assert.equal(
    withSecret.memberships({ ...known, directoryCredential: "something-else" }).credential,
    AUTHSU_GRANT_CREDENTIAL,
  );
  assert.deepEqual(withSecret.memberships({}), {
    organizations: [],
    credential: null,
    capabilities: [],
  });
  for (const secret of [undefined, "", "short", `${"a".repeat(31)} `])
    assert.deepEqual(
      authsuDirectory({ ...base, PAGES_AUTHSU_CLIENT_SECRET: secret }).memberships(known),
      {
        organizations: [{ id: ORG, name: "Your organization" }],
        credential: null,
        capabilities: [],
      },
      String(secret),
    );
});

test("a set but malformed client secret logs once per report; an unset one stays quiet", (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(String(line)));
  const malformed = `${CLIENT_SECRET}\n`;
  for (const secret of [undefined, "", malformed, "short"])
    authsuDirectory({ PAGES_AUTHSU_URL: ISSUER, PAGES_AUTHSU_CLIENT_SECRET: secret }).memberships({
      organizationId: ORG,
    });
  assert.deepEqual(
    warnings.map((line) => JSON.parse(line)),
    [
      {
        event: "pages.authsu.directory_credential",
        state: "disabled",
        reason: "client_secret_unusable",
      },
      {
        event: "pages.authsu.directory_credential",
        state: "disabled",
        reason: "client_secret_unusable",
      },
    ],
  );
  assert.ok(warnings.every((line) => !line.includes(CLIENT_SECRET)));
});

const SECRET = "directory-client-secret-0123456789abcdef";
const response = (overrides = {}) => ({
  access_token: "exchanged-token",
  issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
  token_type: "Bearer",
  expires_in: 300,
  scope: "org:read directory:read",
  ...overrides,
});

test("the exchange is an RFC 8693 request with HTTP Basic client authentication only", async () => {
  const issuer = "https://auth.example";
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    return Response.json(response());
  };
  const issued = await exchangeForDirectoryToken(fetcher, issuer, SECRET, "user-app-token");
  assert.deepEqual(issued, {
    access_token: "exchanged-token",
    expires_in: 300,
    scope: "org:read directory:read",
  });
  const [{ url, init }] = calls;
  assert.equal(url, `${issuer}/oauth/token`);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(
    init.headers.Authorization,
    `Basic ${Buffer.from(`app.susu.dev:${SECRET}`).toString("base64")}`,
  );
  const form = Object.fromEntries(init.body);
  assert.deepEqual(form, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: "user-app-token",
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    audience: issuer,
    scope: "org:read directory:read profile:read agent:read",
  });
  assert.ok(!init.body.toString().includes(SECRET));
});

test("Basic credentials are form-urlencoded before base64, as RFC 6749 says", async () => {
  let header;
  const fetcher = async (_url, init) => {
    header = init.headers.Authorization;
    return Response.json(response());
  };
  const secret = "a b+c/d:e%f&g=h~i!j*k(l)m'n;o@p#q$r,s?t[u]v{w}x";
  await exchangeForDirectoryToken(fetcher, "https://auth.example", secret, "t");
  const [id, value] = Buffer.from(header.slice("Basic ".length), "base64").toString().split(":");
  assert.equal(id, "app.susu.dev");
  assert.equal(decodeURIComponent(value.replaceAll("+", " ")), secret);
  assert.ok(!value.includes(" "));
});

test("the client secret is 32 to 256 visible ASCII characters, or the directory is off", () => {
  const ok = ["a".repeat(32), "a".repeat(256), "!".repeat(40), "~".repeat(40), SECRET];
  for (const secret of ok)
    assert.equal(authsuClientSecret({ PAGES_AUTHSU_CLIENT_SECRET: secret }), secret);
  for (const secret of [
    undefined,
    null,
    "",
    7,
    "a".repeat(31),
    "a".repeat(257),
    `${"a".repeat(40)} `,
    ` ${"a".repeat(40)}`,
    `${"a".repeat(20)} ${"a".repeat(20)}`,
    `${"a".repeat(40)}\n`,
    `${"a".repeat(40)}é`,
  ])
    assert.equal(authsuClientSecret({ PAGES_AUTHSU_CLIENT_SECRET: secret }), null, String(secret));
  assert.equal(authsuClientSecret(undefined), null);
});

test("an exchange answer is accepted only if it is entirely what was asked for", async () => {
  const ask = (answer, status = 200) =>
    exchangeForDirectoryToken(
      async () => (status === 200 ? Response.json(answer) : new Response(null, { status })),
      "https://auth.example",
      SECRET,
      "t",
    );
  assert.equal((await ask(response())).scope, "org:read directory:read");
  assert.equal((await ask(response({ scope: "directory:read" }))).scope, "directory:read");
  assert.equal((await ask(response({ token_type: "bearer" }))).expires_in, 300);
  for (const bad of [
    null,
    [],
    "x",
    response({ access_token: undefined }),
    response({ access_token: 1 }),
    response({ access_token: "" }),
    response({ issued_token_type: undefined }),
    response({ issued_token_type: "urn:ietf:params:oauth:token-type:refresh_token" }),
    response({ token_type: undefined }),
    response({ token_type: "DPoP" }),
    response({ expires_in: undefined }),
    response({ expires_in: 0 }),
    response({ expires_in: -1 }),
    response({ expires_in: 2.5 }),
    response({ expires_in: "300" }),
    response({ scope: undefined }),
    response({ scope: "" }),
    response({ scope: "org:read  directory:read" }),
    response({ scope: "org:read org:read" }),
    response({ scope: "org:read admin" }),
    response({ scope: "openid" }),
    response({ scope: ["org:read"] }),
    response({ refresh_token: "r" }),
    response({ id_token: "i" }),
  ])
    await assert.rejects(ask(bad), { name: "AuthsuProtocolError" }, JSON.stringify(bad));
  for (const status of [400, 401, 403, 404])
    await assert.rejects(ask(null, status), { name: "AuthsuProtocolError" }, String(status));
  for (const status of [429, 500, 503])
    await assert.rejects(ask(null, status), { name: "AuthsuUnavailable" }, String(status));
  await assert.rejects(
    exchangeForDirectoryToken(
      async () => {
        throw new Error("network");
      },
      "https://auth.example",
      SECRET,
      "t",
    ),
    { name: "AuthsuUnavailable" },
  );
  await assert.rejects(
    exchangeForDirectoryToken(
      async () => new Response(null, { status: 307, headers: { location: "https://x.example" } }),
      "https://auth.example",
      SECRET,
      "t",
    ),
    { name: "AuthsuProtocolError" },
  );
  await assert.rejects(
    exchangeForDirectoryToken(
      async () => new Response("x".repeat(70_000)),
      "https://auth.example",
      SECRET,
      "t",
    ),
    { name: "AuthsuProtocolError" },
  );
});
