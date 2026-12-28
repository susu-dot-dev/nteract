/** OAuth protected-resource metadata, WWW-Authenticate challenges, and HTML
 * page shell for Pages. authsu is the sole authorization server. */
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { BRAND_MARK_HTML, FAVICON_LINK } from "../shared/brand-mark.ts";
import { PRODUCT_NAME, tabTitle } from "../shared/product.ts";
import { STYLESHEET, THEME_SCRIPT } from "../shared/shell-assets.ts";
import { ADVERTISED_SCOPES, authsuResource } from "./authsu-resource.ts";
import { AuthsuConfigError, authsuConfigFailure } from "./authsu-config.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;

/** Every protected-resource metadata path handleOAuth answers. */
export const OAUTH_ROUTES = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escape = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => HTML_ENTITIES[c] ?? c);

function response(
  body: BodyInit | null,
  { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

function json(body: unknown, status: number = 200): Response {
  return response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A Pages-styled HTML document. `body` is trusted markup; escape any input in
 * it.
 */
export function html(title: string, body: string, status: number = 200): Response {
  return response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(tabTitle(title))}</title>${FAVICON_LINK}<script src="${THEME_SCRIPT}"></script><link rel="stylesheet" href="${STYLESHEET}"></head><body><header class="app-header"><a class="brand" href="/">${BRAND_MARK_HTML}${escape(PRODUCT_NAME)}</a></header><main class="agent-setup"><h1>${escape(title)}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "same-origin",
      },
    },
  );
}

function methodResponse(allow: string): Response {
  return response(null, { status: 405, headers: { Allow: allow } });
}

const publicOrigin = (env: PagesEnv) =>
  pagesPublicOrigin(env as unknown as { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string });

/** RFC 9728 protected-resource metadata pointing clients at authsu. */
export function oauthProtectedResourceMetadata(
  env: PagesEnv,
  { mcp = false }: { mcp?: boolean } = {},
) {
  const origin = publicOrigin(env);
  const authsu = authsuResource(env, { url: origin + "/" });
  if (!authsu) throw new AuthsuConfigError("PAGES_AUTHSU_URL is required");
  return {
    resource: mcp ? authsu.mcpResource : authsu.resource,
    authorization_servers: [authsu.issuer],
    scopes_supported: [...ADVERTISED_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Pages",
    resource_documentation: origin + "/connect",
  };
}

/** The document a 401/403 challenge points `resource_metadata` at. */
export function protectedResourceMetadataUrl(
  env: PagesEnv,
  { mcp = false }: { mcp?: boolean } = {},
): string {
  const origin = publicOrigin(env);
  const base = `${origin}/.well-known/oauth-protected-resource`;
  return mcp ? `${base}/mcp` : base;
}

export function mcpAuthChallenge(env: PagesEnv, original: Response): Response {
  if (original.status !== 401) return original;
  const headers = new Headers(original.headers);
  headers.set(
    "WWW-Authenticate",
    `Bearer resource_metadata="${protectedResourceMetadataUrl(env, { mcp: true })}"`,
  );
  headers.set("Cache-Control", "no-store");
  return new Response(original.body, {
    status: original.status,
    statusText: original.statusText,
    headers,
  });
}

/** The RFC 6750 `WWW-Authenticate` value for a refused bearer token. */
export function authsuBearerChallenge(
  env: PagesEnv,
  status: number,
  scopes: readonly string[] = [],
  { mcp = false }: { mcp?: boolean } = {},
): string {
  const metadata = `resource_metadata="${protectedResourceMetadataUrl(env, { mcp })}"`;
  if (status === 401) return `Bearer ${metadata}, error="invalid_token"`;
  return `Bearer ${metadata}, error="insufficient_scope", scope="${scopes.join(" ")}"`;
}

/** `original` with the authsu challenge for its status (401 or 403 `oauth_insufficient_scope`). */
export async function withAuthsuChallenge(
  env: PagesEnv,
  original: Response,
  { scopes, mcp = false }: { scopes?: readonly string[]; mcp?: boolean } = {},
): Promise<Response> {
  const insufficient =
    original.status === 403 &&
    (
      (await original
        .clone()
        .json()
        .catch(() => null)) as { code?: unknown } | null
    )?.code === "oauth_insufficient_scope";
  if (original.status !== 401 && !insufficient) return original;
  const headers = new Headers(original.headers);
  headers.set("WWW-Authenticate", authsuBearerChallenge(env, original.status, scopes, { mcp }));
  headers.set("Cache-Control", "no-store");
  return new Response(original.body, {
    status: original.status,
    statusText: original.statusText,
    headers,
  });
}

/** Answers RFC 9728 protected-resource metadata; returns 404 for other `/oauth/*` paths. */
export async function handleOAuth(request: Request, env: PagesEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (!OAUTH_ROUTES.has(url.pathname)) {
    return url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/oauth-")
      ? json({ error: "not_found" }, 404)
      : null;
  }
  if (!["GET", "HEAD"].includes(request.method)) return methodResponse("GET, HEAD");
  const misconfigured = authsuConfigFailure(env, request);
  if (misconfigured) return misconfigured;
  const result = json(
    oauthProtectedResourceMetadata(env, {
      mcp: url.pathname === "/.well-known/oauth-protected-resource/mcp",
    }),
  );
  result.headers.set("Access-Control-Allow-Origin", "*");
  return request.method === "HEAD" ? new Response(null, result) : result;
}
