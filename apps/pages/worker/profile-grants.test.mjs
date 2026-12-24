import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionKeyringError } from "@nteract/session";
import {
  DEFAULT_PROFILE_SHARD,
  PROFILE_GRANT_MAX_DOCS,
  PROFILE_GRANT_MAX_LENGTH,
  PROFILE_GRANT_PREFIX,
  PROFILE_GRANT_PURPOSE,
  PROFILE_GRANT_TTL_MS,
  signProfileGrant,
  verifyProfileGrant,
} from "./profile-grants.ts";

const SECRET_1 = "a".repeat(40);
const SECRET_2 = "b".repeat(40);
const DOC_32_A = "0123456789abcdef0123456789abcdef";
const DOC_32_B = "fedcba9876543210fedcba9876543210";
const DOC_64_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const NOW = 1_700_000_000_000;

function keyringEnv(active, keys) {
  return {
    NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({ active, keys }),
  };
}

function toBase64Url(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function rawSign(secret, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

test("sign and verify happy path deduplicates and sorts docs and defaults shard", async () => {
  const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SECRET_1 };
  const signed = await signProfileGrant(
    env,
    {
      reader: "user:alice",
      pageId: "page-123",
      docs: [DOC_32_B, DOC_64_A, DOC_32_A, DOC_32_B],
    },
    NOW,
  );

  assert.equal(signed.shard, DEFAULT_PROFILE_SHARD);
  assert.equal(signed.exp, NOW + PROFILE_GRANT_TTL_MS);
  assert.deepEqual(signed.docs, [DOC_32_A, DOC_64_A, DOC_32_B]);

  const parts = signed.token.split(".");
  assert.equal(parts.length, 4);
  assert.equal(parts[0], PROFILE_GRANT_PREFIX);
  assert.equal(parts[1], "k1");

  const claims = await verifyProfileGrant(env, signed.token, "user:alice", NOW);
  assert.deepEqual(claims, {
    v: 1,
    reader: "user:alice",
    pageId: "page-123",
    shard: "default",
    docs: [DOC_32_A, DOC_64_A, DOC_32_B],
    exp: NOW + PROFILE_GRANT_TTL_MS,
  });

  const withShard = await verifyProfileGrant(env, signed.token, "user:alice", NOW, "default");
  assert.deepEqual(withShard, claims);
});

test("supports explicit shard and maximum doc count", async () => {
  const env = keyringEnv("k1", { k1: SECRET_1 });
  const docs = Array.from({ length: PROFILE_GRANT_MAX_DOCS }, (_, i) =>
    i.toString(16).padStart(32, "0"),
  );
  const signed = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "page-1", shard: "shard-eu-1", docs },
    NOW,
  );
  assert.equal(signed.shard, "shard-eu-1");
  assert.equal(signed.docs.length, PROFILE_GRANT_MAX_DOCS);
  assert.ok(signed.token.length <= PROFILE_GRANT_MAX_LENGTH);

  const claims = await verifyProfileGrant(env, signed.token, "user:alice", NOW, "shard-eu-1");
  assert.equal(claims?.shard, "shard-eu-1");
  assert.deepEqual(claims?.docs, docs);
});

test("key rotation verifies tokens from previous active key and rejects unknown kid", async () => {
  const envV1 = keyringEnv("k1", { k1: SECRET_1 });
  const grantV1 = await signProfileGrant(
    envV1,
    { reader: "user:alice", pageId: "page-1", docs: [DOC_32_A] },
    NOW,
  );
  assert.equal(grantV1.token.split(".")[1], "k1");

  // Rotate to k2 while retaining k1 in the keyring.
  const envV2 = keyringEnv("k2", { k1: SECRET_1, k2: SECRET_2 });
  const verifiedOld = await verifyProfileGrant(envV2, grantV1.token, "user:alice", NOW);
  assert.equal(verifiedOld?.reader, "user:alice");

  const grantV2 = await signProfileGrant(
    envV2,
    { reader: "user:alice", pageId: "page-1", docs: [DOC_32_A] },
    NOW,
  );
  assert.equal(grantV2.token.split(".")[1], "k2");
  assert.equal(
    (await verifyProfileGrant(envV2, grantV2.token, "user:alice", NOW))?.reader,
    "user:alice",
  );

  // Unknown kid (k1 retired from keyring).
  const envOnlyK2 = keyringEnv("k2", { k2: SECRET_2 });
  assert.equal(await verifyProfileGrant(envOnlyK2, grantV1.token, "user:alice", NOW), null);

  // Swapping kid to another key in the keyring fails MAC verification.
  const parts = grantV1.token.split(".");
  parts[1] = "k2";
  assert.equal(await verifyProfileGrant(envV2, parts.join("."), "user:alice", NOW), null);
});

test("propagates SessionKeyringError on malformed keyring and fails closed when unconfigured", async () => {
  const badEnv = { NOTEBOOK_CLOUD_APP_SESSION_KEYS: "{not-json" };
  await assert.rejects(
    signProfileGrant(badEnv, { reader: "user:alice", pageId: "p", docs: [DOC_32_A] }, NOW),
    SessionKeyringError,
  );
  await assert.rejects(
    verifyProfileGrant(badEnv, "ppg1.k1.abc.def", "user:alice", NOW),
    SessionKeyringError,
  );

  await assert.rejects(
    signProfileGrant({}, { reader: "user:alice", pageId: "p", docs: [DOC_32_A] }, NOW),
    /not configured/,
  );
  const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SECRET_1 };
  const { token } = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "p", docs: [DOC_32_A] },
    NOW,
  );
  assert.equal(await verifyProfileGrant({}, token, "user:alice", NOW), null);
});

test("rejects wrong reader, wrong expectedShard, and expired tokens", async () => {
  const env = keyringEnv("k1", { k1: SECRET_1 });
  const signed = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "page-1", shard: "shard-a", docs: [DOC_32_A], ttlMs: 60_000 },
    NOW,
  );

  assert.equal(await verifyProfileGrant(env, signed.token, "user:bob", NOW, "shard-a"), null);
  assert.equal(await verifyProfileGrant(env, signed.token, "user:alice", NOW, "shard-b"), null);
  assert.equal(
    (await verifyProfileGrant(env, signed.token, "user:alice", NOW + 59_999, "shard-a"))?.reader,
    "user:alice",
  );
  assert.equal(
    await verifyProfileGrant(env, signed.token, "user:alice", NOW + 60_000, "shard-a"),
    null,
  );
  assert.equal(
    await verifyProfileGrant(env, signed.token, "user:alice", NOW + 60_001, "shard-a"),
    null,
  );
});

test("rejects tokens with expiry beyond TTL + clock skew tolerance", async () => {
  const env = keyringEnv("k1", { k1: SECRET_1 });
  const signed = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "page-1", docs: [DOC_32_A] },
    NOW,
  );

  // Verifier clock 60s behind signer is tolerated.
  assert.equal(
    (await verifyProfileGrant(env, signed.token, "user:alice", NOW - 60_000))?.reader,
    "user:alice",
  );
  // Verifier clock 60s + 1ms behind signer exceeds tolerance.
  assert.equal(await verifyProfileGrant(env, signed.token, "user:alice", NOW - 60_001), null);
});

test("rejects tampered payload, tampered signature, wrong prefix, and non-string tokens", async () => {
  const env = keyringEnv("k1", { k1: SECRET_1 });
  const { token } = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "page-1", docs: [DOC_32_A] },
    NOW,
  );
  const [prefix, kid, payloadB64u, sigB64u] = token.split(".");

  // Tampered payload
  const tamperedClaims = {
    v: 1,
    reader: "user:alice",
    pageId: "page-1",
    shard: "default",
    docs: [DOC_32_B],
    exp: NOW + PROFILE_GRANT_TTL_MS,
  };
  const tamperedPayloadB64u = toBase64Url(new TextEncoder().encode(JSON.stringify(tamperedClaims)));
  assert.equal(
    await verifyProfileGrant(
      env,
      `${prefix}.${kid}.${tamperedPayloadB64u}.${sigB64u}`,
      "user:alice",
      NOW,
    ),
    null,
  );

  // Tampered signature (flip last character)
  const flippedChar = sigB64u.endsWith("A") ? "B" : "A";
  const tamperedSig = `${sigB64u.slice(0, -1)}${flippedChar}`;
  assert.equal(
    await verifyProfileGrant(
      env,
      `${prefix}.${kid}.${payloadB64u}.${tamperedSig}`,
      "user:alice",
      NOW,
    ),
    null,
  );

  // Wrong prefix
  assert.equal(
    await verifyProfileGrant(env, `pr1.${kid}.${payloadB64u}.${sigB64u}`, "user:alice", NOW),
    null,
  );

  // Missing / extra dot segments
  assert.equal(
    await verifyProfileGrant(env, `${prefix}.${payloadB64u}.${sigB64u}`, "user:alice", NOW),
    null,
  );
  assert.equal(await verifyProfileGrant(env, `${token}.extra`, "user:alice", NOW), null);

  // Non-canonical base64url (malleable unused trailing bits on 32-byte HMAC = 43 chars) is rejected.
  const b64uAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const lastIdx = b64uAlphabet.indexOf(sigB64u.at(-1));
  const nonCanonicalSig = `${sigB64u.slice(0, -1)}${b64uAlphabet[lastIdx ^ 1]}`;
  assert.equal(
    await verifyProfileGrant(
      env,
      `${prefix}.${kid}.${payloadB64u}.${nonCanonicalSig}`,
      "user:alice",
      NOW,
    ),
    null,
  );

  // Oversized token
  assert.equal(
    await verifyProfileGrant(
      env,
      `${prefix}.${kid}.${"a".repeat(PROFILE_GRANT_MAX_LENGTH)}.${sigB64u}`,
      "user:alice",
      NOW,
    ),
    null,
  );

  // Non-string tokens
  for (const bad of [null, undefined, 0, 42, true, {}, [], ""]) {
    assert.equal(await verifyProfileGrant(env, bad, "user:alice", NOW), null);
  }

  // Errors from signProfileGrant never leak the signing secret.
  await assert.rejects(
    signProfileGrant(
      env,
      { reader: "x".repeat(PROFILE_GRANT_MAX_LENGTH), pageId: "p", docs: [DOC_32_A] },
      NOW,
    ),
    (err) => err instanceof RangeError && !err.message.includes(SECRET_1),
  );
});

test("domain separation rejects HMACs without profile grant purpose and kid", async () => {
  const env = keyringEnv("k1", { k1: SECRET_1 });
  const claims = {
    v: 1,
    reader: "user:alice",
    pageId: "page-1",
    shard: "default",
    docs: [DOC_32_A],
    exp: NOW + 60_000,
  };
  const payloadB64u = toBase64Url(new TextEncoder().encode(JSON.stringify(claims)));

  // MAC over bare payloadB64u (like app-session) must not verify.
  const bareSig = toBase64Url(await rawSign(SECRET_1, payloadB64u));
  assert.equal(
    await verifyProfileGrant(
      env,
      `${PROFILE_GRANT_PREFIX}.k1.${payloadB64u}.${bareSig}`,
      "user:alice",
      NOW,
    ),
    null,
  );

  // MAC over different purpose must not verify.
  const otherPurposeSig = toBase64Url(await rawSign(SECRET_1, `other-purpose\0k1\0${payloadB64u}`));
  assert.equal(
    await verifyProfileGrant(
      env,
      `${PROFILE_GRANT_PREFIX}.k1.${payloadB64u}.${otherPurposeSig}`,
      "user:alice",
      NOW,
    ),
    null,
  );

  // Sanity check: exact domain-separated MAC verifies.
  const validSig = toBase64Url(
    await rawSign(SECRET_1, `${PROFILE_GRANT_PURPOSE}\0k1\0${payloadB64u}`),
  );
  assert.deepEqual(
    await verifyProfileGrant(
      env,
      `${PROFILE_GRANT_PREFIX}.k1.${payloadB64u}.${validSig}`,
      "user:alice",
      NOW,
    ),
    claims,
  );
});

test("rejects empty, oversized, duplicate, and non-hex docs in signing and verification", async () => {
  const env = keyringEnv("k1", { k1: SECRET_1 });

  await assert.rejects(
    signProfileGrant(env, { reader: "user:alice", pageId: "p", docs: [] }, NOW),
    RangeError,
  );

  const tooMany = Array.from({ length: PROFILE_GRANT_MAX_DOCS + 1 }, (_, i) =>
    i.toString(16).padStart(32, "0"),
  );
  await assert.rejects(
    signProfileGrant(env, { reader: "user:alice", pageId: "p", docs: tooMany }, NOW),
    RangeError,
  );

  const badDocIds = [
    "",
    "not-hex",
    "0123456789ABCDEF0123456789ABCDEF", // uppercase
    "0".repeat(31),
    "0".repeat(33),
    "0".repeat(48),
    "0".repeat(63),
    "0".repeat(65),
    "g".repeat(32),
  ];
  for (const badDoc of badDocIds) {
    await assert.rejects(
      signProfileGrant(env, { reader: "user:alice", pageId: "p", docs: [badDoc] }, NOW),
      TypeError,
    );
  }

  // Empty reader, pageId, or explicit empty shard are rejected on sign.
  await assert.rejects(
    signProfileGrant(env, { reader: "", pageId: "p", docs: [DOC_32_A] }, NOW),
    TypeError,
  );
  await assert.rejects(
    signProfileGrant(env, { reader: "user:alice", pageId: "   ", docs: [DOC_32_A] }, NOW),
    TypeError,
  );
  await assert.rejects(
    signProfileGrant(env, { reader: "user:alice", pageId: "p", shard: "", docs: [DOC_32_A] }, NOW),
    TypeError,
  );

  // Even with a valid MAC, verifier rejects invalid claim payloads (duplicate docs, bad doc, empty docs, wrong version).
  const invalidPayloads = [
    {
      v: 2,
      reader: "user:alice",
      pageId: "p",
      shard: "default",
      docs: [DOC_32_A],
      exp: NOW + 1000,
    },
    { v: 1, reader: "user:alice", pageId: "p", shard: "default", docs: [], exp: NOW + 1000 },
    {
      v: 1,
      reader: "user:alice",
      pageId: "p",
      shard: "default",
      docs: [DOC_32_A, DOC_32_A],
      exp: NOW + 1000,
    },
    { v: 1, reader: "user:alice", pageId: "p", shard: "default", docs: ["ZZZZ"], exp: NOW + 1000 },
    { v: 1, reader: "user:alice", pageId: "", shard: "default", docs: [DOC_32_A], exp: NOW + 1000 },
  ];
  for (const claims of invalidPayloads) {
    const payloadB64u = toBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
    const sigB64u = toBase64Url(
      await rawSign(SECRET_1, `${PROFILE_GRANT_PURPOSE}\0k1\0${payloadB64u}`),
    );
    assert.equal(
      await verifyProfileGrant(
        env,
        `${PROFILE_GRANT_PREFIX}.k1.${payloadB64u}.${sigB64u}`,
        "user:alice",
        NOW,
      ),
      null,
    );
  }
});

test("clamps ttlMs to 1..PROFILE_GRANT_TTL_MS", async () => {
  const env = keyringEnv("k1", { k1: SECRET_1 });

  const excessive = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "p", docs: [DOC_32_A], ttlMs: 24 * 60 * 60 * 1000 },
    NOW,
  );
  assert.equal(excessive.exp, NOW + PROFILE_GRANT_TTL_MS);

  const zero = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "p", docs: [DOC_32_A], ttlMs: 0 },
    NOW,
  );
  assert.equal(zero.exp, NOW + 1);

  const negative = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "p", docs: [DOC_32_A], ttlMs: -5000 },
    NOW,
  );
  assert.equal(negative.exp, NOW + 1);

  const fractional = await signProfileGrant(
    env,
    { reader: "user:alice", pageId: "p", docs: [DOC_32_A], ttlMs: 5000.9 },
    NOW,
  );
  assert.equal(fractional.exp, NOW + 5000);

  await assert.rejects(
    signProfileGrant(
      env,
      { reader: "user:alice", pageId: "p", docs: [DOC_32_A], ttlMs: Number.NaN },
      NOW,
    ),
    TypeError,
  );
});
