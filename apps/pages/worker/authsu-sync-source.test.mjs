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
const env = { PAGES_AUTHSU_URL: ISSUER, PAGES_AUTHSU_ADMIN_API_KEY: SECRET };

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
    "eyJhbGciOiJSUzI1NiIsImtpZCI6ImxVck5aX2ltdmowIiwidHlwIjoiSldUIn0.eyJ0eXAiOiJhdXRoc3UuY2hhbmdlLnYxIiwidiI6MSwia2luZCI6InVzZXIiLCJpZCI6IjExMTExMTExLTExMTEtNDExMS04MTExLTExMTExMTExMTExMSJ9.kOGUBo4740aFLeHpJegFmem0bGf_KHPWldjVjO5h8XFBTxlD3WqCaqJVoPwiuEk94_ge7wPrzCVdplZ9r3IeXyqClc9RWnSpMu-YMKFckGqw_NCeB39EXJ7o3aA9BedmEf-PP1F7EIp7V2XOU6FE2J5ps45SBhuvvMSApGrxJm_YQj3UQEwofMRlmMvKbCyJ4RFK32C4SPjQQwPYBXM4TiG2-XP_CoTOMSYkaa9yZ5zgYVf0LtTx_3THZ6TizNukeo0HNnNtlLuxY9coD60YYUr1N165XiR0V8NkANQGkCKgeGJiKe-wa94R8VFTliC30AhxrspV1ZF7gdkquyxBxQ",
  ],
  [
    "agent",
    AGENT,
    "eyJhbGciOiJSUzI1NiIsImtpZCI6ImxVck5aX2ltdmowIiwidHlwIjoiSldUIn0.eyJ0eXAiOiJhdXRoc3UuY2hhbmdlLnYxIiwidiI6MSwia2luZCI6ImFnZW50IiwiaWQiOiIzMzMzMzMzMy0zMzMzLTQzMzMtODMzMy0zMzMzMzMzMzMzMzMifQ.umRynN0kx7NHUm9eS7-Z8oOX53mXzRe6JNk0p4ZdGX42h6s6GsFCATnFWVuFNRqucxlDvaBgsDCv7uonNDbqSZLC7QSvnYQHXzIOBYwRIfe8buC16kfRHa_7IGZ9HJHhIzS3D_GOaqaRFfxDTrP711g0gPy2w1Uv30MecSnpgrnCUiG6XRnrmU3zfxWyo39-X0zDUHk4imZ3jE74nNH68NWK_u5wqr3RvwbGTU613QO-GfG9hBrut9Xi3vtt0KJa59Hd8zYmu6XyIU_5cOrotqvqA-BxwyGHzu7nharoKRNwB8rU6GppZP-XbRAZmpHqz1JiZ1Eb0_cPjK2DJd1F3g",
  ],
  [
    "org",
    ORG,
    "eyJhbGciOiJSUzI1NiIsImtpZCI6ImxVck5aX2ltdmowIiwidHlwIjoiSldUIn0.eyJ0eXAiOiJhdXRoc3UuY2hhbmdlLnYxIiwidiI6MSwia2luZCI6Im9yZyIsImlkIjoiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyIn0.D9Q5kfdopR9GdTpQe6OZoMQI90Lt2pQZmvgPmRVTRljX7aeS7XWTsSr50Yuj_4HDTLfANz9wWEyMAlQEKF8ASMK-UyFk9ZEc-utmfffo_qidN5ZGhWzGCpBW3F27jObcKeaW-DTB5m8WDgntMu6g5ghZyqurC_3ZkqrAGilYvyCXrHwZ6GaZkE7MgAxWI-D4088v0O9qKcO3YTn-SCMKQBvWfc8Hxh5YFOP5E6jxv91bYZBmqjDo4cVJLLLBEPtxdExehL_oUg3_E5FLWaXWuyjH1Y-B-sEiIq06DiGPRcSMk73I4HTI9aw3tNZ613GquT38GZmAMVzn69ViX3YXCw",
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
  mockJwks(t, ISSUER, fixtureKey);
  for (const [kind, id, jws] of fixtureMessages)
    assert.deepEqual(await verifyAuthsuSyncMessage(env, jws), { kind, id });
  const [header, payload, signature] = fixtureMessages[0][2].split(".");
  const tampered = Buffer.from(
    JSON.stringify({ typ: "authsu.change.v1", v: 1, kind: "user", id: ORG }),
  ).toString("base64url");
  await assert.rejects(verifyAuthsuSyncMessage(env, `${header}.${tampered}.${signature}`));
  await assert.rejects(verifyAuthsuSyncMessage(env, `${header}.${payload}.!`));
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
  const event = { typ: "authsu.change.v1", v: 1, kind: "user", id: USER };
  const local = { ...env, PAGES_AUTHSU_URL: issuer };
  assert.deepEqual(await verifyAuthsuSyncMessage(local, sign(event)), { kind: "user", id: USER });
  for (const changes of [
    { typ: "JWT" },
    { v: 2 },
    { v: "1" },
    { kind: "other" },
    { id: USER.toUpperCase().replace("11111111", "ABCDEF12") },
    { id: "../admin" },
  ])
    await assert.rejects(verifyAuthsuSyncMessage(local, sign({ ...event, ...changes })));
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
      { PAGES_AUTHSU_URL: unavailableIssuer, PAGES_AUTHSU_SIGNING_ALGORITHMS: "HS256" },
      fixtureMessages[0][2],
    ),
    AuthsuConfigError,
  );
  t.mock.method(globalThis, "fetch", async () => new Response("down", { status: 503 }));
  await assert.rejects(
    verifyAuthsuSyncMessage({ PAGES_AUTHSU_URL: unavailableIssuer }, fixtureMessages[0][2]),
    AuthsuUnavailable,
  );
});
