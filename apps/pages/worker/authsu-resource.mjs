/** Pages as an OAuth resource server of authsu.
 *
 * Browser sign-in (authsu-signin.mjs) is one flow: Pages is the trusted public
 * client of authsu and receives a grant for the app resource, which is the
 * Pages public origin. This module is the other: an MCP or REST client gets
 * its token from authsu directly, for the same `resource=<origin>`, and
 * presents it here as `Authorization: Bearer susu_at_...`. Pages is then only a
 * resource server. It runs no authorize, token or revoke endpoint of its own
 * and keeps no grant for these tokens.
 *
 * authsu access tokens are opaque and read live, so Pages can't verify one
 * itself. It asks authsu, with `POST <issuer>/oauth/introspect` (RFC 7662),
 * authenticating as the app client by HTTP Basic (client id `app.susu.dev`,
 * secret `PAGES_AUTHSU_CLIENT_SECRET`): the same credential, and the same
 * header, as the directory token exchange (authsu-http.mjs). authsu answers
 * for the app resource only and names no `resource` parameter; every token that
 * is not a live access token for it is `{"active": false}`. Revoking a grant,
 * an agent or an account therefore ends access at the next request, and Pages
 * keeps no answer between requests. Without a usable secret Pages cannot ask,
 * and a token is never accepted: that is a 503, not a verdict on the token.
 *
 * An active answer is `{ sub, act?, oid, scope, client_id, exp, iat, aud, iss
 * }`. `sub` is the user, who the request speaks for. `act` is the actor claim
 * of RFC 8693 section 4.1, present only when an agent holds the grant: its
 * `sub` is the agent acting for the user. A grant the user holds (no `act`) is
 * the person using the app, and is admitted as the person alone with no actor.
 * An `act` that is present but not a usable `{ sub }` is refused
 * (`AuthsuActorInvalid`, a 401): a credential that claims an agent and names
 * none never degrades to the person. The access check runs as the user, as for
 * a browser session: the principal is the one a sign-in makes
 * (authsu-config.mjs), so a person and their agents share one principal and
 * the sharing Pages already holds for it. The agent, when there is one, is
 * carried beside it as the actor, so what the request writes is attributed to
 * both.
 *
 * Scopes are the app resource's own. `scope` is what the token still carries
 * after authsu narrowed it by what the resource defines and, for an agent, by
 * what the agent allows. Pages reads three kinds of access from it: read, write
 * and share. `pages:read` and `mcp:read` are read, `pages:write` and
 * `mcp:write` are write, and `pages:share` is share (the one thing no MCP
 * scope grants). The families are not interchangeable across routes
 * (`scopesFor`): `/mcp` takes `mcp:*` and the REST routes take `pages:*`.
 * Scopes only narrow what the person may do; they never add to it.
 *
 * Everything that isn't a clear, well-formed `active: true` fails closed: an
 * inactive answer is a 401 so the client reconnects, and an authsu outage is a
 * retryable 503 that never reads as a verdict on the token. An active answer
 * for another audience, issuer or expiry is authsu failing the question, not a
 * good token. */
import { authsuPrincipalNamespace, authsuSignIn } from "./authsu-config.mjs";
import { authsuOrganizationId } from "./authsu-directory.mjs";
import { authsuClientSecret, basicAuthorization } from "./authsu-http.mjs";

/** The tag authsu puts on an OAuth access token (`susu_at_<43 characters>`). */
export const AUTHSU_ACCESS_TOKEN = /^susu_at_[A-Za-z0-9_-]{43}$/;
/** Where authsu answers introspection, under its issuer. */
export const AUTHSU_INTROSPECT_PATH = "/oauth/introspect";
/** The scopes authsu defines for the Pages app resource. The `mcp:` pair is
 * for `/mcp` and the `pages:` triple is for the REST routes; neither family
 * stands in for the other. */
export const AUTHSU_MCP_READ_SCOPE = "mcp:read";
export const AUTHSU_MCP_WRITE_SCOPE = "mcp:write";
export const AUTHSU_PAGES_READ_SCOPE = "pages:read";
export const AUTHSU_PAGES_WRITE_SCOPE = "pages:write";
export const AUTHSU_PAGES_SHARE_SCOPE = "pages:share";
export const AUTHSU_MCP_SCOPES = Object.freeze([AUTHSU_MCP_READ_SCOPE, AUTHSU_MCP_WRITE_SCOPE]);
export const AUTHSU_APP_SCOPES = Object.freeze([
  AUTHSU_PAGES_READ_SCOPE,
  AUTHSU_PAGES_WRITE_SCOPE,
  AUTHSU_PAGES_SHARE_SCOPE,
  ...AUTHSU_MCP_SCOPES,
]);

/** Which scope family a route takes: `mcp` for `/mcp`, `pages` for the REST
 * routes, `any` for the hops the gateway forwards a request to and for
 * `/whoami`, where the outer route already applied its own family. */
export const SCOPE_FAMILY = Object.freeze({ mcp: "mcp", pages: "pages", any: "any" });

const FAMILY_SCOPES = Object.freeze({
  mcp: Object.freeze({ read: [AUTHSU_MCP_READ_SCOPE], write: [AUTHSU_MCP_WRITE_SCOPE] }),
  pages: Object.freeze({ read: [AUTHSU_PAGES_READ_SCOPE], write: [AUTHSU_PAGES_WRITE_SCOPE] }),
});

/** What a token may do on a route of `family`, from the scopes it carries:
 * `{ canRead, canWrite, canShare }`. Write does not imply read, as for a Pages
 * OAuth grant: a token with only a write scope reads nothing. Sharing is
 * `pages:share` on every family: no `mcp:` scope shares, so a token that
 * reaches sharing through `/mcp` needs it as well (it is the app's, not the
 * MCP endpoint's).
 *
 * `any` is for a request the gateway forwarded from a route that already
 * applied its own family, and whose forwarded path no longer says which. It
 * can't be more permissive than either route, or a token that is read-only at
 * `/mcp` could write on the hop. It takes a family only when the token is
 * consistent across both: the same level in `mcp:*` and `pages:*`, or a level
 * in the one family it holds a scope of. A token that holds a higher level in
 * one family than the other gets the lower. */
export function scopesFor(scopes, family) {
  const holds = (list) => list.some((name) => scopes.has(name));
  const canShare = scopes.has(AUTHSU_PAGES_SHARE_SCOPE);
  if (family !== SCOPE_FAMILY.any) {
    const names = FAMILY_SCOPES[family];
    return { canRead: holds(names.read), canWrite: holds(names.write), canShare };
  }
  const levels = Object.values(FAMILY_SCOPES).filter(
    ({ read, write }) => holds(read) || holds(write),
  );
  return {
    canRead: levels.length > 0 && levels.every(({ read }) => holds(read)),
    canWrite: levels.length > 0 && levels.every(({ write }) => holds(write)),
    canShare,
  };
}

const INTROSPECT_TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 8 * 1024;
const MAX_ID_LENGTH = 256;
const MAX_SCOPE_LENGTH = 512;

/** authsu couldn't answer, or answered with something this module doesn't
 * accept. The token's validity is unknown. */
export class AuthsuIntrospectionUnavailable extends Error {
  constructor(reason = "unavailable") {
    super("authsu is temporarily unavailable");
    this.name = "AuthsuIntrospectionUnavailable";
    this.reason = reason;
  }
}

/** Pages has no usable `PAGES_AUTHSU_CLIENT_SECRET`, so it cannot authenticate
 * to authsu's introspection endpoint. The token's validity is unknown and it
 * is never accepted: callers answer a retryable 503, as for an outage. */
export class AuthsuNotConfigured extends Error {
  constructor() {
    super("authsu introspection is not configured");
    this.name = "AuthsuNotConfigured";
  }
}

/** authsu said a token is active and carries an actor claim (`act`), but the
 * claim does not name a usable agent (`act.sub`). The credential is refused:
 * a token that claims an agent and names none is never admitted as the person
 * alone. (An answer with no `act` at all is a grant the user holds, and is
 * not this error.) */
export class AuthsuActorInvalid extends Error {
  constructor() {
    super("The credential does not name a usable agent");
    this.name = "AuthsuActorInvalid";
  }
}

/** The resource authsu issues tokens for on this deployment: the Pages
 * public origin, which is the app resource. authsu's audience table holds the
 * same string and compares it whole. It is not `<origin>/mcp`: `/mcp` is a
 * route of the app resource, not a resource of its own. */
export const authsuAppResource = (config) => config.origin;

/** This deployment's authsu resource-server settings, or null when it doesn't
 * sign in with authsu. The same `PAGES_AUTHSU_URL` checks as sign-in apply,
 * and a set but unusable value throws. */
export function authsuResource(env, request) {
  const config = authsuSignIn(env, request);
  if (!config) return null;
  return {
    issuer: config.issuer,
    origin: config.origin,
    resource: authsuAppResource(config),
    introspectionEndpoint: `${config.issuer}${AUTHSU_INTROSPECT_PATH}`,
    namespace: authsuPrincipalNamespace(env),
  };
}

/** Whether `token` has the form of an authsu access token. A bearer that
 * doesn't is never sent to authsu. */
export const isAuthsuAccessToken = (token) =>
  typeof token === "string" && AUTHSU_ACCESS_TOKEN.test(token);

async function readBounded(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ANSWER_BYTES) {
        try {
          await reader.cancel();
        } catch {}
        throw new AuthsuIntrospectionUnavailable("answer_too_large");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof AuthsuIntrospectionUnavailable) throw error;
    throw new AuthsuIntrospectionUnavailable("read_failed");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

const text = (value, max) =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : null;

/** The agent id in an actor claim (`{ sub }`, RFC 8693 section 4.1), or null
 * when the claim is not that shape. Nested actors (`act.act`, the chain of
 * earlier actors) are not part of authsu's contract and are ignored. */
function actorSubject(act) {
  if (!act || typeof act !== "object" || Array.isArray(act)) return null;
  return text(act.sub, MAX_ID_LENGTH);
}

/** The scopes in an introspection answer, as a set limited to the ones the
 * app resource defines. Anything else in the string (the OpenID Connect words,
 * a name from another resource) is ignored: it is not Pages' to grant. */
function appScopes(scope) {
  const listed = text(scope, MAX_SCOPE_LENGTH)?.split(" ") ?? [];
  return new Set(listed.filter((name) => AUTHSU_APP_SCOPES.includes(name)));
}

/** What `token` means, as `{ active: false }` or `{ active: true, subject,
 * actorId, organizationId, clientId, scopes, expiresAt }` (`expiresAt` in
 * milliseconds). `actorId` is `act.sub`, the agent that holds the grant, and
 * is null for a grant the user holds (no `act`). Throws
 * `AuthsuNotConfigured` when Pages has no client secret to ask with, and
 * `AuthsuIntrospectionUnavailable` when authsu can't be asked or answers with
 * something unusable.
 *
 * An answer that says `active: true` is checked against the question. One for
 * an audience other than the app resource (the Pages origin) is not a token
 * for Pages and comes back `{ active: false }`. Its issuer must be the
 * configured one, its subject a usable id, and its expiry still ahead; one
 * that fails any of those is treated as authsu failing, never as the token
 * being good. Then an `act` that is present must name a usable agent, or
 * `AuthsuActorInvalid` is thrown. The token is sent to `introspectionEndpoint`
 * and nowhere else, redirects are refused, and neither it, the secret nor the
 * answer is logged or put in an error. */
export async function introspectAccessToken(
  config,
  token,
  { env, fetcher = fetch, now = Date.now } = {},
) {
  // Without a usable secret nothing can be asked, so nothing is accepted.
  const secret = authsuClientSecret(env);
  if (!secret) throw new AuthsuNotConfigured();
  let response;
  try {
    response = await fetcher(config.introspectionEndpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: basicAuthorization(secret),
      },
      // authsu answers for the app resource only; the request names none.
      body: new URLSearchParams({ token }),
      redirect: "manual",
      signal: AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
    });
  } catch {
    throw new AuthsuIntrospectionUnavailable("unreachable");
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    // A 4xx or 503 is authsu refusing the question itself (a rotated secret,
    // an issuer without its secret configured, a request that is malformed),
    // which no client can repair by reconnecting, so it is an outage and not a
    // verdict on the token.
    throw new AuthsuIntrospectionUnavailable(`status_${response.status}`);
  }
  let answer;
  try {
    answer = JSON.parse(await readBounded(response));
  } catch (error) {
    if (error instanceof AuthsuIntrospectionUnavailable) throw error;
    throw new AuthsuIntrospectionUnavailable("invalid_json");
  }
  if (!answer || typeof answer !== "object" || Array.isArray(answer))
    throw new AuthsuIntrospectionUnavailable("invalid_answer");
  if (answer.active === false) return { active: false };
  if (answer.active !== true) throw new AuthsuIntrospectionUnavailable("invalid_answer");
  const subject = text(answer.sub, MAX_ID_LENGTH);
  const expiresAt = Number.isSafeInteger(answer.exp) ? answer.exp * 1000 : null;
  // A token for another audience is not a token for Pages, whoever issued it:
  // it is refused as invalid so the client reconnects and asks for the app
  // resource. authsu's own answer for this endpoint is always the app's, so
  // this guards a misconfigured or foreign issuer, never a good token.
  if (answer.aud !== config.resource) return { active: false };
  if (!subject || answer.iss !== config.issuer || expiresAt === null || expiresAt <= now())
    throw new AuthsuIntrospectionUnavailable("answer_mismatch");
  // Checked after the answer is known to be authsu's for this question: the
  // token is live and for this resource. No `act` is a grant the user holds.
  // An `act` that is there but names no agent is not the person alone.
  let actorId = null;
  if (answer.act !== undefined && answer.act !== null) {
    actorId = actorSubject(answer.act);
    if (!actorId) throw new AuthsuActorInvalid();
  } else if (answer.act === null) throw new AuthsuActorInvalid();
  return {
    active: true,
    subject,
    actorId,
    organizationId: authsuOrganizationId(answer) ?? null,
    clientId: text(answer.client_id, 2048),
    scopes: appScopes(answer.scope),
    expiresAt,
  };
}
