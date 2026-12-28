import {
  httpsProfilePicture,
  issuerProfilePicture,
  readServerAccountEmail,
  serverOidcSessionStatus,
} from "@nteract/session";
import { type AccountLink, accountLinks } from "../shared/account-links.ts";
import {
  IDENTITY_PROVIDER,
  identityProvider,
  type IdentityProviderId,
} from "../identity-provider.ts";
import type { ProfileValues } from "../model/profile-subject.ts";
import { authsuIssuer } from "./authsu-config.ts";
import { logFailure } from "./auth.ts";
import { recordOidcEvent } from "./auth-events.ts";
import { isLoopbackHost } from "./http-safety.ts";
import {
  initializeProfiles,
  profilesStub,
  upsertProfiles,
  type OrganizationProfile,
  type OrganizationProfileWriteInput,
  type UserProfileWriteInput,
} from "./profiles-client.ts";
import { holdUntilSettled, type WaitUntilContext } from "./request-hold.ts";
import { rememberedServerAppSession } from "./session-memo.ts";
import { tryReadProfiles } from "./profile-display.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type PagesOrganizationLease = import("../types/pages.d.ts").PagesOrganizationLease;
export type AppSessionEnvironment = import("@nteract/session").AppSessionEnvironment;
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
    defaultProjectVisibility?: "private" | "organization";
    email?: string;
    picture?: string;
  };
};

function nonEmptyName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

type ObservedPatch = {
  displayName?: string;
  pictureUrl?: string;
};

function observedProfilePicture(value: unknown, localOrigin: string | null): string | null {
  return (
    httpsProfilePicture(value) ?? (localOrigin ? issuerProfilePicture(localOrigin, value) : null)
  );
}

function observedProfilePatch(
  entry: {
    displayName?: string | null;
    pictureUrl?: unknown;
  },
  localOrigin: string | null,
): ObservedPatch | null {
  const displayName = nonEmptyName(entry.displayName);
  const pictureUrl = observedProfilePicture(entry.pictureUrl, localOrigin);
  if (!displayName && !pictureUrl) return null;
  return {
    ...(displayName && { displayName }),
    ...(pictureUrl && { pictureUrl }),
  };
}

function buildSignInBatch(
  observation: {
    user?: ObservedUserProfile;
    organizations?: readonly ObservedOrganizationProfile[];
  },
  localOrigin: string | null,
): {
  users?: UserProfileWriteInput[];
  organizations?: OrganizationProfileWriteInput[];
} | null {
  let user: UserProfileWriteInput | undefined;
  if (observation.user?.principal) {
    const patch = observedProfilePatch(observation.user, localOrigin);
    if (patch) user = { principal: observation.user.principal, ...patch };
  }

  const organizations: OrganizationProfileWriteInput[] = [];
  for (const entry of observation.organizations ?? []) {
    if (!entry.provider || !entry.organizationId) continue;
    const patch = observedProfilePatch(entry, localOrigin);
    if (!patch) continue;
    organizations.push({
      provider: entry.provider,
      organizationId: entry.organizationId,
      ...patch,
    });
  }

  if (!user && organizations.length === 0) return null;
  return {
    ...(user && { users: [user] }),
    ...(organizations.length > 0 && { organizations }),
  };
}

/**
 * Let a sign-in or renewal go on without its profile write. Profiles are
 * display data: a failure is logged, and the next write or the provider's
 * change feed fills it in. With `ctx` the caller doesn't wait at all, so a
 * slow write can't hold a login or a rotated refresh token.
 */
export async function settleProfileWrite(
  ctx: WaitUntilContext | null | undefined,
  write: Promise<unknown>,
): Promise<void> {
  const settled = write.then(
    () => {},
    (error) => logFailure(error, "profiles"),
  );
  if (ctx?.waitUntil) ctx.waitUntil(settled);
  else await settled;
}

/**
 * One-shot initialization of the signed-in user and any observed organizations
 * (insert-if-absent, never overwriting existing rows or tombstones).
 */
export async function initializeSignInProfiles(
  env: PagesEnv,
  observation: {
    user?: ObservedUserProfile;
    organizations?: readonly ObservedOrganizationProfile[];
  },
): Promise<number> {
  if (!profilesStub(env)) return 0;
  const batch = buildSignInBatch(observation, localPictureOrigin(env));
  if (!batch) return 0;
  const result = await initializeProfiles(env, batch);
  return result.users + result.organizations;
}

/**
 * Authoritative insert-or-update of the signed-in user and observed
 * organizations for identity providers without an out-of-band push feed
 * (Kilo, Tailscale, generic OIDC).
 */
export async function upsertSignInProfiles(
  env: PagesEnv,
  observation: {
    user?: ObservedUserProfile;
    organizations?: readonly ObservedOrganizationProfile[];
  },
): Promise<number> {
  if (!profilesStub(env)) return 0;
  const batch = buildSignInBatch(observation, localPictureOrigin(env));
  if (!batch) return 0;
  const result = await upsertProfiles(env, batch);
  return result.users + result.organizations;
}

/** Upsert a generic OIDC browser user's profile; propagates storage failures. */
export async function initializeOidcUserProfile(
  env: PagesEnv,
  identity: AuthenticatedConnection,
): Promise<boolean> {
  if (!identityProvider(env).serverOidcSignIn) return false;
  const written = await upsertSignInProfiles(env, {
    user: {
      principal: identity.principal,
      displayName: identity.metadata.displayName,
      pictureUrl: identity.metadata.avatarUrl,
    },
  });
  return written > 0;
}

/** Callback for the shared OIDC session flow; custom providers own their profile writes. */
export function oidcUserProfileInitializer(
  env: PagesEnv,
  provider?: ServerSessionProvider,
  ctx?: WaitUntilContext | null,
): (identity: AuthenticatedConnection) => Promise<void> {
  if (provider) return async () => {};
  return async (identity) => {
    await settleProfileWrite(ctx, initializeOidcUserProfile(env, identity));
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
    pictureOrigin: (authsuIssuer(env) ?? localPictureOrigin(env)) as string | null,
    allowHttpsPicture: identityProvider(env).id !== IDENTITY_PROVIDER.AUTHSU,
  };
}

/**
 * HTTPS pictures already load under the viewer policy. Local development
 * additionally admits the configured loopback issuer for images.
 */
export function localPictureOrigin(env: PagesEnv): string | null {
  if (env.NOTEBOOK_CLOUD_LOCAL_OIDC !== "true") return null;
  if (typeof env.PAGES_AUTHSU_URL === "string" && env.PAGES_AUTHSU_URL.startsWith("http://")) {
    return authsuIssuer(env) as string | null;
  }
  const oidcIssuer = env.NOTEBOOK_CLOUD_OIDC_ISSUER;
  if (typeof oidcIssuer === "string" && oidcIssuer.startsWith("http://")) {
    try {
      const parsed = new URL(oidcIssuer);
      return isLoopbackHost(parsed.hostname) && !parsed.username && !parsed.password
        ? parsed.origin
        : null;
    } catch {
      return null;
    }
  }
  return null;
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
  prefetchedOrganizations?: ReadonlyMap<string, OrganizationProfile> | null,
): Promise<BrowserAccountMenuResult> {
  if (identity.credentialKind !== "oidc") return {};
  const orgIds = (identity.organizations ?? []).map((org) => org.id);
  const organizations =
    prefetchedOrganizations ??
    (
      await tryReadProfiles(env, {
        organizations: { provider: identityProvider(env).id, ids: orgIds },
      })
    ).organizations;
  const names = (identity.organizations ?? []).flatMap((org) => {
    const orgProfile = organizations.get(org.id);
    const name = orgProfile && !orgProfile.removed ? orgProfile.displayName?.trim() : "";
    return name && name !== org.id && !name.includes("@") ? [name] : [];
  });
  const menu: NonNullable<BrowserAccountMenuResult["accountMenu"]> = {};
  const provider = identityProvider(env);
  if (
    provider.organizations &&
    provider.defaultOrganizationShare !== null &&
    (identity.organizations?.length ?? 0) > 0
  ) {
    menu.defaultProjectVisibility = "organization";
  }
  const links = configuredLinks(env.PAGES_ACCOUNT_LINKS);
  if (links.length) menu.links = links;
  if (profile?.pictureUrl) menu.picture = profile.pictureUrl;
  if (names.length) menu.organizations = names;
  else {
    const session = await rememberedServerAppSession(env, request);
    if (session && session.principal === identity.principal) {
      // An empty list means no current leases, including expired evidence.
      // Omit the field for providers without a directory and for hidden names.
      if (identityProvider(env).organizations && !identity.organizations?.length)
        menu.organizations = [];
      const email = await readServerAccountEmail(env as unknown as AppSessionEnvironment, session);
      if (email) menu.email = email;
    }
  }
  return Object.keys(menu).length ? { accountMenu: menu } : {};
}
