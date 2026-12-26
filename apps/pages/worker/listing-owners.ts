import { sessionKeyring } from "@nteract/session";
import { MEMBER_ROLES, type LinkRole } from "./access.ts";
import { logFailure } from "./auth.ts";
import { withTimeout } from "./catalog-index.ts";
import type { CatalogHostEnv } from "./host-env.ts";
import type { UserProfile } from "../model/profile-subject.ts";
import { profilesStub, readProfiles } from "./profiles-client.ts";
import { NO_TIMING } from "./server-timing.ts";

/**
 * Who owns each shared Page a listing returns, as the caller may see them.
 *
 * A shared row names its owner as `owner: { key, name, picture? }` and the
 * caller's access as `role`. The owner's principal and email never leave the
 * Catalog: `key` stands in for the principal, so a client can tell two owners
 * with one name apart and keep one owner's Pages together across listing
 * pages. A row whose owner has no usable name carries no `owner`.
 */
export type ListedOwner = { key: string; name: string; picture?: string };
/** A shared row's owner as the access check reported it, by Page ID. Never
 * serialized: `attachOwners` resolves live names and pictures from the
 * `Profiles` Durable Object and turns them into each row's `owner`. */
export type Sharers = Map<string, { principal: string }>;

const OWNER_NAME_MAX = 256;
const encoder = new TextEncoder();

// A principal's shape (access.ts validateAccessPrincipal).
const PRINCIPAL_SHAPED = /^[^\s:]+:\S+$/u;
// An address, plain or percent-encoded, or characters that can reorder or
// hide text. The joiners U+200C and U+200D spell words in several scripts.
const UNSAFE_NAME = /@|%40|\p{Cc}|(?![\u200C\u200D])\p{Cf}/iu;
// What marks a lone token as a login, a handle or the local part of an
// address, which with a known domain is the address: a digit or local-part
// punctuation, or a start that is not a letter or is a lowercase one.
const HANDLE = /[\p{N}._+~!#$%&*/=?^{|}]|^\P{L}|^\p{Ll}/u;
// Initials are the one dotted token that is a name.
const INITIALS = /^(?:\p{Lu}\.)+$/u;

/**
 * The owner's display name as a shared row shows it, or null. A host record
 * stores the account's display name at creation. That is the principal when
 * the identity provider sent no name, and can be a login or an address's
 * local part when the provider had nothing better. Those are withheld, with
 * any name that holds a principal, an at sign, a control or a hidden
 * character. The name is judged whole and in its compatibility form (NFKC),
 * which folds the at sign's variants; it is shown as stored, cut to length.
 */
export function listedOwnerName(name: unknown, principal: string): string | null {
  if (typeof name !== "string") return null;
  const full = name.trim();
  const judged = full.normalize("NFKC");
  const tokens = judged.split(/\s+/u);
  if (
    !full ||
    full === principal ||
    judged === principal ||
    UNSAFE_NAME.test(full) ||
    UNSAFE_NAME.test(judged) ||
    tokens.some((token) => PRINCIPAL_SHAPED.test(token)) ||
    (tokens.length === 1 && HANDLE.test(judged) && !INITIALS.test(judged))
  )
    return null;
  return Array.from(full).slice(0, OWNER_NAME_MAX).join("");
}

/** The caller's access to a shared row: a grantable role, or null. */
export function listedRole(role: unknown): LinkRole | null {
  return MEMBER_ROLES.includes(role as LinkRole) ? (role as LinkRole) : null;
}

const ownerKeys = new Map<string, Promise<CryptoKey>>();

// The deployment's active session secret, as listing cursors use it. With no
// keyring the key lasts as long as this isolate, like a cursor's.
function ownerKeyMaterial(env: CatalogHostEnv): Promise<CryptoKey> {
  const secret = sessionKeyring(env)?.keys[0]?.secret ?? "";
  let key = ownerKeys.get(secret);
  if (!key) {
    const hmac = { name: "HMAC", hash: "SHA-256" };
    key = secret
      ? crypto.subtle
          .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
          .then((material) =>
            crypto.subtle.deriveKey(
              {
                name: "HKDF",
                hash: "SHA-256",
                salt: new Uint8Array(),
                info: encoder.encode("pages-list-owner-key-v1"),
              },
              material,
              { ...hmac, length: 256 },
              false,
              ["sign"],
            ),
          )
      : (crypto.subtle.generateKey({ ...hmac, length: 256 }, false, [
          "sign",
        ]) as Promise<CryptoKey>);
    ownerKeys.set(secret, key);
  }
  return key;
}

/**
 * An opaque key for `owner` in `caller`'s listings: the same owner gets the
 * same key on every page of a walk, two owners never share one, and it is a
 * keyed digest, so it names no account and differs for every caller.
 */
export async function ownerKey(env: CatalogHostEnv, caller: string, owner: string) {
  const digest = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await ownerKeyMaterial(env),
      encoder.encode(JSON.stringify([caller, owner])),
    ),
  );
  let binary = "";
  for (const byte of digest.subarray(0, 12)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_");
}

/**
 * A listing runs in its Catalog's serial queue, so the batch `Profiles` DO read
 * gets a bounded deadline. Because `Profiles` is the sole source of truth for
 * both owner names and pictures (and may sit in another region from a caller's
 * Catalog DO), give it enough headroom for cross-region RTT + DO wake while
 * keeping the isolate cooldown brief so a transient blip does not collapse
 * "Shared with you" grouping into "Someone" for a full minute. A late read that
 * succeeds ends the cooldown it started.
 */
export const ownerPictureBounds = { timeout: 1_200, cooldown: 10_000 };
let picturesCoolUntil = 0;
/** Ends the cooldown, for tests. */
export const resetOwnerPictureCooldown = () => {
  picturesCoolUntil = 0;
};

/** Live owner profiles for `principals`, from the `Profiles` Durable Object.
 * Empty on any failure, slow read or cooldown. */
async function ownerProfiles(
  env: CatalogHostEnv,
  principals: string[],
): Promise<Map<string, UserProfile>> {
  const none = new Map<string, UserProfile>();
  if (!principals.length || !profilesStub(env) || Date.now() < picturesCoolUntil) return none;
  const read = readProfiles(env, { principals }).then((result) => result.users);
  try {
    return await withTimeout(read, ownerPictureBounds.timeout, "Owner profile read timed out");
  } catch (error) {
    const until = Date.now() + ownerPictureBounds.cooldown;
    picturesCoolUntil = until;
    read.then(
      () => {
        if (picturesCoolUntil === until) picturesCoolUntil = 0;
      },
      () => {},
    );
    logFailure(error, "listing-owners");
    return none;
  }
}

/**
 * Set `owner` on each listed shared row using the `Profiles` Durable Object as
 * the sole source of truth for names and pictures. Stored Page/Project host
 * `ownerName` snapshots are never read or used as a fallback. One batch read
 * covers every distinct owner on the listing page. Nothing here fails a
 * listing: when a profile is absent, cleared, withheld, or unavailable (error,
 * timeout, cooldown, or unbound), the row keeps its title and role with no
 * `owner` (the viewer shows its usual "Someone" fallback). Tombstones
 * (`removed: true`) preserve their recorded display values for attribution.
 */
export async function attachOwners(
  env: CatalogHostEnv,
  caller: string,
  pages: { page_id: string; owner?: ListedOwner }[],
  sharers: Sharers,
  timing = NO_TIMING,
) {
  const listed = pages.flatMap((page) => {
    const sharer = sharers.get(page.page_id);
    return sharer ? [{ page, sharer }] : [];
  });
  if (!listed.length) return;
  try {
    const principals = [...new Set(listed.map(({ sharer }) => sharer.principal))];
    const profiles = await timing.measure("owner_pictures", () => ownerProfiles(env, principals));
    const names = new Map<string, string>();
    const pictures = new Map<string, string>();
    for (const [principal, profile] of profiles) {
      const safeName = listedOwnerName(profile.displayName, principal);
      if (safeName) names.set(principal, safeName);
      if (profile.pictureUrl) pictures.set(principal, profile.pictureUrl);
    }
    const namedPrincipals = [...names.keys()];
    if (!namedPrincipals.length) return;
    const keys = await Promise.all(
      namedPrincipals.map((principal) => ownerKey(env, caller, principal)),
    );
    const keyOf = new Map(namedPrincipals.map((principal, index) => [principal, keys[index]]));
    for (const { page, sharer } of listed) {
      const key = keyOf.get(sharer.principal);
      const name = names.get(sharer.principal);
      if (!key || !name) continue;
      const picture = pictures.get(sharer.principal);
      page.owner = { key, name, ...(picture && { picture }) };
    }
  } catch (error) {
    logFailure(error, "listing-owners");
  }
}
