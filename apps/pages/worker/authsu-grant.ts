/** One authsu grant per person, kept by Pages and used by every backend path
 * that needs authsu for that person.
 *
 * Browser sessions are Pages' own cookies and hold no authsu token. At the
 * code exchange the sign-in stores the refresh token, the access token it came
 * with and the subject here, keyed by the person's principal. Renewing a
 * session asks `grantAccessToken` whether the grant is still live; member
 * search asks `authsuApiToken` for the short-lived token authsu's own API
 * takes. Ending a Pages session leaves the grant. A new sign-in replaces it:
 * authsu supersedes the older grant for the same user, client and resource at
 * each code exchange, so there is nothing to revoke.
 *
 * authsu rotates a refresh token on every use, with no grace window and no
 * reuse detection: a second spend of the same token answers `invalid_grant`
 * while the grant stays alive under the winner's new token. So a refresh runs
 * under a lease in the row, and a caller that finds the lease held waits for
 * the holder's result instead of spending the token again.
 *
 * Table `authsu_user_grants` is normative in D1: it is the only copy of the
 * refresh token, no Durable Object stands behind it and nothing can rebuild a
 * row. Deleting one ends that person's grant at Pages; the next sign-in stores
 * a new one. Tokens in it are sealed with the session key, bound to the
 * issuer and principal (and, for the cached API token, the row's generation).
 * Nothing here logs a token, a secret or a principal. */
import {
  assertOidcSigningAlgorithmsSupported,
  openServerSecret,
  parseOidcSigningAlgorithms,
  sealServerSecret,
  verifyOidcIdTokenClaims,
} from "@nteract/session";
import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup } from "./isolate-setup.ts";
import { AUTHSU_PAGE_LIMIT_CLAIM, authsuPageLimit } from "./authsu-config.ts";
import {
  AuthsuGrantRefused,
  AuthsuProtocolError,
  AuthsuUnavailable,
  authsuClientSecret,
  authsuEndpoints,
  exchangeForDirectoryToken,
  tokenExchange,
} from "./authsu-http.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;
export type AuthsuSignInConfig = import("./authsu-config.ts").AuthsuSignInConfig;
export type ClientBinding = { clientId: string; resource: string; namespace: string };
/** The person's tokens as sealed in the row. `pageLimit` is `undefined` on
 * legacy rows predating entitlement storage, `null` when the latest ID token
 * explicitly carried no `pages_page_limit`, or the verified non-negative integer. */
export type SealedGrant = {
  refreshToken: string;
  accessToken: string;
  accessExpiresAtMs: number;
  subject: string;
  pageLimit?: number | null;
};
/** The exchanged token as cached in the row (`api_sealed`). */
export type ApiToken = { token: string; scope: string; expiresAtMs: number };
/** What `authsuApiToken` returns: the token and the grant generation it is
 * cached under, which `dropApiToken` fences on. */
export type ApiAccess = ApiToken & { generation: number };
/** A row as D1 returns it. */
export type GrantRow = {
  principal: string;
  issuer: string;
  client: string;
  sealed: string;
  generation: number;
  lease: string | null;
  lease_until_ms: number;
  api_sealed: string | null;
  updated_at_ms: number;
};

/** There is no usable grant for the person: none stored, or one for another
 * issuer or client, or one this key can't open. Signing in again fixes it. */
export class AuthsuGrantMissing extends Error {
  declare name;
  constructor() {
    super("No authsu grant is stored for this account");
    this.name = "AuthsuGrantMissing";
  }
}
/** authsu ended the grant (`invalid_grant`, or an ID token naming another
 * person). The row is deleted. Signing in again fixes it. */
export class AuthsuGrantRevoked extends Error {
  declare name;
  constructor() {
    super("authsu ended this account's grant");
    this.name = "AuthsuGrantRevoked";
  }
}

/** A token with less than this left is renewed, not used. */
export const ACCESS_MIN_REMAINING_MS = 60_000;
/** The cached API token is replaced with less than this left. */
export const API_MIN_REMAINING_MS = 30_000;
/** How long one holder owns a refresh. Longer than the fetch timeout. */
export const LEASE_MS = 30_000;
/** A waiter re-reads this often, up to `WAIT_MS`. */
export const POLL_MS = 100;
export const WAIT_MS = 5_000;

const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "user_grants",
    statements: Object.freeze([
      // Normative in D1: the only copy of a person's authsu grant. Never
      // cleared, rebuilt or migrated away; a sign-in replaces a row.
      `CREATE TABLE IF NOT EXISTS authsu_user_grants (
        principal TEXT PRIMARY KEY,
        issuer TEXT NOT NULL,
        client TEXT NOT NULL,
        sealed TEXT NOT NULL,
        generation INTEGER NOT NULL,
        lease TEXT,
        lease_until_ms INTEGER NOT NULL DEFAULT 0,
        api_sealed TEXT,
        updated_at_ms INTEGER NOT NULL
      )`,
    ]),
  }),
]);
const ready = isolateSetup((db: PagesD1Database) =>
  migrateSchema(db, { table: "authsu_user_grant_schema", migrations: MIGRATIONS }),
);

export const clientBindingOf = (config: AuthsuSignInConfig): ClientBinding => ({
  clientId: config.clientId,
  resource: config.resource,
  namespace: config.namespace,
});
const bindingText = (config: AuthsuSignInConfig): string => JSON.stringify(clientBindingOf(config));

const grantBinding = (issuer: string, principal: string): string =>
  JSON.stringify(["authsu-grant", issuer, principal]);
const apiBinding = (issuer: string, principal: string, generation: number): string =>
  JSON.stringify(["authsu-api", issuer, principal, generation]);

/** The effects the driver runs. Tests replace the clock and the sleep. */
export type GrantRuntime = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  lease: () => string;
};
export const realRuntime: GrantRuntime = Object.freeze({
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  lease: () => crypto.randomUUID(),
});

// ---------------------------------------------------------------- the machine

/** What the driver knows about the row it last read. */
export type Observed = {
  generation: number;
  accessFresh: boolean;
  leaseFree: boolean;
};
export type RefreshState =
  | { name: "reading"; waitedMs: number; baseline: number | null }
  | { name: "claiming"; generation: number; grant: SealedGrant }
  | { name: "refreshing"; generation: number; grant: SealedGrant }
  | { name: "waiting"; waitedMs: number; baseline: number }
  | { name: "ready"; generation: number; grant: SealedGrant }
  | { name: "missing" }
  | { name: "revoked" }
  | { name: "unavailable"; error?: unknown };
export type RefreshEvent =
  /** A read of the row: null for none, else what it says and the grant it opened. */
  | { type: "read"; row: Observed | null; grant?: SealedGrant }
  /** The lease claim: whether this caller's update changed the row. */
  | { type: "claim"; won: boolean }
  /** authsu answered and the new tokens were written under the fence (`grant`
   * is what was written), or the fence failed. */
  | { type: "refreshed"; stored: true; grant: SealedGrant }
  | { type: "refreshed"; stored: false }
  /** authsu said `invalid_grant`, or named another person. */
  | { type: "refused" }
  /** authsu could not be reached or answered badly; `error` is what to rethrow. */
  | { type: "failed"; error?: unknown }
  /** The waiter slept `ms`. */
  | { type: "slept"; ms: number };
export type RefreshResult = { state: RefreshState; rejected?: string };

/**
 * The states of one `grantAccessToken` call and its refresh lifecycle:
 *
 *   reading      about to read, or just read, the row. `baseline` is the
 *                generation a waiter started from, null before any read.
 *   claiming     the row is stale and its lease is free: trying to take it.
 *   refreshing   this caller holds the lease and is spending the refresh token.
 *   waiting      another caller holds the lease, and the only state that
 *                sleeps: re-read until the generation moves past `baseline`,
 *                for at most `WAIT_MS`.
 *   ready        terminal success: the grant (read, refreshed by this caller,
 *                or the holder's write seen by a waiter) and its generation.
 *   missing      terminal: no readable grant.
 *   revoked      terminal: authsu ended the grant.
 *   unavailable  terminal: retryable failure, with the `error` to rethrow, or
 *                the wait ran out (no error).
 *
 * An event that does not apply to the state is rejected and changes nothing.
 */
export function refreshStep(state: RefreshState, event: RefreshEvent): RefreshResult {
  const reject = (rejected: string): RefreshResult => ({ state, rejected });
  switch (state.name) {
    case "reading": {
      if (event.type !== "read") return reject("a row must be read first");
      const { row, grant } = event;
      if (!row || !grant) return { state: { name: "missing" } };
      const claim: RefreshState = { name: "claiming", generation: row.generation, grant };
      const ready: RefreshState = { name: "ready", generation: row.generation, grant };
      if (state.baseline !== null && row.generation !== state.baseline)
        // A waiter sees the holder's write. Its token may still be short
        // (a long-lived waiter), so only a fresh one ends the wait.
        return { state: row.accessFresh ? ready : claim };
      if (row.accessFresh) return { state: ready };
      if (row.leaseFree) return { state: claim };
      return {
        state: { name: "waiting", waitedMs: state.waitedMs, baseline: row.generation },
      };
    }
    case "claiming":
      if (event.type !== "claim") return reject("a claim answers a claim");
      return event.won
        ? { state: { name: "refreshing", generation: state.generation, grant: state.grant } }
        : // Lost the race: someone else holds the lease or moved the row.
          { state: { name: "reading", waitedMs: 0, baseline: state.generation } };
    case "refreshing":
      if (event.type === "refreshed")
        // `stored` false means the fence failed: the row moved under us, so
        // read it again and take what the new owner wrote.
        return event.stored
          ? { state: { name: "ready", generation: state.generation + 1, grant: event.grant } }
          : { state: { name: "reading", waitedMs: 0, baseline: state.generation } };
      if (event.type === "refused") return { state: { name: "revoked" } };
      if (event.type === "failed") return { state: { name: "unavailable", error: event.error } };
      return reject("the refresh is in flight");
    case "waiting":
      if (event.type !== "slept") return reject("a waiter sleeps");
      if (state.waitedMs + event.ms >= WAIT_MS) return { state: { name: "unavailable" } };
      return {
        state: { name: "reading", waitedMs: state.waitedMs + event.ms, baseline: state.baseline },
      };
    case "ready":
    case "missing":
    case "revoked":
    case "unavailable":
      return reject(`${state.name} is final`);
    default:
      return reject("unknown state");
  }
}

// ----------------------------------------------------------------- the store

function database(env: PagesEnv): PagesD1Database {
  const db = env.DB as PagesD1Database | undefined;
  if (!db) throw new Error("authsu grants require database storage");
  return db;
}

async function readRow(db: PagesD1Database, principal: string): Promise<GrantRow | null> {
  return (await db
    .prepare(
      `SELECT principal, issuer, client, sealed, generation, lease, lease_until_ms, api_sealed, updated_at_ms
      FROM authsu_user_grants WHERE principal = ?`,
    )
    .bind(principal)
    .first()) as GrantRow | null;
}

async function openGrant(
  env: PagesEnv,
  config: AuthsuSignInConfig,
  row: GrantRow,
): Promise<SealedGrant | null> {
  if (row.issuer !== config.issuer || row.client !== bindingText(config)) return null;
  try {
    const grant = (await openServerSecret(
      env as unknown as ServerSessionEnvironment,
      row.sealed,
      grantBinding(config.issuer, row.principal),
    )) as Partial<SealedGrant>;
    if (
      typeof grant.refreshToken !== "string" ||
      !grant.refreshToken ||
      typeof grant.accessToken !== "string" ||
      typeof grant.accessExpiresAtMs !== "number" ||
      typeof grant.subject !== "string" ||
      !grant.subject
    )
      return null;
    return grant as SealedGrant;
  } catch {
    return null;
  }
}

const sealGrant = (
  env: PagesEnv,
  issuer: string,
  principal: string,
  grant: SealedGrant,
): Promise<string> =>
  sealServerSecret(
    env as unknown as ServerSessionEnvironment,
    grant,
    grantBinding(issuer, principal),
  );

/**
 * Stores the grant a code exchange (or the adoption of a legacy session)
 * brought, replacing whatever the person had. Bumps `generation`, clears the
 * lease and the cached API token. `accessExpiresAtMs` of 0 marks an access
 * token as unknown, so the next use refreshes.
 */
export async function storeGrant(
  env: PagesEnv,
  config: AuthsuSignInConfig,
  principal: string,
  subject: string,
  tokens: {
    refresh_token: string;
    access_token?: string;
    expires_in?: number;
    pageLimit?: number | null;
  },
  now: number = Date.now(),
): Promise<void> {
  const db = database(env);
  await ready(db);
  const known = typeof tokens.access_token === "string" && typeof tokens.expires_in === "number";
  const sealed = await sealGrant(env, config.issuer, principal, {
    refreshToken: tokens.refresh_token,
    accessToken: known ? (tokens.access_token as string) : "",
    accessExpiresAtMs: known ? now + (tokens.expires_in as number) * 1000 : 0,
    subject,
    ...(tokens.pageLimit !== undefined && { pageLimit: tokens.pageLimit }),
  });
  await db
    .prepare(
      `INSERT INTO authsu_user_grants
        (principal, issuer, client, sealed, generation, lease, lease_until_ms, api_sealed, updated_at_ms)
      VALUES (?, ?, ?, ?, 1, NULL, 0, NULL, ?)
      ON CONFLICT (principal) DO UPDATE SET
        issuer = excluded.issuer,
        client = excluded.client,
        sealed = excluded.sealed,
        generation = authsu_user_grants.generation + 1,
        lease = NULL,
        lease_until_ms = 0,
        api_sealed = NULL,
        updated_at_ms = excluded.updated_at_ms`,
    )
    .bind(principal, config.issuer, bindingText(config), sealed, Math.floor(now))
    .run();
}

/**
 * Adopts the refresh token a legacy session bundle carried as the person's
 * grant, only when they have none for this issuer and client. One statement,
 * so two legacy sessions of the same person renewing at once cannot each
 * write: the loser's token may already be superseded, and must not replace
 * the winner's. A row bound to another issuer or client is unusable here and
 * is replaced. The access token is unknown, so the next use refreshes.
 */
export async function adoptGrant(
  env: PagesEnv,
  config: AuthsuSignInConfig,
  principal: string,
  subject: string,
  refreshToken: string,
  now: number = Date.now(),
): Promise<void> {
  const db = database(env);
  await ready(db);
  const sealed = await sealGrant(env, config.issuer, principal, {
    refreshToken,
    accessToken: "",
    accessExpiresAtMs: 0,
    subject,
  });
  await db
    .prepare(
      `INSERT INTO authsu_user_grants
        (principal, issuer, client, sealed, generation, lease, lease_until_ms, api_sealed, updated_at_ms)
      VALUES (?, ?, ?, ?, 1, NULL, 0, NULL, ?)
      ON CONFLICT (principal) DO UPDATE SET
        issuer = excluded.issuer,
        client = excluded.client,
        sealed = excluded.sealed,
        generation = authsu_user_grants.generation + 1,
        lease = NULL,
        lease_until_ms = 0,
        api_sealed = NULL,
        updated_at_ms = excluded.updated_at_ms
      WHERE authsu_user_grants.issuer <> excluded.issuer
        OR authsu_user_grants.client <> excluded.client`,
    )
    .bind(principal, config.issuer, bindingText(config), sealed, Math.floor(now))
    .run();
}

async function deleteRow(db: PagesD1Database, principal: string, generation: number) {
  await db
    .prepare("DELETE FROM authsu_user_grants WHERE principal = ? AND generation = ?")
    .bind(principal, generation)
    .run();
}

/** Delete a person's stored authsu grant row, if one exists (sign-out everywhere). */
export async function deleteGrant(env: PagesEnv, principal: string): Promise<void> {
  if (!env.DB) return;
  const db = database(env);
  await ready(db);
  await db.prepare("DELETE FROM authsu_user_grants WHERE principal = ?").bind(principal).run();
}

async function changes(result: unknown): Promise<number> {
  const meta = (result as { meta?: { changes?: unknown } } | null)?.meta;
  return typeof meta?.changes === "number" ? meta.changes : 0;
}

/**
 * Spends the refresh token once at authsu's token endpoint, as a session
 * renewal did before grants were per person. Returns authsu's answer. Throws
 * `AuthsuRefreshRefused` when authsu ended the grant (`invalid_grant`, a
 * malformed success that spent the token, or an ID token naming someone else),
 * and `AuthsuUnavailable` or `AuthsuProtocolError` for failures a retry or an
 * operator may clear.
 */
async function spendRefreshToken(
  config: AuthsuSignInConfig,
  held: SealedGrant,
  fetcher: typeof fetch,
  nonce?: string,
): Promise<import("./authsu-http.ts").AuthsuTokenResponse & { pageLimit?: number | null }> {
  await assertOidcSigningAlgorithmsSupported(parseOidcSigningAlgorithms(config.signingAlgorithms));
  const endpoints = await authsuEndpoints(config, fetcher);
  let tokens;
  try {
    tokens = await tokenExchange(
      fetcher,
      endpoints.token,
      new URLSearchParams({
        grant_type: "refresh_token",
        client_id: config.clientId,
        refresh_token: held.refreshToken,
        resource: config.resource,
      }),
    );
  } catch (error) {
    if (error instanceof AuthsuGrantRefused) throw new AuthsuRefreshRefused();
    throw error;
  }
  let refreshedPageLimit: number | null | undefined;
  if (tokens.id_token) {
    try {
      const claims = await verifyOidcIdTokenClaims(config, tokens.id_token, {
        subject: held.subject,
        nonce,
        allowMissingNonce: true,
        numericExtensionClaims: [AUTHSU_PAGE_LIMIT_CLAIM],
      });
      refreshedPageLimit = authsuPageLimit(claims as unknown as Record<string, unknown>) ?? null;
    } catch (error) {
      // Only a token that fails identity or claim checks names someone else.
      // A signing-policy mismatch is retryable, not a verdict on the grant.
      const failure =
        error && typeof error === "object"
          ? (error as { name?: unknown; status?: unknown; message?: unknown })
          : null;
      const policyRollout =
        failure?.message === "OIDC token signing algorithm is not allowed" ||
        failure?.message === "OIDC signing key identifier is required" ||
        failure?.message === "OIDC token exceeds maximum length";
      if (
        failure?.name === "AuthError" &&
        typeof failure.status === "number" &&
        failure.status < 500 &&
        !policyRollout
      )
        throw new AuthsuRefreshRefused();
      throw new AuthsuUnavailable();
    }
  }
  return { ...tokens, pageLimit: refreshedPageLimit };
}

/** Internal: authsu ended the grant. The driver turns it into `AuthsuGrantRevoked`. */
class AuthsuRefreshRefused extends Error {}

/** Options of `grantAccessToken`. `minRemainingMs` is how much life the
 * returned access token must have: a stored token with less is refreshed. */
export type GrantAccessOptions = {
  runtime?: GrantRuntime;
  nonce?: string;
  minRemainingMs?: number;
};

/**
 * A live app access token for `principal`: the stored one if it has more than
 * a minute left, else the result of one refresh, made under the row's lease so
 * that concurrent callers (in this or any isolate) spend the refresh token
 * once. `options.nonce`, when given, is what an ID token in the refresh answer
 * must repeat if it carries one (a session's sign-in nonce);
 * `options.minRemainingMs` raises the life a stored token must have to be
 * reused. Throws `AuthsuGrantMissing`, `AuthsuGrantRevoked`, or
 * `AuthsuUnavailable` (also when a waiter's five seconds run out). The
 * refresher's other failures, `AuthsuProtocolError` for a deployment fault
 * among them, are rethrown as they are after the lease is released.
 */
export async function grantAccessToken(
  env: PagesEnv,
  config: AuthsuSignInConfig,
  principal: string,
  fetcher: typeof fetch = fetch,
  {
    runtime = realRuntime,
    nonce,
    minRemainingMs = ACCESS_MIN_REMAINING_MS,
  }: GrantAccessOptions = {},
): Promise<{
  accessToken: string;
  expiresAtMs: number;
  subject: string;
  generation: number;
  pageLimit?: number | null;
}> {
  const db = database(env);
  await ready(db);
  let state = { name: "reading", waitedMs: 0, baseline: null } as RefreshState;
  let leaseId = "";

  const apply = (event: RefreshEvent) => {
    const result = refreshStep(state, event);
    if (result.rejected) throw new Error(`authsu grant: ${result.rejected}`);
    state = result.state;
  };
  const fresh = (g: SealedGrant): boolean =>
    !!g.accessToken && g.accessExpiresAtMs - runtime.now() > minRemainingMs;

  for (;;) {
    const current: RefreshState = state;
    switch (current.name) {
      case "reading": {
        const row = await readRow(db, principal);
        const grant = row ? await openGrant(env, config, row) : null;
        apply({
          type: "read",
          row:
            row && grant
              ? {
                  generation: row.generation,
                  accessFresh: fresh(grant),
                  leaseFree: row.lease === null || row.lease_until_ms < runtime.now(),
                }
              : null,
          grant: grant ?? undefined,
        });
        break;
      }
      case "claiming": {
        leaseId = runtime.lease();
        const now = runtime.now();
        const result = await db
          .prepare(
            `UPDATE authsu_user_grants SET lease = ?, lease_until_ms = ?
            WHERE principal = ? AND generation = ? AND (lease IS NULL OR lease_until_ms < ?)`,
          )
          .bind(leaseId, now + LEASE_MS, principal, current.generation, now)
          .run();
        apply({ type: "claim", won: (await changes(result)) === 1 });
        break;
      }
      case "refreshing": {
        // The claim fenced on the generation the grant was read at, so
        // `held` is the one this lease owns.
        const { generation, grant: held } = current;
        try {
          const answer = await spendRefreshToken(config, held, fetcher, nonce);
          const pageLimit = answer.pageLimit !== undefined ? answer.pageLimit : held.pageLimit;
          const next: SealedGrant = {
            refreshToken: answer.refresh_token,
            accessToken: answer.access_token,
            accessExpiresAtMs: runtime.now() + answer.expires_in * 1000,
            subject: held.subject,
            ...(pageLimit !== undefined && { pageLimit }),
          };
          const result = await db
            .prepare(
              `UPDATE authsu_user_grants SET sealed = ?, generation = generation + 1,
                lease = NULL, lease_until_ms = 0, api_sealed = NULL, updated_at_ms = ?
              WHERE principal = ? AND generation = ? AND lease = ?`,
            )
            .bind(
              await sealGrant(env, config.issuer, principal, next),
              Math.floor(runtime.now()),
              principal,
              generation,
              leaseId,
            )
            .run();
          apply(
            (await changes(result)) === 1
              ? { type: "refreshed", stored: true, grant: next }
              : { type: "refreshed", stored: false },
          );
        } catch (error) {
          if (error instanceof AuthsuRefreshRefused) {
            await deleteRow(db, principal, generation);
            apply({ type: "refused" });
          } else {
            await releaseLease(db, principal, generation, leaseId);
            apply({ type: "failed", error });
          }
        }
        break;
      }
      case "waiting": {
        await runtime.sleep(POLL_MS);
        apply({ type: "slept", ms: POLL_MS });
        break;
      }
      case "ready":
        return {
          accessToken: current.grant.accessToken,
          expiresAtMs: current.grant.accessExpiresAtMs,
          subject: current.grant.subject,
          generation: current.generation,
          ...(current.grant.pageLimit !== undefined && { pageLimit: current.grant.pageLimit }),
        };
      case "missing":
        throw new AuthsuGrantMissing();
      case "revoked":
        throw new AuthsuGrantRevoked();
      case "unavailable":
        // A failure that is not authsu's (a sealing error, say) is rethrown
        // as it is; only a spent wait has none to name.
        throw current.error ?? new AuthsuUnavailable();
    }
  }
}

async function releaseLease(
  db: PagesD1Database,
  principal: string,
  generation: number,
  lease: string,
): Promise<void> {
  try {
    await db
      .prepare(
        `UPDATE authsu_user_grants SET lease = NULL, lease_until_ms = 0
        WHERE principal = ? AND generation = ? AND lease = ?`,
      )
      .bind(principal, generation, lease)
      .run();
  } catch {
    // The lease expires by itself.
  }
}

/**
 * The exchanged token for authsu's own API (RFC 8693, scope `EXCHANGE_SCOPE`
 * from authsu-http.ts) for `principal`: the cached one if it has more than 30
 * seconds left, else one exchange from the grant's access token, cached
 * fenced on the grant's generation. authsu accepts a primary access token as
 * the subject only while it is live, so a refresh that raced this call can
 * make the exchange fail once: the row is read again and the exchange tried
 * once more.
 */
export async function authsuApiToken(
  env: PagesEnv,
  config: AuthsuSignInConfig,
  principal: string,
  fetcher: typeof fetch = fetch,
  runtime: GrantRuntime = realRuntime,
): Promise<ApiAccess> {
  const secret = authsuClientSecret(env);
  if (!secret) throw new AuthsuGrantMissing();
  const db = database(env);
  await ready(db);
  const keyringEnv = env as unknown as ServerSessionEnvironment;

  for (let attempt = 0; ; attempt++) {
    const access = await grantAccessToken(env, config, principal, fetcher, { runtime });
    const row = await readRow(db, principal);
    if (row && row.generation === access.generation && row.api_sealed) {
      try {
        const cached = (await openServerSecret(
          keyringEnv,
          row.api_sealed,
          apiBinding(config.issuer, principal, row.generation),
        )) as ApiToken;
        if (cached.expiresAtMs - runtime.now() > API_MIN_REMAINING_MS)
          return { ...cached, generation: row.generation };
      } catch {
        // An unreadable cache is replaced below.
      }
    }
    let issued;
    try {
      issued = await exchangeForDirectoryToken(fetcher, config.issuer, secret, access.accessToken);
    } catch (error) {
      // authsu refuses an exchange whose subject is no longer the grant's live
      // access token. That happens when a refresh replaced it a moment ago.
      if (error instanceof AuthsuProtocolError && attempt === 0) continue;
      throw error;
    }
    const token: ApiToken = {
      token: issued.access_token,
      scope: issued.scope,
      expiresAtMs: runtime.now() + issued.expires_in * 1000,
    };
    const sealed = await sealServerSecret(
      keyringEnv,
      token,
      apiBinding(config.issuer, principal, access.generation),
    );
    // Fenced: a refresh or a new sign-in since the read leaves its own row.
    await db
      .prepare(
        `UPDATE authsu_user_grants SET api_sealed = ?
        WHERE principal = ? AND generation = ?`,
      )
      .bind(sealed, principal, access.generation)
      .run();
    return { ...token, generation: access.generation };
  }
}

/** Drops the cached API token after authsu's API refused it. Fenced on the
 * generation the token was cached under, so a newer grant keeps its own. */
export async function dropApiToken(
  env: PagesEnv,
  principal: string,
  generation: number,
): Promise<void> {
  const db = database(env);
  await ready(db);
  await db
    .prepare(
      "UPDATE authsu_user_grants SET api_sealed = NULL WHERE principal = ? AND generation = ?",
    )
    .bind(principal, generation)
    .run();
}
