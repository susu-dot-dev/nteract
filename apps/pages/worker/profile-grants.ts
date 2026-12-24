/**
 * Short-lived HMAC-SHA256 read capability tokens authorizing one browser reader
 * to subscribe to a specific list of canonical profile Automerge document tree
 * IDs on a `Profiles` Durable Object shard.
 *
 * Token format: `ppg1.<kid>.<payloadB64u>.<sigB64u>`
 * MAC input:    `pages-profile-grant-v1\0<kid>\0<payloadB64u>`
 *
 * Keys come from `@nteract/session`'s `sessionKeyring(env)`, so key rotation
 * works identically to app sessions and list cursors: new grants are signed
 * with `keyring.active`, and verification resolves `kid` against all active
 * keys in `keyring.keys`.
 */
import {
  SESSION_KID_PATTERN,
  sessionKeyByKid,
  sessionKeyring,
  type SessionKeyringEnvironment,
} from "@nteract/session";
import { base64 } from "../shared/base64.ts";

export const PROFILE_GRANT_PURPOSE = "pages-profile-grant-v1";
export const PROFILE_GRANT_PREFIX = "ppg1";
export const PROFILE_GRANT_TTL_MS = 15 * 60 * 1000;
export const PROFILE_GRANT_MAX_DOCS = 100;
export const PROFILE_GRANT_MAX_LENGTH = 8192;
export const DEFAULT_PROFILE_SHARD = "default";

const PROFILE_GRANT_CLOCK_SKEW_MS = 60_000;
const PROFILE_DOC_ID_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const HMAC_SHA256_BYTES = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const hmacKeys = new Map<string, Promise<CryptoKey>>();

export type ProfileGrantEnv = SessionKeyringEnvironment;

export type ProfileGrantClaims = {
  v: 1;
  reader: string;
  pageId: string;
  shard: string;
  docs: string[];
  exp: number;
};

export type ProfileGrantInput = {
  reader: string;
  pageId: string;
  shard?: string;
  docs: readonly string[];
  ttlMs?: number;
};

export type SignedProfileGrant = {
  token: string;
  exp: number;
  shard: string;
  docs: string[];
};

function toBase64Url(bytes: Uint8Array): string {
  return base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL_PATTERN.test(text) || text.length % 4 === 1) return null;
  try {
    const padded = text
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(text.length + ((4 - (text.length % 4)) % 4), "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (toBase64Url(bytes) !== text) return null;
    return bytes;
  } catch {
    return null;
  }
}

function macInput(kid: string, payloadB64u: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`${PROFILE_GRANT_PURPOSE}\0${kid}\0${payloadB64u}`);
}

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = hmacKeys.get(secret);
  if (!key) {
    if (hmacKeys.size >= 16) hmacKeys.clear();
    key = crypto.subtle
      .importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
        "verify",
      ])
      .catch((error) => {
        hmacKeys.delete(secret);
        throw error;
      });
    hmacKeys.set(secret, key);
  }
  return key;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidDocId(value: unknown): value is string {
  return typeof value === "string" && PROFILE_DOC_ID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Sign a short-lived profile read capability grant with the keyring's active
 * key. Throws on invalid inputs, unconfigured keyring, or malformed keyring
 * (`SessionKeyringError`).
 */
export async function signProfileGrant(
  env: ProfileGrantEnv | undefined,
  input: ProfileGrantInput,
  now: number = Date.now(),
): Promise<SignedProfileGrant> {
  const keyring = sessionKeyring(env);
  if (!keyring) throw new Error("Profile grant signing is not configured");
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0)
    throw new TypeError("Invalid profile grant clock");
  if (!isNonEmptyString(input.reader)) throw new TypeError("Profile grant reader is required");
  if (!isNonEmptyString(input.pageId)) throw new TypeError("Profile grant pageId is required");

  const shard = input.shard === undefined ? DEFAULT_PROFILE_SHARD : input.shard;
  if (!isNonEmptyString(shard)) throw new TypeError("Profile grant shard must be non-empty");

  if (!Array.isArray(input.docs)) throw new TypeError("Profile grant docs must be an array");
  const uniqueDocs = new Set<string>();
  for (const doc of input.docs) {
    if (!isValidDocId(doc)) throw new TypeError("Invalid profile grant doc ID");
    uniqueDocs.add(doc);
  }
  const docs = Array.from(uniqueDocs).sort();
  if (docs.length < 1 || docs.length > PROFILE_GRANT_MAX_DOCS)
    throw new RangeError(
      `Profile grant docs must contain 1 to ${PROFILE_GRANT_MAX_DOCS} unique doc IDs`,
    );

  let ttlMs = PROFILE_GRANT_TTL_MS;
  if (input.ttlMs !== undefined) {
    if (typeof input.ttlMs !== "number" || !Number.isFinite(input.ttlMs))
      throw new TypeError("Invalid profile grant ttlMs");
    ttlMs = Math.min(PROFILE_GRANT_TTL_MS, Math.max(1, Math.trunc(input.ttlMs)));
  }

  const exp = now + ttlMs;
  if (!Number.isSafeInteger(exp)) throw new RangeError("Profile grant expiry out of range");

  const claims: ProfileGrantClaims = {
    v: 1,
    reader: input.reader,
    pageId: input.pageId,
    shard,
    docs,
    exp,
  };
  const payloadB64u = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const { kid, secret } = keyring.active;
  const key = await hmacKey(secret);
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, macInput(kid, payloadB64u)),
  );
  const token = `${PROFILE_GRANT_PREFIX}.${kid}.${payloadB64u}.${toBase64Url(signature)}`;
  if (token.length > PROFILE_GRANT_MAX_LENGTH)
    throw new RangeError(`Profile grant exceeds ${PROFILE_GRANT_MAX_LENGTH} characters`);

  return { token, exp, shard, docs };
}

/**
 * Verify a profile read capability grant for `expectedReader` (and optional
 * `expectedShard`) at `now`. Returns validated claims or `null` for any
 * invalid, tampered, mismatched, or expired token. Propagates
 * `SessionKeyringError` when `NOTEBOOK_CLOUD_APP_SESSION_KEYS` is malformed.
 */
export async function verifyProfileGrant(
  env: ProfileGrantEnv | undefined,
  token: unknown,
  expectedReader: string,
  now: number = Date.now(),
  expectedShard?: string,
): Promise<ProfileGrantClaims | null> {
  const keyring = sessionKeyring(env);
  if (!keyring) return null;
  if (!isNonEmptyString(expectedReader)) return null;
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0) return null;
  if (expectedShard !== undefined && !isNonEmptyString(expectedShard)) return null;
  if (typeof token !== "string" || token.length === 0 || token.length > PROFILE_GRANT_MAX_LENGTH)
    return null;

  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [prefix, kid, payloadB64u, sigB64u] = parts;
  if (
    prefix !== PROFILE_GRANT_PREFIX ||
    !SESSION_KID_PATTERN.test(kid) ||
    !BASE64URL_PATTERN.test(payloadB64u)
  )
    return null;

  const keyEntry = sessionKeyByKid(keyring, kid);
  if (!keyEntry) return null;

  const signature = fromBase64Url(sigB64u);
  if (!signature || signature.byteLength !== HMAC_SHA256_BYTES) return null;

  const key = await hmacKey(keyEntry.secret);
  const verified = await crypto.subtle.verify("HMAC", key, signature, macInput(kid, payloadB64u));
  if (!verified) return null;

  const payloadBytes = fromBase64Url(payloadB64u);
  if (!payloadBytes) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const { v, reader, pageId, shard, docs, exp } = parsed;
  if (v !== 1) return null;
  if (!isNonEmptyString(reader) || reader !== expectedReader) return null;
  if (!isNonEmptyString(pageId)) return null;
  if (!isNonEmptyString(shard)) return null;
  if (expectedShard !== undefined && shard !== expectedShard) return null;
  if (
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp) ||
    exp <= now ||
    exp > now + PROFILE_GRANT_TTL_MS + PROFILE_GRANT_CLOCK_SKEW_MS
  )
    return null;

  if (!Array.isArray(docs) || docs.length < 1 || docs.length > PROFILE_GRANT_MAX_DOCS) return null;
  const seen = new Set<string>();
  const validatedDocs: string[] = [];
  for (const doc of docs) {
    if (!isValidDocId(doc) || seen.has(doc)) return null;
    seen.add(doc);
    validatedDocs.push(doc);
  }

  return {
    v: 1,
    reader,
    pageId,
    shard,
    docs: validatedDocs,
    exp,
  };
}
