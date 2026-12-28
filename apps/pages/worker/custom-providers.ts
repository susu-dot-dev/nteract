/** Where this deployment's sign-in provider (authsu) plugs into the gateway. */
import {
  authsuClientDocumentResponse,
  authsuSessionProvider,
  handleAuthsuSignIn,
} from "./authsu-signin.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type ServerSessionProvider = import("@nteract/session").ServerSessionProvider;

/**
 * The renewal provider for this deployment's browser sessions.
 */
export function browserSessionProvider(
  env: PagesEnv,
  request: Request,
): ServerSessionProvider | undefined {
  return authsuSessionProvider(env, request) as ServerSessionProvider | undefined;
}

/**
 * Answers `/api/auth/login` and the sign-in callback for authsu.
 */
export async function handleProviderSignIn(
  request: Request,
  env: PagesEnv,
  ctx?: import("./request-hold.ts").WaitUntilContext,
): Promise<Response | null> {
  return await handleAuthsuSignIn(request, env, fetch, ctx);
}

/**
 * Answers GET requests for authsu's client metadata document, or null.
 */
export function handleProviderDocument(request: Request, env: PagesEnv): Response | null {
  return authsuClientDocumentResponse(request, env);
}
