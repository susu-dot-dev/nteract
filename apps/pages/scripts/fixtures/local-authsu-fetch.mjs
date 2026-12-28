// Workerd-safe (pure Web API, zero Node built-in imports) authsu introspection
// fetch wrapper for local E2E fixture Workers.
export const AUTHSU_APP_CLIENT_ID = "app.susu.dev";

export function authsuIntrospectUrl(issuer) {
  return `${String(issuer).replace(/\/$/, "")}/oauth/introspect`;
}

function isLocalOrigin(origin) {
  const url = new URL(origin);
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

/**
 * Intercepts outbound `fetch` inside local E2E fixture Workers:
 * - answers `POST <authsuOrigin>/oauth/introspect` for pre-seeded fixture
 *   tokens (`responses`), forwarding unknown tokens to the loopback authsu
 *   server when `forwardUnknown` is true;
 * - allows requests to `localOrigin` (and `authsuOrigin` when loopback);
 * - rejects any other external network access.
 */
export function fixtureAuthsuFetch(
  localOrigin,
  authsuOrigin,
  appClientSecret,
  responses,
  realFetch,
  { forwardUnknown = false } = {},
) {
  if (!isLocalOrigin(localOrigin))
    throw new Error(`localOrigin must be loopback http: ${localOrigin}`);
  if (!isLocalOrigin(authsuOrigin))
    throw new Error(`authsuOrigin must be loopback http: ${authsuOrigin}`);
  const local = new URL(localOrigin).origin;
  const authsu = new URL(authsuOrigin).origin;
  const introspectUrl = authsuIntrospectUrl(authsu);
  const expectedBasic = `Basic ${btoa(`${AUTHSU_APP_CLIENT_ID}:${appClientSecret}`)}`;

  return async (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    if (url.href === introspectUrl) {
      const headers = new Headers(init?.headers ?? request?.headers);
      if (headers.get("authorization") !== expectedBasic)
        return Response.json({ error: "invalid_client" }, { status: 401 });
      const bodySource = init?.body ?? (request ? await request.clone().text() : "");
      const rawBody =
        typeof bodySource === "string"
          ? bodySource
          : bodySource instanceof URLSearchParams
            ? bodySource.toString()
            : await new Response(bodySource).text();
      const token = new URLSearchParams(rawBody).get("token") ?? "";
      if (Object.hasOwn(responses, token)) {
        const entry = responses[token];
        return Response.json(entry.body, { status: entry.status ?? 200 });
      }
      if (forwardUnknown) return realFetch(input, init);
      return Response.json({ active: false }, { status: 200 });
    }
    if (url.origin === local && url.pathname === "/health") {
      return new Response("ok", { status: 200 });
    }
    if (url.origin === local || url.origin === authsu) return realFetch(input, init);
    throw new Error(`Blocked external network access in fixture: ${url.href}`);
  };
}
