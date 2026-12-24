import {
  httpsProfilePicture,
  readServerAccountEmail,
  serverOidcSessionStatus,
} from "@nteract/session";
import { type AccountLink, accountLinks } from "../shared/account-links.ts";
import {
  IDENTITY_PROVIDER,
  identityProvider,
  type IdentityProviderId,
} from "../identity-provider.ts";
import { authsuIssuer } from "./authsu-config.ts";
import { recordOidcEvent } from "./auth-events.ts";
import {
  insertProfilesIfAbsent,
  getOrganizationProfiles,
  type OrganizationProfileKey,
  type ProfileValues,
  type ProfilePatch,
  type UserProfileKey,
} from "./principal-profiles-store.ts";
import { holdUntilSettled, type WaitUntilContext } from "./request-hold.ts";
import { rememberedServerAppSession } from "./session-memo.ts";
import { pagesDb, withProfileRead } from "./profile-display.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type PagesOrganizationLease = import("../types/pages.d.ts").PagesOrganizationLease;
export type AppSessionEnvironment = import("@nteract/session").AppSessionEnvironment;
type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
type AuthenticatedConnection = import("@nteract/identity").AuthenticatedConnection;
type ServerOidcEnvironment = import("@nteract/session").ServerOidcEnvironment;
type ServerSessionProvider = import("@nteract/session").ServerSessionProvider;
export type ObservedUserProfile = {
  principal: string;
  displayName?: string | null;
  pictureUrl?: unknown;
};
export type ObservedOrganizationProfile = {
  provider: IdentityProviderId;
  organizationId: string;
  displayName?: string | null;
  pictureUrl?: unknown;
};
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

function nonEmptyName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * One-shot initialization of the signed-in user and any observed organizations
 * from a verified browser sign-in or session renewal. Drops entries with no
 * usable display data, writes in one D1 batch, and propagates storage failures
 * so sign-in does not issue a session without its persisted profile.
 */
export async function initializeSignInProfiles(
  env: PagesEnv,
  observation: {
    user?: ObservedUserProfile;
    organizations?: readonly ObservedOrganizationProfile[];
  },
  ctx?: WaitUntilContext | null,
): Promise<number> {
  const db = env?.DB as PagesD1Database | undefined;
  if (!db) return 0;

  let user: (UserProfileKey & ProfilePatch) | undefined;
  if (observation.user?.principal) {
    const displayName = nonEmptyName(observation.user.displayName);
    const pictureUrl = httpsProfilePicture(observation.user.pictureUrl);
    if (displayName || pictureUrl) {
      user = {
        principal: observation.user.principal,
        ...(displayName && { displayName }),
        ...(pictureUrl && { pictureUrl }),
      };
    }
  }

  const organizations: Array<OrganizationProfileKey & ProfilePatch> = [];
  for (const entry of observation.organizations ?? []) {
    if (!entry.provider || !entry.organizationId) continue;
    const displayName = nonEmptyName(entry.displayName);
    const pictureUrl = httpsProfilePicture(entry.pictureUrl);
    if (!displayName && !pictureUrl) continue;
    organizations.push({
      provider: entry.provider,
      organizationId: entry.organizationId,
      ...(displayName && { displayName }),
      ...(pictureUrl && { pictureUrl }),
    });
  }

  if (!user && organizations.length === 0) return 0;
  return await insertProfilesIfAbsent(db, { ...(user && { users: [user] }), organizations }, ctx);
}

/** Initialize a generic OIDC browser user's profile; propagates storage failures. */
export async function initializeOidcUserProfile(
  env: PagesEnv,
  identity: AuthenticatedConnection,
  ctx?: WaitUntilContext | null,
): Promise<boolean> {
  if (!env?.DB) return false;
  if (!identityProvider(env).serverOidcSignIn) return false;
  const inserted = await initializeSignInProfiles(
    env,
    {
      user: {
        principal: identity.principal,
        displayName: identity.metadata.displayName,
        pictureUrl: identity.metadata.avatarUrl,
      },
    },
    ctx,
  );
  return inserted > 0;
}

/** Callback for the shared OIDC session flow; custom providers own their profile writes. */
export function oidcUserProfileInitializer(
  env: PagesEnv,
  provider?: ServerSessionProvider,
  ctx?: WaitUntilContext | null,
): (identity: AuthenticatedConnection) => Promise<void> {
  if (provider) return async () => {};
  return async (identity) => {
    await initializeOidcUserProfile(env, identity, ctx);
  };
}

/**
 * Renews and returns browser session status using the shared profile policy,
 * OIDC profile initializer, and waitUntil hold so gateway and OAuth consent
 * cannot drift.
 */
export function browserSessionStatus(
  request: Request,
  env: PagesEnv,
  provider: ServerSessionProvider | undefined,
  ctx?: WaitUntilContext | null,
): Promise<Response> {
  return serverOidcSessionStatus(
    request,
    env as unknown as ServerOidcEnvironment,
    oidcUserProfileInitializer(env, provider, ctx),
    {
      ...browserSessionOptions(env),
      provider,
      hold: (work) => holdUntilSettled(ctx, work),
    },
  );
}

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
    allowHttpsPicture: identityProvider(env).id === IDENTITY_PROVIDER.KILO,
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
  profile: ProfileValues | null,
): Promise<BrowserAccountMenuResult> {
  if (identity.credentialKind !== "oidc") return {};
  const db = pagesDb(env);
  const organizations = db
    ? await withProfileRead(
        getOrganizationProfiles(
          db,
          identityProvider(env).id,
          (identity.organizations ?? []).map((org) => org.id),
        ),
      ).catch(() => [])
    : [];
  const byId = new Map(organizations.map((org) => [org.organizationId, org.displayName?.trim()]));
  const names = (identity.organizations ?? []).flatMap((org) => {
    const name = byId.get(org.id);
    return name ? [name] : [];
  });
  const menu: NonNullable<BrowserAccountMenuResult["accountMenu"]> = {};
  const links = configuredLinks(env.PAGES_ACCOUNT_LINKS);
  if (links.length) menu.links = links;
  if (profile?.pictureUrl) menu.picture = profile.pictureUrl;
  if (names.length) menu.organizations = names;
  else {
    const session = await rememberedServerAppSession(env, request);
    if (!session || session.principal !== identity.principal) return {};
    const email = await readServerAccountEmail(env as unknown as AppSessionEnvironment, session);
    if (email) menu.email = email;
  }
  return Object.keys(menu).length ? { accountMenu: menu } : {};
}
