// Node-only loopback fake of the authsu routes Pages signs in through: OpenID
// discovery, the key set, the authorize endpoint and the token endpoint.
//
// It follows authsu's contract (docs/oauth_design.md in that repository), not
// a looser one: the client is a metadata document it fetches and whose
// callback it compares, PKCE S256 is required, a code is single use, the
// refresh token rotates once only, newer consent supersedes older grants,
// and an ID token is issued at the code exchange, never at a refresh. The
// fixture signs real RS256 ID tokens for Pages to verify against its key set.
//
// Resources are separate and so are their scopes. authorize requires an RFC
// 8707 `resource` that is exactly the app's origin or authsu's own, and
// answers anything else `invalid_target`. A scope outside the OpenID Connect
// words and the named resource's own vocabulary is `invalid_scope`, so
// `directory:read` at the app resource fails as it does at authsu. The token
// endpoint takes `resource` as optional, but when present it must be the
// grant's (`invalid_target`). A grant for the app resource has no directory
// credential: the access token is never accepted by the directory route.
//
// The directory is reached only by token exchange (RFC 8693), as at authsu.
// With `appClientSecret` set, the token endpoint takes `grant_type=
// urn:ietf:params:oauth:grant-type:token-exchange` from the one confidential
// client, `app.susu.dev`, authenticated by HTTP Basic alone (a `client_secret`
// or `client_assertion` parameter is refused). It needs the user's own app
// access token as `subject_token` (`invalid_grant` for anything else) and
// `audience` (or `resource`) naming authsu's own origin (`invalid_target`),
// and issues a five-minute access token with no refresh or ID token for scope
// within `org:read directory:read` (`invalid_scope` otherwise). Only such a
// token opens the directory route. A wrong or missing secret is a 401
// `invalid_client` with `WWW-Authenticate: Basic`.
//
// An account is `{ id, name?, email?, orgId? }`; `orgId` is the `oid` claim, authsu's
// extension claim for the account's one organization. `signIn(account)` sets who the browser
// is at authsu, or nobody with `null`. `claims(fn)` rewrites the claims of the
// next ID token, and `respond(fn)` replaces the next token answer.
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomBytes, createSign } from "node:crypto";
import { SqliteD1 } from "../../test/sqlite-d1.mjs";
import { authsuIntrospectUrl, fixtureAuthsuFetch } from "./local-authsu-fetch.mjs";

export { authsuIntrospectUrl, fixtureAuthsuFetch };

const b64 = (value) => Buffer.from(value).toString("base64url");
/** The scopes each resource defines, and the OpenID Connect words both accept
 * (docs/oauth_design.md in authsu). They are disjoint. */
export const OIDC_SCOPES = Object.freeze(["openid", "offline_access", "profile", "email"]);
export const APP_SCOPES = Object.freeze([
  "pages:read",
  "pages:write",
  "pages:share",
  "pages:policy",
  "mcp:read",
  "mcp:write",
]);

/** Default local dev & E2E accounts for `startLocalAuthsu({ devUsers: true })`. */
export const LOCAL_AUTHSU_USERS = Object.freeze([
  Object.freeze({ id: "dev-owner", name: "Dev User", email: "dev@localhost", orgId: "org-e2e" }),
  Object.freeze({
    id: "alice-editor",
    name: "Alice",
    email: "alice@localhost",
    orgId: "org-e2e",
  }),
  Object.freeze({ id: "bob-viewer", name: "Bob", email: "bob@localhost", orgId: "org-e2e" }),
  Object.freeze({
    id: "employee-org",
    name: "Employee",
    email: "employee@acme.test",
    orgId: "org-e2e",
  }),
  Object.freeze({
    id: "blocked-org",
    name: "Blocked Employee",
    email: "blocked@acme.test",
    orgId: "org-e2e",
  }),
  Object.freeze({
    id: "outsider-user",
    name: "Outsider",
    email: "outsider@personal.test",
    orgId: "org-outsider",
  }),
]);
export const AUTH_SCOPES = Object.freeze(["directory:read", "org:read"]);
/** What a token exchange may issue, and the client id that may ask. */
export const EXCHANGE_SCOPES = Object.freeze(["org:read", "directory:read"]);
export const APP_CLIENT_ID = "app.susu.dev";
export const APP_CLIENT_SECRET = "local-authsu-app-client-secret-for-tests";
const EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const EXCHANGE_SECONDS = 300;
const APP_DEFAULT_SCOPES = ["pages:read", "pages:write"];

/** Mirrors authsu's scope parser: single-space separated, none repeated, each
 * an OpenID Connect word or one the resource defines. Absent is the defaults. */
function parseScope(raw, own) {
  if (raw === null) return { names: ["openid", ...own.defaults] };
  const names = raw.split(" ");
  if (
    !raw ||
    names.length > 16 ||
    new Set(names).size !== names.length ||
    names.some((name) => !OIDC_SCOPES.includes(name) && !own.scopes.includes(name))
  )
    return null;
  // authsu keeps openid, drops offline_access, and needs something besides openid.
  const kept = names.filter((name) => name !== "offline_access");
  if (kept.every((name) => name === "openid")) return null;
  return { names: kept };
}

const normalizeRoles = (roles) =>
  Array.isArray(roles)
    ? [
        ...new Set(
          roles
            .filter((role) => typeof role === "string")
            .map((role) => role.trim())
            .filter(Boolean),
        ),
      ].sort()
    : [];

const send = (res, status, value, headers = {}) =>
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify(value));

export async function startLocalAuthsu({
  port = 0,
  now = () => Date.now(),
  accessSeconds = 900,
  appClientSecret = null,
  appOrigin: initialAppOrigin = "",
  directoryMembers = null,
  devUsers = false,
} = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fake-1", use: "sig", alg: "RS256" };
  const sign = (claims) => {
    const input = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "fake-1" }))}.${b64(JSON.stringify(claims))}`;
    const signature = createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url");
    return `${input}.${signature}`;
  };
  const codes = new Map();
  // Access tokens for the app resource, by token: what a subject_token may be.
  const appAccessTokens = new Map();
  const revokedTokens = new Set();
  // Exchanged tokens for authsu's own API, by token: all the directory takes.
  const accessTokens = new Map();
  const refreshTokens = new Map();
  const newestExchanged = new Map();
  let consentOrder = 0;
  const exchanges = [];
  const authorizations = [];
  const introspections = [];
  const minted = new Map();
  let appOrigin = initialAppOrigin;
  let account = null;
  let origin = "";
  let rewriteClaims = null;
  let override = null;
  let introspectOverride = null;
  const revoked = new Set();
  const rolesOverrides = new Map();
  const rolesFor = (who) =>
    rolesOverrides.has(who.id) ? rolesOverrides.get(who.id) : normalizeRoles(who.roles);

  const grantKey = (grant) => JSON.stringify([grant.account.id, grant.clientId, grant.resource]);
  // The resources this issuer knows, by exact identifier. The app's is whatever
  // Pages' client id is the origin of; it is learned from the client document.
  const resourcesFor = (clientId) => {
    const app = new URL(clientId).origin;
    appOrigin = app;
    return new Map([
      [app, { scopes: APP_SCOPES, defaults: APP_DEFAULT_SCOPES }],
      [`${app}/mcp`, { scopes: APP_SCOPES, defaults: APP_DEFAULT_SCOPES }],
      [origin, { scopes: AUTH_SCOPES, defaults: [] }],
    ]);
  };
  const appAccess = (token) => {
    const grant = appAccessTokens.get(token);
    if (!grant) return null;
    const issuedAt = Math.floor(grant.issuedAt / 1000);
    return {
      account: grant.account,
      resource: grant.resource,
      scope: grant.scope.join(" "),
      clientId: grant.clientId,
      agentId: grant.agentId,
      issuedAt,
      expiresAt: issuedAt + accessSeconds,
      revoked:
        revokedTokens.has(token) || grant.consentOrder !== newestExchanged.get(grantKey(grant)),
    };
  };

  const issue = (grant, { withIdToken, includeNonce = withIdToken }) => {
    const at = Math.floor(now() / 1000);
    const refresh = `susu_rt_${randomBytes(32).toString("base64url")}`;
    refreshTokens.set(refresh, grant);
    const claims = {
      iss: origin,
      sub: grant.account.id,
      aud: grant.clientId,
      iat: at,
      exp: at + 300,
      auth_time: at,
      ...(grant.account.orgId ? { oid: grant.account.orgId } : {}),
      roles: rolesFor(grant.account),
      ...(includeNonce && grant.nonce ? { nonce: grant.nonce } : {}),
      ...(grant.account.name ? { name: grant.account.name } : {}),
      ...(grant.account.email ? { email: grant.account.email, email_verified: false } : {}),
    };
    const rewritten = rewriteClaims ? rewriteClaims(claims) : claims;
    rewriteClaims = null;
    const access = `susu_at_${randomBytes(32).toString("base64url")}`;
    // The app resource's token opens nothing here but a token exchange.
    if (grant.resource !== origin) appAccessTokens.set(access, { ...grant, issuedAt: now() });
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: accessSeconds,
      refresh_token: refresh,
      scope: grant.scope.join(" "),
      ...(withIdToken ? { id_token: sign(rewritten) } : {}),
    };
  };

  /** HTTP Basic, form-decoded, as RFC 6749 section 2.3.1 and authsu read it. */
  const basicCredentials = (header) => {
    const match = /^Basic (.+)$/i.exec(header ?? "");
    if (!match) return null;
    // Strict standard base64, as Go's base64.StdEncoding reads it.
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(match[1]))
      return null;
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return null;
    const unform = (part) => {
      try {
        return decodeURIComponent(part.replace(/\+/g, " "));
      } catch {
        return part;
      }
    };
    return { id: unform(decoded.slice(0, colon)), secret: unform(decoded.slice(colon + 1)) };
  };

  const oauthError = (res, status, error, headers) =>
    send(res, status, { error }, { "cache-control": "no-store", ...headers });

  /** RFC 8693 at the token endpoint, for the app client alone. */
  const exchange = (req, res, form) => {
    // Without a usable secret the service is broken, not the client: 503.
    if (!appClientSecret || !/^[\x21-\x7e]{32,256}$/.test(appClientSecret))
      return oauthError(res, 503, "temporarily_unavailable");
    const credentials = basicCredentials(req.headers.authorization);
    if (
      !credentials ||
      credentials.id !== APP_CLIENT_ID ||
      credentials.secret !== appClientSecret ||
      (form.has("client_id") && form.get("client_id") !== APP_CLIENT_ID)
    )
      return oauthError(res, 401, "invalid_client", { "www-authenticate": 'Basic realm="authsu"' });
    // authsu's order: the assertion, the subject token's type and presence, the
    // audience, the scope, the requested type, and only then the subject itself.
    if (form.has("client_assertion") || form.has("client_assertion_type"))
      return oauthError(res, 400, "invalid_request");
    if (form.get("subject_token_type") !== ACCESS_TOKEN_TYPE || !form.has("subject_token"))
      return oauthError(res, 400, "invalid_request");
    const audience = form.get("audience") ?? form.get("resource");
    if (
      audience !== origin ||
      (form.has("audience") &&
        form.has("resource") &&
        form.get("audience") !== form.get("resource"))
    )
      return oauthError(res, 400, "invalid_target");
    const raw = form.get("scope");
    const asked = raw === null ? EXCHANGE_SCOPES.slice() : raw.split(" ");
    if (
      !asked.length ||
      new Set(asked).size !== asked.length ||
      asked.some((name) => !EXCHANGE_SCOPES.includes(name))
    )
      return oauthError(res, 400, "invalid_scope");
    if (form.has("requested_token_type") && form.get("requested_token_type") !== ACCESS_TOKEN_TYPE)
      return oauthError(res, 400, "invalid_request");
    // The subject must be a live access token of the user's grant for the app.
    const grant = appAccessTokens.get(form.get("subject_token"));
    if (
      !grant ||
      revoked.has(grant.account.id) ||
      grant.consentOrder !== newestExchanged.get(grantKey(grant))
    )
      return oauthError(res, 400, "invalid_grant");
    const access = `susu_at_${randomBytes(32).toString("base64url")}`;
    accessTokens.set(access, {
      grant,
      scope: asked,
      expiresAt: now() + EXCHANGE_SECONDS * 1000,
    });
    return send(
      res,
      200,
      {
        access_token: access,
        issued_token_type: ACCESS_TOKEN_TYPE,
        token_type: "Bearer",
        expires_in: EXCHANGE_SECONDS,
        scope: asked.join(" "),
      },
      { "cache-control": "no-store" },
    );
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration")
      return send(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        claims_supported: [
          "sub",
          "iss",
          "aud",
          "exp",
          "iat",
          "nonce",
          "name",
          "email",
          "email_verified",
          "oid",
          "roles",
        ],
        scopes_supported: [...OIDC_SCOPES, ...APP_SCOPES, ...(directoryMembers ? AUTH_SCOPES : [])],
        jwks_uri: `${origin}/.well-known/jwks.json`,
        response_types_supported: ["code"],
        grant_types_supported: [
          "authorization_code",
          "refresh_token",
          ...(appClientSecret ? [EXCHANGE_GRANT] : []),
        ],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          "none",
          ...(appClientSecret ? ["client_secret_basic"] : []),
        ],
        id_token_signing_alg_values_supported: ["RS256"],
        subject_types_supported: ["public"],
      });
    if (req.method === "GET" && url.pathname === "/.well-known/jwks.json")
      return send(res, 200, { keys: [jwk] });
    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
      const p = url.searchParams;
      authorizations.push(Object.fromEntries(p));
      const hint = p.get("login_hint");
      const activeAccount = devUsers
        ? (hint && LOCAL_AUTHSU_USERS.find((u) => u.email === hint || u.id === hint)) ||
          account ||
          LOCAL_AUTHSU_USERS[0]
        : account;
      if (!activeAccount) return send(res, 401, { error: "login_required" });
      // authsu reads the client's document and holds the request to what it
      // lists. The fake does the same, so a callback Pages never published is
      // refused here and not only in a test's assertion.
      const clientId = p.get("client_id");
      const isLocalE2eClient = devUsers && clientId === "pages-local-e2e" && appOrigin;
      let document;
      if (isLocalE2eClient) {
        document = {
          client_id: clientId,
          redirect_uris: [`${appOrigin}/oauth/test/callback`],
        };
      } else {
        try {
          document = await (await fetch(clientId)).json();
        } catch {
          return send(res, 400, { error: "invalid_client" });
        }
      }
      if (
        document.client_id !== clientId ||
        !document.redirect_uris?.includes(p.get("redirect_uri")) ||
        p.get("response_type") !== "code" ||
        p.get("code_challenge_method") !== "S256" ||
        !p.get("code_challenge") ||
        !p.get("state")
      )
        return send(res, 400, { error: "invalid_request" });
      // Once the redirect address is vouched for, a refusal goes back to it.
      const refuse = (error) => {
        const back = new URL(p.get("redirect_uri"));
        back.searchParams.set("error", error);
        if (p.get("state")) back.searchParams.set("state", p.get("state"));
        back.searchParams.set("iss", origin);
        return res.writeHead(302, { location: back.href }).end();
      };
      // RFC 8707: required, never guessed, compared whole.
      const target = resourcesFor(
        isLocalE2eClient ? `${appOrigin}/oauth/client.json` : clientId,
      ).get(p.get("resource") ?? "");
      if (!target) return refuse("invalid_target");
      const parsed = parseScope(p.get("scope"), target);
      if (!parsed) return refuse("invalid_scope");
      const code = `susu_code_${randomBytes(24).toString("base64url")}`;
      codes.set(code, {
        account: activeAccount,
        clientId,
        resource: p.get("resource"),
        ...(devUsers && p.get("resource") === `${appOrigin}/mcp`
          ? { agentId: `local-${activeAccount.id}` }
          : {}),
        scope: parsed.names,
        consentOrder: ++consentOrder,
        redirectUri: p.get("redirect_uri"),
        challenge: p.get("code_challenge"),
        nonce: p.get("nonce"),
        issuedAt: now(),
      });
      const back = new URL(p.get("redirect_uri"));
      back.searchParams.set("code", code);
      back.searchParams.set("state", p.get("state"));
      back.searchParams.set("iss", origin);
      return res.writeHead(302, { location: back.href }).end();
    }
    if (directoryMembers && req.method === "POST" && url.pathname.endsWith("/directory")) {
      const exchanged = accessTokens.get(req.headers.authorization?.split(" ")[1]);
      const grant = exchanged?.grant;
      if (
        !exchanged ||
        exchanged.expiresAt <= now() ||
        !exchanged.scope.includes("directory:read") ||
        revoked.has(grant.account.id)
      )
        return send(res, 401, {});
      if (url.pathname !== `/api/org/${grant.account.orgId}/directory`) return send(res, 403, {});
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const selector = JSON.parse(Buffer.concat(chunks).toString());
      const members = directoryMembers.filter(
        (m) =>
          m.orgId === grant.account.orgId &&
          !revoked.has(m.id) &&
          (selector.memberId ? m.id === selector.memberId : m.name.includes(selector.query)),
      );
      return send(res, 200, { members: members.map(({ id, name }) => ({ id, name })) });
    }
    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      exchanges.push({
        ...Object.fromEntries(form),
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
      });
      if (override) {
        const fn = override;
        override = null;
        return fn(req, res);
      }
      if (form.get("grant_type") === EXCHANGE_GRANT) return exchange(req, res, form);
      if (form.get("grant_type") === "authorization_code") {
        const grant = codes.get(form.get("code"));
        codes.delete(form.get("code"));
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (
          !grant ||
          now() - grant.issuedAt > 60_000 ||
          grant.clientId !== form.get("client_id") ||
          grant.redirectUri !== form.get("redirect_uri") ||
          grant.challenge !== challenge
        )
          return send(res, 400, { error: "invalid_grant" });
        // The resource is optional here, and when sent it must be the grant's.
        if (form.has("resource") && form.get("resource") !== grant.resource)
          return send(res, 400, { error: "invalid_target" });
        // Match authsu consent order, not the order callbacks reach Pages.
        const key = grantKey(grant);
        if (grant.consentOrder < (newestExchanged.get(key) ?? 0))
          return send(res, 400, { error: "invalid_grant" });
        newestExchanged.set(key, grant.consentOrder);
        return send(res, 200, issue(grant, { withIdToken: true }));
      }
      if (form.get("grant_type") === "refresh_token") {
        const token = form.get("refresh_token");
        const grant = refreshTokens.get(token);
        // The resource is optional, and a wrong one is refused with nothing
        // spent, so the token stays good.
        if (grant && form.has("resource") && form.get("resource") !== grant.resource)
          return send(res, 400, { error: "invalid_target" });
        // Once only, and no history: a token already spent is unknown.
        refreshTokens.delete(token);
        if (
          !grant ||
          revoked.has(grant.account.id) ||
          grant.consentOrder !== newestExchanged.get(grantKey(grant))
        )
          return send(res, 400, { error: "invalid_grant" });
        return send(res, 200, issue(grant, { withIdToken: true, includeNonce: false }));
      }
      return send(res, 400, { error: "unsupported_grant_type" });
    }
    // RFC 7009 token revocation endpoint.
    if (req.method === "POST" && url.pathname === "/oauth/revoke") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const token = form.get("token");
      if (!token) return oauthError(res, 400, "invalid_request");
      revokedTokens.add(token);
      const live = minted.get(token);
      if (live) live.revoked = true;
      refreshTokens.delete(token);
      return send(res, 200, {}, { "cache-control": "no-store" });
    }
    // RFC 7662 as authsu serves it: the app client authenticates by HTTP Basic,
    // the body is `token` alone, and every token that is not a live access
    // token for the app or MCP resource is one `{"active":false}`.
    if (req.method === "POST" && url.pathname === "/oauth/introspect") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      introspections.push({
        ...Object.fromEntries(form),
        headers: { ...req.headers },
      });
      if (!appClientSecret || !/^[\x21-\x7e]{32,256}$/.test(appClientSecret))
        return oauthError(res, 503, "temporarily_unavailable");
      const credentials = basicCredentials(req.headers.authorization);
      if (
        !credentials ||
        credentials.id !== APP_CLIENT_ID ||
        credentials.secret !== appClientSecret ||
        (form.has("client_id") && form.get("client_id") !== credentials.id)
      )
        return oauthError(res, 401, "invalid_client", {
          "www-authenticate": 'Basic realm="authsu"',
        });
      if (!form.get("token")) return oauthError(res, 400, "invalid_request");
      if (introspectOverride) {
        const fn = introspectOverride;
        introspectOverride = null;
        return fn(req, res);
      }
      const token = form.get("token");
      const live = minted.get(token) ?? appAccess(token);
      if (
        !live ||
        (live.resource !== appOrigin && live.resource !== `${appOrigin}/mcp`) ||
        live.revoked ||
        revoked.has(live.account.id) ||
        live.expiresAt <= Math.floor(now() / 1000)
      )
        return send(res, 200, { active: false });
      return send(res, 200, {
        active: true,
        scope: live.scope,
        client_id: live.clientId,
        token_type: "Bearer",
        exp: live.expiresAt,
        iat: live.issuedAt,
        sub: live.account.id,
        ...(live.agentId ? { act: { sub: live.agentId } } : {}),
        aud: live.resource,
        iss: origin,
        ...(live.account.orgId ? { oid: live.account.orgId } : {}),
        roles: rolesFor(live.account),
      });
    }
    return send(res, 404, { error: "not_found" });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    /** Who the browser is at authsu, or nobody. */
    signIn(next) {
      account = next;
    },
    /** Ends every grant of an account, as revoking the Pages agent does. */
    revoke(id) {
      revoked.add(id);
    },
    /** Updates an account's roles dynamically across ID tokens and introspection. */
    setRoles(id, roles) {
      rolesOverrides.set(id, normalizeRoles(roles));
    },
    /** Rewrites the claims of the next ID token. */
    claims(fn) {
      rewriteClaims = fn;
    },
    /** Replaces the next token answer with `fn(req, res)`. */
    respond(fn) {
      override = fn;
    },
    /** Issues an access token for the app or MCP resource, as authsu's token
     * endpoint would after a client's own authorization. */
    appToken(
      who,
      {
        resource = appOrigin,
        scope = "pages:read pages:write",
        clientId = "https://client.example/oauth/client.json",
        agentId,
        seconds = accessSeconds,
      } = {},
    ) {
      const issuedAt = Math.floor(now() / 1000);
      const token = `susu_at_${randomBytes(32).toString("base64url")}`;
      const live = {
        account: who,
        resource,
        scope,
        clientId,
        agentId,
        issuedAt,
        expiresAt: issuedAt + seconds,
        revoked: false,
      };
      minted.set(token, live);
      return {
        token,
        revoke() {
          live.revoked = true;
        },
      };
    },
    /** Replaces the next introspection answer with `fn(req, res)`. */
    respondIntrospection(fn) {
      introspectOverride = fn;
    },
    introspections: () => introspections.slice(),
    exchanges: () => exchanges.slice(),
    authorizations: () => authorizations.slice(),
    jwk,
    sign,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * In-process authsu resource-server fixture (no listening socket) for unit
 * tests that mock `globalThis.fetch` with `auth.fetch`. Follows authsu's
 * RFC 7662 introspection contract (`POST <issuer>/oauth/introspect`, HTTP Basic
 * as `app.susu.dev`, opaque `susu_at_...` tokens, `pages:*` scopes).
 * Tokens identify an agent by default; pass `agentId: null` to omit the actor.
 */
export function createAuthsuFixture({
  appOrigin = "https://pages.invalid",
  issuer = "https://authsu-fixture.invalid",
  appClientSecret = APP_CLIENT_SECRET,
  namespace = "user:anaconda-fixture",
  subject = "fixture-user",
  now = Date.now,
  accessSeconds = 900,
  db = new SqliteD1(":memory:"),
} = {}) {
  const expectedBasic = `Basic ${Buffer.from(`${APP_CLIENT_ID}:${appClientSecret}`).toString("base64")}`;
  const introspectUrl = `${issuer}/oauth/introspect`;
  const tokens = new Map();
  const baseNow = Math.floor(now() / 1000);
  const agentId = "fixture-agent";
  return {
    subject,
    agentId,
    namespace,
    origin: issuer,
    appOrigin,
    now: baseNow,
    env: {
      PAGES_AUTHSU_URL: issuer,
      PAGES_AUTHSU_CLIENT_SECRET: appClientSecret,
      PAGES_AUTHSU_PRINCIPAL_NAMESPACE: namespace,
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: appOrigin,
      ...(db ? { DB: db } : {}),
    },
    token({
      scopes = ["pages:read", "pages:write"],
      userId = subject,
      status = 200,
      agentId: tokenAgentId = agentId,
      orgId,
      roles,
      seconds,
      resource = appOrigin,
      clientId = "https://client.example/oauth/client.json",
    } = {}) {
      const value = `susu_at_${randomBytes(32).toString("base64url")}`;
      const issuedAt = Math.floor(now() / 1000);
      tokens.set(value, {
        status,
        seconds: seconds ?? accessSeconds,
        fixedExp: seconds !== undefined ? issuedAt + seconds : null,
        body:
          status === 401
            ? { active: false }
            : {
                active: true,
                scope: Array.isArray(scopes) ? scopes.join(" ") : scopes,
                client_id: clientId,
                token_type: "Bearer",
                iat: issuedAt,
                exp: issuedAt + (seconds ?? accessSeconds),
                sub: userId,
                ...(tokenAgentId ? { act: { sub: tokenAgentId } } : {}),
                aud: resource,
                iss: issuer,
                ...(orgId ? { oid: orgId } : {}),
                roles: normalizeRoles(roles),
              },
      });
      return value;
    },
    async fetch(url, options) {
      if (String(url) !== introspectUrl)
        throw new Error(`Unexpected network access in fixture: ${url}`);
      const headers = new Headers(options?.headers);
      if (headers.get("authorization") !== expectedBasic)
        return Response.json({ error: "invalid_client" }, { status: 401 });
      const rawBody =
        typeof options?.body === "string"
          ? options.body
          : options?.body instanceof URLSearchParams
            ? options.body.toString()
            : await new Response(options?.body).text();
      const form = new URLSearchParams(rawBody);
      const token = form.get("token") ?? "";
      const entry = tokens.get(token);
      if (!entry) return Response.json({ active: false });
      if (entry.status === 401) return Response.json(entry.body);
      const at = Math.floor(now() / 1000);
      const body =
        entry.fixedExp === null ? { ...entry.body, iat: at, exp: at + entry.seconds } : entry.body;
      return Response.json(body, { status: entry.status });
    },
  };
}

/** Generate pre-seeded authsu `susu_at_...` tokens and their RFC 7662
 * introspection entries for the local E2E sharing suites. */
export function generateFixtureAuthsuTokens({ appOrigin, issuer }) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const exp = issuedAt + 3600;
  const specs = [
    ["owner", "dev-owner", ["pages:read", "pages:write", "pages:share", "pages:policy"], "org-e2e"],
    ["editor", "alice-editor", ["pages:read", "pages:write"], "org-e2e"],
    ["reader", "alice-editor", ["pages:read"], "org-e2e"],
    ["viewer", "bob-viewer", ["pages:read", "pages:write"], "org-e2e"],
    ["employee", "employee-org", ["pages:read", "pages:write"], "org-e2e"],
    ["blockedEmployee", "blocked-org", ["pages:read", "pages:write"], "org-e2e"],
    ["consumer", "outsider-user", ["pages:read", "pages:write"], "org-outsider"],
    ["unscoped", "dev-owner", [], "org-e2e"],
  ];
  const keys = {};
  const responses = {};
  for (const [name, sub, scopes, orgId] of specs) {
    const token = `susu_at_${randomBytes(32).toString("base64url")}`;
    keys[name] = token;
    responses[token] = {
      status: 200,
      body: {
        active: true,
        scope: scopes.join(" "),
        client_id: "https://client.example/oauth/client.json",
        token_type: "Bearer",
        iat: issuedAt,
        exp,
        sub,
        act: { sub: `agent-${sub}` },
        aud: appOrigin,
        iss: issuer,
        ...(orgId ? { oid: orgId } : {}),
      },
    };
  }
  return { keys, responses };
}
