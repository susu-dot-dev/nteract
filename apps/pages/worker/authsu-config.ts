/** A deployment's authsu sign-in settings and the Pages identity an authsu
 * account stands for. The browser sign-in (authsu-signin.ts) reads them here.
 *
 * authsu is a standard OAuth 2.1 / OpenID Connect provider. For sign-in, Pages
 * is a public client: authorization code with PKCE, no client secret. The
 * client id is the URL of a client metadata document Pages serves itself
 * (`AUTHSU_CLIENT_PATH`), which authsu fetches to learn the callback. The
 * sign-in client never holds a secret. */

import { issuerProfilePicture, parseOidcSigningAlgorithms } from "@nteract/session";
import { serverMisconfiguredResponse } from "./error-page.ts";
import { isLoopbackHost } from "./http-safety.ts";
import { validPageLimit } from "./quota-rule-match.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type AuthenticatedConnection = import("@nteract/identity").AuthenticatedConnection;
export type AuthsuSignInConfig = {
  issuer: string;
  origin: string;
  clientId: string;
  callback: string;
  resource: string;
  namespace: string;
  signingAlgorithms?: string;
};
export type AuthsuClaims = {
  sub: string;
  name?: unknown;
  picture?: unknown;
  email?: unknown;
  iat?: number;
  extensionClaims?: Record<string, unknown>;
  numericExtensionClaims?: Record<string, unknown>;
  stringArrayExtensionClaims?: Record<string, unknown>;
  [key: string]: unknown;
};

/** Optional numeric ID-token or introspection claim naming an account's Page quota entitlement. */
export const AUTHSU_PAGE_LIMIT_CLAIM = "pages_page_limit";
/** Optional string-array ID-token or introspection claim naming an account's roles. */
export const AUTHSU_ROLES_CLAIM = "roles";
/** The sole role recognized for organization-level admin overrides. */
export const AUTHSU_ORG_ADMIN_ROLE = "org:admin";

const MAX_ROLE_ENTRIES = 32;
const MAX_ROLE_LENGTH = 64;
const EMPTY_ROLES: readonly string[] = Object.freeze([]);

export function authsuPageLimit(
  claims:
    | {
        numericExtensionClaims?: Record<string, unknown>;
        [key: string]: unknown;
      }
    | null
    | undefined,
): number | undefined {
  const raw =
    claims?.numericExtensionClaims?.[AUTHSU_PAGE_LIMIT_CLAIM] ?? claims?.[AUTHSU_PAGE_LIMIT_CLAIM];
  return validPageLimit(raw) ? (raw as number) : undefined;
}

/**
 * Pure parser for the authsu `roles` claim. Returns trimmed, non-empty,
 * deduplicated, sorted string entries (fail-closed to `[]` when absent or
 * non-array). Bounded to prevent oversized sealed session profiles.
 */
export function authsuRoles(
  claims:
    | {
        stringArrayExtensionClaims?: Record<string, unknown>;
        [key: string]: unknown;
      }
    | null
    | undefined,
): readonly string[] {
  const raw =
    claims?.stringArrayExtensionClaims?.[AUTHSU_ROLES_CLAIM] ?? claims?.[AUTHSU_ROLES_CLAIM];
  if (!Array.isArray(raw)) return EMPTY_ROLES;
  const unique = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const role = entry.trim();
    if (!role || role.length > MAX_ROLE_LENGTH) continue;
    unique.add(role);
    if (unique.size >= MAX_ROLE_ENTRIES) break;
  }
  return unique.size > 0 ? Object.freeze([...unique].sort()) : EMPTY_ROLES;
}

/**
 * Whether an already-parsed authsu role list grants organization administrator
 * authority. Strictly requires `"org:admin"`; `"platform:admin"` and unknown
 * entries are ignored.
 */
export function hasAuthsuOrgAdminRole(roles: readonly string[]): boolean {
  return roles.includes(AUTHSU_ORG_ADMIN_ROLE);
}

/**
 * Whether verified authsu claims grant organization administrator authority.
 * Strictly requires `"org:admin"`; `"platform:admin"` and unknown entries are ignored.
 */
export function authsuIsOrgAdmin(
  claims:
    | {
        stringArrayExtensionClaims?: Record<string, unknown>;
        [key: string]: unknown;
      }
    | null
    | undefined,
): boolean {
  return hasAuthsuOrgAdminRole(authsuRoles(claims));
}

/**
 * The principal namespace authsu accounts sign in under on this deployment.
 */
export const authsuPrincipalNamespace = (env: PagesEnv | null | undefined): string => {
  const value = env?.PAGES_AUTHSU_PRINCIPAL_NAMESPACE;
  return (typeof value === "string" ? value.trim() : "") || "user:authsu";
};

/** Where Pages serves its client metadata document. authsu's client id is
 * this path on the Pages origin. */
export const AUTHSU_CLIENT_PATH = "/oauth/client.json";
/** Where authsu sends the browser back. It is the same `/oidc` callback every
 * Pages sign-in uses. */
export const AUTHSU_CALLBACK_PATH = "/oidc";
/** What authsu is asked for: who signed in, their name and address, and a
 * refresh token so a session can be renewed. These are OpenID Connect scopes,
 * which every authsu resource accepts. Pages asks for none of the app's own
 * scopes (`pages:read` and the rest): the session cookie is Pages' own
 * authorization.
 * authsu's own scopes (`directory:read` and the rest) are invalid at the app
 * resource, so sign-in never asks for them. */
export const AUTHSU_SCOPE = "openid email profile offline_access";

/** A missing or unusable authsu setting. Its message names the setting and never
 * carries a value from it. */
export class AuthsuConfigError extends Error {}

/**
 * This deployment's authsu issuer origin, or null when it is not configured.
 * `PAGES_AUTHSU_URL` must be a bare `https:` origin. The Pages development
 * launcher starts an HTTP loopback authsu fixture, so an HTTP issuer is
 * accepted only for a loopback host with the explicit local OIDC opt-in.
 * A set but unusable value throws, so a misconfigured deployment fails loudly
 * and never falls back to another sign-in.
 */
export function authsuIssuer(env: PagesEnv | null | undefined): string | null {
  const configured = env?.PAGES_AUTHSU_URL;
  if (!configured) return null;
  let issuer;
  try {
    issuer = new URL(String(configured));
  } catch {
    throw new AuthsuConfigError("PAGES_AUTHSU_URL must be a bare https origin");
  }
  const local = env?.NOTEBOOK_CLOUD_LOCAL_OIDC === "true" && isLoopbackHost(issuer.hostname);
  if (
    (issuer.protocol !== "https:" && !(local && issuer.protocol === "http:")) ||
    String(configured).replace(/\/$/, "") !== issuer.origin ||
    issuer.username ||
    issuer.password
  )
    throw new AuthsuConfigError("PAGES_AUTHSU_URL must be a bare https origin");
  return issuer.origin;
}

const CLIENT_LABEL_HEADERS = [
  "x-pages-driver",
  "x-pages-agent",
  "x-pages-agent-icon",
  "x-pages-client",
  "x-pages-model",
  "x-pages-actor",
  "x-pages-internal-request-agent",
];
const CLIENT_LABEL_PARAMETERS = ["driver", "agent"];

/** Strip self-declared client label headers and query parameters so only verified
 * authsu identity and actor claims reach downstream handlers and usage logs. */
export function withoutClientLabels(request: Request, _env?: PagesEnv | null): Request {
  const url = new URL(request.url);
  const params = CLIENT_LABEL_PARAMETERS.filter((name) => url.searchParams.has(name));
  const named = CLIENT_LABEL_HEADERS.filter((name) => request.headers.has(name));
  if (!params.length && !named.length) return request;
  for (const name of params) url.searchParams.delete(name);
  const headers = new Headers(request.headers);
  for (const name of named) headers.delete(name);
  return new Request(url, new Request(request, { headers }));
}

/**
 * The one resource Pages names to authsu: its own public origin, in the
 * spelling authsu compares (scheme and host, no path, no trailing slash). authsu
 * issues Pages a grant only for the app resource, compared whole, and answers
 * any other value `invalid_target`. `PAGES_AUTHSU_RESOURCE` is either unset or
 * that same origin. Any other value throws here, and `authsuConfigFailure`
 * turns that into a logged 500 at the Worker entry, so a stale override fails
 * at Pages and not at authsu. Session and OAuth-grant contexts read the variable
 * too, and an unset or equal value leaves them unchanged.
 */
export function authsuResource(env: PagesEnv | null | undefined, origin: string): string {
  const raw = env?.PAGES_AUTHSU_RESOURCE;
  const configured = typeof raw === "string" ? raw.trim() : "";
  if (configured && configured !== origin)
    throw new AuthsuConfigError(
      "PAGES_AUTHSU_RESOURCE must be the Pages public origin (authsu accepts only that resource)",
    );
  return origin;
}

export function authsuSigningAlgorithms(env: PagesEnv | null | undefined): string | undefined {
  const raw = env?.PAGES_AUTHSU_SIGNING_ALGORITHMS;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new AuthsuConfigError("PAGES_AUTHSU_SIGNING_ALGORITHMS must be a string");
  }
  try {
    parseOidcSigningAlgorithms(raw);
  } catch {
    throw new AuthsuConfigError(
      "PAGES_AUTHSU_SIGNING_ALGORITHMS must list only RS256, ML-DSA-65, or ML-DSA-87",
    );
  }
  return raw;
}

/**
 * This deployment's authsu sign-in settings, or null when not configured.
 * The resource is the Pages public origin (`authsuResource`). A set
 * but unusable value throws, so a misconfigured deployment fails loudly and
 * never falls back to another sign-in.
 */
export function authsuSignIn(
  env: PagesEnv,
  request: Pick<Request, "url">,
): AuthsuSignInConfig | null {
  const issuer = authsuIssuer(env);
  if (!issuer) return null;
  const configuredOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
  const origin = new URL(configuredOrigin || request.url).origin;
  const resource = authsuResource(env, origin);
  const signingAlgorithms = authsuSigningAlgorithms(env);
  return {
    issuer,
    origin,
    clientId: `${origin}${AUTHSU_CLIENT_PATH}`,
    callback: `${origin}${AUTHSU_CALLBACK_PATH}`,
    resource,
    namespace: authsuPrincipalNamespace(env),
    ...(signingAlgorithms !== undefined ? { signingAlgorithms } : {}),
  };
}

/**
 * A 500 when `PAGES_AUTHSU_URL` is missing or unusable, when
 * `PAGES_AUTHSU_SIGNING_ALGORITHMS` is invalid, or when `PAGES_AUTHSU_RESOURCE`
 * differs from `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`. The gateway preserves its
 * public health and local diagnostic exceptions before calling this check.
 */
export function authsuConfigFailure(env: PagesEnv, request?: Request): Response | null {
  try {
    if (!authsuIssuer(env)) throw new AuthsuConfigError("PAGES_AUTHSU_URL is required");
    authsuSigningAlgorithms(env);
    const rawOrigin = env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN;
    const publicOrigin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
    if (publicOrigin) authsuResource(env, new URL(publicOrigin).origin);
    return null;
  } catch (error) {
    if (!(error instanceof AuthsuConfigError)) return null;
    console.error("[pages-native]", {
      service: "nteract-pages-native",
      event: "config.authsu_invalid",
      reason: error.message,
      timestamp: new Date().toISOString(),
    });
    return serverMisconfiguredResponse(request);
  }
}

/**
 * The same account must receive the same principal at sign-in and when picked from the directory.
 */
export const authsuPrincipal = (namespace: string, subject: string): string =>
  `${namespace}:${encodeURIComponent(subject)}`;

/**
 * The identity an authsu account stands for: its id and, when authsu sent
 * them, its name and address. The address is reported as authsu reports it.
 * authsu doesn't verify addresses, so it is never marked verified here, and
 * the session carries no email proof (app-session.ts).
 */
export function authsuIdentity(
  config: Pick<AuthsuSignInConfig, "issuer" | "namespace">,
  claims: AuthsuClaims,
): AuthenticatedConnection {
  const principal = authsuPrincipal(config.namespace, claims.sub);
  const name = typeof claims.name === "string" ? claims.name.trim() : "";
  const avatarUrl = issuerProfilePicture(config.issuer, claims.picture);
  const email = typeof claims.email === "string" ? claims.email.trim() : "";
  const entitledPageLimit = authsuPageLimit(claims);
  return {
    principal,
    operator: "browser",
    actorLabel: `${principal}/browser`,
    scope: "owner",
    metadata: {
      // The session label every server session carries (app-session.ts).
      provider: "oidc",
      transport: "host-session-cookie",
      principalNamespace: config.namespace,
      ...(name ? { displayName: name } : {}),
      ...(avatarUrl && { avatarUrl }),
      ...(email ? { email, emailVerified: false } : {}),
      ...(entitledPageLimit !== undefined ? { entitledPageLimit } : {}),
    },
  };
}

/**
 * The client metadata document authsu fetches for this deployment: the
 * client's name and the one callback it may use. A public client, so no
 * secret and token endpoint authentication `none`.
 */
export function authsuClientDocument(config: Pick<AuthsuSignInConfig, "clientId" | "callback">) {
  return {
    client_id: config.clientId,
    client_name: "Pages",
    redirect_uris: [config.callback],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}
