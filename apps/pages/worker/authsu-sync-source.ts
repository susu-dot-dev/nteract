import { issuerProfilePicture, verifyOidcJwtSignature } from "@nteract/session";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import {
  AuthsuConfigError,
  authsuIssuer,
  authsuResource,
  authsuSigningAlgorithms,
  type PagesEnv,
} from "./authsu-config.ts";
import {
  authsuFetch,
  AuthsuProtocolError,
  AuthsuUnavailable,
  discardBody,
  readLimited,
} from "./authsu-http.ts";

export type AuthsuSyncSubject =
  | { kind: "user"; id: string }
  | { kind: "agent"; id: string }
  | { kind: "org"; id: string };

type AuthsuSyncProfileBase = {
  id: string;
  displayName: string | null;
  pictureUrl: string | null;
  removed: boolean;
};

export type AuthsuSyncProfile =
  | ({ kind: "user" } & AuthsuSyncProfileBase)
  | ({ kind: "agent"; ownerId: string } & AuthsuSyncProfileBase)
  | ({ kind: "org" } & AuthsuSyncProfileBase);

const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_ADMIN_API_KEY_LENGTH = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/u;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function subject(value: unknown): AuthsuSyncSubject {
  if (!isObjectRecord(value)) throw new AuthsuProtocolError();
  const { kind, id } = value;
  if (
    (kind !== "user" && kind !== "agent" && kind !== "org") ||
    typeof id !== "string" ||
    !UUID.test(id)
  ) {
    throw new AuthsuProtocolError();
  }
  return { kind, id };
}

function issuerFor(env: PagesEnv): string {
  const issuer = authsuIssuer(env);
  if (!issuer) throw new AuthsuConfigError("authsu is not configured");
  return issuer;
}

function audienceFor(env: PagesEnv): string {
  const origin = env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN;
  if (typeof origin !== "string" || !origin.trim()) {
    throw new AuthsuConfigError("NOTEBOOK_CLOUD_PUBLIC_ORIGIN is required for authsu profile sync");
  }
  let publicOrigin: string;
  try {
    publicOrigin = pagesPublicOrigin({ NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin.trim() });
  } catch {
    throw new AuthsuConfigError("NOTEBOOK_CLOUD_PUBLIC_ORIGIN is invalid for authsu profile sync");
  }
  return authsuResource(env, publicOrigin);
}

export function adminApiKeyFor(env: PagesEnv): string {
  const secret = env.PAGES_AUTHSU_ADMIN_API_KEY;
  if (
    typeof secret !== "string" ||
    secret.length > MAX_ADMIN_API_KEY_LENGTH ||
    !PRINTABLE_ASCII.test(secret)
  ) {
    throw new AuthsuConfigError("authsu admin credential is not configured");
  }
  return secret;
}

async function readJsonObject(response: Response): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readLimited(response));
  } catch (error) {
    if (error instanceof AuthsuUnavailable) throw error;
    throw new AuthsuProtocolError();
  }
  if (!isObjectRecord(parsed)) throw new AuthsuProtocolError();
  return parsed;
}

function parseProfileResponse(
  issuer: string,
  requested: AuthsuSyncSubject,
  value: Record<string, unknown>,
): AuthsuSyncProfile {
  const { kind, id } = requested;
  if (value.id !== id) throw new AuthsuProtocolError();
  if (kind === "org") {
    if (
      (value.kind !== "standard" && value.kind !== "sandbox") ||
      (value.status !== "active" && value.status !== "expired")
    ) {
      throw new AuthsuProtocolError();
    }
  } else if (value.status !== "active" && value.status !== "revoked") {
    throw new AuthsuProtocolError();
  }
  const name = value.name;
  if (name !== undefined && name !== null && typeof name !== "string") {
    throw new AuthsuProtocolError();
  }
  const trimmedName = typeof name === "string" ? name.trim() : "";
  const displayName = trimmedName.length > 0 ? trimmedName : null;

  let pictureUrl: string | null = null;
  if (value.picture !== undefined && value.picture !== null) {
    const checked = issuerProfilePicture(issuer, value.picture);
    if (!checked) throw new AuthsuProtocolError();
    pictureUrl = checked;
  }

  const base: AuthsuSyncProfileBase = {
    id,
    displayName,
    pictureUrl,
    removed: kind === "org" ? value.status === "expired" : value.status === "revoked",
  };
  if (kind === "agent") {
    if (typeof value.userId !== "string" || !UUID.test(value.userId)) {
      throw new AuthsuProtocolError();
    }
    return { kind, ownerId: value.userId, ...base };
  }
  return { kind, ...base };
}

/** A signed invalidation requests current state; null means the obsolete v1 message was dropped. */
export async function verifyAuthsuSyncMessage(
  env: PagesEnv,
  body: unknown,
): Promise<AuthsuSyncSubject | null> {
  if (typeof body !== "string" || body.length > MAX_MESSAGE_BYTES || !COMPACT_JWS.test(body)) {
    throw new AuthsuProtocolError();
  }
  const issuer = issuerFor(env);
  const signingAlgorithms = authsuSigningAlgorithms(env);
  let payload: unknown;
  try {
    payload = await verifyOidcJwtSignature(body, {
      issuer,
      clientId: "",
      ...(signingAlgorithms !== undefined ? { signingAlgorithms } : {}),
    });
  } catch (error) {
    const authErr = isObjectRecord(error) ? error : null;
    if (
      authErr?.name === "AuthError" &&
      typeof authErr.status === "number" &&
      authErr.status >= 500
    ) {
      throw new AuthsuUnavailable(authErr.status);
    }
    // Verification errors can contain untrusted input. All failures must be retried.
    throw new AuthsuProtocolError("authsu change signature could not be verified");
  }
  if (isObjectRecord(payload) && payload.typ === "authsu.change.v1" && payload.v === 1) {
    return null;
  }
  if (
    !isObjectRecord(payload) ||
    payload.typ !== "authsu.change" ||
    payload.v !== 2 ||
    payload.iss !== issuer ||
    payload.aud !== audienceFor(env)
  ) {
    throw new AuthsuProtocolError();
  }
  return subject(payload);
}

/** Null means authsu explicitly reported that this particular subject is absent. */
export async function readAuthsuSyncProfile(
  env: PagesEnv,
  requested: AuthsuSyncSubject,
  fetcher: typeof fetch = fetch,
): Promise<AuthsuSyncProfile | null> {
  const checkedSubject = subject(requested);
  const { kind, id } = checkedSubject;
  const issuer = issuerFor(env);
  const secret = adminApiKeyFor(env);
  const path = kind === "user" ? "user" : `admin/${kind}`;
  const response = await authsuFetch(fetcher, `${issuer}/api/${path}/${id}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${secret}` },
  });
  if (response.status === 429 || response.status >= 500) {
    await discardBody(response);
    throw new AuthsuUnavailable(response.status);
  }
  if (response.status !== 200 && response.status !== 404) {
    await discardBody(response);
    throw new AuthsuProtocolError("authsu profile request failed");
  }
  const value = await readJsonObject(response);
  if (response.status === 404) {
    if (isObjectRecord(value.error) && value.error.code === `${kind}_not_found`) return null;
    throw new AuthsuProtocolError();
  }
  return parseProfileResponse(issuer, checkedSubject, value);
}
