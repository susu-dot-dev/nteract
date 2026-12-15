/** What a request needs to read names and pictures through `authsuProfiles`
 * (authsu-profiles.ts): the issuer, the caller's organization and an
 * unexpired token for authsu's API.
 *
 * Pages keeps no access token. The one it can use is the five-minute
 * exchanged token sealed in `pages_organization_memberships.directory_credential`
 * (organization-memberships.ts), renewed only when the browser session
 * renews. A reader whose token has lapsed has `token: null`, and the read path
 * answers from what this isolate already holds, or null for the caller's
 * fallback. Nothing here invents an exchange without a subject token.
 *
 * The token goes only into `authsuProfiles.read`. It is never logged, stored
 * again or returned. */
import { authsuPrincipalNamespace } from "./authsu-config.ts";
import { openDirectoryToken } from "./authsu-directory.ts";
import {
  profileIssuer,
  profiles,
  type AuthsuProfiles,
  type Profile,
  type ProfileKind,
} from "./authsu-profiles.ts";
import { directoryAccess } from "./organization-memberships.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;

/** The caller as the read path sees them. */
export type AuthsuReader = Readonly<{
  issuer: string;
  /** The caller's principal, which keys agent entries to their owner. */
  principal: string;
  /** The caller's one organization, when they have one. */
  organizationId: string | null;
  /** The unexpired exchanged token, or null. */
  token: string | null;
}>;

/**
 * The reader for `identity`, or null when this deployment does not use authsu
 * or `identity` is not one of its accounts. The reader may hold no token.
 */
export async function authsuReader(
  env: PagesEnv,
  identity: PagesIdentity | null | undefined,
  now: number = Date.now(),
): Promise<AuthsuReader | null> {
  const issuer = profileIssuer(env);
  if (!issuer || !identity || typeof identity.principal !== "string") return null;
  const organizationId = identity.organizations?.[0]?.id ?? null;
  let token: string | null = null;
  if (organizationId) {
    const access = await directoryAccess(env, identity, now);
    if (access?.credential)
      token = await openDirectoryToken(env, {
        principal: identity.principal,
        organizationId,
        credential: access.credential,
      });
  }
  return Object.freeze({ issuer, principal: identity.principal, organizationId, token });
}

/**
 * `kind`/`id` as `reader` may see it, or null for the caller's fallback.
 */
export function readProfile(
  reader: AuthsuReader | null,
  kind: ProfileKind,
  id: string,
  table: AuthsuProfiles = profiles,
): Promise<Profile | null> {
  if (!reader) return Promise.resolve(null);
  return table.read(reader.issuer, {
    kind,
    id,
    owner: reader.principal,
    ...(reader.organizationId && { organizationId: reader.organizationId }),
    token: reader.token,
  });
}

/** `{ name, picture }` for each verified actor in `ids` that authsu names and
 * `identity` may see, keyed by id. An id authsu does not return is left out,
 * and the viewer keeps its placeholder. */
export async function authsuActorProfiles(
  env: PagesEnv,
  identity: PagesIdentity | null | undefined,
  ids: readonly string[],
  table: AuthsuProfiles = profiles,
): Promise<Record<string, { name: string; picture: string | null }>> {
  const reader = await authsuReader(env, identity);
  const found: Record<string, { name: string; picture: string | null }> = {};
  if (!reader) return found;
  const unique = [...new Set(ids)];
  const answers = await Promise.all(unique.map((id) => readProfile(reader, "agent", id, table)));
  unique.forEach((id, index) => {
    const profile = answers[index];
    if (profile) found[id] = { name: profile.name, picture: profile.picture };
  });
  return found;
}

/**
 * The name authsu gives organization `id`, or null for the caller's fallback
 * (an unreadable organization, a dead token, authsu down with nothing known).
 * Only the caller's own organization is asked for: authsu shows a standard
 * organization to its members alone.
 */
export async function authsuOrganizationName(
  env: PagesEnv,
  identity: PagesIdentity | null | undefined,
  id: string,
  table: AuthsuProfiles = profiles,
): Promise<string | null> {
  const reader = await authsuReader(env, identity);
  if (!reader || reader.organizationId !== id) return null;
  return (await readProfile(reader, "org", id, table))?.name ?? null;
}

/**
 * `organizations` with each name replaced by authsu's current one where it is
 * known. A name that cannot be read stays as it was, so the stored text is
 * only ever the fallback.
 */
export async function withLiveOrganizationNames<T extends { id: string; name: string }>(
  env: PagesEnv,
  identity: PagesIdentity | null | undefined,
  organizations: readonly T[],
  table: AuthsuProfiles = profiles,
): Promise<T[]> {
  if (!profileIssuer(env) || !organizations.length) return [...organizations];
  return Promise.all(
    organizations.map(async (org) => {
      const live = await authsuOrganizationName(env, identity, org.id, table);
      return live ? { ...org, name: live } : org;
    }),
  );
}

type AccessBody = Record<string, unknown>;
const record = (value: unknown): value is AccessBody =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The account id inside an authsu principal (`user:authsu:<encoded id>`), or
 * null for another namespace.
 */
function authsuAccountId(env: PagesEnv, principal: string): string | null {
  const prefix = `${authsuPrincipalNamespace(env)}:`;
  if (!principal.startsWith(prefix)) return null;
  try {
    return decodeURIComponent(principal.slice(prefix.length)) || null;
  } catch {
    return null;
  }
}

/**
 * An access response (a Page's or a Project's sharing list) with each person's
 * name and picture read live from authsu, for the colleagues the reader may
 * see. The name copied into the ACL when the share was made is only the
 * fallback for a person authsu does not show now (they left, or are not in
 * the reader's organization). The caller never sees their own entry
 * re-read: authsu's directory never returns the caller.
 */
export async function withLiveMemberProfiles(
  env: PagesEnv,
  identity: PagesIdentity | null | undefined,
  response: Response,
  table: AuthsuProfiles = profiles,
): Promise<Response> {
  if (!response.ok || !profileIssuer(env)) return response;
  const text = await response.text();
  const same = () =>
    new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return same();
  }
  if (!record(body)) return same();
  const reader = await authsuReader(env, identity);
  if (!reader?.organizationId) return same();

  const principals = new Set<string>();
  const owner = record(body.owner) ? body.owner : null;
  if (typeof owner?.principal === "string") principals.add(owner.principal);
  const members = Array.isArray(body.members) ? body.members : [];
  for (const member of members)
    if (record(member) && typeof member.principal === "string") principals.add(member.principal);
  const live = new Map<string, Profile>();
  await Promise.all(
    [...principals].map(async (principal) => {
      if (principal === reader.principal) return;
      const id = authsuAccountId(env, principal);
      const profile = id ? await readProfile(reader, "user", id, table) : null;
      if (profile) live.set(principal, profile);
    }),
  );
  if (!live.size) return same();

  const apply = <T extends AccessBody>(entry: T, principal: unknown): T => {
    const profile = typeof principal === "string" ? live.get(principal) : undefined;
    if (!profile) return entry;
    return {
      ...entry,
      displayName: profile.name,
      ...(profile.picture ? { imageUrl: profile.picture } : {}),
    };
  };
  const out: AccessBody = { ...body };
  if (owner) out.owner = apply(owner, owner.principal);
  if (Array.isArray(body.members))
    out.members = body.members.map((member) =>
      record(member) ? apply(member, member.principal) : member,
    );
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(out), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
