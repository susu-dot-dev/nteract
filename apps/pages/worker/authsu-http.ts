import { evictOidcMetadata, loadOidcMetadata } from "@nteract/session";
import { BodyTooLargeError, readBoundedText } from "./http-safety.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;

const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;

/** authsu's endpoints could not be reached, or answered 429 or 5xx. Signing in
 * again may work. */
export class AuthsuUnavailable extends Error {
  declare name;
  declare status: number | undefined;

  constructor(status?: number) {
    super("authsu is temporarily unavailable");
    this.name = "AuthsuUnavailable";

    this.status = status;
  }
}
/** authsu answered with something this module doesn't accept. */
export class AuthsuProtocolError extends Error {
  declare name;

  constructor(message: string = "authsu returned an invalid response") {
    super(message);
    this.name = "AuthsuProtocolError";
  }
}

export async function readLimited(response: Response): Promise<string> {
  try {
    return await readBoundedText(response.body, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new AuthsuProtocolError();
    throw new AuthsuUnavailable();
  }
}

/**
 * Cancels an unread response body so its stream does not linger.
 */
export async function discardBody(response: Response | null | undefined): Promise<void> {
  try {
    await response?.body?.cancel?.();
  } catch {}
}

/**
 * A request to authsu. Redirects are refused: a code, a verifier or a
 * refresh token must stay at the endpoint discovery named.
 */
export async function authsuFetch(
  fetcher: typeof fetch,
  url: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  let response;
  try {
    response = await fetcher(url, {
      ...init,
      headers: { Accept: "application/json", ...init.headers },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new AuthsuUnavailable();
  }
  if (response.status >= 300 && response.status < 400) {
    await discardBody(response);
    throw new AuthsuProtocolError();
  }
  return response;
}

/** The `client_id` Pages authenticates resource requests with. It is authsu's
 * name for the app (its `audience.AppClientID`), not the URL of the client
 * metadata document that identifies Pages' public sign-in client. */
export const AUTHSU_APP_CLIENT_ID = "app.susu.dev";

const MIN_CLIENT_SECRET_LENGTH = 32;
const MAX_CLIENT_SECRET_LENGTH = 256;
// What authsu's `ParseClientSecret` takes: visible ASCII, no space.
const CLIENT_SECRET = /^[\x21-\x7e]+$/u;

/**
 * `PAGES_AUTHSU_CLIENT_SECRET` as authsu will accept it, or null when it is
 * unset or unusable. Browser sign-in is unaffected by a bad value.
 */
export function authsuClientSecret(env: PagesEnv | null | undefined): string | null {
  const secret = env?.PAGES_AUTHSU_CLIENT_SECRET;
  return typeof secret === "string" &&
    secret.length >= MIN_CLIENT_SECRET_LENGTH &&
    secret.length <= MAX_CLIENT_SECRET_LENGTH &&
    CLIENT_SECRET.test(secret)
    ? secret
    : null;
}

/**
 * HTTP Basic client authentication (RFC 6749 section 2.3.1): the id and the
 * secret are form-urlencoded, joined by a colon and base64 encoded. Only this
 * form is used: authsu takes no `client_secret` body parameter and no
 * `client_assertion`.
 */
export function basicAuthorization(secret: string): string {
  const form = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
  const bytes = new TextEncoder().encode(`${form(AUTHSU_APP_CLIENT_ID)}:${form(secret)}`);
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

/** authsu refused the code or the refresh token: the grant is over. */
export class AuthsuGrantRefused extends Error {}

export type AuthsuTokenResponse = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  id_token?: string;
  scope?: string;
};

/**
 * authsu's authorize and token endpoints, from its discovery document. Both
 * must be on the issuer's own origin. Uses `@nteract/session`'s isolate-wide
 * settled discovery cache when fetching with the default `fetch`.
 */
export async function authsuEndpoints(
  config: { issuer: string },
  fetcher: typeof fetch = fetch,
): Promise<{ authorization: string; token: string }> {
  let document: Record<string, unknown> | null;
  let cached = false;
  if (fetcher === fetch) {
    try {
      document = (await loadOidcMetadata(config.issuer)) as unknown as Record<string, unknown>;
      cached = true;
    } catch (error) {
      // Matches the AuthError message contract thrown by `@nteract/session`'s loadOidcMetadata.
      const message = error instanceof Error ? error.message : "";
      const status = /^OIDC discovery fetch failed: (\d+)$/.exec(message)?.[1];
      if (status) {
        const code = Number(status);
        if (code === 429 || code >= 500) throw new AuthsuUnavailable(code);
        throw new AuthsuProtocolError();
      }
      if (
        /^OIDC discovery document is invalid$/.test(message) ||
        /^OIDC discovery issuer is invalid$/.test(message)
      )
        throw new AuthsuProtocolError();
      throw new AuthsuUnavailable();
    }
  } else {
    const response = await authsuFetch(
      fetcher,
      `${config.issuer}/.well-known/openid-configuration`,
    );
    if (response.status === 429 || response.status >= 500) {
      await discardBody(response);
      throw new AuthsuUnavailable(response.status);
    }
    if (!response.ok) {
      await discardBody(response);
      throw new AuthsuProtocolError();
    }
    try {
      const parsed = JSON.parse(await readLimited(response));
      document = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch (error) {
      if (error instanceof AuthsuUnavailable) throw error;
      throw new AuthsuProtocolError();
    }
  }

  const fail = (): never => {
    if (cached)
      evictOidcMetadata(
        config.issuer,
        document as unknown as Parameters<typeof evictOidcMetadata>[1],
      );
    throw new AuthsuProtocolError();
  };

  const endpoint = (name: string): string => {
    const raw = document?.[name];
    if (typeof raw !== "string") return fail();
    let url;
    try {
      url = new URL(raw);
    } catch {
      return fail();
    }
    if (url.origin !== config.issuer || url.username || url.password || url.hash) return fail();
    return url.href;
  };
  if (document?.issuer !== config.issuer) fail();
  return {
    authorization: endpoint("authorization_endpoint"),
    token: endpoint("token_endpoint"),
  };
}

/**
 * Posts a grant to authsu's token endpoint and returns its answer, or throws
 * what the failure means: `AuthsuGrantRefused` for `invalid_grant` (the code
 * or refresh token is over), `AuthsuUnavailable` for a failure signing in
 * again may clear, and `AuthsuProtocolError` for anything else.
 */
export async function tokenExchange(
  fetcher: typeof fetch,
  endpoint: string,
  params: URLSearchParams,
): Promise<AuthsuTokenResponse> {
  const response = await authsuFetch(fetcher, endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  if (response.status === 429 || response.status >= 500) {
    await discardBody(response);
    throw new AuthsuUnavailable(response.status);
  }

  let value: Record<string, unknown> | null;
  try {
    const parsed = JSON.parse(await readLimited(response));
    value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch (error) {
    if (error instanceof AuthsuUnavailable) throw error;
    throw new AuthsuProtocolError();
  }
  if (!response.ok) {
    if (value?.error === "invalid_grant") throw new AuthsuGrantRefused();
    // invalid_target and invalid_scope mean Pages asked for the wrong audience
    // or scope: a deployment fault that signing in again cannot clear.
    throw new AuthsuProtocolError();
  }
  if (
    !value ||
    typeof value.access_token !== "string" ||
    String(value.token_type).toLowerCase() !== "bearer" ||
    typeof value.expires_in !== "number" ||
    !Number.isSafeInteger(value.expires_in) ||
    value.expires_in <= 0 ||
    (value.id_token !== undefined && (typeof value.id_token !== "string" || !value.id_token.trim()))
  )
    throw new AuthsuProtocolError();
  // authsu rotates on every successful exchange. After a refresh the old
  // credential is spent, even if a malformed success omits its replacement.
  if (typeof value.refresh_token !== "string" || !value.refresh_token.trim()) {
    if (params.get("grant_type") === "refresh_token") throw new AuthsuGrantRefused();
    throw new AuthsuProtocolError();
  }
  return value as AuthsuTokenResponse;
}
