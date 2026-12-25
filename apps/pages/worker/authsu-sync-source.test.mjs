import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { AuthsuConfigError } from "./authsu-config.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import { readAuthsuSyncProfile, verifyAuthsuSyncMessage } from "./authsu-sync-source.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const AGENT = "33333333-3333-4333-8333-333333333333";
const ORG = "22222222-2222-4222-8222-222222222222";
const SECRET = "test-admin-secret-never-logged";
const ISSUER = "https://sync.auth.example";
const AUDIENCE = "https://app.susu.dev";
const env = {
  PAGES_AUTHSU_URL: ISSUER,
  PAGES_AUTHSU_ADMIN_API_KEY: SECRET,
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: AUDIENCE,
};

// Authsu's checked-in internal/syncout/testdata/messages.json contract fixture.
const fixtureKey = {
  kty: "RSA",
  use: "sig",
  alg: "RS256",
  kid: "lUrNZ_imvj0",
  n: "upW24qfblZoEY--YELJZt4M72q0bUb4ZTz5rNjxa1mpvdo98rOMgnEcadfwhEQut8klTcsHMfpC0lPJOuG79q8fI94BO8yXfAl4-JPaDyhbI7hIh6va5z03RP2QBtezAUjsN2JZ4gVRDcOjVaHfYaOWEF4bDpZmkJnk0T5wCFsFx8FT45lxQySqtlHWchJF5Td31BP3rAtpwKBgCuc9t0dcCFbYnUx8Yx2AMmkLOfako9cyjV3Xbl1kZZ2VtAqRUbgaAj9qf2onMuPRIZMwIbQvm7q1Sq_lyrvHtvv-HEpQMbW8ggzS1ed_vzSGG66u2OpLjij77fcW6FD29EZu3sQ",
  e: "AQAB",
};
const fixtureMessages = [
  [
    "user",
    USER,
    "eyJhbGciOiJSUzI1NiIsImtpZCI6ImxVck5aX2ltdmowIiwidHlwIjoiSldUIn0.eyJ0eXAiOiJhdXRoc3UuY2hhbmdlIiwidiI6MiwiaXNzIjoiaHR0cHM6Ly9hdXRoLnN1c3UuZGV2IiwiYXVkIjoiaHR0cHM6Ly9hcHAuc3VzdS5kZXYiLCJraW5kIjoidXNlciIsImlkIjoiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIn0.FZhHXxO5_tWazznTOiuQiaVXnJWqHHfF8LDxTI5CSVbp7v2pJEDkjgS5wUA54YleUIFuZC2_twZhvqNpOMIRekahEa39hNB-Zp2FqVWYhm7UcPNDZwMatN8CASYBZvj8rRmJ1-0A11L-r-BHA1au_DT3R6xgyTvrWyoI5DXkeg5cPcKXsL-y4khJytPz_8SGVHzF4nF0hMF3txoe6bGT8X7ylROvw9WTboI_0P1EJvkhMxDq3XC3PhEx359mtRATSyDTTAucoAWmWsK1Xh86hWZrQaauy3Bzn2eHWYmC7linrKYfVB6nPXKz-CSw30gYVcxs42JpwpMOAPjIGOpplw",
  ],
  [
    "agent",
    AGENT,
    "eyJhbGciOiJSUzI1NiIsImtpZCI6ImxVck5aX2ltdmowIiwidHlwIjoiSldUIn0.eyJ0eXAiOiJhdXRoc3UuY2hhbmdlIiwidiI6MiwiaXNzIjoiaHR0cHM6Ly9hdXRoLnN1c3UuZGV2IiwiYXVkIjoiaHR0cHM6Ly9hcHAuc3VzdS5kZXYiLCJraW5kIjoiYWdlbnQiLCJpZCI6IjMzMzMzMzMzLTMzMzMtNDMzMy04MzMzLTMzMzMzMzMzMzMzMyJ9.kyUEe9m2wwM8LAVHR9f8HLLMqKi71pyuwe_OwE3-KHbCcpY8mZVFJ8VTQ544G2mnegVZjnYwrVW1kYdKvug1r9SbG037-9-VCjgwrHXGE7oyCSp7T6sGJClcy_m6r9p5VrjqJby3ikoiKgoWC83uEmXgSuVapQmMXdx8ljxq-lIQQ3GIklkHVMNQhorvjo4m0GBw1eaAPoySdbvZy9Xb94AVQqY5IIYwmlF2Jk9tcaMVsHIUNkKS5nW6iLqV_W1KqbQoZJRN1r351jytCIRJihW-6s2pfm1UFWg0_fX1GfRcP0kFkeulrb3XYi2YE2F_F79gI9AvYiO57OlxmRN2Ow",
  ],
  [
    "org",
    ORG,
    "eyJhbGciOiJSUzI1NiIsImtpZCI6ImxVck5aX2ltdmowIiwidHlwIjoiSldUIn0.eyJ0eXAiOiJhdXRoc3UuY2hhbmdlIiwidiI6MiwiaXNzIjoiaHR0cHM6Ly9hdXRoLnN1c3UuZGV2IiwiYXVkIjoiaHR0cHM6Ly9hcHAuc3VzdS5kZXYiLCJraW5kIjoib3JnIiwiaWQiOiIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIifQ.FouRiSsrtyq35-W8Ea_NTY5ZXdHnhQkDeSzIrMn8HVzz_wASviyvN3eF-gxjXyMPyt7CUOsyR-rFw9Hu2ykRkUlNkN68W3-_Mad5IPjRApdmp8a_NmFsf63rx-V0F_MzA7AiqDZub4zFkyVLLAOwcQgvY0xpo7DPw7NNQP44uopxfMwRVq5NJ8h8qLW0NmuLv3ArXP1Q-lcGZLAUF7zyXTQlMjobBl4vpltGu1renaDEzfETWNlBTuWAnHFpeuLBdMt9MpNHaAQ2jIUkRk_KmaB0CK7NpHrrbUU1VIaEMqEZRNJc_34NcQLnGcwYpAiEgv5iglyNe1C-Pb3Xjy66VA",
  ],
];

function mockJwks(t, issuer, key) {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/keys` });
    if (url === `${issuer}/keys`) return Response.json({ keys: [key] });
    throw new Error("unexpected request");
  });
}

test("verifies Authsu's signed user, agent and org fixtures", async (t) => {
  const issuer = "https://auth.susu.dev";
  const fixtureEnv = { ...env, PAGES_AUTHSU_URL: issuer };
  mockJwks(t, issuer, fixtureKey);
  for (const [kind, id, jws] of fixtureMessages)
    assert.deepEqual(await verifyAuthsuSyncMessage(fixtureEnv, jws), { kind, id });
  const [header, payload, signature] = fixtureMessages[0][2].split(".");
  const tampered = Buffer.from(
    JSON.stringify({
      typ: "authsu.change",
      v: 2,
      iss: issuer,
      aud: AUDIENCE,
      kind: "user",
      id: ORG,
    }),
  ).toString("base64url");
  await assert.rejects(verifyAuthsuSyncMessage(fixtureEnv, `${header}.${tampered}.${signature}`));
  await assert.rejects(verifyAuthsuSyncMessage(fixtureEnv, `${header}.${payload}.!`));
});

test("checks event claims only after signature verification, and refuses other algorithms and keys", async (t) => {
  const issuer = "https://claims.auth.example";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  mockJwks(t, issuer, { ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256" });
  const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const sign = (claims, header = { alg: "RS256", kid: "test" }) => {
    const input = `${encode(header)}.${encode(claims)}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  };
  const event = { typ: "authsu.change", v: 2, iss: issuer, aud: AUDIENCE, kind: "user", id: USER };
  const local = { ...env, PAGES_AUTHSU_URL: issuer };
  assert.deepEqual(await verifyAuthsuSyncMessage(local, sign(event)), { kind: "user", id: USER });
  assert.deepEqual(
    await verifyAuthsuSyncMessage({ ...local, PAGES_AUTHSU_URL: `${issuer}/` }, sign(event)),
    { kind: "user", id: USER },
  );
  const legacy = { typ: "authsu.change.v1", v: 1, kind: "user", id: USER };
  const signedLegacy = sign(legacy);
  assert.equal(await verifyAuthsuSyncMessage(local, signedLegacy), null);
  assert.equal(
    await verifyAuthsuSyncMessage(
      { ...local, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: undefined },
      signedLegacy,
    ),
    null,
  );
  const [legacyHeader, , legacySignature] = signedLegacy.split(".");
  const tamperedLegacy = `${legacyHeader}.${encode({ ...legacy, id: ORG })}.${legacySignature}`;
  await assert.rejects(verifyAuthsuSyncMessage(local, tamperedLegacy), AuthsuProtocolError);
  await assert.rejects(
    verifyAuthsuSyncMessage({ ...local, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: undefined }, tamperedLegacy),
    AuthsuProtocolError,
  );
  for (const changes of [
    { typ: "authsu.change.v1" },
    { typ: "authsu.change.v1", v: "1" },
    { typ: "JWT" },
    { typ: undefined },
    { typ: 2 },
    { v: 1 },
    { v: "2" },
    { v: undefined },
    { iss: "https://other.auth.example" },
    { iss: `${issuer}/` },
    { iss: undefined },
    { iss: null },
    { iss: 42 },
    { aud: "https://other.example" },
    { aud: undefined },
    { aud: null },
    { aud: 42 },
    { aud: [AUDIENCE] },
    { aud: ["https://other.example", AUDIENCE] },
    { aud: [] },
    { kind: "other" },
    { id: USER.toUpperCase().replace("11111111", "ABCDEF12") },
    { id: "../admin" },
  ])
    await assert.rejects(
      verifyAuthsuSyncMessage(local, sign({ ...event, ...changes })),
      AuthsuProtocolError,
      JSON.stringify(changes),
    );
  await assert.rejects(
    verifyAuthsuSyncMessage(
      { ...local, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://other.example" },
      sign(event),
    ),
    AuthsuProtocolError,
  );
  await assert.rejects(
    verifyAuthsuSyncMessage({ ...local, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: undefined }, sign(event)),
    AuthsuConfigError,
  );
  await assert.rejects(
    verifyAuthsuSyncMessage(
      { ...local, PAGES_AUTHSU_RESOURCE: "https://other.example" },
      sign(event),
    ),
    AuthsuConfigError,
  );
  await assert.rejects(verifyAuthsuSyncMessage(local, sign(event, { alg: "HS256", kid: "test" })));
  await assert.rejects(
    verifyAuthsuSyncMessage(local, sign(event, { alg: "RS256", kid: "missing" })),
  );
  await assert.rejects(verifyAuthsuSyncMessage(local, { body: sign(event) }));
});

test("reads current profiles with the admin credential and preserves upstream fields", async () => {
  const cases = [
    [
      { kind: "user", id: USER },
      { id: USER, name: "Ada", status: "active", picture: `${ISSUER}/picture/sprite?variant=cat` },
      "user",
      { displayName: "Ada", pictureUrl: `${ISSUER}/picture/sprite?variant=cat`, removed: false },
    ],
    [
      { kind: "user", id: USER },
      {
        id: USER,
        name: "ada@example.com",
        status: "active",
        picture: `${ISSUER}/new-picture/path`,
      },
      "user",
      { displayName: "ada@example.com", pictureUrl: `${ISSUER}/new-picture/path`, removed: false },
    ],
    [
      { kind: "user", id: USER },
      { id: USER, status: "revoked" },
      "user",
      { displayName: null, pictureUrl: null, removed: true },
    ],
    [
      { kind: "agent", id: AGENT },
      { id: AGENT, userId: USER, name: "Agent", status: "revoked" },
      "admin/agent",
      { displayName: "Agent", pictureUrl: null, removed: true, ownerId: USER },
    ],
    [
      { kind: "org", id: ORG },
      { id: ORG, kind: "standard", name: "Company", status: "active" },
      "admin/org",
      { displayName: "Company", pictureUrl: null, removed: false },
    ],
    [
      { kind: "org", id: ORG },
      { id: ORG, kind: "sandbox", name: "Scratch", status: "expired" },
      "admin/org",
      { displayName: "Scratch", pictureUrl: null, removed: true },
    ],
    [
      { kind: "user", id: USER },
      { id: USER, name: null, picture: null, status: "active" },
      "user",
      { displayName: null, pictureUrl: null, removed: false },
    ],
  ];
  for (const [subject, response, path, expected] of cases) {
    const fetcher = async (url, init) => {
      assert.equal(url, `${ISSUER}/api/${path}/${subject.id}`);
      assert.equal(init.method, "GET");
      assert.equal(init.headers.Authorization, `Bearer ${SECRET}`);
      assert.equal(init.redirect, "manual");
      assert.ok(init.signal instanceof AbortSignal);
      return Response.json(response);
    };
    assert.deepEqual(await readAuthsuSyncProfile(env, subject, fetcher), {
      ...subject,
      ...expected,
    });
  }
});

test("only subject-specific 404s are authoritative absence", async () => {
  for (const subject of [
    { kind: "user", id: USER },
    { kind: "agent", id: AGENT },
    { kind: "org", id: ORG },
  ]) {
    const reply =
      (body, status = 404) =>
      async () =>
        Response.json(body, { status });
    assert.equal(
      await readAuthsuSyncProfile(
        env,
        subject,
        reply({ error: { code: `${subject.kind}_not_found` } }),
      ),
      null,
    );
    for (const body of [
      {},
      { error: "not_found" },
      { error: { code: "not_found" } },
      { error: { code: "member_not_found" } },
    ])
      await assert.rejects(readAuthsuSyncProfile(env, subject, reply(body)));
    for (const status of [401, 403, 429, 500, 503])
      await assert.rejects(
        readAuthsuSyncProfile(
          env,
          subject,
          reply({ error: { code: `${subject.kind}_not_found` } }, status),
        ),
      );
  }
});

test("rejects malformed or untrusted profiles, redirects, oversized bodies and unsafe configuration", async () => {
  const user = { kind: "user", id: USER };
  const good = { id: USER, status: "active", name: "Ada" };
  for (const value of [
    null,
    [],
    {},
    { ...good, id: AGENT },
    { ...good, status: "unknown" },
    { ...good, name: 42 },
    { ...good, picture: 42 },
    { ...good, picture: "https://evil.example/picture/sprite" },
  ])
    await assert.rejects(readAuthsuSyncProfile(env, user, async () => Response.json(value)));
  await assert.rejects(
    readAuthsuSyncProfile(env, { kind: "agent", id: AGENT }, async () =>
      Response.json({ id: AGENT, status: "active" }),
    ),
  );
  await assert.rejects(
    readAuthsuSyncProfile(env, user, async () => new Response(null, { status: 302 })),
  );
  await assert.rejects(
    readAuthsuSyncProfile(env, user, async () => new Response("x".repeat(65537))),
  );
  await assert.rejects(readAuthsuSyncProfile({ ...env, PAGES_AUTHSU_ADMIN_API_KEY: "" }, user));
  await assert.rejects(readAuthsuSyncProfile(env, { ...user, id: "../../admin" }));
});

test("does not expose the admin credential through errors or logs", async (t) => {
  const logs = [];
  for (const method of ["log", "warn", "error"])
    t.mock.method(console, method, (...args) => logs.push(args));
  const user = { kind: "user", id: USER };
  for (const fetcher of [
    async () => {
      throw new Error(SECRET);
    },
    async () => new Response(SECRET, { status: 403 }),
    async () => new Response(SECRET),
  ]) {
    await assert.rejects(
      readAuthsuSyncProfile(env, user, fetcher),
      (error) => !String(error).includes(SECRET),
    );
  }
  assert.equal(JSON.stringify(logs).includes(SECRET), false);
});

test("distinguishes configuration, availability, and protocol errors and honors signing algorithm policy", async (t) => {
  const user = { kind: "user", id: USER };
  await assert.rejects(
    readAuthsuSyncProfile({ ...env, PAGES_AUTHSU_URL: "" }, user),
    AuthsuConfigError,
  );
  await assert.rejects(
    readAuthsuSyncProfile({ ...env, PAGES_AUTHSU_ADMIN_API_KEY: "x".repeat(1025) }, user),
    AuthsuConfigError,
  );
  for (const status of [429, 500, 503]) {
    await assert.rejects(
      readAuthsuSyncProfile(env, user, async () => new Response("retry", { status })),
      AuthsuUnavailable,
    );
  }
  await assert.rejects(
    readAuthsuSyncProfile(
      env,
      user,
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("stream broke"));
            },
          }),
          { status: 200 },
        ),
    ),
    AuthsuUnavailable,
  );
  for (const status of [400, 401, 403]) {
    await assert.rejects(
      readAuthsuSyncProfile(env, user, async () => new Response("nope", { status })),
      AuthsuProtocolError,
    );
  }

  // Blank and whitespace-only names normalize to null; surrounding whitespace is trimmed.
  assert.deepEqual(
    await readAuthsuSyncProfile(env, user, async () =>
      Response.json({ id: USER, name: "   ", status: "active" }),
    ),
    { kind: "user", id: USER, displayName: null, pictureUrl: null, removed: false },
  );
  assert.deepEqual(
    await readAuthsuSyncProfile(env, user, async () =>
      Response.json({ id: USER, name: " Ada ", status: "active" }),
    ),
    { kind: "user", id: USER, displayName: "Ada", pictureUrl: null, removed: false },
  );

  // Signing algorithm policy is validated eagerly and JWKS 5xx maps to AuthsuUnavailable.
  const unavailableIssuer = "https://jwks-down.auth.example";
  await assert.rejects(
    verifyAuthsuSyncMessage(
      { ...env, PAGES_AUTHSU_URL: unavailableIssuer, PAGES_AUTHSU_SIGNING_ALGORITHMS: "HS256" },
      fixtureMessages[0][2],
    ),
    AuthsuConfigError,
  );
  t.mock.method(globalThis, "fetch", async () => new Response("down", { status: 503 }));
  await assert.rejects(
    verifyAuthsuSyncMessage({ ...env, PAGES_AUTHSU_URL: unavailableIssuer }, fixtureMessages[0][2]),
    AuthsuUnavailable,
  );
});
