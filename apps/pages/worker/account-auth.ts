/** A person's own browser sign-out across every browser:
 *
 * - `POST /api/auth/logout-all` signs the account out of every browser in this
 *   deployment.
 *
 * Only a browser session cookie may call this. A bearer credential is refused,
 * and writes need this deployment's Origin (requireSameOrigin). */
import { loadServerSession, revokeServerSessionsFor, serverSessionCookie } from "@nteract/session";
import { withAdmissionReason } from "./admission-reasons.ts";
import { logAuthEvent, sessionRowPrincipal } from "./auth-events.ts";
import { HttpError, json, requireSameOrigin } from "./auth.ts";
import { deleteGrant } from "./authsu-grant.ts";
import { forgetPrincipalSessions } from "./session-memo.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;

const LOGOUT_ALL = "/api/auth/logout-all";

const nowSeconds = () => Math.floor(Date.now() / 1000);

const signInAgain = (reason: keyof typeof import("./admission-reasons.ts").ADMISSION_REASONS) =>
  withAdmissionReason(new HttpError(401, "Sign in to Pages", "auth_required"), reason);

async function sessionPrincipal(request: Request, env: PagesEnv): Promise<string> {
  if (request.headers.has("authorization"))
    throw withAdmissionReason(
      new HttpError(403, "Manage sign-ins from Pages in your browser"),
      "credential_scope",
    );
  requireSameOrigin(request, env);
  if (!request.headers.has("cookie")) throw signInAgain("credential_missing");
  const now = nowSeconds();
  const sessionEnv = env as unknown as ServerSessionEnvironment;
  const principal = sessionRowPrincipal(await loadServerSession(sessionEnv, request, now));
  if (!principal) throw signInAgain("credential_expired");
  return principal;
}

function methodNotAllowed(method: string): Response {
  const response = json({ error: `Use ${method}` }, 405);
  response.headers.set("allow", method);
  return response;
}

async function signOutEverywhere(request: Request, env: PagesEnv): Promise<Response> {
  const principal = await sessionPrincipal(request, env);
  const publicOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string"
      ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN.trim()
      : "";
  const origin = publicOrigin || new URL(request.url).origin;
  const sessions = await revokeServerSessionsFor(
    env as unknown as ServerSessionEnvironment,
    principal,
    origin,
  );
  await deleteGrant(env, principal);
  forgetPrincipalSessions(env, principal);
  await logAuthEvent({ action: "sign_out", principal, credential: "oidc", scope: "all" });
  const response = json({ ok: true, sessions });
  response.headers.set("set-cookie", serverSessionCookie("", 0));
  return response;
}

/**
 * The response for `POST /api/auth/logout-all`, or null for any other path.
 */
export async function handleAccountAuth(request: Request, env: PagesEnv): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname === LOGOUT_ALL)
    return request.method === "POST" ? signOutEverywhere(request, env) : methodNotAllowed("POST");
  return null;
}
