/** authsu as an organization directory (organization-directory.ts).
 *
 * An authsu account belongs to exactly one organization, chosen when the
 * account is created and never changed. authsu tells Pages which one in the
 * `oid` claim of the ID token it issues at sign-in. Pages keeps that id in
 * the sealed session bundle (authsu-signin.ts), because a renewal brings no
 * ID token, and records it as membership evidence at sign-in and at every
 * renewal. From there the existing machinery applies unchanged: the record
 * is keyed by principal, so a browser cookie and a Pages OAuth token (an
 * agent) read the same organization.
 *
 * authsu gives the organization no name in the token, so Pages names it
 * `AUTHSU_ORGANIZATION_NAME`. Searching and re-resolving colleagues needs a
 * credential for authsu's own API. Pages keeps one grant per person
 * (authsu-grant.ts) and, for each search, asks it for the exchanged token
 * (RFC 8693, as the app client with `PAGES_AUTHSU_CLIENT_SECRET`), so a search
 * works whenever the person's grant is live, with no browser session renewing.
 *
 * The `credential` core stores in the membership record is therefore not a
 * secret: it is the constant `AUTHSU_GRANT_CREDENTIAL`, meaning "this
 * deployment can reach authsu's directory for this person". Without a usable
 * client secret, or an organization, the record carries none and offers no
 * search; signing in is unaffected. */
import { issuerProfilePicture } from "@nteract/session";
import {
  DirectoryUnavailable,
  DirectoryProtocolError,
  DirectoryRateLimited,
  MEMBER_SEARCH,
  retryAfterMs,
} from "./organization-directory.ts";
import { authsuPrincipal, authsuPrincipalNamespace, authsuSignIn } from "./authsu-config.ts";
import { authsuClientSecret, authsuFetch, discardBody, readLimited } from "./authsu-http.ts";
import { authsuProfiles } from "./authsu-profiles.ts";
import {
  authsuApiToken,
  dropApiToken,
  AuthsuGrantMissing,
  AuthsuGrantRevoked,
} from "./authsu-grant.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type AuthsuSignInConfig = import("./authsu-config.ts").AuthsuSignInConfig;
export type OrganizationDirectoryAdapter =
  import("./organization-directory.ts").OrganizationDirectoryAdapter;
export type DirectorySearchResult = import("./organization-directory.ts").DirectorySearchResult;
/** What `memberships` hands core as the person's directory credential. It is
 * not a secret and opens nothing: it says that the person's grant at Pages
 * may be used for the directory. The real token is resolved at each call. */
export const AUTHSU_GRANT_CREDENTIAL = "authsu-grant:v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** What Pages calls an authsu organization: the token carries only its id,
 * which a person wouldn't recognise. */
export const AUTHSU_ORGANIZATION_NAME = "Your organization";

/** The claim authsu puts the account's organization id in, and the one name
 * `verifyOidcIdToken` is asked to pass through. */
export const AUTHSU_ORGANIZATION_CLAIM = "oid";

/** How long, from the exchange that reported it, Pages trusts the
 * organization authsu named: the same 8 hours as a Kilo session. A lease ends
 * with the credential it rides on anyway. */
export const AUTHSU_MEMBERSHIP_SECONDS = 8 * 60 * 60;

const MAX_ORGANIZATION_ID_LENGTH = 128;

/**
 * The organization id in `claims` (an ID token's verified claims, or a stored
 * copy), or undefined when it holds none usable.
 */
export function authsuOrganizationId(
  claims: { extensionClaims?: Record<string, unknown>; [key: string]: unknown } | null | undefined,
): string | undefined {
  const value =
    claims?.extensionClaims?.[AUTHSU_ORGANIZATION_CLAIM] ?? claims?.[AUTHSU_ORGANIZATION_CLAIM];
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id && id.length <= MAX_ORGANIZATION_ID_LENGTH ? id : undefined;
}

/**
 * Warns once per sign-in or renewal that member search is off because the
 * client secret is set but authsu would never accept it. An unset secret is a
 * deployment without member search and stays quiet. No token, secret,
 * principal or organization reaches the line.
 */
export function warnUnusableClientSecret(env: PagesEnv): void {
  if (authsuClientSecret(env) === null && env?.PAGES_AUTHSU_CLIENT_SECRET)
    console.warn(
      JSON.stringify({
        event: "pages.authsu.directory_credential",
        state: "disabled",
        reason: "client_secret_unusable",
      }),
    );
}

/**
 * The sign-in settings a grant is bound to, read from `env` alone: the
 * directory is reached from requests that never passed through the sign-in
 * routes (an agent's, say), so there is no request to take the origin from.
 * A deployment that takes its origin from each request has no single origin
 * to bind a grant to and so offers no member search from here.
 */
export function grantConfig(env: PagesEnv): AuthsuSignInConfig {
  const origin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string"
      ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN.trim()
      : "";
  let config: AuthsuSignInConfig | null;
  try {
    config = origin ? authsuSignIn(env, { url: origin }) : null;
  } catch {
    config = null;
  }
  if (!config) throw new DirectoryUnavailable();
  return config;
}

async function lookup(
  env: PagesEnv,
  fetcher: typeof fetch,
  {
    principal,
    organizationId,
    credential,
  }: { principal: string; organizationId: string; credential: string },
  selector: Record<string, unknown>,
): Promise<DirectorySearchResult> {
  if (!credential) throw new DirectoryUnavailable();
  if (!UUID.test(organizationId)) return { refused: "request" };
  // The stored credential is only a marker; anything else is not ours.
  if (credential !== AUTHSU_GRANT_CREDENTIAL) return { refused: "credential" };
  const config = grantConfig(env);
  const issuer = config.issuer;

  let api: Awaited<ReturnType<typeof authsuApiToken>>;
  try {
    api = await authsuApiToken(env, config, principal, fetcher);
  } catch (error) {
    if (error instanceof AuthsuGrantMissing || error instanceof AuthsuGrantRevoked)
      return { refused: "credential" };
    // An exchange authsu refused, or one that did not validate, is a
    // deployment fault member search cannot get past; so is an outage.
    throw new DirectoryUnavailable();
  }
  let response;
  try {
    response = await authsuFetch(fetcher, `${issuer}/api/org/${organizationId}/directory`, {
      method: "POST",
      headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
      body: JSON.stringify(selector),
    });
  } catch {
    throw new DirectoryUnavailable();
  }
  if (response.status === 401 || response.status === 403) {
    await discardBody(response);
    // The cached token is no good: drop it so the next search exchanges again.
    // A failure to drop it leaves it to expire by itself.
    await dropApiToken(env, principal, api.generation).catch(() => {});
    return { refused: "credential" };
  }
  if (response.status === 400) {
    await discardBody(response);
    return { refused: "request" };
  }
  if (response.status === 429) {
    await discardBody(response);
    throw new DirectoryRateLimited(retryAfterMs(response.headers.get("retry-after")));
  }
  if (!response.ok) {
    await discardBody(response);
    throw new DirectoryUnavailable();
  }

  let members: unknown;
  try {
    const parsed = JSON.parse(await readLimited(response)) as { members?: unknown };
    ({ members } = parsed);
  } catch {
    throw new DirectoryProtocolError();
  }
  if (
    !Array.isArray(members) ||
    members.length > 10 ||
    members.some(
      (m) =>
        typeof m?.id !== "string" ||
        !UUID.test(m.id) ||
        typeof m.name !== "string" ||
        !m.name.trim() ||
        m.name.length > 128 ||
        /[@＠]/u.test(m.name),
    )
  )
    throw new DirectoryProtocolError();
  const validMembers = members as Array<{ id: string; name: string; picture?: unknown }>;
  return {
    members: validMembers.map(({ id, name, picture }) => ({
      id,
      name,
      imageUrl: issuerProfilePicture(issuer, picture),
      accountId: id,
    })),
  };
}

/**
 * authsu's organization directory for `env`. `memberships(account)` reads
 * `account.organizationId`, which authsu-signin.ts sets from the session.
 */
export function authsuDirectory(
  env: PagesEnv,
  fetcher: typeof fetch = fetch,
): Readonly<OrganizationDirectoryAdapter> {
  const namespace = authsuPrincipalNamespace(env);
  return Object.freeze({
    provider: "authsu",
    namespace,
    evidenceSeconds: AUTHSU_MEMBERSHIP_SECONDS,
    memberships(account) {
      const record =
        account && typeof account === "object" ? (account as { organizationId?: unknown }) : null;
      const id = authsuOrganizationId({ [AUTHSU_ORGANIZATION_CLAIM]: record?.organizationId });
      // Whether search is on does not depend on a session or a token: it is
      // on while the client secret is usable. Each call resolves the person's
      // grant itself (authsu-grant.ts).
      const searchable = id !== undefined && authsuClientSecret(env) !== null;
      // A set secret authsu would never accept is a mistake to surface, once
      // per report of an organization (a sign-in, a renewal, an agent call).
      if (id !== undefined && !searchable) warnUnusableClientSecret(env);
      return {
        organizations: id ? [{ id, name: AUTHSU_ORGANIZATION_NAME }] : [],
        credential: searchable ? AUTHSU_GRANT_CREDENTIAL : null,
        capabilities: searchable ? [MEMBER_SEARCH] : [],
      };
    },
    memberPrincipal: (id) => authsuPrincipal(namespace, id),
    profiles: authsuProfiles(env, fetcher),
    search(input) {
      return lookup(env, fetcher, input, { query: input.query });
    },
    async resolve(input) {
      if (!input.credential) throw new DirectoryUnavailable();
      if (!UUID.test(input.memberId)) return { member: null };
      const answer = await lookup(env, fetcher, input, { memberId: input.memberId });
      if (answer.refused) return answer;
      if (answer.members.length > 1 || answer.members.some((m) => m.id !== input.memberId))
        throw new DirectoryProtocolError();
      return { member: answer.members[0] ?? null };
    },
  });
}
