/** `/mcp` as an OAuth resource server of authsu.
 *
 * Browser sign-in (authsu-signin.mjs) is one flow: Pages is a first-party
 * client of authsu and asks for `resource=<origin>`. This module is the other:
 * an MCP client gets its token from authsu directly, for
 * `resource=<origin>/mcp`, and presents it here as `Authorization: Bearer
 * susu_at_...`. Pages is then only a resource server. It runs no authorize,
 * token or revoke endpoint of its own and keeps no grant for these tokens.
 *
 * authsu access tokens are opaque and read live, so Pages can't verify one
 * itself. It asks authsu, with `POST <issuer>/oauth/introspect` (RFC 7662).
 * The endpoint asks nothing of its caller and binds its answer to the
 * `resource` the caller names: a token issued for any other resource is
 * `{"active": false}`. Revoking a grant, an agent or an account therefore ends
 * access at the next request, and Pages keeps no answer between requests.
 *
 * An active answer is `{ sub, agent_id, oid, scope, client_id, exp, iat,
 * aud, iss }`. `sub` is the user, who the request speaks for, and `agent_id`
 * is the agent that holds the grant and acts for them. The identity is the
 * user's, as for a browser session: the principal is the one a sign-in makes
 * (authsu-config.mjs), so a person and their agents share one principal and
 * the sharing Pages already holds for it. The agent narrows what the person
 * may do and never adds to it; only `mcp:write` decides whether it may write.
 *
 * Everything that isn't a clear, well-formed `active: true` fails closed: an
 * inactive answer is a 401 so the client reconnects, and an authsu outage is a
 * retryable 503 that never reads as a verdict on the token. */
import { authsuPrincipalNamespace, authsuSignIn } from "./authsu-config.mjs";
import { authsuOrganizationId } from "./authsu-directory.mjs";

/** The tag authsu puts on an OAuth access token (`susu_at_<43 characters>`). */
export const AUTHSU_ACCESS_TOKEN = /^susu_at_[A-Za-z0-9_-]{43}$/;
/** Where authsu answers introspection, under its issuer. */
export const AUTHSU_INTROSPECT_PATH = "/oauth/introspect";
/** The scopes authsu defines for this resource ("Susu Pages MCP"). */
export const AUTHSU_READ_SCOPE = "mcp:read";
export const AUTHSU_WRITE_SCOPE = "mcp:write";
export const AUTHSU_MCP_SCOPES = Object.freeze([AUTHSU_READ_SCOPE, AUTHSU_WRITE_SCOPE]);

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

/** The resource authsu issues MCP tokens for on this deployment: `/mcp` on
 * the public origin. authsu's resource table holds the same string. */
export const authsuMcpResource = (config) => `${config.origin}/mcp`;

/** This deployment's authsu resource-server settings, or null when it doesn't
 * sign in with authsu. The same `PAGES_AUTHSU_URL` checks as sign-in apply,
 * and a set but unusable value throws. */
export function authsuResource(env, request) {
  const config = authsuSignIn(env, request);
  if (!config) return null;
  return {
    issuer: config.issuer,
    origin: config.origin,
    resource: authsuMcpResource(config),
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

/** The scopes in an introspection answer, as a set limited to the ones this
 * resource defines. Anything else in the string is ignored: it is not Pages'
 * to grant. */
function mcpScopes(scope) {
  const listed = text(scope, MAX_SCOPE_LENGTH)?.split(" ") ?? [];
  return new Set(listed.filter((name) => AUTHSU_MCP_SCOPES.includes(name)));
}

/** What `token` means, as `{ active: false }` or `{ active: true, subject,
 * agentId, organizationId, clientId, scopes, expiresAt }` (`expiresAt` in
 * milliseconds). Throws `AuthsuIntrospectionUnavailable` when authsu can't be
 * asked or answers with something unusable.
 *
 * An answer that says `active: true` is checked against the question: its
 * audience and issuer must be the ones asked about, its subject a usable id,
 * and its expiry still ahead. One that fails any check is treated as authsu
 * failing, never as the token being good. The token is sent to
 * `introspectionEndpoint` and nowhere else, redirects are refused, and neither
 * it nor the answer is logged or put in an error. */
export async function introspectAccessToken(
  config,
  token,
  { fetcher = fetch, now = Date.now } = {},
) {
  let response;
  try {
    response = await fetcher(config.introspectionEndpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token, resource: config.resource }),
      redirect: "manual",
      signal: AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
    });
  } catch {
    throw new AuthsuIntrospectionUnavailable("unreachable");
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    // A 4xx is authsu refusing the question itself (this module's request is
    // malformed or the endpoint moved), which no client can repair by
    // reconnecting, so it is an outage and not a verdict on the token.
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
  if (
    !subject ||
    answer.aud !== config.resource ||
    answer.iss !== config.issuer ||
    expiresAt === null ||
    expiresAt <= now()
  )
    throw new AuthsuIntrospectionUnavailable("answer_mismatch");
  return {
    active: true,
    subject,
    // Attribution only. A missing agent id doesn't make the token unusable.
    agentId: text(answer.agent_id, MAX_ID_LENGTH),
    organizationId: authsuOrganizationId(answer) ?? null,
    clientId: text(answer.client_id, 2048),
    scopes: mcpScopes(answer.scope),
    expiresAt,
  };
}
