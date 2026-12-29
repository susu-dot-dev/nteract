/** Browser sign-in with an authsu account: OAuth 2.1 authorization code with
 * PKCE, Pages as a public client identified by a client metadata document.
 *
 * `GET /api/auth/login` stores a one-time transaction (the PKCE verifier, the
 * nonce and where the person was going) under a new `state`, sets an HttpOnly
 * cookie that binds the sign-in to this browser, and sends the browser to
 * authsu's authorize endpoint. authsu signs the person in with a passkey and
 * sends the browser back to `/oidc` with a code and the same `state`.
 *
 * The callback takes the stored row, trades the code for tokens at authsu's
 * token endpoint, checks the ID token's signature, issuer, audience, nonce
 * and subject against authsu's published keys, and starts a Pages session. A
 * session is created only if the callback carries the cookie the sign-in
 * started with, so a callback opened in another browser signs nobody in.
 *
 * Pages names its own origin as the RFC 8707 `resource` on the authorize
 * request and on the code and refresh exchanges, and asks only for scopes the
 * app resource defines (authsu-config.ts). authsu binds the grant to that
 * resource, so a token for it is of no use at authsu's own API.
 *
 * The grant is the person's, not the browser session's. At the code exchange
 * the callback stores the refresh token in `authsu_user_grants`
 * (authsu-grant.ts), replacing any earlier grant: authsu has already
 * superseded it. The Pages session bundle holds no authsu token. Renewing a
 * session asks the grant for a live access token, which refreshes it under a
 * lease when it is stale, so any number of browsers renew from one grant and
 * the refresh token, which authsu rotates on every use, is spent once.
 * Signing out of Pages ends only the Pages session. authsu ending the grant (a
 * revoked Pages agent or account) ends every session of that person at its
 * next renewal.
 *
 * authsu reports an address but doesn't verify it, so the identity carries
 * the address without a verification proof (authsu-config.ts). */
import {
  assertOidcSigningAlgorithmsSupported,
  createServerSession,
  issuerProfilePicture,
  parseOidcSigningAlgorithms,
  ServerSessionGrantRejected,
  verifyOidcIdTokenClaims,
  cookieValue,
  openServerSecret,
  randomSecret,
  readServerAppSession,
  sealServerSecret,
  secretHash,
} from "@nteract/session";
import { browserSessionOptions, settleProfileWrite } from "./browser-account.ts";
import { initializeProfiles } from "./profiles-client.ts";
import { recordOidcEvent } from "./auth-events.ts";
import { migrateSchema } from "./catalog-index.ts";
import { isolateSetup } from "./isolate-setup.ts";
import {
  AUTHSU_CLIENT_PATH,
  AUTHSU_PAGE_LIMIT_CLAIM,
  AUTHSU_ROLES_CLAIM,
  AUTHSU_SCOPE,
  authsuClientDocument,
  authsuIdentity,
  authsuIsOrgAdmin,
  authsuPageLimit,
  authsuPrincipal,
  authsuRoles,
  authsuSignIn,
  hasAuthsuOrgAdminRole,
} from "./authsu-config.ts";
import {
  authsuEndpoints,
  tokenExchange,
  AuthsuGrantRefused,
  AuthsuUnavailable,
  AuthsuProtocolError,
} from "./authsu-http.ts";
import {
  AuthsuGrantMissing,
  AuthsuGrantRevoked,
  clientBindingOf,
  grantAccessToken,
  adoptGrant,
  storeGrant,
} from "./authsu-grant.ts";
import { serverMisconfiguredResponse } from "./error-page.ts";
import { html } from "./oauth.ts";
import { safeReturnTo } from "./http-safety.ts";
import { AUTHSU_ORGANIZATION_CLAIM, authsuOrganizationId } from "./authsu-directory.ts";
import {
  organizationDirectory,
  recordOrganizationMemberships,
} from "./organization-memberships.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type ProviderSessionEnvironment = import("@nteract/session").ProviderSessionEnvironment;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;
export type SessionKeyringEnvironment = import("@nteract/session").SessionKeyringEnvironment;
export type ServerSessionProvider = import("@nteract/session").ServerSessionProvider;
export type AuthsuSignInConfig = import("./authsu-config.ts").AuthsuSignInConfig;
export type AuthsuClaims = import("./authsu-config.ts").AuthsuClaims;
export type BatchD1Database = PagesD1Database & { batch: NonNullable<PagesD1Database["batch"]> };
export type ClientBinding = import("./authsu-grant.ts").ClientBinding;
export type AuthsuLoginTransaction = {
  issuer: string;
  client: ClientBinding;
  verifier: string;
  nonce: string;
  returnTo: string;
};
export type AuthsuTokenResponse = import("./authsu-http.ts").AuthsuTokenResponse;
export type LoginTransactionRow = {
  binding_hash: string;
  sealed: string;
  expires_at: number;
};

const BINDING_COOKIE_PREFIX = "__Host-pages_authsu_login";
const STATE_BINDING_PREFIX = "state:";
const LOGIN_PATH = "/api/auth/login";
const CALLBACK_PATH = "/oidc";
// How long a person has to get through authsu's sign-in page.
const LOGIN_SECONDS = 600;
const INLINE_CLEANUP_LIMIT = 100;
const MAX_CODE_LENGTH = 2048;
// The shape `randomSecret` gives a state and a binding.
const SECRET = /^[A-Za-z0-9_-]{43}$/;

const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "login_transactions",
    statements: Object.freeze([
      // Normative in D1: the only copy of a sign-in in flight. It holds hashes
      // and one sealed blob, lives LOGIN_SECONDS, and is deleted when taken.
      `CREATE TABLE IF NOT EXISTS authsu_login_transactions (
        state_hash TEXT PRIMARY KEY,
        binding_hash TEXT NOT NULL,
        sealed TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    ]),
  }),
  Object.freeze({
    version: 2,
    name: "login_transactions_expiry_index",
    statements: Object.freeze([
      "CREATE INDEX IF NOT EXISTS authsu_login_transactions_expiry ON authsu_login_transactions(expires_at)",
    ]),
  }),
]);
const ready = isolateSetup((db: PagesD1Database) =>
  migrateSchema(db, { table: "authsu_login_schema", migrations: MIGRATIONS }),
);

/**
 * Deletes at most `limit` expired login transactions. `now` is in seconds, like expires_at.
 */
export async function deleteExpiredAuthsuLoginTransactions(
  env: PagesEnv,
  { now, limit }: { now: number; limit: number },
): Promise<number> {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid sign-in cleanup time");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid sign-in cleanup limit");
  const db = env.DB as PagesD1Database | undefined;
  if (!db) throw new Error("Authsu sign-in cleanup requires database storage");
  await ready(db);
  const result = await db
    .prepare(
      `DELETE FROM authsu_login_transactions WHERE state_hash IN
    (SELECT state_hash FROM authsu_login_transactions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
    )
    .bind(now, limit)
    .run();
  const changes = result.meta?.changes;
  return typeof changes === "number" ? changes : 0;
}

const noStore = (response: Response): Response => {
  response.headers.set("Cache-Control", "no-store");
  return response;
};

// The public client, resource, and principal namespace together determine which
// Pages account a grant may renew. Store them inside the sealed record.

const clientBinding = clientBindingOf;

function sameClient(binding: unknown, config: AuthsuSignInConfig): boolean {
  if (!binding || typeof binding !== "object") return false;
  const candidate = binding as Partial<ClientBinding>;
  return (
    candidate.clientId === config.clientId &&
    candidate.resource === config.resource &&
    candidate.namespace === config.namespace
  );
}

function bindingOf(request: Request, name: string): string | null {
  const value = cookieValue(request, name);
  return value && SECRET.test(value) ? value : null;
}

const hasCookie = (request: Request, name: string): boolean =>
  (request.headers.get("cookie") ?? "")
    .split(";")
    .some((part) => part.trim().startsWith(`${name}=`));

// Keep the __Host- prefix: browsers require Secure, Path=/ and no Domain,
// so a sibling subdomain cannot set a binding on behalf of Pages.

const bindingCookie = (name: string, value: string, maxAge: number): string =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

const transactionCookie = (stateHash: string): string => `${BINDING_COOKIE_PREFIX}_${stateHash}`;

/**
 * `GET /api/auth/login`: stores the transaction under a new `state` and sends
 * the browser to authsu. Each login gets its own binding cookie, including
 * overlapping starts before either response reaches the browser.
 */
async function beginLogin(
  request: Request,
  env: PagesEnv,
  config: AuthsuSignInConfig,
  fetcher: typeof fetch,
): Promise<Response> {
  const supplied = request.headers.get("origin");
  if (
    (supplied && supplied !== config.origin) ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return noStore(new Response("Start sign-in from this Pages site.", { status: 403 }));
  try {
    await assertOidcSigningAlgorithmsSupported(
      parseOidcSigningAlgorithms(config.signingAlgorithms),
    );
  } catch {
    return signInFailed(503, "signing_algorithm_unavailable");
  }
  let endpoints;
  try {
    endpoints = await authsuEndpoints(config, fetcher);
  } catch (error) {
    return signInFailed(error instanceof AuthsuUnavailable ? 503 : 502, "discovery_failed");
  }
  const state = randomSecret();
  const binding = randomSecret();

  const transaction: AuthsuLoginTransaction = {
    issuer: config.issuer,
    client: clientBinding(config),
    verifier: randomSecret(),
    nonce: randomSecret(),
    returnTo: safeReturnTo(new URL(request.url).searchParams.get("return_to"), config.origin),
  };
  const stateHash = await secretHash(state);
  const now = Math.floor(Date.now() / 1000);
  const db = env.DB as BatchD1Database;
  const keyringEnv = env as unknown as SessionKeyringEnvironment;
  await db.batch([
    db
      .prepare(
        `DELETE FROM authsu_login_transactions WHERE state_hash IN
      (SELECT state_hash FROM authsu_login_transactions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
      )
      .bind(now, INLINE_CLEANUP_LIMIT),
    db
      .prepare(
        "INSERT INTO authsu_login_transactions (state_hash, binding_hash, sealed, expires_at) VALUES (?, ?, ?, ?)",
      )
      .bind(
        stateHash,
        STATE_BINDING_PREFIX + (await secretHash(binding)),
        await sealServerSecret(keyringEnv, transaction, `authsu-login:${stateHash}`),
        now + LOGIN_SECONDS,
      ),
  ]);
  const url = new URL(endpoints.authorization);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.callback,
    scope: AUTHSU_SCOPE,
    resource: config.resource,
    state,
    nonce: transaction.nonce,
    code_challenge_method: "S256",
    code_challenge: await secretHash(transaction.verifier),
  }).toString();
  const headers = new Headers({
    Location: url.href,
    "Set-Cookie": bindingCookie(transactionCookie(stateHash), binding, LOGIN_SECONDS),
  });
  return noStore(new Response(null, { status: 302, headers }));
}

/**
 * Tells the person a sign-in didn't finish and offers another. The audit log
 * gets the coded reason; the page says nothing about the account.
 */
function signInFailed(status: number, reason: string, returnTo: string = "/"): Response {
  recordOidcEvent({
    type: "sign_in_failed",
    reason,
    phase: "authsu",
    kind: "authsu",
    outcome: "failure_page",
  });
  const retry = `${LOGIN_PATH}?return_to=${encodeURIComponent(returnTo)}`;
  const response = html(
    "Sign-in didn't finish",
    `<p>Pages couldn't finish signing you in.</p><p class="setup-actions"><a class="primary setup-action" href="${retry}">Try again</a></p>`,
    status,
  );
  // This page's address holds the code and state authsu sent.
  response.headers.set("Referrer-Policy", "no-referrer");
  return noStore(response);
}

/** The part of an ID token's claims a renewal keeps: what authsu said about the
 * person at sign-in, bounded so a sealed bundle stays small. */
const MAX_PROFILE_LENGTH = 512;

function profileOf(
  config: Pick<AuthsuSignInConfig, "issuer">,
  claims: Record<string, unknown>,
  parsedRoles?: readonly string[],
): Record<string, string | number | string[]> {
  const picture = issuerProfilePicture(config.issuer, claims.picture);

  const keep = (value: unknown) =>
    typeof value === "string" && value.trim()
      ? value.trim().slice(0, MAX_PROFILE_LENGTH)
      : undefined;
  const organizationId = authsuOrganizationId(claims);
  const pageLimit = authsuPageLimit(claims);
  const roles = parsedRoles ?? authsuRoles(claims);
  const keptName = keep(claims.name);
  const keptEmail = keep(claims.email);
  return {
    // authsu's organization id for the account. It is fixed for the account's
    // life, so the copy kept at sign-in stays right across renewals.
    ...(organizationId && { [AUTHSU_ORGANIZATION_CLAIM]: organizationId }),
    ...(pageLimit !== undefined && { [AUTHSU_PAGE_LIMIT_CLAIM]: pageLimit }),
    ...(roles.length > 0 && { [AUTHSU_ROLES_CLAIM]: [...roles] }),
    ...(picture && { picture }),
    ...(keptName && { name: keptName }),
    ...(keptEmail && { email: keptEmail }),
  };
}

/**
 * What a verified ID token and a token answer prove: the identity, and the
 * grant to seal for renewal.
 */
async function grantFrom(
  config: AuthsuSignInConfig,
  tokens: AuthsuTokenResponse,
  { nonce, expiresInCap }: { nonce: string; expiresInCap: number },
) {
  if (!tokens.id_token) throw new AuthsuProtocolError("missing ID token");
  const claims = await verifyOidcIdTokenClaims(config, tokens.id_token, {
    extensionClaims: [AUTHSU_ORGANIZATION_CLAIM],
    numericExtensionClaims: [AUTHSU_PAGE_LIMIT_CLAIM],
    stringArrayExtensionClaims: [AUTHSU_ROLES_CLAIM],
    nonce,
  });
  const now = Math.floor(Date.now() / 1000);
  const claimRecord = claims as unknown as AuthsuClaims;
  const roles = authsuRoles(claimRecord);
  const isOrgAdmin = hasAuthsuOrgAdminRole(roles);
  return {
    identity: authsuIdentity(config, claimRecord),
    subject: claims.sub,
    profile: profileOf(config, claimRecord, roles),
    organizationId: authsuOrganizationId(claimRecord),
    roles,
    isOrgAdmin,
    expiresAt: now + Math.min(tokens.expires_in, expiresInCap),
  };
}

/**
 * Records the organization authsu named for an introspected agent token as
 * membership evidence, using the same ordering as browser sign-in.
 */
export async function recordAuthsuOrganization(
  env: PagesEnv,
  principal: string,
  organizationId: string | null | undefined,
  sentAt: number,
  options?: { isOrgAdmin?: boolean; roles?: readonly string[] },
): Promise<void> {
  await recordMemberships(
    env,
    principal,
    {
      organizationId: organizationId ?? undefined,
      ...(options?.isOrgAdmin !== undefined ? { isOrgAdmin: options.isOrgAdmin } : {}),
      ...(options?.roles !== undefined ? { roles: options.roles } : {}),
    },
    sentAt,
  );
}

/**
 * Records the organization and role flags authsu named for an account as
 * membership evidence, so the person holds a lease for it
 * (organization-memberships.ts). An account authsu named no organization for
 * records none. A failed write is the caller's to handle: a session over a
 * missing record would read an older listing.
 */
async function recordMemberships(
  env: PagesEnv,
  principal: string,
  account: { organizationId?: string; isOrgAdmin?: boolean; roles?: readonly string[] },
  sentAt: number,
): Promise<void> {
  const directory = organizationDirectory(env);
  if (!directory) return;
  const { organizations } = directory.memberships(account);
  await recordOrganizationMemberships(env, principal, organizations, sentAt);
}

// A session's proof is renewed this often at most. authsu's access token
// lives 15 minutes; the session's own proof is bounded by it too.
const PROOF_CAP_SECONDS = 15 * 60;
// A renewal asks the grant for an access token with at least this much life
// left. @nteract/session renews a session once its proof is within 120 s
// (REFRESH_WINDOW_SECONDS) of ending, and the proof is the token's remaining
// life; a token with 60 to 120 s left would give a proof still inside that
// window and every request would renew again. Five minutes puts the proof
// well outside it.
const SESSION_MIN_TOKEN_MS = 5 * 60 * 1000;

/**
 * `GET` on the callback: finishes the sign-in authsu sent back.
 */
async function completeLogin(
  request: Request,
  env: PagesEnv,
  config: AuthsuSignInConfig,
  fetcher: typeof fetch,
  ctx?: import("./request-hold.ts").WaitUntilContext,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state");
  const code = params.get("code");
  const validState = Boolean(state && SECRET.test(state) && params.getAll("state").length === 1);
  const stateHash = validState && state ? await secretHash(state) : null;
  const scopedName = stateHash ? transactionCookie(stateHash) : null;
  const hadScopedCookie = scopedName ? hasCookie(request, scopedName) : false;

  const clearScoped = (response: Response, clear: boolean = true): Response => {
    if (clear && scopedName)
      response.headers.append("Set-Cookie", bindingCookie(scopedName, "", 0));
    return response;
  };
  const cancelled =
    params.get("error") === "access_denied" &&
    params.getAll("error").length === 1 &&
    !params.has("code");
  if (params.has("error") && !cancelled)
    return clearScoped(signInFailed(400, "provider_error"), hadScopedCookie);
  if (
    !validState ||
    (!cancelled && (!code || code.length > MAX_CODE_LENGTH || params.getAll("code").length !== 1))
  )
    return signInFailed(400, "callback_malformed");
  // RFC 9207: a response that names another issuer is a mix-up attempt.
  if (params.getAll("iss").length > 1 || (params.has("iss") && params.get("iss") !== config.issuer))
    return signInFailed(400, "issuer_mismatch");
  try {
    await assertOidcSigningAlgorithmsSupported(
      parseOidcSigningAlgorithms(config.signingAlgorithms),
    );
  } catch {
    return signInFailed(503, "signing_algorithm_unavailable");
  }
  const now = Math.floor(Date.now() / 1000);
  const db = env.DB as PagesD1Database;
  const sessionEnv = env as unknown as ServerSessionEnvironment;
  const keyringEnv = env as unknown as SessionKeyringEnvironment;
  const providerEnv = env as unknown as ProviderSessionEnvironment;
  // One statement takes the row, whichever browser the callback reached, so a
  // state is good for one callback.
  const row = (await db
    .prepare(
      "DELETE FROM authsu_login_transactions WHERE state_hash = ? RETURNING binding_hash, sealed, expires_at",
    )
    .bind(stateHash)
    .first()) as LoginTransactionRow | null;
  if (!row) {
    // A repeated redirect or a restored tab delivers a callback whose sign-in
    // already finished. If this browser has a session, that sign-in worked.
    let session = null;
    try {
      session = await readServerAppSession(sessionEnv, request, now);
    } catch {}
    if (session && !cancelled)
      return clearScoped(
        noStore(new Response(null, { status: 303, headers: { Location: "/" } })),
        hadScopedCookie,
      );
    return clearScoped(signInFailed(400, "transaction_missing"), hadScopedCookie);
  }
  const scoped = row.binding_hash.startsWith(STATE_BINDING_PREFIX);
  const finish = (response: Response) => clearScoped(response, scoped || hadScopedCookie);
  let returnTo = "/";
  try {
    if (row.expires_at <= now) return finish(signInFailed(400, "transaction_expired"));
    if (!scoped || !scopedName) return finish(signInFailed(400, "binding_mismatch"));
    const expected = row.binding_hash.slice(STATE_BINDING_PREFIX.length);
    const binding = bindingOf(request, scopedName);
    if (!binding || (await secretHash(binding)) !== expected)
      return finish(signInFailed(400, "binding_mismatch"));

    let transaction: AuthsuLoginTransaction;
    try {
      transaction = (await openServerSecret(
        keyringEnv,
        row.sealed,
        `authsu-login:${stateHash}`,
      )) as AuthsuLoginTransaction;
    } catch {
      return finish(signInFailed(400, "transaction_unreadable"));
    }
    if (transaction.issuer !== config.issuer || !sameClient(transaction.client, config))
      return finish(signInFailed(400, "deployment_changed"));
    returnTo = safeReturnTo(transaction.returnTo, config.origin);
    // A denial is not a sign-in. Only the consumed, browser-bound transaction
    // can recover its destination; the provider response supplies no return URL.
    if (cancelled) {
      return finish(
        noStore(
          new Response(null, {
            status: 303,
            headers: {
              Location: returnTo === "/" ? "/pages" : returnTo,
              "Referrer-Policy": "no-referrer",
            },
          }),
        ),
      );
    }
    if (!code) return finish(signInFailed(400, "callback_malformed"));
    let endpoints;
    let grant;
    let tokens;
    const sentAt = Date.now();
    try {
      endpoints = await authsuEndpoints(config, fetcher);
      tokens = await tokenExchange(
        fetcher,
        endpoints.token,
        new URLSearchParams({
          grant_type: "authorization_code",
          client_id: config.clientId,
          code,
          redirect_uri: config.callback,
          code_verifier: transaction.verifier,
          resource: config.resource,
        }),
      );
      grant = await grantFrom(config, tokens, {
        nonce: transaction.nonce,
        expiresInCap: PROOF_CAP_SECONDS,
      });
    } catch (error) {
      if (error instanceof AuthsuUnavailable)
        return finish(signInFailed(503, "authsu_unavailable", returnTo));
      if (error instanceof AuthsuGrantRefused)
        return finish(signInFailed(400, "code_refused", returnTo));
      if (error instanceof AuthsuProtocolError)
        return finish(signInFailed(502, "authsu_protocol_error", returnTo));
      // A bad ID token (signature, issuer, audience, nonce) is a refusal of the
      // sign-in, not an outage.
      const authErr =
        error && typeof error === "object"
          ? (error as { name?: unknown; status?: unknown; message?: unknown })
          : null;
      if (
        authErr?.name === "AuthError" &&
        typeof authErr.status === "number" &&
        authErr.status >= 500
      ) {
        const reason =
          authErr.message === "OIDC signing algorithm is unavailable in this runtime"
            ? "signing_algorithm_unavailable"
            : "authsu_unavailable";
        return finish(signInFailed(503, reason, returnTo));
      }
      if (authErr?.name === "AuthError")
        return finish(signInFailed(403, "id_token_invalid", returnTo));
      throw error;
    }
    // Every sign-in must carry a valid organization id (`oid`).
    if (!grant.organizationId) {
      return finish(signInFailed(403, "organization_required", returnTo));
    }
    // A session is created only over a stored answer, as for Kilo.
    try {
      await recordMemberships(
        env,
        grant.identity.principal,
        { organizationId: grant.organizationId, isOrgAdmin: grant.isOrgAdmin },
        sentAt,
      );
    } catch {
      return finish(signInFailed(503, "membership_unrecorded", returnTo));
    }
    // The person's grant is stored before any session exists for it. If it
    // can't be, the tokens authsu just issued are dropped and nobody signs in.
    try {
      await storeGrant(
        env,
        config,
        grant.identity.principal,
        grant.subject,
        {
          ...tokens,
          pageLimit: grant.identity.metadata.entitledPageLimit ?? null,
          roles: grant.roles,
        },
        sentAt,
      );
    } catch {
      return finish(signInFailed(503, "grant_unrecorded", returnTo));
    }
    // A verified sign-in initializes a missing profile, but never replaces a
    // profile already recorded by the provider's change feed.
    const displayName = grant.identity.metadata.displayName?.trim() || null;
    const pictureUrl = grant.identity.metadata.avatarUrl || null;
    if (displayName || pictureUrl) {
      await settleProfileWrite(
        ctx,
        initializeProfiles(env, {
          users: [{ principal: grant.identity.principal, displayName, pictureUrl }],
        }),
      );
    }
    let sessionCookie;
    try {
      sessionCookie = await createServerSession(
        request,
        providerEnv,
        {
          identity: grant.identity,
          expiresAt: grant.expiresAt,
          bundle: {
            kind: "authsu",
            issuer: config.issuer,
            client: clientBinding(config),
            subject: grant.subject,
            nonce: transaction.nonce,
            // Keep the sign-in profile so cached grant reads still carry name,
            // email, picture, and oid; refresh ID tokens update roles and pageLimit.
            profile: grant.profile,
          },
        },
        browserSessionOptions(env),
      );
    } catch {
      return finish(signInFailed(503, "session_unrecorded", returnTo));
    }
    const headers = new Headers({ Location: returnTo, "Set-Cookie": sessionCookie });
    return finish(noStore(new Response(null, { status: 303, headers })));
  } catch {
    return finish(signInFailed(500, "callback_failed", returnTo));
  }
}

/**
 * The provider `serverOidcSessionStatus` needs for a deployment that signs in
 * with authsu, or undefined when this one doesn't. A session holds no authsu
 * token: renewing it asks the person's grant (authsu-grant.ts) for a live
 * access token, which refreshes the grant under a lease when it is stale.
 * authsu ending the grant ends the session.
 *
 * A bundle from before grants were per person carries its own refresh token.
 * If the person has no grant yet it is adopted as theirs (its access token is
 * unknown, so the first use refreshes); either way the renewed bundle drops it.
 */
export function authsuSessionProvider(
  env: PagesEnv,
  request: Request,
  fetcher: typeof fetch = fetch,
): ServerSessionProvider | undefined {
  const config = authsuSignIn(env, request);
  if (!config) return undefined;
  return {
    async refresh(bundle) {
      if (
        bundle?.kind !== "authsu" ||
        bundle.issuer !== config.issuer ||
        !sameClient(bundle.client, config) ||
        typeof bundle.subject !== "string" ||
        !bundle.subject
      )
        throw new ServerSessionGrantRejected();
      const legacyToken =
        typeof bundle.refreshToken === "string" && bundle.refreshToken.trim()
          ? bundle.refreshToken
          : null;
      // The bundle names the person by the subject authsu gave at sign-in.
      const principal = authsuPrincipal(config.namespace, bundle.subject);
      const sentAt = Date.now();
      let access;
      try {
        if (legacyToken) await adoptGrant(env, config, principal, bundle.subject, legacyToken);
        access = await grantAccessToken(env, config, principal, fetcher, {
          nonce: typeof bundle.nonce === "string" ? bundle.nonce : undefined,
          minRemainingMs: SESSION_MIN_TOKEN_MS,
        });
      } catch (error) {
        if (error instanceof AuthsuGrantMissing || error instanceof AuthsuGrantRevoked)
          throw new ServerSessionGrantRejected();
        throw error;
      }
      // Renewals reuse the session profile while applying any updated
      // `pages_page_limit` or `roles` returned from the grant / refresh ID token.
      const bundleProfile =
        bundle.profile && typeof bundle.profile === "object" && !Array.isArray(bundle.profile)
          ? (bundle.profile as Record<string, unknown>)
          : {};
      const mergedProfile: Record<string, unknown> = { ...profileOf(config, bundleProfile) };
      if (access.pageLimit !== undefined) {
        if (access.pageLimit === null) delete mergedProfile[AUTHSU_PAGE_LIMIT_CLAIM];
        else mergedProfile[AUTHSU_PAGE_LIMIT_CLAIM] = access.pageLimit;
      }
      if (access.roles !== undefined) {
        if (access.roles.length === 0) delete mergedProfile[AUTHSU_ROLES_CLAIM];
        else mergedProfile[AUTHSU_ROLES_CLAIM] = [...access.roles];
      }
      const identity = authsuIdentity(config, {
        ...mergedProfile,
        sub: bundle.subject,
      });
      // A failed evidence write leaves the previous lease and its expiry in
      // place. The organization is the one fixed at sign-in, so the session
      // survives it and the next renewal writes fresh evidence.
      const organizationId = authsuOrganizationId(bundleProfile);
      const isOrgAdmin = authsuIsOrgAdmin(mergedProfile);
      try {
        await recordMemberships(env, identity.principal, { organizationId, isOrgAdmin }, sentAt);
      } catch {}

      const { refreshToken: _dropped, ...kept } = bundle;
      const secondsLeft = Math.floor((access.expiresAtMs - Date.now()) / 1000);
      return {
        identity,
        expiresAt: Math.floor(Date.now() / 1000) + Math.min(secondsLeft, PROOF_CAP_SECONDS),
        bundle: { ...kept, profile: mergedProfile, client: clientBinding(config) },
      };
    },
  };
}

/**
 * authsu sign-in's routes. Returns null for paths other than login or callback.
 * Those routes fail closed if authsu is not configured.
 */
export async function handleAuthsuSignIn(
  request: Request,
  env: PagesEnv,
  fetcher: typeof fetch = fetch,
  ctx?: import("./request-hold.ts").WaitUntilContext,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== LOGIN_PATH && pathname !== CALLBACK_PATH) return null;
  const config = authsuSignIn(env, request);
  if (!config) return serverMisconfiguredResponse(request);
  if (request.method !== "GET") return noStore(new Response(null, { status: 405 }));
  const db = env.DB as PagesD1Database;
  await ready(db, ctx);
  return pathname === LOGIN_PATH
    ? beginLogin(request, env, config, fetcher)
    : completeLogin(request, env, config, fetcher, ctx);
}

/**
 * `GET /oauth/client.json`: the client metadata document authsu fetches to
 * learn this deployment's callback. Returns null for any other request and
 * fails closed when authsu is not configured.
 */
export function authsuClientDocumentResponse(request: Request, env: PagesEnv): Response | null {
  if (request.method !== "GET" || new URL(request.url).pathname !== AUTHSU_CLIENT_PATH) return null;
  const config = authsuSignIn(env, request);
  if (!config) return serverMisconfiguredResponse(request);
  return new Response(JSON.stringify(authsuClientDocument(config)), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
