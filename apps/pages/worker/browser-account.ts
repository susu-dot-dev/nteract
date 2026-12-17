import { readServerAccountEmail } from "@nteract/session";
import { type AccountLink, accountLinks } from "../shared/account-links.ts";
import { identityProvider } from "../identity-provider.ts";
import { authsuIssuer } from "./authsu-config.ts";
import { recordOidcEvent } from "./auth-events.ts";
import { rememberedServerAppSession } from "./session-memo.ts";
import { resolveProfiles, subjectKey, type ProfileSubject } from "./profiles.ts";
import type { WaitUntilContext } from "./request-hold.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type PagesOrganizationLease = import("../types/pages.d.ts").PagesOrganizationLease;
export type AppSessionEnvironment = import("@nteract/session").AppSessionEnvironment;
export type BrowserAccountIdentity = Omit<PagesIdentity, "organizations"> & {
  avatarUrl?: string;
  organizations?: readonly (PagesOrganizationLease & { name?: string })[];
};
export type BrowserAccountMenuResult = {
  accountMenu?: {
    links?: AccountLink[];
    organizations?: string[];
    email?: string;
    picture?: string;
  };
};

// Every Pages sign-in and renewal uses the same private profile policy,
// including the browser session renewed while connecting an OAuth client.

export function browserSessionOptions(env: PagesEnv): {
  onAuthEvent: typeof recordOidcEvent;
  retainAccountEmail: boolean;
  pictureOrigin: string | null;
  allowHttpsPicture: boolean;
} {
  return {
    onAuthEvent: recordOidcEvent,
    retainAccountEmail: true,
    pictureOrigin: authsuIssuer(env) as string | null,
    allowHttpsPicture: identityProvider(env).id === "kilo",
  };
}

/**
 * HTTPS pictures already load under the viewer policy. Local development
 * additionally admits the configured loopback issuer for images.
 */
export function localPictureOrigin(env: PagesEnv): string | null {
  return env.NOTEBOOK_CLOUD_LOCAL_OIDC === "true" &&
    typeof env.PAGES_AUTHSU_URL === "string" &&
    env.PAGES_AUTHSU_URL.startsWith("http://")
    ? (authsuIssuer(env) as string | null)
    : null;
}

// Wrangler supplies a JSON binding, local .dev.vars supplies text.
function configuredLinks(value: unknown): AccountLink[] {
  try {
    return accountLinks(typeof value === "string" ? JSON.parse(value) : value);
  } catch {
    return [];
  }
}

/**
 * Private shell metadata for /api/auth/session, separate from the identity peers see.
 */
export async function browserAccountMenu(
  request: Request,
  env: PagesEnv,
  identity: BrowserAccountIdentity,
  ctx?: WaitUntilContext | null,
): Promise<BrowserAccountMenuResult> {
  if (identity.credentialKind !== "oidc") return {};
  // The identity provider's current picture and organization names, when the
  // deployment has a profile source, replace the session's snapshot. Without
  // one the map is empty and the snapshot shows.
  const orgs = identity.organizations ?? [];
  const principal = typeof identity.principal === "string" ? identity.principal : "";
  const subjects: ProfileSubject[] = principal
    ? [
        { kind: "person", principal },
        ...orgs.map(
          (org): ProfileSubject => ({ kind: "organization", id: org.id, via: principal }),
        ),
      ]
    : [];
  const live = await resolveProfiles(env, subjects, { ctx });
  // The exchange uses the id as a placeholder for an unnamed organization.
  const names = orgs
    .map((org) => {
      const current = live.get(subjectKey({ kind: "organization", id: org.id, via: "" }))?.name;
      return typeof current === "string" && current.trim() && !current.includes("@")
        ? { ...org, name: current.trim() }
        : org;
    })
    .filter(
      (org): org is PagesOrganizationLease & { name: string } =>
        typeof org.name === "string" && org.name !== org.id && !org.name.includes("@"),
    )
    .map(({ name }) => name);
  const menu: NonNullable<BrowserAccountMenuResult["accountMenu"]> = {};
  const links = configuredLinks(env.PAGES_ACCOUNT_LINKS);
  if (links.length) menu.links = links;
  const self = live.get(subjectKey({ kind: "person", principal }));
  if (self?.picture) menu.picture = self.picture;
  else if (identity.avatarUrl) menu.picture = identity.avatarUrl;
  if (names.length) menu.organizations = names;
  else {
    const session = await rememberedServerAppSession(env, request);
    if (!session || session.principal !== identity.principal) return {};
    const email = await readServerAccountEmail(env as unknown as AppSessionEnvironment, session);
    if (email) menu.email = email;
  }
  return Object.keys(menu).length ? { accountMenu: menu } : {};
}
